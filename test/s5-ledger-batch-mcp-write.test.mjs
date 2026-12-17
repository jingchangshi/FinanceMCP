import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { lastTradingDayOfMonth } from '../build/ashare/calendar.js';
import { closeAshareDb, openAshareDb, openResearchDb, upsertRows } from '../build/ashare/db.js';
import { LEDGER_WRITE_TOOL_NAMES, PORTFOLIO_TOOL_NAMES, WRITE_SCOPE_TOOL_NAMES } from '../build/ashare/definitions.js';
import { S5_DOM_HRP_DEFENSIVE_CODES, S5_DOM_HRP_RISK_CODES } from '../build/ashare/etfDeclarations.js';
import {
  dispatchPrivateTool,
  dispatchTool,
  getAvailableToolList,
  getPrivateToolList,
  LEDGER_RECORD_EVENTS_TOOL_NAME,
  S5_GLIDE_MANAGE_TOOL_NAME,
} from '../build/dispatch.js';
import { importSnapshot } from '../build/portfolio/account.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import {
  confirmRealAccount,
  initBaseline,
  readAccountCompleteness,
  replayAccount,
} from '../build/portfolio/ledger.js';
import {
  ledgerWriteToolEnabled,
  runLedgerRecordEventsTool,
  runS5GlideManageTool,
} from '../build/portfolio/ledgerWriteTools.js';
import { buildS5DomHrpReport, recordS5ShadowObservation } from '../build/portfolio/s5DomHrpEngine.js';
import { evaluateActiveS5Transition, startS5Transition } from '../build/portfolio/s5TransitionGlide.js';
import { weekdays } from './ashare-fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_SCRIPT = join(REPO_ROOT, 'scripts', 'record-private-events.mjs');
const GLIDE_CLIENT_SCRIPT = join(REPO_ROOT, 'scripts', 'manage-private-glide.mjs');
const RESOURCE_PATH = '/private/mcp';
const STATIC_TOKEN = 'test-static-admin-token-4f9e2b8c1d7a6e03';
const OAUTH_PASSWORD = 'correct-horse-battery-staple';

