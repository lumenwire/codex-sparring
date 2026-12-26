// Git scope and snapshot tests: spec sections 4.3, 7.1, 9; test list in 10.1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, chmodSync, renameSync, readFileSync, statSync, existsSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  probeGit,
  repoRoot,
  resolveScope,
  repoFingerprint,
  takeSnapshot,
  nothingToReview,
  submoduleStates,
  configuredFilters,
  ScopeError,
} from '../plugins/codex-sparring/skills/review/scripts/run_round.mjs';

const isWin = process.platform === 'win32';
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: isWin ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let tmp;
before(() => (tmp = mkdtempSync(path.join(tmpdir(), 'cs-git-'))));
after(() => rmSync(tmp, { recursive: true, force: true }));

function g(cwd, ...args) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args], { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}
let n = 0;
function repo({ commit = true } = {}) {
  const dir = path.join(tmp, `r${n++}`);
  mkdirSync(dir);
  g(dir, 'init', '-q');
  if (commit) {
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'init');
  }
  return dir;
}
const w = (dir, p, s) => writeFileSync(path.join(dir, p), s);
const code = { mode: 'code' };

describe('git probe and scope', () => {
  test('this git supports the read-only options', async () => {
    assert.equal(await probeGit(), null);
  });

  test('default scope: uncommitted changes against HEAD; empty diff is nothing to review', async () => {
    const r = repo();
    const scope = await resolveScope(r, code);
    assert.equal(scope.base_ref, 'HEAD');
    assert.ok(nothingToReview(await repoFingerprint(r, scope)));
    w(r, 'a.txt', 'two\n');
    assert.ok(!nothingToReview(await repoFingerprint(r, scope)));
  });

  test('unborn branch in default mode is reviewed against the empty tree; with --base it is an error', async () => {
    const r = repo({ commit: false });
    w(r, 'new.txt', 'x');
    const scope = await resolveScope(r, code);
    assert.equal(scope.unborn, true);
    const fp = await repoFingerprint(r, scope);
    assert.equal(fp.untracked.count, 1);
    await assert.rejects(resolveScope(r, { mode: 'code', base: 'main' }), /without commits/);
  });

  test('--base uses one net diff: a committed change reverted locally is not in it', async () => {
    const r = repo();
    g(r, 'checkout', '-qb', 'feature');
    w(r, 'a.txt', 'changed\n');
    g(r, 'commit', '-qam', 'change');
    const scope = await resolveScope(r, { mode: 'code', base: 'main' });
    assert.ok(!nothingToReview(await repoFingerprint(r, scope)));
    w(r, 'a.txt', 'one\n'); // revert locally
    assert.ok(nothingToReview(await repoFingerprint(r, scope)));
  });

  test('--base auto without a remote uses a local main; with no candidate it is an error', async () => {
    const r = repo();
    g(r, 'checkout', '-qb', 'feature');
    const scope = await resolveScope(r, { mode: 'code', base: 'auto' });
    assert.equal(scope.base_ref, 'refs/heads/main');
    const r2 = repo();
    g(r2, 'branch', '-m', 'trunk');
    await assert.rejects(resolveScope(r2, { mode: 'code', base: 'auto' }), /--base auto found none/);
  });

  test('ambiguous ref is an error', async () => {
    const r = repo();
    g(r, 'tag', 'main'); // tag and branch both named main
    await assert.rejects(resolveScope(r, { mode: 'code', base: 'main' }), /ambiguous ref/);
  });

  test('shallow clone without the merge base is an error', async () => {
    const src = repo();
    w(src, 'a.txt', 'two\n');
    g(src, 'commit', '-qam', 'two');
    g(src, 'checkout', '-qb', 'feature');
    w(src, 'b.txt', 'b\n');
    g(src, 'add', '-A');
    g(src, 'commit', '-qm', 'feature');
    g(src, 'checkout', '-q', 'main');
    w(src, 'a.txt', 'three\n');
    g(src, 'commit', '-qam', 'three');
    const clone = path.join(tmp, `shallow${n++}`);
    g(tmp, 'clone', '-q', '--depth', '1', '--no-single-branch', pathToFileURL(src).href, clone);
    g(clone, 'checkout', '-q', 'feature');
    await assert.rejects(resolveScope(clone, { mode: 'code', base: 'origin/main' }), /shallow clone/);
  });

  test('repoRoot rejects a folder outside git', async () => {
    const d = path.join(tmp, `plain${n++}`);
    mkdirSync(d);
    await assert.rejects(repoRoot(d), ScopeError);
  });
});

