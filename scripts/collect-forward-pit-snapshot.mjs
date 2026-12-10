#!/usr/bin/env node
/**
 * Hermetic Forward Daily PIT Snapshot Collector.
 * Captures live ETF & benchmark index quotes into immutable revision directories:
 *   <OUTPUT_ROOT>/<YYYYMMDD>/<revision_id>/{quotes_snapshot.json,quotes_snapshot.csv,vintage_manifest.json}
 * and appends one immutable JSON line per revision to:
 *   <OUTPUT_ROOT>/vintages_index.jsonl
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const WHITELIST_PATH = path.join(
  REPO_ROOT,
  'submodules/TactiCore/tacticore/resources/fee_profiles/super_etf_whitelist_20261115.json',
);
const V34_CONSTANTS_PATH = path.join(
  REPO_ROOT,
  'submodules/TactiCore/tacticore/v34/constants.py',
);
const DEFAULT_OUTPUT_ROOT = path.join(REPO_ROOT, 'data', 'pit-vintages');
const MIN_CAPTURED_INSTRUMENTS = 50;

// SHA-256 of redacted placeholder code (checked without embedding the literal symbol).
const FORBIDDEN_SYMBOL_SHA256 = new Set([
  'a2db06d09e88fab5ab800ce9f9ce88c717f41802ad7ae967cbd100bb17b394d7',
]);

const V341_CORE_GOLD_BOND_CASH_ETFS = [
  '518880.SH', '518850.SH', '518660.SH', '511880.SH', '511010.SH',
  '159649.SZ', '511260.SH', '511360.SH', '510300.SH', '510500.SH',
  '159915.SZ', '512880.SH', '510880.SH', '512890.SH', '561380.SH',
  '510580.SH',
];

const OBSERVATION_ETFS = ['560390.SH', '159326.SZ'];

const S5_COMMODITY_ETFS = ['159980.SZ', '159985.SZ'];

const BENCHMARK_INDICES = [
  '000300.SH', '000905.SH', '000852.SH', '000001.SH', '399006.SZ',
];

const TDX_HOSTS = [
  { host: '180.153.18.170', port: 7709 },
  { host: '115.238.56.198', port: 7709 },
  { host: '60.12.136.250', port: 7709 },
];
const HELLO1 = Buffer.from('0c0218930001030003000d0001', 'hex');
const HELLO2 = Buffer.from('0c0218940001030003000d0002', 'hex');

const gbkDecoder = new TextDecoder('gbk');

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function isForbiddenSymbol(tsCode) {
  return FORBIDDEN_SYMBOL_SHA256.has(sha256Text(tsCode.trim().toUpperCase()));
}

function shanghaiTodayYmd(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

function buildUniverse() {
  if (!fs.existsSync(WHITELIST_PATH)) {
    throw new Error(`Missing super ETF whitelist: ${WHITELIST_PATH}`);
  }
  const whitelistJson = JSON.parse(fs.readFileSync(WHITELIST_PATH, 'utf8'));
  const byCode = new Map();

  const upsert = (tsCode, patch) => {
    const clean = String(tsCode ?? '').trim().toUpperCase();
    if (!/^\d{6}\.(SH|SZ)$/.test(clean)) return;
    if (isForbiddenSymbol(clean)) return;
    const prev = byCode.get(clean) ?? {
      ts_code: clean,
      instrument_type: 'ETF',
      name: null,
      whitelist_category: null,
      groups: [],
    };
    const nextGroups = Array.from(new Set([...prev.groups, ...(patch.groups ?? [])]));
    byCode.set(clean, {
      ts_code: clean,
      instrument_type: patch.instrument_type ?? prev.instrument_type,
      name: patch.name ?? prev.name,
      whitelist_category: patch.whitelist_category ?? prev.whitelist_category,
      groups: nextGroups,
    });
  };

  for (const entry of whitelistJson.entries ?? []) {
    upsert(entry.ts_code, {
      instrument_type: 'ETF',
      name: entry.name ?? null,
      whitelist_category: entry.category ?? null,
      groups: ['super_etf_whitelist'],
    });
  }

  if (fs.existsSync(V34_CONSTANTS_PATH)) {
    const pyText = fs.readFileSync(V34_CONSTANTS_PATH, 'utf8');
    for (const m of pyText.matchAll(/["'](\d{6}\.(?:SH|SZ))["']/g)) {
      upsert(m[1], { instrument_type: 'ETF', groups: ['tacticore_v34_constants'] });
    }
  }

  for (const code of V341_CORE_GOLD_BOND_CASH_ETFS) {
    upsert(code, { instrument_type: 'ETF', groups: ['v34_core_gold_bond_cash'] });
  }

  for (const code of OBSERVATION_ETFS) {
    upsert(code, { instrument_type: 'ETF', groups: ['observation_etfs'] });
  }

  for (const code of S5_COMMODITY_ETFS) {
    upsert(code, { instrument_type: 'ETF', groups: ['s5_commodity_etfs'] });
  }

  for (const code of BENCHMARK_INDICES) {
    upsert(code, {
      instrument_type: 'INDEX',
      whitelist_category: 'benchmark_index',
      groups: ['benchmark_index'],
    });
  }

  const etfs = [...byCode.values()]
    .filter((i) => i.instrument_type === 'ETF')
    .sort((a, b) => a.ts_code.localeCompare(b.ts_code));
  const indices = [...byCode.values()]
    .filter((i) => i.instrument_type === 'INDEX')
    .sort((a, b) => a.ts_code.localeCompare(b.ts_code));

  return [...etfs, ...indices];
}

function toTencentSymbol(tsCode) {
  const [code, suffix] = tsCode.split('.');
  return `${suffix.toLowerCase()}${code}`;
}

function parseTencentLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return null;
  const key = trimmed.slice(0, eqIdx).trim();
  const body = trimmed.slice(eqIdx + 1).replace(/^"|"$/g, '').replace(/";$/, '');
  if (!body || body.startsWith('pv_none_match')) return null;
  const p = body.split('~');
  if (p.length < 40) return null;
  const m = key.match(/^v_(sh|sz|bj)(\d{6})$/i);
  const code = (p[2] || m?.[2] || '').trim();
  const suffix = m ? m[1].toUpperCase() : 'SZ';
  const tsCode = `${code}.${suffix}`;
  if (isForbiddenSymbol(tsCode)) return null;
  const dateDigits = (p[30] ?? '').replace(/\D/g, '');
  const tradeDate = dateDigits.slice(0, 8);
  const quoteTime = dateDigits.length >= 14
    ? `${dateDigits.slice(8, 10)}:${dateDigits.slice(10, 12)}:${dateDigits.slice(12, 14)}`
    : null;
  const numOrNull = (v) => {
    if (v === '' || v == null || v === '-') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  let amountThousand = null;
  const amtTuple = (p[35] ?? '').split('/');
  if (amtTuple.length >= 3 && numOrNull(amtTuple[2]) !== null) {
    amountThousand = Number((Number(amtTuple[2]) / 1000).toFixed(4));
  } else if (numOrNull(p[37]) !== null) {
    amountThousand = Number((Number(p[37]) * 10).toFixed(4));
  }
  return {
    ts_code: tsCode,
    name: (p[1] ?? '').trim(),
    quote_trade_date: tradeDate,
    quote_time: quoteTime,
    open: numOrNull(p[5]),
    high: numOrNull(p[33]),
    low: numOrNull(p[34]),
    close: numOrNull(p[3]),
    pre_close: numOrNull(p[4]),
    pct_chg: numOrNull(p[32]),
    vol_lots: numOrNull(p[6]),
    amount_thousand_rmb: amountThousand,
    turnover_rate: numOrNull(p[38]),
    source: 'tencent_qt_gtimg',
  };
}

async function fetchTencentQuotes(tsCodes) {
  const out = new Map();
  const symbols = tsCodes.map(toTencentSymbol);
  for (let i = 0; i < symbols.length; i += 60) {
    const chunk = symbols.slice(i, i + 60);
    const res = await fetch(`https://qt.gtimg.cn/q=${chunk.join(',')}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Tencent HTTP ${res.status}`);
    const text = gbkDecoder.decode(await res.arrayBuffer());
    for (const line of text.split(/\r?\n/)) {
      const row = parseTencentLine(line);
      if (row) out.set(row.ts_code, row);
    }
  }
  return out;
}

function decodeTdxVarint(buf, startPos) {
  let pos = startPos;
  let byte = buf[pos];
  const sign = (byte & 0x40) !== 0;
  let intdata = byte & 0x3f;
  let shift = 6;
  while ((byte & 0x80) !== 0) {
    pos += 1;
    byte = buf[pos];
    intdata += (byte & 0x7f) * (2 ** shift);
    shift += 7;
  }
  return [sign ? -intdata : intdata, pos + 1];
}

function decodeTdxVolume(ivol) {
  const u = ivol >>> 0;
  if (u === 0) return 0;
  const lp = (u >>> 24) & 0xff;
  const h = (u >>> 16) & 0xff;
  const l = (u >>> 8) & 0xff;
  const ll = u & 0xff;
  const x6 = 2 ** (lp * 2 - 0x7f);
  const x4 = h > 0x80
    ? (2 ** (lp * 2 - 0x86)) * 128 + (h & 0x7f) * (2 ** (lp * 2 - 0x85))
    : (2 ** (lp * 2 - 0x86)) * h;
  let x3 = (2 ** (lp * 2 - 0x8e)) * l;
  let x1 = (2 ** (lp * 2 - 0x96)) * ll;
  if (h & 0x80) {
    x3 *= 2;
    x1 *= 2;
  }
  return x6 + x4 + x3 + x1;
}

function parseQuotesPayload(buf, decimalResolver) {
  if (buf.length < 4) return [];
  let pos = 2;
  const count = buf.readUInt16LE(pos);
  pos += 2;
  const out = [];
  for (let i = 0; i < count && pos + 9 <= buf.length; i++) {
    const market = buf.readUInt8(pos);
    const code = buf.subarray(pos + 1, pos + 7).toString('ascii');
    pos += 9;
    let priceRaw;
    let lastCloseDiff;
    let openDiff;
    let highDiff;
    let lowDiff;
    let vol;
    [priceRaw, pos] = decodeTdxVarint(buf, pos);
    [lastCloseDiff, pos] = decodeTdxVarint(buf, pos);
    [openDiff, pos] = decodeTdxVarint(buf, pos);
    [highDiff, pos] = decodeTdxVarint(buf, pos);
    [lowDiff, pos] = decodeTdxVarint(buf, pos);
    [, pos] = decodeTdxVarint(buf, pos);
    [, pos] = decodeTdxVarint(buf, pos);
    [vol, pos] = decodeTdxVarint(buf, pos);
    [, pos] = decodeTdxVarint(buf, pos);
    const amountRaw = buf.readUInt32LE(pos);
    pos += 4;
    for (let k = 0; k < 4; k++) [, pos] = decodeTdxVarint(buf, pos);
    for (let b = 0; b < 20; b++) [, pos] = decodeTdxVarint(buf, pos);
    pos += 2;
    for (let k = 0; k < 4; k++) [, pos] = decodeTdxVarint(buf, pos);
    pos += 4;
    const tsCode = `${code}.${market === 1 ? 'SH' : 'SZ'}`;
    if (isForbiddenSymbol(tsCode)) continue;
    const scale = 10 ** decimalResolver(market, code);
    out.push({
      ts_code: tsCode,
      close: Number((priceRaw / scale).toFixed(4)),
      pre_close: Number(((priceRaw + lastCloseDiff) / scale).toFixed(4)),
      open: Number(((priceRaw + openDiff) / scale).toFixed(4)),
      high: Number(((priceRaw + highDiff) / scale).toFixed(4)),
      low: Number(((priceRaw + lowDiff) / scale).toFixed(4)),
      vol,
      amount_thousand_rmb: Number((decodeTdxVolume(amountRaw) / 1000).toFixed(4)),
    });
  }
  return out;
}

async function fetchTdxQuotesFromHost(hostCfg, items, decimalResolver) {
  const sock = net.createConnection({ host: hostCfg.host, port: hostCfg.port });
  let buf = Buffer.alloc(0);
  let closedErr = null;
  const waiters = [];

  const failWaiters = (err) => {
    closedErr = closedErr ?? err;
    while (waiters.length) {
      const w = waiters.shift();
      w.rej(closedErr);
    }
  };

  sock.on('error', (err) => failWaiters(err));
  sock.on('close', () => failWaiters(new Error('TDX socket closed')));
  sock.setTimeout(5000, () => {
    failWaiters(new Error(`TDX socket timeout (${hostCfg.host}:${hostCfg.port})`));
    sock.destroy();
  });

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (waiters.length && buf.length >= waiters[0].n) {
      const w = waiters.shift();
      const slice = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.res(slice);
    }
  });

  const readExact = (n) => {
    if (buf.length >= n) {
      const slice = buf.subarray(0, n);
      buf = buf.subarray(n);
      return Promise.resolve(slice);
    }
    if (closedErr) return Promise.reject(closedErr);
    return new Promise((res, rej) => waiters.push({ n, res, rej }));
  };

  const req = async (pkt) => {
    sock.write(pkt);
    const hdr = await readExact(16);
    const zs = hdr.readUInt16LE(12);
    const uz = hdr.readUInt16LE(14);
    const b = await readExact(zs);
    return zs === uz ? b : inflateSync(b);
  };

  try {
    await new Promise((res, rej) => {
      if (closedErr) return rej(closedErr);
      const onErr = (err) => rej(err);
      sock.once('error', onErr);
      sock.once('connect', () => {
        sock.off('error', onErr);
        res();
      });
    });

    await req(HELLO1);
    await req(HELLO2);

    const out = new Map();
    for (let i = 0; i < items.length; i += 40) {
      const chunk = items.slice(i, i + 40);
      const len = chunk.length;
      const pktDataLen = len * 7 + 12;
      const pkt = Buffer.alloc(22 + len * 7);
      pkt.writeUInt16LE(0x10c, 0);
      pkt.writeUInt32LE(0x02006320, 2);
      pkt.writeUInt16LE(pktDataLen, 6);
      pkt.writeUInt16LE(pktDataLen, 8);
      pkt.writeUInt32LE(0x5053e, 10);
      pkt.writeUInt32LE(0, 14);
      pkt.writeUInt16LE(0, 18);
      pkt.writeUInt16LE(len, 20);
      let off = 22;
      for (const it of chunk) {
        pkt.writeUInt8(it.market, off);
        Buffer.from(it.code, 'ascii').copy(pkt, off + 1);
        off += 7;
      }
      const rows = parseQuotesPayload(await req(pkt), decimalResolver);
      for (const r of rows) out.set(r.ts_code, r);
    }
    return out;
  } finally {
    sock.destroy();
  }
}

async function fetchTdxQuotes(instruments) {
  const indexSet = new Set(
    instruments.filter((i) => i.instrument_type === 'INDEX').map((i) => i.ts_code),
  );
  const resolver = (m, c) => (indexSet.has(`${c}.${m === 1 ? 'SH' : 'SZ'}`) ? 2 : 3);
  const items = instruments.map((i) => {
    const [code, suffix] = i.ts_code.split('.');
    return { market: suffix === 'SH' ? 1 : 0, code };
  });

  const errors = [];
  for (const h of TDX_HOSTS) {
    try {
      const res = await fetchTdxQuotesFromHost(h, items, resolver);
      if (res.size > 0) return res;
      errors.push(`${h.host}:${h.port} returned 0 rows`);
    } catch (err) {
      errors.push(`${h.host}:${h.port} ${err?.message ?? String(err)}`);
    }
  }
  throw new Error(`All TDX hosts failed: ${errors.join('; ')}`);
}

async function main() {
  const argIdx = process.argv.indexOf('--date');
  const now = new Date();
  const shanghaiDate = argIdx >= 0 && /^\d{8}$/.test(process.argv[argIdx + 1] ?? '')
    ? process.argv[argIdx + 1]
    : shanghaiTodayYmd(now);

  const outputRoot = process.env.ASHARE_PIT_VINTAGE_DIR
    ? path.resolve(process.env.ASHARE_PIT_VINTAGE_DIR)
    : DEFAULT_OUTPUT_ROOT;

  const instruments = buildUniverse();
  const tsCodes = instruments.map((i) => i.ts_code);

  const [tencentRes, tdxRes] = await Promise.allSettled([
    fetchTencentQuotes(tsCodes),
    fetchTdxQuotes(instruments),
  ]);

  const providerErrors = {};
  const tencentMap = tencentRes.status === 'fulfilled' ? tencentRes.value : new Map();
  if (tencentRes.status === 'rejected') {
    providerErrors.tencent_qt_gtimg = tencentRes.reason?.message ?? String(tencentRes.reason);
  }
  const tdxMap = tdxRes.status === 'fulfilled' ? tdxRes.value : new Map();
  if (tdxRes.status === 'rejected') {
    providerErrors.tdx_tcp_quotes = tdxRes.reason?.message ?? String(tdxRes.reason);
  }

  const activeSources = [];
  if (tencentMap.size > 0) activeSources.push('tencent_qt_gtimg');
  if (tdxMap.size > 0) activeSources.push('tdx_tcp_quotes');

  if (activeSources.length === 0) {
    throw new Error(`BOTH_PROVIDERS_FAILED: ${JSON.stringify(providerErrors)}`);
  }

  const ingestedAt = now.toISOString();
  const vintageId = `vintage_${shanghaiDate}`;
  const rows = [];
  const csvLines = [
    'vintage_id,ingested_at,ts_code,instrument_type,name,quote_trade_date,quote_time,open,high,low,close,pre_close,pct_chg,vol_lots,amount_thousand_rmb,turnover_rate,tdx_close,tdx_pre_close,source\n',
  ];

  let capturedCount = 0;
  for (const inst of instruments) {
    const q = tencentMap.get(inst.ts_code) ?? null;
    const tdx = tdxMap.get(inst.ts_code) ?? null;
    const rowSource = q && tdx
      ? 'tencent_qt_gtimg+tdx_tcp_quotes'
      : (q ? 'tencent_qt_gtimg' : (tdx ? 'tdx_tcp_quotes' : 'missing'));
    const close = q?.close ?? tdx?.close ?? null;
    if (close !== null && (q !== null || tdx !== null)) capturedCount += 1;

    const row = {
      vintage_id: vintageId,
      ingested_at: ingestedAt,
      ts_code: inst.ts_code,
      instrument_type: inst.instrument_type,
      name: q?.name ?? inst.name ?? null,
      quote_trade_date: q?.quote_trade_date ?? null,
      quote_time: q?.quote_time ?? null,
      open: q?.open ?? tdx?.open ?? null,
      high: q?.high ?? tdx?.high ?? null,
      low: q?.low ?? tdx?.low ?? null,
      close,
      pre_close: q?.pre_close ?? tdx?.pre_close ?? null,
      pct_chg: q?.pct_chg ?? null,
      vol_lots: q?.vol_lots ?? tdx?.vol ?? null,
      amount_thousand_rmb: q?.amount_thousand_rmb ?? tdx?.amount_thousand_rmb ?? null,
      turnover_rate: q?.turnover_rate ?? null,
      tdx_close: tdx?.close ?? null,
      tdx_pre_close: tdx?.pre_close ?? null,
      source: rowSource,
    };
    rows.push(row);
    const csvName = String(row.name ?? '').replaceAll(',', ' ');
    csvLines.push(
      `${vintageId},${ingestedAt},${row.ts_code},${row.instrument_type},${csvName},${row.quote_trade_date ?? ''},${row.quote_time ?? ''},${row.open ?? ''},${row.high ?? ''},${row.low ?? ''},${row.close ?? ''},${row.pre_close ?? ''},${row.pct_chg ?? ''},${row.vol_lots ?? ''},${row.amount_thousand_rmb ?? ''},${row.turnover_rate ?? ''},${row.tdx_close ?? ''},${row.tdx_pre_close ?? ''},${row.source}\n`,
    );
  }

  if (capturedCount < MIN_CAPTURED_INSTRUMENTS) {
    throw new Error(
      `INSUFFICIENT_COVERAGE: captured ${capturedCount} < ${MIN_CAPTURED_INSTRUMENTS} (tencent=${tencentMap.size}, tdx=${tdxMap.size})`,
    );
  }

  const jsonPayload = JSON.stringify({
    vintage_id: vintageId,
    shanghai_date: shanghaiDate,
    ingested_at: ingestedAt,
    provenance_mode: 'FORWARD_LIVE_PIT_SNAPSHOT',
    sources: activeSources,
    universe_total: instruments.length,
    captured_count: capturedCount,
    row_count: rows.length,
    rows,
  }, null, 2);
  const csvPayload = csvLines.join('');
  const jsonSha = sha256Text(jsonPayload);
  const csvSha = sha256Text(csvPayload);
  const utcStamp = ingestedAt.replace(/[-:.]/g, '');
  const revisionId = `rev_${utcStamp}_${jsonSha.slice(0, 8)}`;

  const revDir = path.join(outputRoot, shanghaiDate, revisionId);
  if (fs.existsSync(revDir)) {
    throw new Error(`Immutable revision directory already exists: ${revDir}`);
  }
  fs.mkdirSync(revDir, { recursive: true });

  const jsonPath = path.join(revDir, 'quotes_snapshot.json');
  const csvPath = path.join(revDir, 'quotes_snapshot.csv');
  const manifestPath = path.join(revDir, 'vintage_manifest.json');

  fs.writeFileSync(jsonPath, jsonPayload, 'utf8');
  fs.writeFileSync(csvPath, csvPayload, 'utf8');

  const manifest = {
    vintage_id: vintageId,
    revision_id: revisionId,
    shanghai_date: shanghaiDate,
    trade_date: shanghaiDate,
    ingested_at: ingestedAt,
    source: activeSources,
    provenance_mode: 'FORWARD_LIVE_PIT_SNAPSHOT',
    universe_total: instruments.length,
    captured_count: capturedCount,
    tencent_rows: tencentMap.size,
    tdx_rows: tdxMap.size,
    provider_errors: Object.keys(providerErrors).length ? providerErrors : null,
    sha256: {
      'quotes_snapshot.json': jsonSha,
      'quotes_snapshot.csv': csvSha,
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  const indexPath = path.join(outputRoot, 'vintages_index.jsonl');
  const indexEntry = {
    vintage_id: vintageId,
    revision_id: revisionId,
    shanghai_date: shanghaiDate,
    ingested_at: ingestedAt,
    source: activeSources,
    universe_total: instruments.length,
    captured_count: capturedCount,
    tencent_rows: tencentMap.size,
    tdx_rows: tdxMap.size,
    relative_dir: `${shanghaiDate}/${revisionId}`,
    sha256: manifest.sha256,
  };
  fs.appendFileSync(indexPath, `${JSON.stringify(indexEntry)}\n`, 'utf8');

  console.log(
    `PIT_VINTAGE_OK: ${revDir} (captured=${capturedCount}/${instruments.length}, tencent=${tencentMap.size}, tdx=${tdxMap.size}, rev=${revisionId})`,
  );
}

main().catch((err) => {
  console.error(`PIT_VINTAGE_ERR: ${err?.message ?? String(err)}`);
  process.exit(1);
});