async function reservePort() {
  const server = http.createServer();
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

function makeSnapshot({
  snapshotId = 's5-batch-snap-1',
  asOf = '2026-07-15',
  cashCents = 1_000_000,
  wealthCents = 500_000,
  positions = [
    {
      ts_code: '510300.SH',
      name: '沪深300ETF',
      quantity: 2000,
      ref_price_milli: 4000,
      ref_cost_milli: 3900,
      market_value_cents: 800_000,
    },
    {
      ts_code: '510500.SH',
      name: '中证500ETF',
      quantity: 1000,
      ref_price_milli: 5000,
      ref_cost_milli: 4900,
      market_value_cents: 500_000,
    },
  ],
} = {}) {
  const securitiesMv = positions.reduce((sum, p) => sum + p.market_value_cents, 0);
  return {
    snapshot_id: snapshotId,
    as_of: asOf,
    source: 'test_fixture',
    note: 's5 batch mcp write test baseline',
    warnings: [],
    is_current: true,
    positions,
    totals: {
      total_assets_cents: securitiesMv + cashCents + wealthCents,
      securities_mv_cents: securitiesMv,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  };
}

function seedS5Workspace(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 's5-mcp-ledger-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marketPath = join(dir, 'ashare.sqlite');
  const researchPath = join(dir, 'research.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  const admissionPath = join(admissionDir, 'strategy-admission.sqlite');

  const market = openAshareDb(marketPath);
  const days = weekdays('20260701', 90);
  const firstMonth = days[0].slice(0, 6);
  const lastMonth = days.at(-1).slice(0, 6);
  const d0 = new Date(Date.UTC(+firstMonth.slice(0, 4), +firstMonth.slice(4, 6) - 1, 1));
  const dEnd = new Date(Date.UTC(+lastMonth.slice(0, 4), +lastMonth.slice(4, 6), 0));
  const openSet = new Set(days);
  const calRows = [];
  let prevOpen = null;
  for (let cur = new Date(d0); cur <= dEnd; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const ymd = cur.toISOString().slice(0, 10).replace(/-/g, '');
    const isOpen = openSet.has(ymd) ? 1 : 0;
    calRows.push({ cal_date: ymd, is_open: isOpen, pretrade_date: prevOpen });
    if (isOpen === 1) prevOpen = ymd;
  }
  upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let asOf = null;
  for (let i = 66; i < days.length - 2; i += 1) {
    if (lastTradingDayOfMonth(market, days[i])?.last) {
      asOf = days[i];
      break;
    }
  }
  assert.ok(asOf, 'expected a month-end trading day in fixture');
  const asOfIdx = days.indexOf(asOf);

  const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  for (let idx = 0; idx < allCodes.length; idx += 1) {
    const code = allCodes[idx];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.2;
    for (let tIdx = 0; tIdx <= asOfIdx; tIdx += 1) {
      const d = days[tIdx];
      const ret = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((tIdx + 1) * (idx + 2) * 0.23) * 0.01 + 0.0002;
      px = Number((px * (1 + ret)).toFixed(4));
      barRows.push({
        ts_code: code, trade_date: d, open: px,
        high: Number((px * 1.01).toFixed(4)), low: Number((px * 0.99).toFixed(4)),
        close: px, pre_close: px, change: 0, pct_chg: Number((ret * 100).toFixed(4)),
        vol: 50000, amount: 25000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({ ts_code: code, ann_date: d, nav_date: d, unit_nav: px, accum_nav: px, adj_nav: px });
    }
  }
  for (let tIdx = 0; tIdx <= asOfIdx; tIdx += 1) {
    const d = days[tIdx];
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }
  upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(market, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(market, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const accountId = opts.accountId ?? 'real-main';
  const snapshot = makeSnapshot({
    snapshotId: 's5-batch-snap-1',
    asOf: baselineDash,
    cashCents: opts.cashCents ?? 1_000_000,
    wealthCents: opts.wealthCents ?? 500_000,
  });

  const portfolio = openPortfolioDb(portfolioPath, { writable: true, marketPath });
  importSnapshot(portfolio, snapshot, { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(portfolio, accountId, {
    asOf: baselineDate,
    snapshotId: snapshot.snapshot_id,
    cashCents: snapshot.totals.cash_cents,
  });
  confirmRealAccount(portfolio, accountId, { confirm: true, note: 'unit test verify' });

  // Seed an initial shadow observation for `asOf` so post-commit refresh tests `allowSupersede: true`.
  const research = openResearchDb(researchPath, marketPath);
  const initialReport = buildS5DomHrpReport({
    portfolioDb: portfolio,
    ashareDb: market,
    researchDb: research,
    accountId,
    asOf,
    admissionDbPath: admissionPath,
  });
  const initialObs = recordS5ShadowObservation(research, initialReport);
  assert.equal(initialObs.inserted, true);

  research.close();
  portfolio.close();
  market.close();

  return {
    dir,
    marketPath,
    researchPath,
    portfolioPath,
    admissionPath,
    accountId,
    baselineDate,
    tradeDate: asOf,
    asOf,
  };
}

async function startServer(workspace, extraEnv = {}) {
  const port = await reservePort();
  const issuer = `http://127.0.0.1:${port}`;
  const oauthDb = join(workspace.dir, `oauth-${port}.sqlite`);
  const useOAuth = extraEnv.ASHARE_OAUTH_ENABLED === '1';

  const env = {
    ...process.env,
    QVERIS_API_KEY: '',
    TWINGLY_API_KEY: '',
    NODE_ENV: 'production',
    PORT: String(port),
    MCP_HTTP_HOST: '127.0.0.1',
    MCP_ALLOWED_HOSTS: '127.0.0.1,localhost',
    FINANCE_TOOL_PROFILE: 'ashare_daily',
    ASHARE_DATA_DIR: workspace.dir,
    ASHARE_DB_PATH: workspace.marketPath,
    ASHARE_RESEARCH_DB_PATH: workspace.researchPath,
    ASHARE_PORTFOLIO_DB_PATH: workspace.portfolioPath,
    ASHARE_S5_ADMISSION_DB: workspace.admissionPath,
    ASHARE_PRIMARY_STRATEGY: 's5',
    ASHARE_PRIVATE_RATE_LIMIT: '200',
    ...(useOAuth ? {
      ASHARE_OAUTH_ISSUER: issuer,
      ASHARE_OAUTH_RESOURCE: `${issuer}${RESOURCE_PATH}`,
      ASHARE_OAUTH_LOGIN_PASSWORD: OAUTH_PASSWORD,
      ASHARE_OAUTH_DB_PATH: oauthDb,
    } : {}),
    ...extraEnv,
  };

  const child = spawn(process.execPath, ['build/httpServer.js'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });

  const deadline = Date.now() + 15000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${issuer}/health`)).ok) { healthy = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(healthy, true, `server failed to start:\n${logs}`);

  let registeredClientId = null;
  if (useOAuth) {
    const reg = await (await fetch(`${issuer}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ledger-write-test',
        redirect_uris: ['http://127.0.0.1:9/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })).json();
    registeredClientId = reg.client_id;
  }

  return {
    port,
    issuer,
    url: `${issuer}${RESOURCE_PATH}`,
    logs: () => logs,
    mintOAuthToken(scope) {
      assert.ok(useOAuth && registeredClientId, 'OAuth must be enabled to mint tokens');
      const raw = randomBytes(32).toString('base64url');
      const db = new DatabaseSync(oauthDb);
      try {
        db.prepare(`INSERT INTO oauth_access_token
          (token_hash, client_id, subject, scope, resource, issuer, expires_at, revoked_at, created_at)
          VALUES (?,?,?,?,?,?,?,NULL,?)`).run(
          createHash('sha256').update(raw, 'utf8').digest('hex'),
          registeredClientId,
          'owner',
          scope,
          `${issuer}${RESOURCE_PATH}`,
          issuer,
          Date.now() + 600_000,
          Date.now(),
        );
      } finally {
        db.close();
      }
      return raw;
    },
    async rpc(method, params = {}, token = undefined, path = RESOURCE_PATH) {
      const res = await fetch(`${issuer}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, body, text };
    },
    async stop() {
      if (child.exitCode !== null) return;
      await new Promise(resolveExit => { child.once('exit', resolveExit); child.kill(); });
    },
  };
}

// -----------------------------------------------------------------------------
// 1. Public isolation, default opt-in hiding, and fail-closed unit guards
// -----------------------------------------------------------------------------

test('1. Public dispatchTool rejects ashare_portfolio_record_events and default opt-in keeps private list unchanged', async t => {
  const saved = {
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL,
    ASHARE_PORTFOLIO_ENABLED: process.env.ASHARE_PORTFOLIO_ENABLED,
    ASHARE_PORTFOLIO_DB_PATH: process.env.ASHARE_PORTFOLIO_DB_PATH,
    ASHARE_DB_PATH: process.env.ASHARE_DB_PATH,
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN,
  };
  t.after(() => {
    closeAshareDb();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Static registration invariants
  assert.equal(LEDGER_RECORD_EVENTS_TOOL_NAME, 'ashare_portfolio_record_events');
  assert.ok(PORTFOLIO_TOOL_NAMES.has(LEDGER_RECORD_EVENTS_TOOL_NAME));
  assert.ok(LEDGER_WRITE_TOOL_NAMES.has(LEDGER_RECORD_EVENTS_TOOL_NAME));
  assert.equal(WRITE_SCOPE_TOOL_NAMES.has(LEDGER_RECORD_EVENTS_TOOL_NAME), false, 'must NEVER be in research:append set');

  // Default (unset and '0'): hidden from private list & rejected by tool runner
  delete process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL;
  assert.equal(ledgerWriteToolEnabled(), false);
  assert.equal(getPrivateToolList().some(tool => tool.name === LEDGER_RECORD_EVENTS_TOOL_NAME), false);

  process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL = '0';
  assert.equal(ledgerWriteToolEnabled(), false);
  assert.equal(getPrivateToolList().some(tool => tool.name === LEDGER_RECORD_EVENTS_TOOL_NAME), false);
  const disabledRes = await runLedgerRecordEventsTool({ account_id: 'real-main' });
  assert.equal(disabledRes.isError, true);
  assert.equal(JSON.parse(disabledRes.content[0].text).error, 'ledger_write_tool_disabled');

  // Even when enabled, public /mcp + stdio NEVER advertise or execute it
  process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL = '1';
  process.env.ASHARE_PORTFOLIO_ENABLED = '1';
  assert.equal(ledgerWriteToolEnabled(), true);
  assert.equal(getAvailableToolList().some(tool => tool.name === LEDGER_RECORD_EVENTS_TOOL_NAME), false);
  await assert.rejects(() => dispatchTool(LEDGER_RECORD_EVENTS_TOOL_NAME, { account_id: 'real-main' }), /private_endpoint_required/);

  const privTool = getPrivateToolList().find(tool => tool.name === LEDGER_RECORD_EVENTS_TOOL_NAME);
  assert.ok(privTool, 'expected tool in getPrivateToolList when ASHARE_ENABLE_LEDGER_WRITE_TOOL=1');
  assert.deepEqual(privTool.securitySchemes, [{ type: 'oauth2', scopes: ['portfolio:admin'] }]);
  assert.equal(privTool.annotations.readOnlyHint, false);
  assert.equal(privTool.annotations.destructiveHint, false);
  assert.equal(privTool.annotations.idempotentHint, true);

  // Fail-closed: missing portfolio.sqlite must NOT be auto-created
  const missingDir = mkdtempSync(join(tmpdir(), 's5-missing-db-'));
  t.after(() => rmSync(missingDir, { recursive: true, force: true }));
  const missingPortfolioPath = join(missingDir, 'does-not-exist.sqlite');
  process.env.ASHARE_PORTFOLIO_DB_PATH = missingPortfolioPath;
  process.env.ASHARE_DB_PATH = join(missingDir, 'ashare.sqlite');
  const missingRes = await dispatchPrivateTool(LEDGER_RECORD_EVENTS_TOOL_NAME, { account_id: 'real-main' });
  assert.equal(missingRes.isError, true);
  assert.equal(JSON.parse(missingRes.content[0].text).error, 'portfolio_db_missing');
  assert.equal(existsSync(missingPortfolioPath), false, 'must NEVER auto-create missing portfolio.sqlite');
});

// -----------------------------------------------------------------------------
// 2. HTTP endpoint opt-in gating & strict OAuth scope enforcement
// -----------------------------------------------------------------------------

test('2. Default HTTP /private/mcp hides and rejects ashare_portfolio_record_events', async t => {
  const ws = seedS5Workspace(t);
  const server = await startServer(ws, {
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '0',
  });
  t.after(() => server.stop());

  const list = await server.rpc('tools/list', {}, STATIC_TOKEN);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.body.result.tools.some(tool => tool.name === LEDGER_RECORD_EVENTS_TOOL_NAME), false);

  const denied = await server.rpc('tools/call', {
    name: LEDGER_RECORD_EVENTS_TOOL_NAME,
    arguments: { account_id: ws.accountId, completeness: { as_of: ws.asOf } },
  }, STATIC_TOKEN);
  assert.equal(denied.status, 403, denied.text);
  assert.match(denied.body.error.message, /ledger_write_tool_disabled/);

  // Public /mcp rejects it too
  const pub = await server.rpc('tools/call', {
    name: LEDGER_RECORD_EVENTS_TOOL_NAME,
    arguments: { account_id: ws.accountId },
  }, undefined, '/mcp');
  assert.equal(pub.status, 400, pub.text);
  assert.match(pub.body.error.message, /private_endpoint_required/);
});

test('3. OAuth scope isolation: research:append is HTTP 403 denied; portfolio:admin & static token are allowed', async t => {
  const ws = seedS5Workspace(t);
  // Even with ASHARE_OAUTH_REQUIRE_WRITE_SCOPE=0 (legacy compat), ledger write MUST stay fail-closed!
  const server = await startServer(ws, {
    ASHARE_OAUTH_ENABLED: '1',
    ASHARE_OAUTH_REQUIRE_WRITE_SCOPE: '0',
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_PRIVATE_ALLOW_STATIC_TOKEN: '1',
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => server.stop());

  const readOnlyToken = server.mintOAuthToken('portfolio:read');
  const researchAppendToken = server.mintOAuthToken('portfolio:read research:append');
  const adminToken = server.mintOAuthToken('portfolio:admin');

  const payload = {
    account_id: ws.accountId,
    completeness: { as_of: ws.asOf, events_through: ws.asOf, note: 'scope check' },
    dry_run: true,
    confirm: false,
  };

  // Both portfolio:read and portfolio:read + research:append MUST be denied with HTTP 403 + portfolio:admin challenge
  for (const [label, tok] of [['portfolio:read', readOnlyToken], ['portfolio:read research:append', researchAppendToken]]) {
    const denied = await server.rpc('tools/call', { name: LEDGER_RECORD_EVENTS_TOOL_NAME, arguments: payload }, tok);
    assert.equal(denied.status, 403, `${label} must be denied: ${denied.text}`);
    const wwwAuth = denied.headers.get('www-authenticate') ?? '';
    assert.match(wwwAuth, /error="insufficient_scope"/, `${label}: ${wwwAuth}`);
    assert.match(wwwAuth, /scope="portfolio:admin"/, `${label}: ${wwwAuth}`);
    assert.equal(denied.body.result.isError, true);
    assert.deepEqual(denied.body.result._meta['mcp/www_authenticate'], [wwwAuth]);
  }

  // OAuth portfolio:admin token is allowed
  const adminRes = await server.rpc('tools/call', { name: LEDGER_RECORD_EVENTS_TOOL_NAME, arguments: payload }, adminToken);
  assert.equal(adminRes.status, 200, adminRes.text);
  const adminBody = JSON.parse(adminRes.body.result.content[0].text);
  assert.equal(adminBody.ok, true);
  assert.equal(adminBody.dry_run, true);
  assert.equal(adminBody.committed, false);

  // Static private token (with ASHARE_PRIVATE_ALLOW_STATIC_TOKEN=1) is allowed
  const staticRes = await server.rpc('tools/call', { name: LEDGER_RECORD_EVENTS_TOOL_NAME, arguments: payload }, STATIC_TOKEN);
  assert.equal(staticRes.status, 200, staticRes.text);
  const staticBody = JSON.parse(staticRes.body.result.content[0].text);
  assert.equal(staticBody.ok, true);
  assert.equal(staticBody.dry_run, true);
  assert.equal(staticBody.committed, false);

  // Strict additionalProperties check rejects unknown fields
  const extraKeyRes = await server.rpc('tools/call', {
    name: LEDGER_RECORD_EVENTS_TOOL_NAME,
    arguments: { ...payload, unexpected_field: 123 },
  }, adminToken);
  assert.equal(extraKeyRes.status, 200, extraKeyRes.text);
  assert.equal(extraKeyRes.body.result.isError, true);
  assert.equal(JSON.parse(extraKeyRes.body.result.content[0].text).error, 'invalid_arguments');

  // Verify zero secrets in server logs
  const serverLogs = server.logs();
  for (const secret of [STATIC_TOKEN, readOnlyToken, researchAppendToken, adminToken, OAUTH_PASSWORD]) {
    assert.equal(serverLogs.includes(secret), false, 'server logs must never leak auth secrets');
  }
});

// -----------------------------------------------------------------------------
// 3. Atomic 2-step flow via scripts/record-private-events.mjs (--dry-run -> --commit)
// -----------------------------------------------------------------------------

test('4. Atomic 2-step flow over real HTTP /private/mcp + scripts/record-private-events.mjs', async t => {
  const ws = seedS5Workspace(t, {
    cashCents: 1_000_000,   // ¥10,000
    wealthCents: 500_000,   // ¥5,000
  });
  const server = await startServer(ws, {
    ASHARE_OAUTH_ENABLED: '1',
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_PRIVATE_ALLOW_STATIC_TOKEN: '1',
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => server.stop());

  const batchPayload = {
    account_id: ws.accountId,
    events: [
      {
        event_id: 's5-batch-wealth-redeem-1',
        event_type: 'WEALTH_REDEEM',
        occurred_on: ws.tradeDate,
        cash_delta_cents: 300_000, // +¥3,000 from wealth
        source: 'broker_statement',
        note: '天天宝快速赎回',
      },
      {
        event_id: 's5-batch-sell-1',
        event_type: 'TRADE_SELL',
        occurred_on: ws.tradeDate,
        ts_code: '510300.SH',
        quantity: 1000,
        price_milli: 4100, // ¥4,100 gross
        fee_cents: 100,
        tax_cents: 0,
        source: 'broker_statement',
        note: '减仓沪深300ETF',
      },
      {
        event_id: 's5-batch-sell-2',
        event_type: 'TRADE_SELL',
        occurred_on: ws.tradeDate,
        ts_code: '510500.SH',
        quantity: 500,
        price_milli: 5200, // ¥2,600 gross
        fee_cents: 100,
        tax_cents: 0,
        source: 'broker_statement',
        note: '减仓中证500ETF',
      },
      {
        event_id: 's5-batch-buy-1',
        event_type: 'TRADE_BUY',
        occurred_on: ws.tradeDate,
        ts_code: '518880.SH',
        quantity: 1000,
        price_milli: 6000, // ¥6,000 gross
        fee_cents: 100,
        tax_cents: 0,
        source: 'broker_statement',
        note: '建仓黄金ETF',
      },
      {
        event_id: 's5-batch-buy-2',
        event_type: 'TRADE_BUY',
        occurred_on: ws.tradeDate,
        ts_code: '510880.SH',
        quantity: 1000,
        price_milli: 3000, // ¥3,000 gross
        fee_cents: 100,
        tax_cents: 0,
        source: 'broker_statement',
        note: '建仓红利ETF',
      },
    ],
    completeness: {
      as_of: ws.tradeDate,
      events_through: ws.tradeDate,
      unreported_trade_risk: false,
      note: '4 trades + Tiantianbao redeem recorded via private MCP',
    },
  };

  const payloadFile = join(ws.dir, 'batch.json');
  writeFileSync(payloadFile, JSON.stringify(batchPayload, null, 2));

  const readDbState = () => {
    const db = openPortfolioDb(ws.portfolioPath, { writable: false, marketPath: ws.marketPath });
    try {
      const eventCount = db.prepare('SELECT COUNT(*) AS n FROM account_event WHERE account_id = ?').get(ws.accountId).n;
      const completeness = readAccountCompleteness(db, ws.accountId);
      const replay = replayAccount(db, ws.accountId, { asOf: ws.tradeDate });
      return { eventCount, completeness, replay };
    } finally {
      db.close();
    }
  };

  const beforeState = readDbState();
  assert.equal(beforeState.eventCount, 0);
  assert.equal(beforeState.completeness, null);
  assert.equal(beforeState.replay.cash.balance_cents, 1_000_000);
  assert.equal(beforeState.replay.cash.wealth_cents, 500_000);

  // Step A: --dry-run via --input file
  const dryRunProc = spawnSync(process.execPath, [
    CLIENT_SCRIPT,
    '--input', payloadFile,
    '--dry-run',
    '--s5-date', ws.asOf,
  ], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ASHARE_PRIVATE_MCP_URL: server.url,
      ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    },
    encoding: 'utf8',
  });
  assert.equal(dryRunProc.status, 0, `dry-run failed:\nstdout=${dryRunProc.stdout}\nstderr=${dryRunProc.stderr}`);
  assert.equal(dryRunProc.stdout.includes(STATIC_TOKEN), false, 'token must never appear in stdout');
  assert.equal(dryRunProc.stderr.includes(STATIC_TOKEN), false, 'token must never appear in stderr');

  const dryJson = JSON.parse(dryRunProc.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.committed, false);
  assert.equal(dryJson.validation.ok, true);
  assert.match(dryJson.confirmation_digest, /^[0-9a-f]{64}$/);
  assert.equal(dryJson.counts.recorded, 5);
  assert.equal(dryJson.s5_refresh, undefined, 'dry-run must not trigger s5 refresh');

  // Cash delta: +300_000 (redeem) + (410_000 - 100) + (260_000 - 100) - (600_000 + 100) - (300_000 + 100) = +69_600 cents
  assert.equal(dryJson.diff.cash_before_cents, 1_000_000);
  assert.equal(dryJson.diff.cash_after_cents, 1_069_600);
  assert.equal(dryJson.diff.cash_delta_cents, 69_600);
  assert.equal(dryJson.diff.wealth_before_cents, 500_000);
  assert.equal(dryJson.diff.wealth_after_cents, 200_000);
  assert.equal(dryJson.diff.wealth_delta_cents, -300_000);
  const posDiffByCode = Object.fromEntries(dryJson.diff.positions_diff.map(p => [p.ts_code, p.quantity_delta]));
  assert.deepEqual(posDiffByCode, {
    '510300.SH': -1000,
    '510500.SH': -500,
    '510880.SH': 1000,
    '518880.SH': 1000,
  });

  // Verify portfolio.sqlite is 100% untouched after --dry-run!
  const afterDryState = readDbState();
  assert.equal(afterDryState.eventCount, 0, 'dry-run must not persist events');
  assert.equal(afterDryState.completeness, null, 'dry-run must not persist completeness');
  assert.equal(afterDryState.replay.cash.balance_cents, 1_000_000);
  assert.equal(afterDryState.replay.cash.wealth_cents, 500_000);

  // Step B: --commit via stdin (also verifies stdin mode + --recorded-by + S5 refresh + shadow supersede)
  const commitProc = spawnSync(process.execPath, [
    CLIENT_SCRIPT,
    '--commit',
    '--recorded-by', 'jcshi',
    '--s5-date', ws.asOf,
  ], {
    cwd: REPO_ROOT,
    input: JSON.stringify(batchPayload),
    env: {
      ...process.env,
      ASHARE_PRIVATE_MCP_URL: server.url,
      ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    },
    encoding: 'utf8',
  });
  assert.equal(commitProc.status, 0, `commit failed:\nstdout=${commitProc.stdout}\nstderr=${commitProc.stderr}`);
  assert.equal(commitProc.stdout.includes(STATIC_TOKEN), false, 'token must never appear in stdout');
  assert.equal(commitProc.stderr.includes(STATIC_TOKEN), false, 'token must never appear in stderr');

  const commitJson = JSON.parse(commitProc.stdout);
  assert.equal(commitJson.ok, true);
  assert.equal(commitJson.dry_run, false);
  assert.equal(commitJson.committed, true);
  assert.equal(commitJson.validation.ok, true);
  assert.equal(commitJson.confirmation_digest, dryJson.confirmation_digest, 'dry-run and commit digests must match');
  assert.equal(commitJson.counts.recorded, 5);
  assert.equal(commitJson.completeness_after.reported_events_through, ws.tradeDate);
  assert.equal(commitJson.completeness_after.unreported_trade_risk, false);
  assert.equal(commitJson.completeness_after.recorded_by, 'jcshi');

  // Verify S5 brief and shadow observation refresh (with allowSupersede: true!)
  assert.ok(commitJson.s5_refresh, 'expected s5_refresh metadata on commit');
  assert.equal(commitJson.s5_refresh.refreshed, true, JSON.stringify(commitJson.s5_refresh));
  assert.equal(commitJson.s5_refresh.date, ws.asOf);
  assert.equal(commitJson.s5_refresh.error, null);
  assert.equal(commitJson.s5_refresh.shadow_superseded, true, 'expected existing same-day shadow observation to be superseded');
  const s5BriefPath = join(ws.dir, 'daily-briefs', `s5-${ws.asOf}.json`);
  assert.equal(existsSync(s5BriefPath), true, `expected refreshed S5 brief at ${s5BriefPath}`);
  const s5Brief = JSON.parse(readFileSync(s5BriefPath, 'utf8'));
  assert.equal(s5Brief.report_id, commitJson.s5_refresh.report_id);

  // Verify research.sqlite kept original immutable observation AND appended superseded revision cleanly
  const rdb = new DatabaseSync(ws.researchPath, { readOnly: true });
  try {
    const obsRows = rdb.prepare(
      'SELECT observation_id, as_of, content_hash FROM s5_shadow_observations WHERE account_id = ? AND as_of = ?',
    ).all(ws.accountId, ws.asOf);
    assert.equal(obsRows.length, 1);
    const revRows = rdb.prepare(
      'SELECT revision_id, parent_observation_id, report_json FROM s5_shadow_observation_revisions WHERE account_id = ? AND as_of = ?',
    ).all(ws.accountId, ws.asOf);
    assert.equal(revRows.length, 1);
    assert.equal(revRows[0].parent_observation_id, obsRows[0].observation_id);
    assert.equal(JSON.parse(revRows[0].report_json).report_id, commitJson.s5_refresh.report_id);
  } finally {
    rdb.close();
  }

  // Verify portfolio.sqlite reflects all 5 events + completeness
  const afterCommitState = readDbState();
  assert.equal(afterCommitState.eventCount, 5);
  assert.equal(afterCommitState.completeness.reported_events_through, ws.tradeDate);
  assert.equal(afterCommitState.replay.cash.balance_cents, 1_069_600);
  assert.equal(afterCommitState.replay.cash.wealth_cents, 200_000);

  // Verify static token never leaked into server logs
  assert.equal(server.logs().includes(STATIC_TOKEN), false, 'token must never appear in server logs');
});

// -----------------------------------------------------------------------------
// 4. Atomic rollback on invariant violations & conflicting event_id
// -----------------------------------------------------------------------------

test('5. Oversell, cash_negative, wealth_negative, and conflicting event_id roll back ALL events + completeness atomically', async t => {
  const ws = seedS5Workspace(t, {
    cashCents: 100_000,   // ¥1,000
    wealthCents: 200_000, // ¥2,000
  });
  const server = await startServer(ws, {
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => server.stop());

  const snapshotDbState = () => {
    const db = openPortfolioDb(ws.portfolioPath, { writable: false, marketPath: ws.marketPath });
    try {
      const ids = db.prepare('SELECT event_id FROM account_event WHERE account_id = ? ORDER BY event_id').all(ws.accountId).map(r => r.event_id);
      const conflicts = db.prepare('SELECT event_id FROM account_event_conflict WHERE account_id = ?').all(ws.accountId).map(r => r.event_id);
      const comp = readAccountCompleteness(db, ws.accountId);
      return { ids, conflicts, comp };
    } finally {
      db.close();
    }
  };

  // Seed one committed event first so we can test conflicting event_id too
  const seedRes = await server.rpc('tools/call', {
    name: LEDGER_RECORD_EVENTS_TOOL_NAME,
    arguments: {
      account_id: ws.accountId,
      events: [{
        event_id: 'seed-deposit-1',
        event_type: 'CASH_DEPOSIT',
        occurred_on: ws.tradeDate,
        cash_delta_cents: 50_000,
        note: 'initial seed deposit',
      }],
      completeness: { as_of: ws.tradeDate, events_through: ws.tradeDate, note: 'initial baseline completeness' },
      dry_run: false,
      confirm: true,
      recorded_by: 'jcshi',
      refresh_s5: false,
    },
  }, STATIC_TOKEN);
  assert.equal(seedRes.status, 200, seedRes.text);
  assert.equal(JSON.parse(seedRes.body.result.content[0].text).committed, true);

  const baselineState = snapshotDbState();
  assert.deepEqual(baselineState.ids, ['seed-deposit-1']);
  assert.equal(baselineState.comp.note, 'initial baseline completeness');

  const failingCases = [
    {
      name: 'oversell',
      expectedError: 'ledger_invariant_violation',
      expectedViolationCode: 'oversell',
      events: [
        // Valid first event that MUST also be rolled back
        { event_id: 'rb-valid-1', event_type: 'CASH_DEPOSIT', occurred_on: ws.tradeDate, cash_delta_cents: 10_000 },
        // Selling 9999 shares of 510300.SH when only 2000 held -> oversell
        { event_id: 'rb-oversell', event_type: 'TRADE_SELL', occurred_on: ws.tradeDate, ts_code: '510300.SH', quantity: 9999, price_milli: 4000, fee_cents: 0, tax_cents: 0 },
      ],
    },
    {
      name: 'cash_negative',
      expectedError: 'ledger_invariant_violation',
      expectedViolationCode: 'cash_negative',
      events: [
        { event_id: 'rb-valid-2', event_type: 'CASH_DEPOSIT', occurred_on: ws.tradeDate, cash_delta_cents: 10_000 },
        // Buying ¥50,000 when only ¥1,600 cash available -> cash_negative
        { event_id: 'rb-cash-neg', event_type: 'TRADE_BUY', occurred_on: ws.tradeDate, ts_code: '518880.SH', quantity: 10000, price_milli: 5000, fee_cents: 0, tax_cents: 0 },
      ],
    },
    {
      name: 'wealth_negative',
      expectedError: 'ledger_invariant_violation',
      expectedViolationCode: 'wealth_negative',
      events: [
        { event_id: 'rb-valid-3', event_type: 'CASH_DEPOSIT', occurred_on: ws.tradeDate, cash_delta_cents: 10_000 },
        // Redeeming ¥5,000 wealth when only ¥2,000 wealth available -> wealth_negative
        { event_id: 'rb-wealth-neg', event_type: 'WEALTH_REDEEM', occurred_on: ws.tradeDate, cash_delta_cents: 500_000 },
      ],
    },
    {
      name: 'event_conflict',
      expectedError: 'event_conflict',
      expectedViolationCode: null,
      events: [
        { event_id: 'rb-valid-4', event_type: 'CASH_DEPOSIT', occurred_on: ws.tradeDate, cash_delta_cents: 10_000 },
        // Same event_id as seed-deposit-1 with DIFFERENT cash_delta_cents -> CONFLICT
        { event_id: 'seed-deposit-1', event_type: 'CASH_DEPOSIT', occurred_on: ws.tradeDate, cash_delta_cents: 99_999, note: 'tampered' },
      ],
    },
  ];

  for (const tc of failingCases) {
    const res = await server.rpc('tools/call', {
      name: LEDGER_RECORD_EVENTS_TOOL_NAME,
      arguments: {
        account_id: ws.accountId,
        events: tc.events,
        completeness: { as_of: ws.tradeDate, events_through: ws.tradeDate, note: `should-rollback-${tc.name}` },
        dry_run: false,
        confirm: true,
        recorded_by: 'jcshi',
        refresh_s5: false,
      },
    }, STATIC_TOKEN);
    assert.equal(res.status, 200, `${tc.name}: ${res.text}`);
    assert.equal(res.body.result.isError, true, `${tc.name}: expected isError=true`);
    const body = JSON.parse(res.body.result.content[0].text);
    assert.equal(body.ok, false, tc.name);
    assert.equal(body.committed, false, tc.name);
    assert.equal(body.error, tc.expectedError, tc.name);
    if (tc.expectedViolationCode) {
      assert.ok(
        body.validation.violations.some(v => v.code === tc.expectedViolationCode),
        `${tc.name}: expected violation ${tc.expectedViolationCode}, got ${JSON.stringify(body.validation.violations)}`,
      );
    }

    // Database MUST match baselineState bit-for-bit (0 partial events, 0 completeness drift)!
    const after = snapshotDbState();
    assert.deepEqual(after.ids, baselineState.ids, `${tc.name}: partial events must be rolled back`);
    assert.deepEqual(after.conflicts, baselineState.conflicts, `${tc.name}: conflict table must also be rolled back`);
    assert.equal(after.comp.note, baselineState.comp.note, `${tc.name}: completeness must be rolled back`);
  }
});

// -----------------------------------------------------------------------------
// 5. Client SSE (text/event-stream) response parsing test
// -----------------------------------------------------------------------------

test('6. scripts/record-private-events.mjs parses text/event-stream responses cleanly without leaking token', async t => {
  const port = await reservePort();
  const mockToken = 'mock-sse-secret-token-7a8b9c0d1e2f';
  const mockServer = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${mockToken}`);
    assert.match(req.headers.accept ?? '', /text\/event-stream/);
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Mcp-Session-Id': 'sse-session-42',
        });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })}\n\n`);
        return;
      }
      if (msg.method === 'notifications/initialized') {
        assert.equal(req.headers['mcp-session-id'], 'sse-session-42');
        res.writeHead(204);
        res.end();
        return;
      }
      if (msg.method === 'tools/call') {
        assert.equal(req.headers['mcp-session-id'], 'sse-session-42');
        assert.equal(msg.params.name, LEDGER_RECORD_EVENTS_TOOL_NAME);
        assert.equal(msg.params.arguments.dry_run, true);
        assert.equal(msg.params.arguments.confirm, false);
        assert.equal(msg.params.arguments.refresh_s5, false);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const payload = { ok: true, committed: false, dry_run: true, account_id: 'real-main' };
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false },
        })}\n\n`);
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise(resolveListen => mockServer.listen(port, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => {
    mockServer.closeAllConnections?.();
    mockServer.close(resolveClose);
  }));

  const proc = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(process.execPath, [CLIENT_SCRIPT, '--dry-run', '--no-refresh-s5'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ASHARE_PRIVATE_MCP_URL: `http://127.0.0.1:${port}/private/mcp`,
        ASHARE_PRIVATE_PORTFOLIO_TOKEN: mockToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectProc);
    child.on('close', status => resolveProc({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ account_id: 'real-main', completeness: { as_of: '20261214' } }));
  });
  assert.equal(proc.status, 0, proc.stdout + proc.stderr);
  assert.equal(proc.stdout.includes(mockToken), false);
  assert.equal(proc.stderr.includes(mockToken), false);
  assert.deepEqual(JSON.parse(proc.stdout), { ok: true, committed: false, dry_run: true, account_id: 'real-main' });
});

// -----------------------------------------------------------------------------
// 6. Controlled S5 transition glide management (ashare_portfolio_s5_glide_manage)
// -----------------------------------------------------------------------------

function addCalendarDaysYmd(ymd, deltaDays) {
  const dt = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + deltaDays));
  return dt.toISOString().slice(0, 10).replace(/-/g, '');
}

function seedActiveGlide(ws, { tranches = 3, dates } = {}) {
  const effectiveDates = dates ?? [
    ws.asOf,
    addCalendarDaysYmd(ws.asOf, 14),
    addCalendarDaysYmd(ws.asOf, 28),
  ];
  const rdb = openResearchDb(ws.researchPath, ws.marketPath);
  try {
    return startS5Transition(rdb, {
      accountId: ws.accountId,
      tranches,
      dates: effectiveDates,
      note: 'seed 3-tranche glide for MCP test',
    });
  } finally {
    rdb.close();
  }
}

test('7. Glide manage tool: public rejection, default hiding & 403, OAuth scope isolation', async t => {
  const saved = {
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL,
    ASHARE_PORTFOLIO_ENABLED: process.env.ASHARE_PORTFOLIO_ENABLED,
  };
  t.after(() => {
    closeAshareDb();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Static registration invariants
  assert.equal(S5_GLIDE_MANAGE_TOOL_NAME, 'ashare_portfolio_s5_glide_manage');
  assert.ok(PORTFOLIO_TOOL_NAMES.has(S5_GLIDE_MANAGE_TOOL_NAME));
  assert.ok(LEDGER_WRITE_TOOL_NAMES.has(S5_GLIDE_MANAGE_TOOL_NAME));
  assert.equal(WRITE_SCOPE_TOOL_NAMES.has(S5_GLIDE_MANAGE_TOOL_NAME), false, 'must NEVER be in research:append set');

  // Default (unset and '0'): hidden from private list & rejected by runner
  delete process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL;
  assert.equal(getPrivateToolList().some(tool => tool.name === S5_GLIDE_MANAGE_TOOL_NAME), false);

  process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL = '0';
  assert.equal(getPrivateToolList().some(tool => tool.name === S5_GLIDE_MANAGE_TOOL_NAME), false);
  const disabledRes = await runS5GlideManageTool({ account_id: 'real-main', action: 'status' });
  assert.equal(disabledRes.isError, true);
  assert.equal(JSON.parse(disabledRes.content[0].text).error, 'ledger_write_tool_disabled');

  // Even when enabled, public /mcp + stdio NEVER advertise or execute it
  process.env.ASHARE_ENABLE_LEDGER_WRITE_TOOL = '1';
  process.env.ASHARE_PORTFOLIO_ENABLED = '1';
  assert.equal(getAvailableToolList().some(tool => tool.name === S5_GLIDE_MANAGE_TOOL_NAME), false);
  await assert.rejects(
    () => dispatchTool(S5_GLIDE_MANAGE_TOOL_NAME, { account_id: 'real-main', action: 'status' }),
    /private_endpoint_required/,
  );

  const privTool = getPrivateToolList().find(tool => tool.name === S5_GLIDE_MANAGE_TOOL_NAME);
  assert.ok(privTool, 'expected tool in getPrivateToolList when ASHARE_ENABLE_LEDGER_WRITE_TOOL=1');
  assert.deepEqual(privTool.securitySchemes, [{ type: 'oauth2', scopes: ['portfolio:admin'] }]);

  // HTTP server: disabled by default -> hidden in tools/list & HTTP 403 on tools/call
  const ws = seedS5Workspace(t);
  seedActiveGlide(ws);
  const disabledServer = await startServer(ws, {
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '0',
  });
  t.after(() => disabledServer.stop());

  const hiddenList = await disabledServer.rpc('tools/list', {}, STATIC_TOKEN);
  assert.equal(hiddenList.status, 200, hiddenList.text);
  assert.equal(hiddenList.body.result.tools.some(tool => tool.name === S5_GLIDE_MANAGE_TOOL_NAME), false);

  const disabledHttp = await disabledServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'status', s5_date: ws.asOf },
  }, STATIC_TOKEN);
  assert.equal(disabledHttp.status, 403, disabledHttp.text);
  assert.match(disabledHttp.body.error.message, /ledger_write_tool_disabled/);

  const pubRejected = await disabledServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'status' },
  }, undefined, '/mcp');
  assert.equal(pubRejected.status, 400, pubRejected.text);
  assert.match(pubRejected.body.error.message, /private_endpoint_required/);

  // OAuth scope isolation: portfolio:read and research:append MUST get HTTP 403; portfolio:admin & static token get HTTP 200
  const oauthServer = await startServer(ws, {
    ASHARE_OAUTH_ENABLED: '1',
    ASHARE_OAUTH_REQUIRE_WRITE_SCOPE: '0',
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_PRIVATE_ALLOW_STATIC_TOKEN: '1',
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => oauthServer.stop());

  const readOnlyToken = oauthServer.mintOAuthToken('portfolio:read');
  const researchAppendToken = oauthServer.mintOAuthToken('portfolio:read research:append');
  const adminToken = oauthServer.mintOAuthToken('portfolio:admin');

  for (const [label, tok] of [['portfolio:read', readOnlyToken], ['portfolio:read research:append', researchAppendToken]]) {
    const denied = await oauthServer.rpc('tools/call', {
      name: S5_GLIDE_MANAGE_TOOL_NAME,
      arguments: { account_id: ws.accountId, action: 'status', s5_date: ws.asOf },
    }, tok);
    assert.equal(denied.status, 403, `${label} must be denied: ${denied.text}`);
    const wwwAuth = denied.headers.get('www-authenticate') ?? '';
    assert.match(wwwAuth, /error="insufficient_scope"/);
    assert.match(wwwAuth, /scope="portfolio:admin"/);
    assert.equal(denied.body.result.isError, true);
  }

  for (const [label, tok] of [['portfolio:admin', adminToken], ['static token', STATIC_TOKEN]]) {
    const okRes = await oauthServer.rpc('tools/call', {
      name: S5_GLIDE_MANAGE_TOOL_NAME,
      arguments: { account_id: ws.accountId, action: 'status', s5_date: ws.asOf },
    }, tok);
    assert.equal(okRes.status, 200, `${label}: ${okRes.text}`);
    const body = JSON.parse(okRes.body.result.content[0].text);
    assert.equal(body.ok, true, label);
    assert.equal(body.action, 'status', label);
    assert.equal(body.state.status, 'ACTIVE', label);
    assert.equal(body.state.tranche_index, 1, label);
  }

  // Strict additionalProperties & guard validation
  const badKey = await oauthServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'status', rogue_field: true },
  }, adminToken);
  assert.equal(badKey.status, 200);
  assert.equal(badKey.body.result.isError, true);
  assert.equal(JSON.parse(badKey.body.result.content[0].text).error, 'invalid_arguments');

  const noNote = await oauthServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'advance', dry_run: true, s5_date: ws.asOf },
  }, adminToken);
  assert.equal(noNote.body.result.isError, true);
  assert.equal(JSON.parse(noNote.body.result.content[0].text).error, 'glide_note_required');

  const noConfirm = await oauthServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'advance', dry_run: false, confirm: false, recorded_by: 'jcshi', note: 'try', s5_date: ws.asOf },
  }, adminToken);
  assert.equal(noConfirm.body.result.isError, true);
  assert.equal(JSON.parse(noConfirm.body.result.content[0].text).error, 'glide_confirmation_required');

  const noRecBy = await oauthServer.rpc('tools/call', {
    name: S5_GLIDE_MANAGE_TOOL_NAME,
    arguments: { account_id: ws.accountId, action: 'advance', dry_run: false, confirm: true, note: 'try', s5_date: ws.asOf },
  }, adminToken);
  assert.equal(noRecBy.body.result.isError, true);
  assert.equal(JSON.parse(noRecBy.body.result.content[0].text).error, 'glide_recorded_by_required');
});

