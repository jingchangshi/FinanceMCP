#!/usr/bin/env node
/**
 * Hermetic-path lint: tracked source/config/doc files must not pin a developer's
 * home directory or an external AShareInvestor checkout as a default/fixture path.
 *
 * Historical audit fixtures, signed generated contracts, and explicitly tagged
 * lines use the documented inline exemption marker `no-machine-paths: <reason>`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const EXTENSIONS = new Set(['.ts', '.mjs', '.json', '.yml', '.yaml', '.sh', '.md']);
const GUARD_NAME = /(?:^|[/\\])ASHARE_INVESTOR_ROOT(?::|\b)/;
const MACHINE_PATH = /\/home\/|\/Users\/|\/mnt\//;
const EXEMPTION = /no-machine-paths:/;
const LEGACY_PREFIXES = [
  'src/contracts/generated/',
  'artifacts/goal-1106/',
  'docs/ashare-samples/',
  'docs/ashare-phaseb-acceptance.md',
  'docs/ashare-technical-v2-development-report.md',
  'docs/upgrade-20261021/watchlist-research-audit.md',
  'research/experimentA_results.json',
  'scripts/feishu-publish/README.md',
  'deploy/ashare/caddy/',
  'test/ashare-production-evidence.test.mjs',
];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: process.cwd() });
}

const files = git(['ls-files']).split('\n').filter(Boolean)
  .filter(path => !path.startsWith('submodules/'))
  .filter(path => EXTENSIONS.has(path.slice(path.lastIndexOf('.'))));

const violations = [];
for (const path of files) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    continue;
  }
  if (LEGACY_PREFIXES.some(prefix => path.startsWith(prefix))) continue;
  const lines = text.split('\n');
  for (const [lineNumber, line] of lines.entries()) {
    const isGuardAssignment = GUARD_NAME.test(line)
      && /\/nonexistent[^/\s]*|\$\{[^}]*nonexistent/i.test(line);
    if (!MACHINE_PATH.test(line) && !isGuardAssignment) continue;
    if (EXEMPTION.test(line)) continue;
    // Signed-archive evidence strings are preceded by an explicit exemption marker on the key line.
    const exemptedByPriorMarker = lineNumber > 0 && EXEMPTION.test(lines[lineNumber - 1]);
    if (exemptedByPriorMarker || isGuardAssignment) continue;
    violations.push(`${path}:${lineNumber + 1}`);
  }
}

if (violations.length) {
  console.error(`no_machine_paths_lint: ${violations.length} violation(s):`);
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
console.log(`no_machine_paths_lint: ok (${files.length} tracked files scanned)`);
