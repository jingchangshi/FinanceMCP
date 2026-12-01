#!/usr/bin/env node
/**
 * TypeScript DSM (dependency-structure matrix) lint.
 *
 * Builds the file-level and directory-level import graphs under src/, detects
 * strongly-connected components (SCCs), and compares them to the Wave-0B
 * baseline. The baseline is expected to contain 3 directory-level and 3
 * file-level cycles carried over from main; this lint FAILS on any new cycle
 * or on any baseline cycle that disappears without an explicit baseline update.
 * Wave-1 will set the target to zero and remove the baseline exemptions.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const BASELINE_PATH = join(ROOT, 'scripts/ts_dsm_baseline.json');
const IMPORT_RE = /(?:import|export)[^'"\n]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g;

const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
})(SRC);
files.sort();

const rel = path => relative(SRC, path).split('\\').join('/');
const graph = new Map();
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const deps = new Set();
  let match;
  while ((match = IMPORT_RE.exec(source))) {
    const spec = match[1] || match[2];
    if (!spec?.startsWith('.')) continue;
    let target = resolve(dirname(file), spec);
    if (target.endsWith('.js')) target = target.slice(0, -3);
    let candidate = target.endsWith('.ts') ? target : `${target}.ts`;
    if (!files.includes(candidate)) {
      const index = join(target, 'index.ts');
      if (!files.includes(index)) continue;
      candidate = index;
    }
    deps.add(candidate);
  }
  graph.set(file, deps);
}

function tarjanSccs(nodes, edges) {
  let index = 0;
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];
  function visit(node) {
    indices.set(node, index);
    low.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of edges.get(node) ?? []) {
      if (!edges.has(next)) continue;
      if (!indices.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node), low.get(next)));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), indices.get(next)));
      }
    }
    if (low.get(node) !== indices.get(node)) return;
    const component = [];
    let popped;
    do {
      popped = stack.pop();
      onStack.delete(popped);
      component.push(popped);
    } while (popped !== node);
    if (component.length > 1) sccs.push(component.sort());
  }
  for (const node of nodes) if (!indices.has(node)) visit(node);
  return sccs.sort((a, b) => a.join('|').localeCompare(b.join('|')));
}

const fileSccs = tarjanSccs(files, graph);
const dirs = new Set(files.map(file => dirname(rel(file))));
const dirGraph = new Map();
for (const dir of dirs) dirGraph.set(dir, new Set());
for (const [file, deps] of graph) {
  const from = dirname(rel(file));
  for (const dep of deps) {
    const to = dirname(rel(dep));
    if (from !== to) dirGraph.get(from).add(to);
  }
}
const dirSccs = tarjanSccs([...dirs].sort(), dirGraph);

const report = {
  schema: 'ts-dsm-report/1',
  file_sccs: fileSccs.map(component => component.map(rel)),
  directory_sccs: dirSccs.map(component => [...component]),
};

function canonical(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

const expected = existsSync(BASELINE_PATH)
  ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  : {
    schema: 'ts-dsm-baseline/1',
    note: 'Wave-0B carried-over cycles from FinanceMCP/main @1f056b3; Wave-1 must reach zero.',
    ...report,
  };

if (!existsSync(BASELINE_PATH)) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(expected, null, 2)}\n`, 'utf8');
  console.log('ts_dsm_lint: created baseline scripts/ts_dsm_baseline.json');
}

const actualDigest = createHash('sha256').update(canonical(report)).digest('hex');
const baselineDigest = createHash('sha256').update(canonical({
  schema: 'ts-dsm-report/1',
  file_sccs: expected.file_sccs,
  directory_sccs: expected.directory_sccs,
})).digest('hex');

console.log(`ts_dsm_lint: ${report.directory_sccs.length} directory SCC(s), ${report.file_sccs.length} file SCC(s)`);
for (const component of report.directory_sccs) console.log(`  DIR  ${component.join(' <-> ')}`);
for (const component of report.file_sccs) console.log(`  FILE ${component.join(' <-> ')}`);

if (actualDigest !== baselineDigest) {
  console.error('ts_dsm_lint: SCC topology changed from scripts/ts_dsm_baseline.json; no new or removed cycles allowed in Wave-0B');
  process.exit(1);
}
console.log(`ts_dsm_lint: ok (baseline digest ${baselineDigest.slice(0, 12)})`);
