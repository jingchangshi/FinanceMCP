import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/ashare/backup-rotation.sh', import.meta.url));
const cleanup = fileURLToPath(new URL('../deploy/ashare/cleanup-storage.py', import.meta.url));
const labels = ['ashare', 'portfolio', 'oauth', 'research', 'validation'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ashare backup '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state'), data = join(root, 'data'), privateDir = join(root, 'private');
  const backups = join(state, 'backups'), cwd = join(root, 'cwd');
  for (const dir of [backups, data, privateDir, cwd, join(data, 'research-validation')]) mkdirSync(dir, { recursive: true });
  const env = { ...process.env, ASHARE_STATE_DIR: state, ASHARE_HOST_DATA_DIR: data, ASHARE_PRIVATE_HOST_DIR: privateDir,
    ASHARE_BACKUP_KEEP: '2', ASHARE_CLEANUP_TMP_ROOT: cwd, ASHARE_OPS_LOCK: join(data, 'ops.lock'), ASHARE_OPS_LOCK_HELD: '0' };
  function run(...args) { return execFileSync(script, args, { cwd, env, encoding: 'utf8' }); }
  function db(path) { execFileSync('sqlite3', [path, 'CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES (\'hello\');']); }
  return { root, backups, cwd, data, privateDir, env, run, db };
}

test('backup-only creates verified backups with .ok sidecars and does not rotate existing copies', t => {
  const f = fixture(t);
  const sources = [join(f.data, 'ashare.sqlite'), join(f.privateDir, 'portfolio.sqlite'), join(f.privateDir, 'oauth.sqlite'), join(f.data, 'research.sqlite'), join(f.data, 'research-validation', 'validation.sqlite')];
  for (const source of sources) f.db(source);
  for (let i = 0; i < 3; i++) writeFileSync(join(f.backups, `ashare.old${i}.sqlite`), 'old');
  const output = f.run('--backup-only');
  assert.match(output, /backup-only: rotation skipped/);
  const files = readdirSync(f.backups);
  for (const label of ['ashare', 'portfolio', 'oauth', 'research', 'validation']) {
    const backup = files.find(name => new RegExp(`^${label}\\.\\d{8}T\\d{6}Z\\.sqlite$`).test(name));
    assert.ok(backup, `missing ${label} backup`);
    assert.ok(files.includes(`${backup}.ok`), `missing ${label} .ok sidecar`);
    assert.equal(execFileSync('sqlite3', [join(f.backups, backup), 'SELECT value FROM sample;'], { encoding: 'utf8' }).trim(), 'hello');
  }
  for (let i = 0; i < 3; i++) assert.ok(files.includes(`ashare.old${i}.sqlite`));
});