test('8. Glide lifecycle via scripts/manage-private-glide.mjs: status, dry-run, commit 1->2 + S5 refresh, idempotency guard, 2->3->COMPLETED', async t => {
  const ws = seedS5Workspace(t);
  const d1 = ws.asOf;
  const d2 = addCalendarDaysYmd(ws.asOf, 14);
  const d3 = addCalendarDaysYmd(ws.asOf, 28);
  const started = seedActiveGlide(ws, { tranches: 3, dates: [d1, d2, d3] });
  assert.equal(started.state.tranche_index, 1);

  const server = await startServer(ws, {
    ASHARE_OAUTH_ENABLED: '1',
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_PRIVATE_ALLOW_STATIC_TOKEN: '1',
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => server.stop());

  const runGlideCli = args => {
    const proc = spawnSync(process.execPath, [GLIDE_CLIENT_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ASHARE_PRIVATE_MCP_URL: server.url,
        ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
      },
      encoding: 'utf8',
    });
    assert.equal(proc.stdout.includes(STATIC_TOKEN), false, 'token must never appear in stdout');
    assert.equal(proc.stderr.includes(STATIC_TOKEN), false, 'token must never appear in stderr');
    let json = null;
    try { json = JSON.parse(proc.stdout); } catch {}
    return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
  };

  const countGlideEvents = () => {
    const rdb = new DatabaseSync(ws.researchPath, { readOnly: true });
    try {
      const count = rdb.prepare('SELECT COUNT(*) AS n FROM s5_transition_events WHERE account_id = ?').get(ws.accountId).n;
      const state = evaluateActiveS5Transition(rdb, ws.accountId, ws.asOf);
      return { count, state };
    } finally {
      rdb.close();
    }
  };

  // (2) status action returns active glide state
  const statusRes = runGlideCli(['--account', ws.accountId, '--status', '--s5-date', ws.asOf]);
  assert.equal(statusRes.status, 0, statusRes.stdout + statusRes.stderr);
  assert.equal(statusRes.json.ok, true);
  assert.equal(statusRes.json.action, 'status');
  assert.equal(statusRes.json.committed, false);
  assert.equal(statusRes.json.state.status, 'ACTIVE');
  assert.equal(statusRes.json.state.tranche_index, 1);
  assert.equal(statusRes.json.state.total_tranches, 3);
  assert.equal(statusRes.json.state.scheduled_date, d1);
  assert.equal(statusRes.json.state.is_tranche_due, true);

  // (3) advance --from-tranche 1 --dry-run previews 1 -> 2 without mutating research.sqlite
  const dryRes = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '1',
    '--note', 'tranche 1 fills completed',
    '--dry-run',
    '--s5-date', ws.asOf,
  ]);
  assert.equal(dryRes.status, 0, dryRes.stdout + dryRes.stderr);
  assert.equal(dryRes.json.ok, true);
  assert.equal(dryRes.json.committed, false);
  assert.equal(dryRes.json.dry_run, true);
  assert.equal(dryRes.json.before.tranche_index, 1);
  assert.equal(dryRes.json.preview_after.status, 'ACTIVE');
  assert.equal(dryRes.json.preview_after.tranche_index, 2);
  assert.equal(dryRes.json.preview_after.scheduled_date, d2);
  assert.equal(dryRes.json.preview_after.is_tranche_due, false);
  assert.match(dryRes.json.confirmation_digest, /^[0-9a-f]{64}$/);
  assert.equal(dryRes.json.s5_refresh, undefined);

  const afterDry = countGlideEvents();
  assert.equal(afterDry.count, 1, 'dry-run must NOT mutate research.sqlite');
  assert.equal(afterDry.state.tranche_index, 1);

  // (4) advance --from-tranche 1 --commit advances 1 -> 2 and refreshes s5-<date>.json to WAITING / HOLD_OFF_CADENCE with skipped_legs=[]
  const commit1 = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '1',
    '--note', 'tranche 1 fills completed',
    '--recorded-by', 'jcshi',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(commit1.status, 0, commit1.stdout + commit1.stderr);
  assert.equal(commit1.json.ok, true);
  assert.equal(commit1.json.committed, true);
  assert.equal(commit1.json.dry_run, false);
  assert.equal(commit1.json.confirmation_digest, dryRes.json.confirmation_digest);
  assert.equal(commit1.json.before.tranche_index, 1);
  assert.equal(commit1.json.after.status, 'ACTIVE');
  assert.equal(commit1.json.after.tranche_index, 2);
  assert.equal(commit1.json.after.scheduled_date, d2);
  assert.equal(commit1.json.after.is_tranche_due, false);
  assert.match(commit1.json.after.note, /^\[jcshi\] tranche 1 fills completed$/);

  assert.ok(commit1.json.s5_refresh, 'expected s5_refresh on commit');
  assert.equal(commit1.json.s5_refresh.refreshed, true, JSON.stringify(commit1.json.s5_refresh));
  assert.equal(commit1.json.s5_refresh.date, ws.asOf);
  assert.equal(commit1.json.s5_refresh.error, null);
  assert.equal(commit1.json.s5_refresh.shadow_superseded, true);

  const briefPath = join(ws.dir, 'daily-briefs', `s5-${ws.asOf}.json`);
  assert.equal(existsSync(briefPath), true, `expected refreshed S5 brief at ${briefPath}`);
  const brief = JSON.parse(readFileSync(briefPath, 'utf8'));
  assert.equal(brief.report_id, commit1.json.s5_refresh.report_id);
  assert.equal(brief.transition_glide.status, 'ACTIVE');
  assert.equal(brief.transition_glide.tranche_index, 2);
  assert.equal(brief.transition_glide.tranche_status, 'WAITING');
  assert.equal(brief.cadence.rebalance_decision, 'HOLD_OFF_CADENCE');
  assert.deepEqual(brief.legs, []);
  assert.deepEqual(brief.skipped_legs, []);

  // (5) Duplicate advance --from-tranche 1 --commit returns glide_tranche_mismatch (expected 1, actual 2) without skipping to tranche 3!
  const dupRes = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '1',
    '--note', 'accidental retry of tranche 1',
    '--recorded-by', 'jcshi',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(dupRes.status, 1, 'duplicate advance must exit non-zero');
  assert.equal(dupRes.json.ok, false);
  assert.equal(dupRes.json.committed, false);
  assert.equal(dupRes.json.error, 'glide_tranche_mismatch');
  assert.equal(dupRes.json.expected_from_tranche, 1);
  assert.equal(dupRes.json.actual, 2);
  const afterDup = countGlideEvents();
  assert.equal(afterDup.count, 2, 'mismatch must NOT append any row');
  assert.equal(afterDup.state.tranche_index, 2, 'must stay at tranche 2, NOT skip to tranche 3');

  // (6) Advancing 2 -> 3 and 3 -> 4 reaches COMPLETED
  const commit2 = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '2',
    '--note', 'tranche 2 done',
    '--recorded-by', 'jcshi',
    '--no-refresh-s5',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(commit2.status, 0, commit2.stdout + commit2.stderr);
  assert.equal(commit2.json.ok, true);
  assert.equal(commit2.json.committed, true);
  assert.equal(commit2.json.before.tranche_index, 2);
  assert.equal(commit2.json.after.status, 'ACTIVE');
  assert.equal(commit2.json.after.tranche_index, 3);
  assert.equal(commit2.json.s5_refresh, undefined);

  const dry3 = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '3',
    '--note', 'final tranche done',
    '--dry-run',
    '--s5-date', ws.asOf,
  ]);
  assert.equal(dry3.status, 0, dry3.stdout + dry3.stderr);
  assert.equal(dry3.json.preview_after.status, 'COMPLETED');

  const commit3 = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--from-tranche', '3',
    '--note', 'final tranche done',
    '--recorded-by', 'jcshi',
    '--no-refresh-s5',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(commit3.status, 0, commit3.stdout + commit3.stderr);
  assert.equal(commit3.json.ok, true);
  assert.equal(commit3.json.committed, true);
  assert.equal(commit3.json.after.status, 'COMPLETED');
  assert.equal(commit3.json.after.tranche_index, 3);

  // Subsequent advance after COMPLETED returns glide_not_active
  const afterDone = runGlideCli([
    '--account', ws.accountId,
    '--action', 'advance',
    '--note', 'should fail',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(afterDone.status, 1);
  assert.equal(afterDone.json.error, 'glide_not_active');
  assert.equal(afterDone.json.state.status, 'COMPLETED');

  // Verify zero secrets in server logs
  assert.equal(server.logs().includes(STATIC_TOKEN), false, 'server logs must never leak auth secrets');
});