describe('snapshots', () => {
  test('an approval is voided by a later edit', async () => {
    const r = repo();
    w(r, 'a.txt', 'two\n');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    assert.equal((await takeSnapshot(r, scope)).hash, s1.hash, 'stable when nothing changes');
    w(r, 'a.txt', 'three\n');
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('renaming an untracked file without changing its contents changes the snapshot', async () => {
    const r = repo();
    w(r, 'u1.txt', 'same');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    renameSync(path.join(r, 'u1.txt'), path.join(r, 'u2.txt'));
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('retargeting an untracked symlink between equal files changes the snapshot; a dangling link is fine', { skip: isWin && 'symlinks need privileges on Windows' }, async () => {
    const r = repo();
    w(r, 't1', 'same');
    w(r, 't2', 'same');
    g(r, 'add', 't1', 't2');
    g(r, 'commit', '-qm', 'targets');
    symlinkSync('t1', path.join(r, 'link'));
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    unlinkSync(path.join(r, 'link'));
    symlinkSync('t2', path.join(r, 'link'));
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
    symlinkSync('missing-target', path.join(r, 'dangling'));
    await takeSnapshot(r, scope);
  });

  test('the executable bit of an untracked file is part of the snapshot', { skip: isWin && 'no executable bit on Windows' }, async () => {
    const r = repo();
    w(r, 'run.sh', 'echo');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    chmodSync(path.join(r, 'run.sh'), 0o755);
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('plan mode: the plan copy and an uncommitted repo change are both in the snapshot', async () => {
    const r = repo();
    const scope = await resolveScope(r, { mode: 'plan' });
    const s1 = await takeSnapshot(r, scope, Buffer.from('plan v1'));
    assert.notEqual((await takeSnapshot(r, scope, Buffer.from('plan v2'))).hash, s1.hash);
    w(r, 'a.txt', 'changed\n');
    assert.notEqual((await takeSnapshot(r, scope, Buffer.from('plan v1'))).hash, s1.hash);
  });

  test('HEAD is recorded in every snapshot', async () => {
    const r = repo();
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    w(r, 'a.txt', 'x\n');
    g(r, 'commit', '-qam', 'move');
    const s2 = await takeSnapshot(r, scope);
    assert.notEqual(s2.head, s1.head);
  });
});

describe('untracked nested repositories', () => {
  test('their commits, tracked and untracked files are part of the snapshot', async () => {
    const r = repo();
    const nested = path.join(r, 'nested');
    mkdirSync(nested);
    g(nested, 'init', '-q');
    w(nested, 'n.txt', 'one\n');
    const scope = await resolveScope(r, code);
    const hashes = [];
    const snap = async () => hashes.push((await takeSnapshot(r, scope)).hash);
    await snap();
    w(nested, 'n.txt', 'two\n');
    await snap();
    g(nested, 'add', '-A');
    g(nested, 'commit', '-qm', 'n');
    await snap();
    w(nested, 'n.txt', 'three\n');
    await snap();
    w(nested, 'new.txt', 'x');
    await snap();
    assert.equal(new Set(hashes).size, 5, 'every step changes the snapshot');
    await snap();
    assert.equal(hashes[5], hashes[4], 'and nothing else does');
  });
});

describe('submodules', () => {
  function withSubmodule() {
    const sub = repo();
    const r = repo();
    g(r, 'submodule', 'add', '-q', pathToFileURL(sub).href, 'sub');
    g(r, 'commit', '-qm', 'add sub');
    return { r, sub: path.join(r, 'sub') };
  }

  test('a clean submodule is not touched', async () => {
    const { r } = withSubmodule();
    const scope = await resolveScope(r, code);
    assert.ok(nothingToReview(await repoFingerprint(r, scope)));
  });

  test('only an untracked file inside a submodule, even with ignore=untracked, is in scope and in the snapshot', async () => {
    const { r, sub } = withSubmodule();
    g(r, 'config', '-f', '.gitmodules', 'submodule.sub.ignore', 'untracked');
    g(r, 'commit', '-qam', 'ignore untracked');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    w(sub, 'only-untracked.txt', 'x');
    const fp = await repoFingerprint(r, scope);
    assert.equal(fp.submodules.length, 1);
    assert.equal(fp.submodules[0].touched, true);
    assert.ok(!nothingToReview(fp));
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('a repo reached through a symlink still sees its checked-out submodule', async () => {
    const { r, sub } = withSubmodule();
    const link = path.join(tmp, `link${n++}`);
    symlinkSync(r, link, 'junction'); // on Windows a junction, which needs no privileges
    w(sub, 'only-untracked.txt', 'x');
    const scope = await resolveScope(link, code);
    const fp = await repoFingerprint(link, scope);
    assert.equal(fp.submodules.length, 1);
    assert.equal(fp.submodules[0].state, 'checked out');
  });

  test('an edit inside a touched submodule changes the snapshot', async () => {
    const { r, sub } = withSubmodule();
    w(sub, 'a.txt', 'edited\n');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    w(sub, 'a.txt', 'edited again\n');
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('an edit in a second-level submodule, already dirty, changes the snapshot', async () => {
    const inner = repo();
    const mid = repo();
    g(mid, 'submodule', 'add', '-q', pathToFileURL(inner).href, 'inner');
    g(mid, 'commit', '-qm', 'add inner');
    const r = repo();
    g(r, 'submodule', 'add', '-q', pathToFileURL(mid).href, 'sub');
    g(r, 'submodule', 'update', '-q', '--init', '--recursive');
    g(r, 'commit', '-qm', 'add sub');
    const deep = path.join(r, 'sub', 'inner');
    w(deep, 'a.txt', 'edited\n');
    const scope = await resolveScope(r, code);
    const s1 = await takeSnapshot(r, scope);
    assert.deepEqual(s1.fingerprint.submodules[0].nested.map((s) => s.path), ['inner']);
    w(deep, 'a.txt', 'edited again\n');
    assert.notEqual((await takeSnapshot(r, scope)).hash, s1.hash);
  });

  test('a submodule path with a leading tab is read in full', { skip: isWin && 'no tabs in Windows file names' }, async () => {
    const src = repo();
    const r = repo();
    const globalFilters = await configuredFilters(r); // the host may configure some, such as LFS
    g(r, 'update-index', '--add', '--cacheinfo', `160000,${g(src, 'rev-parse', 'HEAD')},\tsub`);
    assert.deepEqual(await configuredFilters(r), globalFilters);
    const scope = await resolveScope(r, code);
    const states = await submoduleStates(r, scope.base_commit, false);
    assert.deepEqual(states.map((s) => [s.path, s.state]), [['\tsub', 'not initialized']]);
  });

  test('a staged submodule removal is fingerprinted without a checkout', async () => {
    const { r } = withSubmodule();
    g(r, 'rm', '-q', 'sub');
    const scope = await resolveScope(r, code);
    const states = await submoduleStates(r, scope.base_commit, false);
    assert.deepEqual(states.map((s) => [s.path, s.state, s.touched]), [['sub', 'removed', true]]);
    await takeSnapshot(r, scope);
  });

  test('an uninitialized submodule is described by its state', async () => {
    const { r } = withSubmodule();
    const clone = path.join(tmp, `noinit${n++}`);
    g(tmp, 'clone', '-q', pathToFileURL(r).href, clone);
    const scope = await resolveScope(clone, code);
    const states = await submoduleStates(clone, scope.base_commit, false);
    assert.deepEqual(states.map((s) => [s.path, s.state, s.touched]), [['sub', 'not initialized', false]]);
  });

  test('a submodule replaced by a symlink to a parent repository is not followed', { skip: isWin && 'symlinks need privileges on Windows', timeout: 30_000 }, async () => {
    const src = repo();
    const r = repo();
    g(r, 'config', 'filter.outer.clean', 'cat');
    const nested = path.join(r, 'nested');
    mkdirSync(nested);
    g(nested, 'init', '-q');
    const links = ['s1', 's2', 's3'];
    for (const dir of [r, nested]) {
      for (const s of links) g(dir, 'submodule', 'add', '-q', pathToFileURL(src).href, s);
      g(dir, 'commit', '-qm', 'subs');
      for (const s of links) {
        rmSync(path.join(dir, s), { recursive: true, force: true });
        symlinkSync(r, path.join(dir, s));
      }
    }
    assert.deepEqual((await configuredFilters(r)).filter((f) => /outer|in /.test(f)), ['outer']);
    const scope = await resolveScope(r, code);
    const states = await submoduleStates(r, scope.base_commit, false);
    assert.deepEqual(states.map((s) => s.state), links.map(() => 'not initialized'));
    // Newer git refuses to diff such a path (a scope error); older git shows the link.
    await takeSnapshot(r, scope).catch((e) => assert.ok(e instanceof ScopeError, e.stack));
  });

  test('snapshotting leaves a submodule index untouched', async () => {
    const { r, sub } = withSubmodule();
    const idx = path.resolve(sub, g(sub, 'rev-parse', '--git-path', 'index'));
    const past = new Date(Date.now() - 3600_000);
    utimesSync(path.join(sub, 'a.txt'), past, past);
    const before = readFileSync(idx);
    await takeSnapshot(r, await resolveScope(r, code));
    assert.deepEqual(readFileSync(idx), before);
  });
});

describe('read-only git', () => {
  test('snapshotting leaves .git/index untouched even with stat-dirty files', async () => {
    const r = repo();
    const idx = path.join(r, '.git', 'index');
    const before = readFileSync(idx);
    const mtime = statSync(idx).mtimeMs;
    // Same content, clearly different mtime: git would normally refresh the index.
    // Set explicitly, because git may compare whole seconds only.
    const past = new Date(Date.now() - 3600_000);
    utimesSync(path.join(r, 'a.txt'), past, past);
    const snap = await takeSnapshot(r, await resolveScope(r, code));
    assert.deepEqual(readFileSync(idx), before);
    assert.equal(statSync(idx).mtimeMs, mtime);
    assert.ok(nothingToReview(snap.fingerprint), 'a new timestamp alone is not a change');
  });

  test('an edit with the same size and timestamp as the index entry is still seen', async () => {
    const r = repo();
    const file = path.join(r, 'a.txt');
    const t = Math.floor(Date.now() / 1000) - 3600;
    g(r, 'config', 'core.trustctime', 'false');
    utimesSync(file, t, t);
    g(r, 'update-index', '--refresh');
    utimesSync(path.join(r, '.git', 'index'), t, t);
    w(r, 'a.txt', 'two\n');
    utimesSync(file, t, t);
    assert.ok(!nothingToReview(await repoFingerprint(r, await resolveScope(r, code))));
  });

  test('a configured text-conversion program and filesystem monitor are not run', { skip: isWin && 'shell scripts' }, async () => {
    const r = repo();
    const marker = path.join(r, '..', `ran${n++}`);
    const script = path.join(tmp, `helper${n++}.sh`);
    writeFileSync(script, `#!/bin/sh\necho ran >> "${marker}"\ncat "$1" 2>/dev/null\n`);
    chmodSync(script, 0o755);
    w(r, '.gitattributes', '*.txt diff=conv\n');
    g(r, 'add', '-A');
    g(r, 'commit', '-qm', 'attrs');
    g(r, 'config', 'diff.conv.textconv', script);
    g(r, 'config', 'core.fsmonitor', script);
    w(r, 'a.txt', 'changed\n');
    await takeSnapshot(r, await resolveScope(r, code));
    assert.equal(existsSync(marker), false, 'helper must not run');
  });

  test('a partial clone with a missing object: no fetch, no object writes, scope error', async () => {
    const src = repo();
    g(src, 'config', 'uploadpack.allowFilter', 'true');
    w(src, 'a.txt', 'two\n');
    g(src, 'commit', '-qam', 'two');
    const clone = path.join(tmp, `partial${n++}`);
    g(tmp, 'clone', '-q', '--filter=blob:none', pathToFileURL(src).href, clone);
    const objects = () => g(clone, 'count-objects', '-v');
    const before = objects();
    const scope = { mode: 'code', base_ref: 'HEAD~1', base_commit: g(clone, 'rev-parse', 'HEAD~1'), head: g(clone, 'rev-parse', 'HEAD'), unborn: false };
    await assert.rejects(repoFingerprint(clone, scope), ScopeError);
    assert.equal(objects(), before);
  });
});