test('a failed backup removes the partial target, its journal sibling and any sidecar', t => {
  const f = fixture(t);
  // A sqlite3 that leaves the artifacts a killed online copy can leave behind and
  // then fails. The cleanup trap must remove them, or the next rotation would count
  // a broken file as a restore point.
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const fake = join(bin, 'sqlite3');
  writeFileSync(fake, `#!/bin/sh
target=$(printf '%s' "$2" | sed -e "s/^VACUUM INTO '//" -e "s/^\\\\.backup '//" -e "s/';\\{0,1\\}$//" -e "s/'$//")
printf partial > "$target"
printf journal > "$target-journal"
printf wal > "$target-wal"
exit 1
`);
  chmodSync(fake, 0o755);
  const result = spawnSync(script, [], {
    cwd: f.cwd,
    env: { ...f.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.deepEqual(readdirSync(f.backups).filter(name => name.startsWith('ashare.')), [],
    'a failed backup must leave no target, journal/WAL sibling or .ok sidecar');
});

test('empty matches never rotate files in the working directory', t => {
  const f = fixture(t);
  f.db(join(f.data, 'ashare.sqlite'));
  for (let i = 0; i < 5; i++) writeFileSync(join(f.cwd, `unrelated${i}`), `content${i}`);
  const output = f.run();
  assert.match(output, /Backup removal candidates: 0/);
  for (let i = 0; i < 5; i++) assert.equal(readFileSync(join(f.cwd, `unrelated${i}`), 'utf8'), `content${i}`);
});

function group(f, stamp, release = false) {
  for (const label of labels) {
    const name = `${label}.${stamp}.sqlite`;
    f.db(join(f.backups, name));
    if (!release) writeFileSync(join(f.backups, `${name}.ok`), '');
  }
  if (!release) return;
  const market = join(f.backups, `ashare.${stamp}.sqlite`);
  const sha = createHash('sha256').update(readFileSync(market)).digest('hex');
  writeFileSync(join(f.backups, `rollback-${stamp}.env`),
    `rollback_image_tag=finance-mcp-ashare:rollback-${stamp}\nold_container_image=sha256:${'a'.repeat(64)}\ndb_backup=${market}\ndb_sha256=${sha}\n`);
  writeFileSync(join(f.backups, `private-config.${stamp}.env`), 'fixture');
  writeFileSync(join(f.backups, `deploy-config.${stamp}.tar.gz`), 'fixture');
}

test('rotation retains separate complete groups, symlink targets and one-off snapshots', t => {
  const f = fixture(t);
  const releases = ['20240101T000001Z', '20240101T000002Z', '20240101T000003Z', '20240101T000004Z'];
  for (const stamp of releases) group(f, stamp, true);
  const weekly = ['20240102T000001Z', '20240102T000002Z', '20240102T000003Z', '20240102T000004Z'];
  for (const stamp of weekly) group(f, stamp);
  const independent = 'portfolio.20231201T000001Z.sqlite';
  f.db(join(f.backups, independent));
  symlinkSync(join(f.backups, `ashare.${weekly[0]}.sqlite`), join(f.backups, 'pinned.sqlite'));
  for (const name of ['ashare.pre-v1.0.sqlite', 'portfolio.restore-check.old.sqlite']) writeFileSync(join(f.backups, name), 'leave');
  const list = () => readdirSync(f.backups);
  const before = list();
  const args = [cleanup, '--scope', 'backups'];
  assert.match(execFileSync('python3', args, { env: f.env, encoding: 'utf8' }), /Backup removal candidates: 2/);
  assert.deepEqual(list(), before);
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nprintf '%s\n' 'sha256:${'a'.repeat(64)}'\n`, { mode: 0o755 });
  const env = { ...f.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const removed = execFileSync('python3', [...args, '--apply'], { env, encoding: 'utf8' });
  assert.match(removed, /Backups removed: 2 complete groups/);
  assert.deepEqual(list(), before.filter(name => !name.includes(releases[0]) && !name.includes(weekly[1])));
  assert.match(execFileSync('python3', [...args, '--apply'], { env, encoding: 'utf8' }), /Backup removal candidates: 0/);
});

test('bad retained copy or a busy lock stops deletion', t => {
  const f = fixture(t);
  for (const stamp of ['20240101T000001Z', '20240101T000002Z', '20240101T000003Z']) group(f, stamp);
  writeFileSync(join(f.backups, 'portfolio.20240101T000003Z.sqlite'), 'not a database');
  const before = readdirSync(f.backups);
  const argv = [cleanup, '--scope', 'backups', '--apply'];
  assert.notEqual(spawnSync('python3', argv, { env: f.env, encoding: 'utf8' }).status, 0);
  const busy = spawnSync('flock', [f.env.ASHARE_OPS_LOCK, 'python3', ...argv], { env: f.env, encoding: 'utf8' });
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /BlockingIOError|Resource temporarily unavailable/);
  assert.deepEqual(readdirSync(f.backups), before);
});

test('fixture cleanup honors source prefixes, age, live readers and symlinks', t => {
  const f = fixture(t);
  const old = join(f.cwd, 'ashare-v3-phase3-abcdef');
  const active = join(f.cwd, 'ashare-v3-phase3-bcdefg');
  const unknown = join(f.cwd, 'manual-audit-abcdef');
  for (const dir of [old, active, unknown]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'marker'), 'fixture');
  }
  const orphanLink = join(f.cwd, 'ashare-v3-phase3-cdefgh');
  symlinkSync(unknown, orphanLink);
  // Use a future clock only for the isolated test; keep the reader open in /proc.
  const code = `import runpy,sys,time,pathlib
ns=runpy.run_path(sys.argv[1]); real=time.time
with (pathlib.Path(sys.argv[2]) / 'ashare-v3-phase3-bcdefg' / 'marker').open():
    time.time=lambda: real()+2*86400
    ns['clean_fixtures'](pathlib.Path(sys.argv[2]), 24, True, False)
`;
  assert.match(execFileSync('python3', ['-c', code, cleanup, f.cwd], { env: f.env, encoding: 'utf8' }), /Fixtures removed: 1/);
  assert.deepEqual(readdirSync(f.cwd).sort(), ['ashare-v3-phase3-bcdefg', 'ashare-v3-phase3-cdefgh', 'manual-audit-abcdef']);
});

test('dry-run combined with backup-only creates no backups and skips rotation', t => {
  const f = fixture(t);
  f.db(join(f.data, 'ashare.sqlite'));
  writeFileSync(join(f.backups, 'ashare.old.sqlite'), 'old');
  const before = readdirSync(f.backups);
  const output = f.run('--dry-run', '--backup-only');
  assert.match(output, /dry-run: would back up/);
  assert.match(output, /backup-only: rotation skipped/);
  assert.deepEqual(readdirSync(f.backups), before);
});
