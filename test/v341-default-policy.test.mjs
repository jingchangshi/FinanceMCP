import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// The broad regression suite pins the archived v3.2.0 contract via env vars.
// This file deliberately clears those overrides and proves the shipped default
// is the signed v3.4.1 release, so a green broad suite cannot hide a stale
// default.
const dir = mkdtempSync(join(tmpdir(), 'ashare-v341-default-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const {
  V3_ACTIVE_RELEASE,
  V3_ACTIVE_RELEASE_SHA256,
  V3_ACTIVE_RELEASE_CONTENT_HASH,
  V3_ACTIVE_WHITELIST,
  V3_ACTIVE_WHITELIST_SHA256,
  V3_ARCHIVE_RELEASE_FILE_SHA256,
} = await import('../build/contracts/generated/v3ActiveBundle.js');

const V341_FILE_SHA256 = 'e6ce50d85fe75959f0a0467aae308e94acdaa019e04fb28a3d175e2b120548b1';
const V341_CONTENT_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const WHITELIST_SHA256 = 'd0c30ecc2c4f18de21827b02bff1db78cc29b853fe40481a17ad8d9facbb07c0';

test('no-override default is the signed v3.4.1 CASH_EQUIVALENT release', () => {
  const policy = loadApprovedV3Policy({ asOf: '20261130' });
  assert.equal(policy.version, 'v3.4.1');
  assert.equal(policy.content_hash, V341_CONTENT_HASH);
  assert.equal(policy.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.equal(policy.treat_wealth_as_cash_equivalent, true);
  assert.equal(policy.release.strategy.version, '3.4.1');
});

test('generated bundle embeds the verified active release and archive file hashes', () => {
  assert.equal(V3_ACTIVE_RELEASE.strategy.version, '3.4.1');
  assert.equal(V3_ACTIVE_RELEASE.content_hash, V341_CONTENT_HASH);
  assert.equal(V3_ACTIVE_RELEASE_SHA256, V341_FILE_SHA256);
  assert.equal(V3_ACTIVE_RELEASE_CONTENT_HASH, V341_CONTENT_HASH);
  assert.equal(V3_ARCHIVE_RELEASE_FILE_SHA256['3.2.1'], '9b979fc69817103a84956bc06bf79deb2c500a2d8cfc482168cf8fbe6815a810');
  for (const version of ['3.1.0', '3.2.0', '3.2.1', '3.3.0', '3.3.1', '3.4.0']) {
    assert.match(V3_ARCHIVE_RELEASE_FILE_SHA256[version], /^[0-9a-f]{64}$/, `archive hash missing for v${version}`);
  }
});

test('generated whitelist content matches the signed super-ETF whitelist', () => {
  assert.equal(V3_ACTIVE_WHITELIST_SHA256, WHITELIST_SHA256);
  assert.equal(V3_ACTIVE_WHITELIST.counts.total, 33);
  assert.equal(V3_ACTIVE_WHITELIST.entries.length, 33);
  assert.equal(V3_ACTIVE_WHITELIST.values.commission_rate, 0.00005);
  assert.equal(V3_ACTIVE_WHITELIST.values.commission_min_cents, 0);
  assert.ok(V3_ACTIVE_WHITELIST.entries.some(entry => entry.ts_code === '159205.SZ'));
});
