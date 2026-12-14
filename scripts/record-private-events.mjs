#!/usr/bin/env node
/**
 * Local Streamable HTTP MCP client for `ashare_portfolio_record_events`.
 *
 * Zero third-party dependencies (Node >= 22). Reads a JSON batch payload from
 * `--input <file>` or stdin, authenticates to `/private/mcp` using
 * `ASHARE_PRIVATE_PORTFOLIO_TOKEN` (from env or silently loaded from
 * `deploy/ashare/.env` relative to the repo root), executes the standard
 * Streamable HTTP MCP handshake (`initialize` -> `notifications/initialized` ->
 * `tools/call`), prints clean JSON to stdout, and NEVER logs or prints tokens.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ENV_FILE = join(REPO_ROOT, 'deploy', 'ashare', '.env');
const DEFAULT_URL = 'http://127.0.0.1:8130/private/mcp';
const TOOL_NAME = 'ashare_portfolio_record_events';

function usage() {
  return [
    'Usage: node scripts/record-private-events.mjs [options]',
    '',
    'Options:',
    '  --input <file>        Read JSON batch payload from file (default: stdin)',
    '  --dry-run             Preview only (sets dry_run=true, confirm=false) [default]',
    '  --commit              Commit atomically (sets dry_run=false, confirm=true)',
    '  --recorded-by <name>  Operator identifier (default: payload.recorded_by or "jcshi")',
    '  --no-refresh-s5       Skip post-commit S5 brief & shadow refresh (refresh_s5=false)',
    '  --s5-date <YYYYMMDD>  Explicit S5 refresh trade date',
    '  --url <url>           Override endpoint URL (default: $ASHARE_PRIVATE_MCP_URL or http://127.0.0.1:8130/private/mcp)',
    '  -h, --help            Show this help message',
  ].join('\n');
}

function parseCliArgs(argv) {
  let inputFile = null;
  let mode = null; // 'dry-run' | 'commit'
  let recordedBy = null;
  let noRefreshS5 = false;
  let s5Date = null;
  let url = null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--dry-run') {
      if (mode === 'commit') throw new Error('Cannot pass both --dry-run and --commit');
      mode = 'dry-run';
    } else if (arg === '--commit') {
      if (mode === 'dry-run') throw new Error('Cannot pass both --dry-run and --commit');
      mode = 'commit';
    } else if (arg === '--no-refresh-s5') {
      noRefreshS5 = true;
    } else if (arg === '--input' || arg === '-i') {
      const val = argv[++i];
      if (!val) throw new Error('--input requires a file path');
      inputFile = val;
    } else if (arg.startsWith('--input=')) {
      inputFile = arg.slice('--input='.length);
    } else if (arg === '--recorded-by') {
      const val = argv[++i];
      if (!val) throw new Error('--recorded-by requires a value');
      recordedBy = val;
    } else if (arg.startsWith('--recorded-by=')) {
      recordedBy = arg.slice('--recorded-by='.length);
    } else if (arg === '--s5-date') {
      const val = argv[++i];
      if (!val) throw new Error('--s5-date requires YYYYMMDD');
      s5Date = val;
    } else if (arg.startsWith('--s5-date=')) {
      s5Date = arg.slice('--s5-date='.length);
    } else if (arg === '--url') {
      const val = argv[++i];
      if (!val) throw new Error('--url requires a URL');
      url = val;
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    help,
    inputFile,
    dryRun: mode !== 'commit',
    recordedBy,
    noRefreshS5,
    s5Date,
    url: (url || process.env.ASHARE_PRIVATE_MCP_URL || DEFAULT_URL).trim(),
  };
}

function readTokenFromDotEnv(filePath) {
  if (!existsSync(filePath)) return '';
  const text = readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (key !== 'ASHARE_PRIVATE_PORTFOLIO_TOKEN') continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (value) return value;
  }
  return '';
}

function resolveBearerToken() {
  const fromEnv = (process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;
  return readTokenFromDotEnv(DEFAULT_ENV_FILE);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseSseMessages(text) {
  const messages = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE control frames.
    }
  }
  return messages;
}

async function parseMcpResponse(response) {
  const text = await response.text();
  if (!text.trim()) return null;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream') || /^\s*(?:event:|data:)/m.test(text)) {
    const messages = parseSseMessages(text);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && (messages[i].result !== undefined || messages[i].error !== undefined)) {
        return messages[i];
      }
    }
    return messages.at(-1) ?? null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw_text: text };
  }
}

function redactToken(text, token) {
  const raw = String(text ?? '');
  if (!token) return raw;
  return raw.split(token).join('[REDACTED]');
}

async function postMcp(url, token, sessionId, body) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const parsed = await parseMcpResponse(res);
  return {
    ok: res.ok,
    status: res.status,
    sessionId: res.headers.get('mcp-session-id') || sessionId,
    body: parsed,
  };
}

function buildToolArguments(payload, opts) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Input payload must be a JSON object');
  }
  const effectiveRecordedBy = (
    opts.recordedBy
    ?? (typeof payload.recorded_by === 'string' && payload.recorded_by.trim() ? payload.recorded_by.trim() : '')
    ?? ''
  ) || 'jcshi';

  const effectiveRefreshS5 = opts.noRefreshS5
    ? false
    : (payload.refresh_s5 !== false);

  const effectiveS5Date = opts.s5Date ?? payload.s5_date;

  const args = {
    account_id: payload.account_id,
    dry_run: opts.dryRun,
    confirm: !opts.dryRun,
    recorded_by: effectiveRecordedBy,
    refresh_s5: effectiveRefreshS5,
  };
  if (payload.events !== undefined) args.events = payload.events;
  if (payload.completeness !== undefined) args.completeness = payload.completeness;
  if (effectiveS5Date !== undefined) args.s5_date = effectiveS5Date;
  return args;
}

async function main() {
  let token = '';
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }

    token = resolveBearerToken();
    if (!token) {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        error: 'missing_private_token',
        message: 'ASHARE_PRIVATE_PORTFOLIO_TOKEN is not set in environment or deploy/ashare/.env',
      }, null, 2)}\n`);
      process.exit(1);
    }

    const rawInput = opts.inputFile
      ? readFileSync(opts.inputFile, 'utf8')
      : await readStdin();
    if (!rawInput.trim()) {
      throw new Error('Empty JSON input payload');
    }

    const payload = JSON.parse(rawInput);
    const toolArgs = buildToolArguments(payload, opts);

    // Step 1: MCP Streamable HTTP initialize
    const initRes = await postMcp(opts.url, token, null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'record-private-events', version: '1.0.0' },
      },
    });
    if (!initRes.ok || initRes.body?.error) {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        stage: 'initialize',
        http_status: initRes.status,
        error: initRes.body?.error?.message || 'mcp_initialize_failed',
      }, null, 2)}\n`);
      process.exit(1);
    }

    // Step 2: notifications/initialized
    await postMcp(opts.url, token, initRes.sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });

    // Step 3: tools/call
    const callRes = await postMcp(opts.url, token, initRes.sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: TOOL_NAME,
        arguments: toolArgs,
      },
    });

    if (callRes.body?.error) {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        stage: 'tools/call',
        http_status: callRes.status,
        error: callRes.body.error.message || 'mcp_tool_call_error',
        code: callRes.body.error.code,
      }, null, 2)}\n`);
      process.exit(1);
    }

    const result = callRes.body?.result;
    const textContent = result?.content?.[0]?.text;
    let output;
    if (typeof textContent === 'string') {
      try {
        output = JSON.parse(textContent);
      } catch {
        output = {
          ok: callRes.ok && result?.isError !== true,
          http_status: callRes.status,
          message: textContent,
        };
      }
    } else {
      output = {
        ok: false,
        http_status: callRes.status,
        error: 'unexpected_mcp_response',
        result: result ?? callRes.body,
      };
    }

    process.stdout.write(`${redactToken(JSON.stringify(output, null, 2), token)}\n`);
    const succeeded = callRes.ok && result?.isError !== true && output?.ok === true;
    process.exit(succeeded ? 0 : 1);
  } catch (error) {
    const message = redactToken(error instanceof Error ? error.message : String(error), token);
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'client_error', message }, null, 2)}\n`);
    process.exit(1);
  }
}

void main();
