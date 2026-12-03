#!/usr/bin/env python3
"""Inventory or remove old FinanceMCP test fixtures and whole backup generations."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing, contextmanager
import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
UID = os.getuid()
LABELS = ('ashare', 'portfolio', 'oauth', 'research', 'validation')
STAMP = r'\d{8}T\d{6}Z'
DB_NAME = re.compile(rf'({"|".join(LABELS)})\.({STAMP})\.sqlite(\.ok)?')
META_NAME = re.compile(rf'(?:rollback-({STAMP})\.env|private-config\.({STAMP})\.env|deploy-config\.({STAMP})\.tar\.gz)')
PREFIX = re.compile(r'''mkdtempSync\(\s*join\(\s*tmpdir\(\),\s*['"]([A-Za-z0-9 ._-]+)['"]\s*\)\s*\)''')


@contextmanager
def ops_lock():
    path = Path(os.environ.get('ASHARE_OPS_LOCK', str(Path(os.environ.get(
        'ASHARE_HOST_DATA_DIR', str(Path.home() / '.local/share/finance-mcp-ashare'))) / 'ops.lock')))
    # The existing weekly backup entrypoint passes its locked fd 9. Validate
    # that it points to this very lock before relying on it.
    if os.environ.get('ASHARE_OPS_LOCK_HELD') == '1':
        st, expected = os.fstat(9), path.stat()
        if (st.st_dev, st.st_ino) != (expected.st_dev, expected.st_ino):
            raise RuntimeError('Inherited operations lock does not match')
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
        return
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'rb') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def gib(size):
    return f'{size / 2**30:.2f} GiB'


def fingerprint(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def mounted_paths():
    return {Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4]))
            for line in Path('/proc/self/mountinfo').read_text().splitlines()}


def active_roots(root):
    """Collect visible process references (same user); never rely only on age."""
    active = set()
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit():
            continue
        try:
            if proc.stat().st_uid != UID:
                continue
            paths = [proc / 'cwd', proc / 'exe', proc / 'root', *(proc / 'fd').iterdir()]
        except (FileNotFoundError, PermissionError):
            continue
        for ref in paths:
            try:
                target = Path(os.readlink(ref))
                if target.is_absolute() and target.is_relative_to(root) and target != root:
                    active.add(root / target.relative_to(root).parts[0])
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
    return active


def fixture_tree(path, device, cutoff, mounts):
    size = 0
    pending = [path]
    while pending:
        item = pending.pop()
        st = item.lstat()
        if st.st_uid != UID or st.st_dev != device or item in mounts or max(st.st_mtime, st.st_ctime) >= cutoff:
            return None
        if stat.S_ISDIR(st.st_mode):
            with os.scandir(item) as children:
                pending.extend(Path(e.path) for e in children)
        elif not (stat.S_ISLNK(st.st_mode) or stat.S_ISREG(st.st_mode)):
            return None
        # Do not claim space for a multiply linked file.
        if not stat.S_ISREG(st.st_mode) or st.st_nlink == 1:
            size += st.st_blocks * 512
    return size


def clean_fixtures(root, age_hours, apply, listing):
    prefixes = {p for source in (ROOT / 'test').glob('*.mjs')
                for p in PREFIX.findall(source.read_text())}
    if not prefixes:
        raise RuntimeError('No source-defined temporary test prefixes')
    cutoff = time.time() - age_hours * 3600
    active = active_roots(root)
    device = root.stat().st_dev
    mounts = mounted_paths()
    guarded = {root / p.relative_to(root).parts[0] for p in mounts if p != root and p.is_relative_to(root)}
    candidates = []
    counts = Counter()
    for path in root.iterdir():
        name = path.name
        if (name[:-6] not in prefixes or not re.fullmatch('[A-Za-z0-9]{6}', name[-6:])
                or path in active or path in guarded):
            continue
        try:
            st = path.lstat()
            if not stat.S_ISDIR(st.st_mode):
                continue
            size = fixture_tree(path, device, cutoff, mounts)
        except (FileNotFoundError, PermissionError, NotADirectoryError):
            continue
        if size is None:
            continue
        counts[name[:-6]] += size
        candidates.append((path, fingerprint(st), size))
        if listing:
            print(f'fixture candidate {path.name}: {size} bytes')
    total = sum(row[2] for row in candidates)
    print(f'Fixtures older than {age_hours}h: {len(candidates)} candidates, {gib(total)}')
    for prefix, size in counts.most_common(8):
        print(f'  {prefix}: {gib(size)}')
    if not apply:
        return
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError('Safe fd-based rmtree unavailable')
    active = active_roots(root)
    new_mounts = mounted_paths()
    guarded.update(root / p.relative_to(root).parts[0] for p in new_mounts if p != root and p.is_relative_to(root))
    removed = freed = 0
    for path, before, size in candidates:
        try:
            if (path in active or path in guarded or fingerprint(path.lstat()) != before
                    or fixture_tree(path, device, cutoff, new_mounts) is None):
                continue
            shutil.rmtree(path)
        except FileNotFoundError:
            continue
        removed += 1
        freed += size
    print(f'Fixtures removed: {removed}, {gib(freed)} estimated', flush=True)


def read_backup_groups(root):
    groups = defaultdict(dict)
    pinned = set()
    for file in root.iterdir():
        name = file.name
        st = file.lstat()
        db = DB_NAME.fullmatch(name)
        meta = META_NAME.fullmatch(name)
        if stat.S_ISLNK(st.st_mode):
            # Never rotate any generation referenced by a symlink, even if it is incomplete.
            target = file.resolve()
            for entry in (DB_NAME.fullmatch(target.name), db):
                if entry:
                    pinned.add(entry[2])
        if not (db or meta):
            # An interrupted write or a quarantined member must not be rotated as a complete set.
            side = re.fullmatch(rf'\w+\.({STAMP})\.sqlite(?:-wal|-shm|-journal|\.corrupt)', name)
            if side:
                pinned.add(side[1])
            continue
        if db is not None:
            stamp = db[2]
        elif meta is not None:
            stamp = next(g for g in meta.groups() if g)
        else:
            continue
        if not stat.S_ISREG(st.st_mode) or st.st_uid != UID or st.st_nlink != 1:
            pinned.add(stamp)
            continue
        groups[stamp][name] = st
    return groups, pinned


def backup_kind(stamp, files):
    required = {f'{label}.{stamp}.sqlite' for label in LABELS}
    if not required.issubset(files):
        return None
    deployment = {f'rollback-{stamp}.env', f'private-config.{stamp}.env', f'deploy-config.{stamp}.tar.gz'}
    if deployment.issubset(files):
        return 'release'
    if not (deployment & files.keys()) and all(f'{name}.ok' in files for name in required):
        return 'weekly'
    return None


def verify_backup(root, stamp, kind, files):
    for label in LABELS:
        name = f'{label}.{stamp}.sqlite'
        with closing(sqlite3.connect(f'{(root / name).as_uri()}?mode=ro&immutable=1', uri=True)) as conn:
            result = conn.execute('PRAGMA quick_check').fetchall()
        if result != [('ok',)]:
            raise RuntimeError(f'retained copy failed SQLite quick_check: {name}')
    if kind == 'release':
        receipt = root / f'rollback-{stamp}.env'
        # Read key/value data without sourcing it or printing it.
        text = dict(line.split('=', 1) for line in receipt.read_text().splitlines() if '=' in line)
        tag = f'finance-mcp-ashare:rollback-{stamp}'
        if text.get('rollback_image_tag') != tag or not re.fullmatch(r'sha256:[0-9a-f]{64}', text.get('old_container_image', '')):
            raise RuntimeError(f'invalid retained rollback receipt: {receipt.name}')
        market = root / f'ashare.{stamp}.sqlite'
        if Path(text.get('db_backup', '')) != market:
            raise RuntimeError(f'retained receipt does not reference the matching market backup: {receipt.name}')
        digest = hashlib.sha256()
        with market.open('rb') as stream:
            for block in iter(lambda: stream.read(2**20), b''):
                digest.update(block)
        if digest.hexdigest() != text.get('db_sha256'):
            raise RuntimeError(f'retained market backup checksum mismatch: {market.name}')
        image = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag],
                               capture_output=True, text=True, check=False)
        if image.returncode or image.stdout.strip() != text['old_container_image']:
            raise RuntimeError(f'retained rollback image missing or mismatched: {tag}')
    for name, before in files.items():
        if fingerprint((root / name).lstat()) != fingerprint(before):
            raise RuntimeError(f'retained copy changed while checking: {name}')
    print(f'  verified {kind} {stamp}', flush=True)


def clean_backups(root, keep_releases, keep_weekly, apply):
    groups, pinned = read_backup_groups(root)
    kinds = {stamp: backup_kind(stamp, files) for stamp, files in groups.items()}
    keep = set(pinned)
    for kind, count in (('release', keep_releases), ('weekly', keep_weekly)):
        keep.update(sorted((s for s, k in kinds.items() if k == kind), reverse=True)[:count])
    expired = []
    for stamp, files in sorted(groups.items(), reverse=True):
        kind = kinds[stamp]
        if kind is None:
            print(f'  untouched unclassified/incomplete {stamp}')
        elif stamp in keep:
            print(f'  keep {kind} {stamp}')
        else:
            expired.append(stamp)
            print(f'  remove {kind} {stamp}: {gib(sum(st.st_blocks * 512 for st in files.values()))}')
    size = sum(st.st_blocks * 512 for stamp in expired for st in groups[stamp].values())
    print(f'Backup removal candidates: {len(expired)} complete groups, {gib(size)}', flush=True)
    if not apply or not expired:
        return
    if not any(s in keep and k is not None for s, k in kinds.items()):
        raise RuntimeError('No complete retained backup to verify')
    for stamp, kind in sorted(kinds.items(), reverse=True):
        if stamp in keep and kind is not None:
            verify_backup(root, stamp, kind, groups[stamp])
    current, new_pins = read_backup_groups(root)
    active = active_roots(root)
    if any((root / name) in active for stamp in expired for name in groups[stamp]):
        raise RuntimeError('At least one removal candidate is open; retry after its reader exits')
    if any(s in new_pins or set(current.get(s, {})) != set(groups[s]) for s in expired):
        raise RuntimeError('Backup inventory or symlink targets changed; rerun preview')
    for stamp in expired:
        for name, before in groups[stamp].items():
            if fingerprint(current[stamp][name]) != fingerprint(before):
                raise RuntimeError(f'backup changed while checking: {name}')
    for stamp in expired:
        # Rollback receipt last: an interrupted deletion is detectable as an incomplete generation.
        for name in sorted(groups[stamp], key=lambda n: (n.startswith('rollback-'), n)):
            (root / name).unlink()
        print(f'  removed {kinds[stamp]} {stamp}', flush=True)
    print(f'Backups removed: {len(expired)} complete groups, {gib(size)} estimated')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='delete; default is read-only preview')
    parser.add_argument('--scope', choices=('all', 'fixtures', 'backups'), default='all')
    parser.add_argument('--tmp-root', type=Path, default=Path('/tmp'))
    parser.add_argument('--fixture-age-hours', type=int, default=24)
    parser.add_argument('--keep-releases', type=int, default=3)
    parser.add_argument('--keep-weekly', type=int, default=int(os.environ.get('ASHARE_BACKUP_KEEP', '2')))
    parser.add_argument('--list-fixtures', action='store_true')
    args = parser.parse_args()
    if UID == 0 or min(args.fixture_age_hours, args.keep_releases, args.keep_weekly) < 1:
        parser.error('run as the owning non-root user; age and keep counts must be positive')
    if args.scope in ('all', 'fixtures'):
        root = args.tmp_root.resolve(strict=True)
        if root != Path('/tmp') and not root.is_relative_to('/tmp'):
            parser.error('temporary fixture root must be /tmp or a child of /tmp')
        clean_fixtures(root, args.fixture_age_hours, args.apply, args.list_fixtures)
    if args.scope in ('all', 'backups'):
        state = Path(os.environ.get('ASHARE_STATE_DIR', str(Path.home() / '.local/share/ashare-v1')))
        root = state.absolute() / 'backups'
        if root.is_symlink() or (root.exists() and root.resolve() != state.absolute() / 'backups'):
            parser.error('backup directory must not traverse symlinks')
        if root.is_dir():
            if root.stat().st_uid != UID:
                parser.error('backup directory must be owned by the running user')
            if args.apply:
                with ops_lock():
                    clean_backups(root, args.keep_releases, args.keep_weekly, True)
            else:
                clean_backups(root, args.keep_releases, args.keep_weekly, False)
        else:
            print('Backup directory does not exist; skipped')


if __name__ == '__main__':
    main()
