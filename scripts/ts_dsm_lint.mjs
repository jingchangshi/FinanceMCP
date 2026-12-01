#!/usr/bin/env node
/**
 * TypeScript DSM (dependency-structure matrix) lint.
 *
 * Builds the file-level and directory-level import graphs under src/ from the
 * TypeScript compiler AST (not a regular expression) and detects strongly
 * connected components (SCCs). Every module edge is classified as:
 *
 *   value   runtime import/export (`import x from`, `export * from`, ...)
 *   type    type-only import/export (`import type`, `import { type X }`,
 *           `import('./x').T`, `export type { ... } from`)
 *   dynamic runtime `import('...')` call expressions inside function bodies
 *
 * SCC detection runs on the union of all three edge kinds: a type-only cycle is
 * still a compile-time coupling cycle and must be broken structurally.
 *
 * Baseline policy (Wave-1 ratchet): `scripts/ts_dsm_baseline.json` may pin the
 * exact SCC topology that still exists. The lint NEVER writes the baseline; a
 * topology change fails until the baseline file is edited deliberately in the
 * same commit. When the baseline file is absent (the Wave-1 end state) any SCC
 * is a hard failure. `--json` prints the full machine-readable report.
 *
 * Usage: node scripts/ts_dsm_lint.mjs [--json]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const BASELINE_PATH = join(ROOT, 'scripts/ts_dsm_baseline.json');

const configPath = ts.findConfigFile(ROOT, ts.sys.fileExists, 'tsconfig.json');
if (!configPath) {
  console.error('ts_dsm_lint: tsconfig.json not found');
  process.exit(2);
}
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) {
  console.error('ts_dsm_lint: cannot read tsconfig.json');
  process.exit(2);
}
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
const program = ts.createProgram(parsed.fileNames, parsed.options);

const rel = path => relative(SRC, path).split(sep).join('/');
const files = program.getSourceFiles()
  .map(sourceFile => sourceFile.fileName)
  .filter(fileName => !fileName.includes('/node_modules/') && fileName.startsWith(SRC + sep) && fileName.endsWith('.ts'))
  .sort();
const fileSet = new Set(files);
const fileByPath = new Map(files.map(file => [file, file]));

const moduleSpecifier = node => {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  // `import('./x').T` wraps the string in a LiteralTypeNode.
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteralLike(node.literal)) return node.literal.text;
  return undefined;
};

function classifyImportDeclaration(node) {
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly) return clause ? 'type' : 'value';
  const bindings = clause.namedBindings;
  if (
    !clause.name &&
    bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every(element => element.isTypeOnly)
  ) {
    return 'type';
  }
  return 'value';
}

function classifyExportDeclaration(node) {
  if (node.isTypeOnly) return 'type';
  const clause = node.exportClause;
  if (
    clause &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every(element => element.isTypeOnly)
  ) {
    return 'type';
  }
  return 'value';
}

const edges = new Map(files.map(file => [file, new Map()]));
const edgeCounts = { value: 0, type: 0, dynamic: 0 };

function resolveSpecifier(specifier, containingFile) {
  const resolved = ts.resolveModuleName(specifier, containingFile, parsed.options, ts.sys).resolvedModule;
  if (!resolved) return undefined;
  const fileName = resolved.resolvedFileName;
  return fileSet.has(fileName) ? fileName : fileByPath.get(fileName);
}

function addEdge(from, to, kind) {
  if (from === to) return;
  const targets = edges.get(from);
  if (!targets.has(to)) targets.set(to, new Set());
  if (!targets.get(to).has(kind)) {
    targets.get(to).add(kind);
    edgeCounts[kind] += 1;
  }
}

for (const file of files) {
  const sourceFile = program.getSourceFile(file);
  if (!sourceFile) continue;
  const record = (specifierNode, kind) => {
    const specifier = moduleSpecifier(specifierNode);
    if (!specifier || !specifier.startsWith('.')) return;
    const target = resolveSpecifier(specifier, file);
    if (target) addEdge(file, target, kind);
  };
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      record(node.moduleSpecifier, classifyImportDeclaration(node));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      record(node.moduleSpecifier, classifyExportDeclaration(node));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      record(node.moduleReference.expression, node.isTypeOnly ? 'type' : 'value');
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      record(node.arguments[0], 'dynamic');
    } else if (ts.isImportTypeNode(node)) {
      record(node.argument, 'type');    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const combined = new Map();
for (const file of files) {
  const targets = new Set(edges.get(file)?.keys() ?? []);
  combined.set(file, targets);
}

function tarjanSccs(nodes, edgesOf) {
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
    for (const next of edgesOf(node)) {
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

const fileSccs = tarjanSccs(files, file => combined.get(file) ?? []);

const dirs = new Set(files.map(file => dirname(rel(file))));
const dirGraph = new Map([...dirs].map(dir => [dir, new Set()]));
for (const [file, targets] of combined) {
  const from = dirname(rel(file));
  for (const target of targets) {
    const to = dirname(rel(target));
    if (from !== to) dirGraph.get(from).add(to);
  }
}
const dirSccs = tarjanSccs([...dirs].sort(), dir => dirGraph.get(dir) ?? []);

const report = {
  schema: 'ts-dsm-report/2',
  edge_counts: { ...edgeCounts, total: edgeCounts.value + edgeCounts.type + edgeCounts.dynamic },
  file_sccs: fileSccs.map(component => component.map(rel)),
  directory_sccs: dirSccs.map(component => [...component]),
};

const jsonMode = process.argv.includes('--json');
if (jsonMode) {
  const edgeList = [];
  for (const [from, targets] of [...edges].sort(([a], [b]) => a.localeCompare(b))) {
    for (const [to, kinds] of [...targets].sort(([a], [b]) => a.localeCompare(b))) {
      edgeList.push({ from: rel(from), to: rel(to), kinds: [...kinds].sort() });
    }
  }
  console.log(JSON.stringify({ ...report, edges: edgeList }, null, 2));
} else {
  console.log(
    `ts_dsm_lint: ${files.length} files, ${edgeCounts.value} value / ${edgeCounts.type} type / ${edgeCounts.dynamic} dynamic edges`,
  );
  console.log(`ts_dsm_lint: ${report.directory_sccs.length} directory SCC(s), ${report.file_sccs.length} file SCC(s)`);
  for (const component of report.directory_sccs) console.log(`  DIR  ${component.join(' <-> ')}`);
  for (const component of report.file_sccs) console.log(`  FILE ${component.join(' <-> ')}`);
}

const canonical = value => {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
};

if (!existsSync(BASELINE_PATH)) {
  if (report.directory_sccs.length === 0 && report.file_sccs.length === 0) {
    if (!jsonMode) console.log('ts_dsm_lint: ok (zero SCCs, no baseline exemption)');
    process.exit(0);
  }
  console.error('ts_dsm_lint: SCC(s) found and no baseline file exists; Wave-1 requires zero directory and zero file SCCs');
  process.exit(1);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
if (baseline.schema !== 'ts-dsm-baseline/2') {
  console.error(`ts_dsm_lint: unsupported baseline schema ${baseline.schema}; expected ts-dsm-baseline/2`);
  process.exit(2);
}
const reportTopology = canonical({ file_sccs: report.file_sccs, directory_sccs: report.directory_sccs });
const baselineTopology = canonical({ file_sccs: baseline.file_sccs, directory_sccs: baseline.directory_sccs });
if (reportTopology !== baselineTopology) {
  console.error('ts_dsm_lint: SCC topology differs from scripts/ts_dsm_baseline.json');
  console.error('  the baseline is a manual ratchet: shrink it in the same refactor commit, never auto-write it');
  const baselineFiles = new Set((baseline.file_sccs ?? []).map(component => component.join('|')));
  const actualFiles = new Set(report.file_sccs.map(component => component.join('|')));
  for (const group of actualFiles) if (!baselineFiles.has(group)) console.error(`  NEW FILE SCC      ${group.split('|').join(' <-> ')}`);
  for (const group of baselineFiles) if (!actualFiles.has(group)) console.error(`  RESOLVED FILE SCC ${group.split('|').join(' <-> ')}`);
  const baselineDirs = new Set((baseline.directory_sccs ?? []).map(component => component.join('|')));
  const actualDirs = new Set(report.directory_sccs.map(component => component.join('|')));
  for (const group of actualDirs) if (!baselineDirs.has(group)) console.error(`  NEW DIR SCC       ${group.split('|').join(' <-> ')}`);
  for (const group of baselineDirs) if (!actualDirs.has(group)) console.error(`  RESOLVED DIR SCC  ${group.split('|').join(' <-> ')}`);
  process.exit(1);
}
if (!jsonMode) {
  console.log(`ts_dsm_lint: ok (baseline ratchet ${baseline.file_sccs.length} file / ${baseline.directory_sccs.length} directory SCC(s))`);
}
