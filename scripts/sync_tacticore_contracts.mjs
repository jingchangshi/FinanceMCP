#!/usr/bin/env node
/**
 * Sync the active signed v3 and S5 policy releases from the pinned TactiCore submodule
 * into generated, reviewable TypeScript bundles.
 *
 * Usage:
 *   node scripts/sync_tacticore_contracts.mjs          # write generated bundles
 *   node scripts/sync_tacticore_contracts.mjs --check  # byte-exact guard
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RELEASE_DIR = join(ROOT, 'submodules/TactiCore/research/ashare/releases');
const WHITELIST_PATH = join(
  ROOT,
  'submodules/TactiCore/tacticore/resources/fee_profiles/super_etf_whitelist_20261115.json',
);
const OUTPUT_PATH = join(ROOT, 'src/contracts/generated/v3ActiveBundle.ts');
const S5_OUTPUT_PATH = join(ROOT, 'src/contracts/generated/s5ActiveBundle.ts');

const ACTIVE_VERSION = '3.4.1';
const ACTIVE_RELEASE_NAME = `v3_offensive_policy_release_v${ACTIVE_VERSION}.json`;
const EXPECTED_ACTIVE_FILE_SHA256 = 'e6ce50d85fe75959f0a0467aae308e94acdaa019e04fb28a3d175e2b120548b1';
const EXPECTED_ACTIVE_CONTENT_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const EXPECTED_WHITELIST_SHA256 = 'd0c30ecc2c4f18de21827b02bff1db78cc29b853fe40481a17ad8d9facbb07c0';
const ARCHIVE_VERSIONS = ['3.1.0', '3.2.0', '3.2.1', '3.3.0', '3.3.1', '3.4.0'];

const S5_STRATEGY_ID = 'S5_DOM_HRP_CAP35_CASH';
const S5_VERSION = '1.0.0';
const S5_RELEASE_NAME = `s5_dom_hrp_cap35_release_v${S5_VERSION}.json`;
const EXPECTED_S5_FILE_SHA256 = 'e1d5f628bc7655d1eb22f1993661effde4c78f2f4482ae1ec60036c2829ebb55';
const EXPECTED_S5_CONTENT_HASH = '0bf998c73861072fd537b15e5fbeb5e94dfd377e1721cc9e4eeece3603196628';
const EXPECTED_S5_IMPLEMENTATION_SHA256 = 'e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Canonical JSON matching src/ashare/strategyRelease.ts (sorted string keys). */
function canonicalJson(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function fail(message) {
  console.error(`sync_tacticore_contracts: ${message}`);
  process.exit(1);
}

function readVerifiedJson(path, expectedSha, label) {
  const bytes = readFileSync(path);
  const actualSha = sha256(bytes);
  if (actualSha !== expectedSha) fail(`${label} file SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  return { bytes, value: JSON.parse(bytes.toString('utf8')) };
}

function readVerifiedRelease({
  releaseName,
  expectedFileSha256,
  expectedContentHash,
  expectedVersion,
  expectedStrategyId,
  expectedImplementationSha256,
  label,
}) {
  const release = readVerifiedJson(join(RELEASE_DIR, releaseName), expectedFileSha256, label);
  if (release.value.schema_version !== 'strategy-release-1') fail(`unexpected ${label} schema_version`);
  if (expectedStrategyId && release.value.strategy?.id !== expectedStrategyId) {
    fail(`unexpected ${label} strategy id: ${release.value.strategy?.id}`);
  }
  if (release.value.strategy?.version !== expectedVersion) {
    fail(`unexpected ${label} strategy version: ${release.value.strategy?.version}`);
  }
  if (expectedImplementationSha256 && release.value.strategy?.implementation_sha256 !== expectedImplementationSha256) {
    fail(`unexpected ${label} implementation_sha256: ${release.value.strategy?.implementation_sha256}`);
  }
  if (release.value.content_hash !== expectedContentHash) {
    fail(`${label} content_hash mismatch: expected ${expectedContentHash}, got ${release.value.content_hash}`);
  }
  const { content_hash: droppedHash, ...payload } = release.value;
  const recomputedHash = sha256(Buffer.from(canonicalJson(payload), 'utf8'));
  if (recomputedHash !== expectedContentHash) {
    fail(`${label} canonical hash mismatch: recomputed ${recomputedHash}`);
  }
  void droppedHash;
  return release;
}

const active = readVerifiedRelease({
  releaseName: ACTIVE_RELEASE_NAME,
  expectedFileSha256: EXPECTED_ACTIVE_FILE_SHA256,
  expectedContentHash: EXPECTED_ACTIVE_CONTENT_HASH,
  expectedVersion: ACTIVE_VERSION,
  label: 'active release',
});

const s5 = readVerifiedRelease({
  releaseName: S5_RELEASE_NAME,
  expectedFileSha256: EXPECTED_S5_FILE_SHA256,
  expectedContentHash: EXPECTED_S5_CONTENT_HASH,
  expectedVersion: S5_VERSION,
  expectedStrategyId: S5_STRATEGY_ID,
  expectedImplementationSha256: EXPECTED_S5_IMPLEMENTATION_SHA256,
  label: 'S5 release',
});

const whitelist = readVerifiedJson(WHITELIST_PATH, EXPECTED_WHITELIST_SHA256, 'super ETF whitelist');

const archiveHashes = {};
for (const version of ARCHIVE_VERSIONS) {
  const archiveName = `v3_offensive_policy_release_v${version}.json`;
  const bytes = readFileSync(join(RELEASE_DIR, archiveName));
  archiveHashes[version] = sha256(bytes);
}

const jsonLiteral = JSON.stringify(active.value, null, 2);
const whitelistLiteral = JSON.stringify(whitelist.value, null, 2);
const archiveLiteral = JSON.stringify(archiveHashes, null, 2)
  .split('\n')
  .map((line, index) => index === 0 ? line : `  ${line}`)
  .join('\n');

const generated = `// AUTO-GENERATED by scripts/sync_tacticore_contracts.mjs — DO NOT EDIT BY HAND.
// no-machine-paths: generated-signed-contract — embedded reference strings are part of a signed release.
// Source: submodules/TactiCore/${join('research/ashare/releases', ACTIVE_RELEASE_NAME)}
// Source file SHA-256: ${EXPECTED_ACTIVE_FILE_SHA256}

/** Local structural mirror of src/ashare/strategyRelease.ts; no import keeps the generated leaf acyclic. */
type GeneratedStrategyRelease = {
  schema_version: 'strategy-release-1';
  research_status: 'DRAFT' | 'RESEARCH_PUBLISHED' | 'FROZEN' | 'PROSPECTIVE_SHADOW_ACTIVE' | 'REJECTED';
  production_admission: 'NOT_APPROVED' | 'APPROVED_FOR_ACCOUNT';
  strategy: { id: string; version: string; implementation_sha256: string };
  applicability: { market: string; environment: string };
  execution_assumptions: {
    signal_timing: string; earliest_execution: string; exit: string; fees: string; lot_size: string;
  };
  inputs: { source: string; snapshot: string; start_date: string; end_date: string; assets: string[] };
  rules: string[];
  parameters: Record<string, string>;
  evidence: { reference: string; sha256: string }[];
  content_hash: string;
};

/** The active signed release object embedded verbatim from the pinned TactiCore submodule. */
export const V3_ACTIVE_RELEASE: GeneratedStrategyRelease = ${jsonLiteral};

/** File-byte SHA-256 of the signed v3.4.1 release JSON. */
export const V3_ACTIVE_RELEASE_SHA256 = '${EXPECTED_ACTIVE_FILE_SHA256}';

/** Canonical content hash signed inside the release (not a file hash). */
export const V3_ACTIVE_RELEASE_CONTENT_HASH = '${EXPECTED_ACTIVE_CONTENT_HASH}';

/** File-byte SHA-256 of the super-ETF whitelist this release refers to. */
export const V3_ACTIVE_WHITELIST_SHA256 = '${EXPECTED_WHITELIST_SHA256}';

/** Verified super-ETF whitelist content from the pinned TactiCore submodule. */
export const V3_ACTIVE_WHITELIST = ${whitelistLiteral};

/** File-byte SHA-256 of archived signed releases retained for override compatibility. */
export const V3_ARCHIVE_RELEASE_FILE_SHA256: Readonly<Record<string, string>> = ${archiveLiteral};
`;

const s5JsonLiteral = JSON.stringify(s5.value, null, 2);

const s5Generated = `// AUTO-GENERATED by scripts/sync_tacticore_contracts.mjs — DO NOT EDIT BY HAND.
// no-machine-paths: generated-signed-contract — embedded reference strings are part of a signed release.
// Source: submodules/TactiCore/${join('research/ashare/releases', S5_RELEASE_NAME)}
// Source file SHA-256: ${EXPECTED_S5_FILE_SHA256}

/** Local structural mirror of src/ashare/strategyRelease.ts; no import keeps the generated leaf acyclic. */
type GeneratedS5StrategyRelease = {
  schema_version: 'strategy-release-1';
  research_status: 'DRAFT' | 'RESEARCH_PUBLISHED' | 'FROZEN' | 'PROSPECTIVE_SHADOW_ACTIVE' | 'REJECTED';
  production_admission: 'NOT_APPROVED' | 'APPROVED_FOR_ACCOUNT';
  strategy: { id: string; version: string; implementation_sha256: string };
  applicability: { market: string; environment: string };
  execution_assumptions: {
    signal_timing: string; earliest_execution: string; exit: string; fees: string; lot_size: string;
  };
  inputs: { source: string; snapshot: string; start_date: string; end_date: string; assets: string[] };
  rules: string[];
  parameters: Record<string, string>;
  evidence: { reference: string; sha256: string }[];
  content_hash: string;
};

/** The active signed S5 release object embedded verbatim from the pinned TactiCore submodule. */
export const S5_DOM_HRP_RELEASE: GeneratedS5StrategyRelease = ${s5JsonLiteral};

/** File-byte SHA-256 of the signed S5 v1.0.0 release JSON. */
export const S5_DOM_HRP_RELEASE_SHA256 = '${EXPECTED_S5_FILE_SHA256}';

/** Canonical content hash signed inside the S5 release (not a file hash). */
export const S5_DOM_HRP_CONTENT_HASH = '${EXPECTED_S5_CONTENT_HASH}';

/** Implementation SHA-256 of tacticore/strategies/domestic_hrp_allocation.py referenced by the S5 release. */
export const S5_DOM_HRP_IMPLEMENTATION_SHA256 = '${EXPECTED_S5_IMPLEMENTATION_SHA256}';
`;

const BUNDLES = [
  [OUTPUT_PATH, generated],
  [S5_OUTPUT_PATH, s5Generated],
];

if (process.argv.includes('--check')) {
  for (const [path, expected] of BUNDLES) {
    let onDisk;
    try {
      onDisk = readFileSync(path, 'utf8');
    } catch {
      fail(`generated bundle missing: ${path} (run without --check to create it)`);
    }
    if (onDisk !== expected) {
      fail(`generated bundle is stale: ${path} (run without --check to regenerate)`);
    }
  }
  console.log('sync_tacticore_contracts: ok (--check, byte-identical)');
} else {
  for (const [path, content] of BUNDLES) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
    console.log(`sync_tacticore_contracts: wrote ${path}`);
  }
}