test('9. Glide accelerate, cancel, and SSE parsing via scripts/manage-private-glide.mjs', async t => {
  const ws = seedS5Workspace(t);
  seedActiveGlide(ws);
  const server = await startServer(ws, {
    ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
    ASHARE_ENABLE_LEDGER_WRITE_TOOL: '1',
  });
  t.after(() => server.stop());

  const runGlide = args => {
    const proc = spawnSync(process.execPath, [GLIDE_CLIENT_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ASHARE_PRIVATE_MCP_URL: server.url,
        ASHARE_PRIVATE_PORTFOLIO_TOKEN: STATIC_TOKEN,
      },
      encoding: 'utf8',
    });
    assert.equal(proc.stdout.includes(STATIC_TOKEN), false);
    assert.equal(proc.stderr.includes(STATIC_TOKEN), false);
    return { status: proc.status, json: JSON.parse(proc.stdout), stderr: proc.stderr };
  };

  // Accelerate dry-run + commit: jumps tranche 1 -> tranche 3 (ACTIVE)
  const accDry = runGlide([
    '--account', ws.accountId,
    '--action', 'accelerate',
    '--from-tranche', '1',
    '--note', 'jump to final tranche',
    '--dry-run',
    '--s5-date', ws.asOf,
  ]);
  assert.equal(accDry.status, 0);
  assert.equal(accDry.json.preview_after.status, 'ACTIVE');
  assert.equal(accDry.json.preview_after.tranche_index, 3);
  assert.equal(accDry.json.preview_after.scheduled_date, ws.asOf);
  assert.equal(accDry.json.preview_after.is_tranche_due, true);

  const accCommit = runGlide([
    '--account', ws.accountId,
    '--action', 'accelerate',
    '--from-tranche', '1',
    '--note', 'jump to final tranche',
    '--recorded-by', 'jcshi',
    '--no-refresh-s5',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(accCommit.status, 0);
  assert.equal(accCommit.json.committed, true);
  assert.equal(accCommit.json.after.status, 'ACTIVE');
  assert.equal(accCommit.json.after.tranche_index, 3);

  // Cancel dry-run + commit: transitions to ABORTED
  const cancelDry = runGlide([
    '--account', ws.accountId,
    '--action', 'cancel',
    '--from-tranche', '3',
    '--note', 'abort glide plan',
    '--dry-run',
    '--s5-date', ws.asOf,
  ]);
  assert.equal(cancelDry.status, 0);
  assert.equal(cancelDry.json.preview_after.status, 'ABORTED');

  const cancelCommit = runGlide([
    '--account', ws.accountId,
    '--action', 'cancel',
    '--from-tranche', '3',
    '--note', 'abort glide plan',
    '--recorded-by', 'jcshi',
    '--no-refresh-s5',
    '--s5-date', ws.asOf,
    '--commit',
  ]);
  assert.equal(cancelCommit.status, 0);
  assert.equal(cancelCommit.json.committed, true);
  assert.equal(cancelCommit.json.after.status, 'ABORTED');
  assert.equal(cancelCommit.json.after.last_action, 'ABORT');

  // Verify SSE (text/event-stream) response parsing in scripts/manage-private-glide.mjs
  const port = await reservePort();
  const mockToken = 'mock-glide-sse-token-9f8e7d6c5b4a';
  const mockServer = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${mockToken}`);
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Mcp-Session-Id': 'glide-sse-99',
        });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })}\n\n`);
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (msg.method === 'tools/call') {
        assert.equal(msg.params.name, S5_GLIDE_MANAGE_TOOL_NAME);
        assert.equal(msg.params.arguments.action, 'status');
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const payload = { ok: true, action: 'status', account_id: 'real-main', committed: false, dry_run: true, state: null };
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false },
        })}\n\n`);
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise(resolveListen => mockServer.listen(port, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => {
    mockServer.closeAllConnections?.();
    mockServer.close(resolveClose);
  }));

  const sseProc = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(process.execPath, [GLIDE_CLIENT_SCRIPT, '--status'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ASHARE_PRIVATE_MCP_URL: `http://127.0.0.1:${port}/private/mcp`,
        ASHARE_PRIVATE_PORTFOLIO_TOKEN: mockToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectProc);
    child.on('close', status => resolveProc({ status, stdout, stderr }));
  });
  assert.equal(sseProc.status, 0, sseProc.stdout + sseProc.stderr);
  assert.equal(sseProc.stdout.includes(mockToken), false);
  assert.equal(sseProc.stderr.includes(mockToken), false);
  assert.deepEqual(JSON.parse(sseProc.stdout), { ok: true, action: 'status', account_id: 'real-main', committed: false, dry_run: true, state: null });
});
