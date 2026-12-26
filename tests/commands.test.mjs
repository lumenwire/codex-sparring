// Command tests (init, round, finalize) with the fake codex: spec sections 3, 4, 7, 9; test list in 10.1.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, realpathSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cmdInit, cmdRound, cmdFinalize, acquireLock, managedConfig } from '../plugins/codex-sparring/skills/review/scripts/run_round.mjs';

const isWin = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake', 'codex.mjs');
const SCRIPT = path.join(HERE, '..', 'plugins', 'codex-sparring', 'skills', 'review', 'scripts', 'run_round.mjs');
const GENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const launcher = { command: process.execPath, prefixArgs: [FAKE] };

let tmp;
let n = 0;
let codexHome;
let codexBin; // CODEX_BIN for tests that start the script as a process
before(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'cs-cmd-'));
  codexHome = path.join(tmp, 'codex-home');
  mkdirSync(codexHome);
  codexBin = isWin ? fakeNpmInstall(path.join(tmp, 'npm')) : FAKE;
});
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Windows cannot start the fake directly: lay it out like a global npm install and return codex.cmd. */
function fakeNpmInstall(dir) {
  const bin = path.join(dir, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'codex.js'), `import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`);
  const shim = path.join(dir, 'codex.cmd');
  writeFileSync(shim, '@exit /b 1\r\n'); // the runner must never start the .cmd itself
  return shim;
}
function g(cwd, ...args) {
  return execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, env: { ...process.env, ...GENV }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}
function repo() {
  const dir = path.join(tmp, `repo${n++}`);
  mkdirSync(dir);
  g(dir, 'init', '-q');
  writeFileSync(path.join(dir, 'a.js'), 'let x = 1;\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  return dir;
}
/** Script the fake for the next calls; returns a reader for its call log. */
function plan(steps) {
  const dir = path.join(tmp, `plan${n++}`);
  mkdirSync(dir);
  process.env.FAKE_CODEX_PLAN = path.join(dir, 'plan.json');
  process.env.FAKE_CODEX_LOG = path.join(dir, 'log.jsonl');
  writeFileSync(process.env.FAKE_CODEX_PLAN, JSON.stringify(steps));
  return () => (existsSync(process.env.FAKE_CODEX_LOG) ? readFileSync(process.env.FAKE_CODEX_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
}
const F = (id, severity, status = 'new') => ({ id, severity, status, title: `${id} title`, location: 'a.js:1', problem: `${id} problem`, suggestion: 's' });
const resp = (verdict, findings = [], rebuttals = []) => ({ verdict, summary: 's', findings, rebuttal_responses: rebuttals });
const deps = () => ({ launcher, env: { ...process.env, CODEX_HOME: codexHome } });
const out = () => path.join(tmp, `out${n++}`);
function decide(runDir, round, map, other_changes = '') {
  const findings = {};
  for (const [id, decision] of Object.entries(map)) findings[id] = { decision, note: `${decision}: note` };
  writeFileSync(path.join(runDir, `decisions-${round}.json`), JSON.stringify({ round, findings, other_changes }));
}

beforeEach(() => {
  delete process.env.FAKE_CODEX_VERSION;
});

describe('full loop', () => {
  test('code review: changes requested, fix, approve, clean; sessions and run folder deleted', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'let x = 2;\n');
    const log = plan([
      { thread: 'T1', response: resp('changes_requested', [F('F1', 'major')]) },
      { thread: 'T1', response: resp('approve', []) },
    ]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'Goal: change x.' }, deps());
    assert.equal(init.status, 'ready');
    assert.equal(readFileSync(path.join(init.run_dir, 'context.md'), 'utf8'), 'Goal: change x.');

    const r1 = await cmdRound(init.run_dir);
    assert.deepEqual([r1.status, r1.verdict, r1.stop], ['ok', 'changes_requested', 'continue']);
    writeFileSync(path.join(r, 'a.js'), 'let x = 3;\n'); // the fix
    decide(init.run_dir, 1, { F1: 'fixed' });
    const r2 = await cmdRound(init.run_dir);
    assert.deepEqual([r2.verdict, r2.stop], ['approve', 'approve']);

    const fin = await cmdFinalize(init.run_dir);
    assert.equal(fin.status, 'clean');
    assert.deepEqual(fin.findings.map((f) => [f.id, f.outcome]), [['F1', 'fixed']]);
    assert.equal(fin.calls, 2);
    assert.equal(existsSync(init.run_dir), false, 'run folder deleted');
    const calls = log();
    assert.deepEqual(calls.at(-1).argv, ['delete', '--force', 'T1'], 'session deleted');
    // Round 1 fresh, round 2 resumed with options before resume; the prompt carries the follow-up.
    assert.ok(!calls[0].argv.includes('resume'));
    assert.deepEqual(calls[1].argv.slice(-3), ['resume', 'T1', '-']);
    assert.match(calls[1].stdin, /## Fixed \(author claims\)\n- F1: fixed: note/);
    assert.match(calls[0].stdin, /Role: code reviewer[\s\S]*Goal: change x\.[\s\S]*## What to review/);
  });

  test('plan review from conversation text: plan.md is the editable source; an edit after approval voids it', async () => {
    const r = repo();
    plan([{ thread: 'P1', response: resp('approve', []) }]);
    const o = out();
    const init = await cmdInit({ mode: 'plan', repo: r, out: o, keep: true }, { context: 'Plan for x.', plan_text: '1. change x' }, deps());
    const src = path.join(init.run_dir, 'plan.md');
    assert.equal(readFileSync(src, 'utf8'), '1. change x');
    const r1 = await cmdRound(init.run_dir);
    assert.equal(r1.stop, 'approve');
    assert.ok(existsSync(path.join(init.run_dir, 'plan-copy-1.md')));
    writeFileSync(src, '1. change x\n2. and y');
    const fin = await cmdFinalize(init.run_dir);
    assert.equal(fin.status, 'unverified changes');
    assert.equal(existsSync(init.run_dir), true, '--keep keeps the folder');
  });

  test('a conversation-only plan is returned by finalize before cleanup deletes it', async () => {
    const r = repo();
    plan([
      { thread: 'P1', response: resp('changes_requested', [F('F1', 'major')]) },
      { thread: 'P1', response: resp('approve', []) },
    ]);
    const init = await cmdInit({ mode: 'plan', repo: r, out: out() }, { context: 'c', plan_text: 'old' }, deps());
    await cmdRound(init.run_dir);
    writeFileSync(path.join(init.run_dir, 'plan.md'), 'revised');
    decide(init.run_dir, 1, { F1: 'fixed' });
    await cmdRound(init.run_dir);
    const fin = await cmdFinalize(init.run_dir);
    assert.deepEqual([fin.status, fin.plan], ['clean', 'revised']);
    assert.equal(existsSync(init.run_dir), false);
  });

  test('a conversation-only plan is returned when the run folder is reached through a symlink', async () => {
    const r = repo();
    plan([{ thread: 'P1', response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'plan', repo: r, out: out() }, { context: 'c', plan_text: 'approved' }, deps());
    const alias = path.join(tmp, `alias${n++}`);
    symlinkSync(path.dirname(init.run_dir), alias, 'junction'); // on Windows a junction, which needs no privileges
    const runDir = path.join(alias, path.basename(init.run_dir));
    await cmdRound(runDir);
    const fin = await cmdFinalize(runDir);
    assert.deepEqual([fin.status, fin.plan], ['clean', 'approved']);
  });

  test('finalize returns the plan it computed the status from, even if the file changes meanwhile', { skip: isWin && 'shell scripts' }, async () => {
    const r = repo();
    plan([{ thread: 'P1', response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'plan', repo: r, out: out() }, { context: 'c', plan_text: 'approved' }, deps());
    await cmdRound(init.run_dir);
    // A clean filter runs during the snapshot, after finalize has read the plan.
    const script = path.join(tmp, `edit${n++}.sh`);
    const ran = `${script}.ran`;
    writeFileSync(script, `#!/bin/sh\necho edited > "${path.join(init.run_dir, 'plan.md')}"\ntouch "${ran}"\ncat\n`, { mode: 0o755 });
    g(r, 'config', 'filter.edit.clean', script);
    writeFileSync(path.join(r, '.git', 'info', 'attributes'), '*.js filter=edit\n');
    const past = new Date(Date.now() - 3600_000);
    utimesSync(path.join(r, 'a.js'), past, past);
    const fin = await cmdFinalize(init.run_dir);
    assert.ok(existsSync(ran), 'the plan file was edited during finalize');
    assert.deepEqual([fin.status, fin.plan], ['clean', 'approved']);
  });

  test('sessions that could not be deleted are reported', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    plan([{ thread: 'T1', response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps());
    await cmdRound(init.run_dir);
    process.env.FAKE_CODEX_DELETE_EXIT = '1';
    try {
      const fin = await cmdFinalize(init.run_dir);
      assert.deepEqual([fin.cleanup.sessions_deleted, fin.cleanup.sessions_not_deleted], [0, ['T1']]);
    } finally {
      delete process.env.FAKE_CODEX_DELETE_EXIT;
    }
  });

  test('cap reached with a maintained major in plan mode -> disputed', async () => {
    const r = repo();
    const planFile = path.join(tmp, `plan${n++}.md`);
    writeFileSync(planFile, 'the plan');
    plan([
      { thread: 'P', response: resp('changes_requested', [F('F1', 'major')]) },
      { thread: 'P', response: resp('changes_requested', [F('F1', 'major', 'still_open')], [{ finding_id: 'F1', response: 'maintain', reason: 'still wrong' }]) },
    ]);
    const init = await cmdInit({ mode: 'plan', repo: r, plan: planFile, out: out() }, { context: 'c' }, deps());
    await cmdRound(init.run_dir);
    decide(init.run_dir, 1, { F1: 'rejected' });
    const r2 = await cmdRound(init.run_dir);
    assert.equal(r2.stop, 'cap');
    await assert.rejects(cmdRound(init.run_dir), /already stopped/);
    await assert.rejects(cmdFinalize(init.run_dir), /needs decisions-2\.json/);
    decide(init.run_dir, 2, { F1: 'rejected' });
    const fin = await cmdFinalize(init.run_dir);
    assert.equal(fin.status, 'disputed');
  });
});

describe('init', () => {
  test('empty diff exits with "nothing to review" and creates no run folder', async () => {
    const r = repo();
    const o = out();
    const res = await cmdInit({ mode: 'code', repo: r, out: o }, { context: 'c' }, deps());
    assert.equal(res.status, 'nothing to review');
    assert.equal(existsSync(o), false);
  });

  test('--out with user files: a fresh child folder; cleanup deletes only that folder', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const o = out();
    mkdirSync(o);
    writeFileSync(path.join(o, 'mine.txt'), 'user file');
    plan([{ thread: 'T', response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'code', repo: r, out: o }, { context: 'c' }, deps());
    assert.equal(path.dirname(init.run_dir), realpathSync.native(o));
    await cmdRound(init.run_dir);
    await cmdFinalize(init.run_dir);
    assert.deepEqual(readdirSync(o), ['mine.txt']);
  });

  test('--out inside the repo, also through a symlink, is refused', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    await assert.rejects(cmdInit({ mode: 'code', repo: r, out: path.join(r, 'runs') }, { context: 'c' }, deps()), /inside the reviewed repo/);
    if (!isWin) {
      const link = path.join(tmp, `link${n++}`);
      symlinkSync(r, link);
      await assert.rejects(cmdInit({ mode: 'code', repo: r, out: path.join(link, 'runs') }, { context: 'c' }, deps()), /inside the reviewed repo/);
    }
  });

  test('an --input file inside the repo is refused, also through a symlink', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    await assert.rejects(cmdInit({ mode: 'code', repo: r, input: path.join(r, 'input.json') }, { context: 'c' }, deps()), /--input file is inside the reviewed repo/);
    if (!isWin) {
      const link = path.join(tmp, `link${n++}`);
      symlinkSync(r, link);
      await assert.rejects(cmdInit({ mode: 'code', repo: r, input: path.join(link, 'input.json') }, { context: 'c' }, deps()), /--input file is inside the reviewed repo/);
    }
  });

  test('a repo folder whose name starts with two dots counts as inside the repo', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    await assert.rejects(cmdInit({ mode: 'code', repo: r, out: path.join(r, '..reviews') }, { context: 'c' }, deps()), /inside the reviewed repo/);
    await assert.rejects(cmdInit({ mode: 'code', repo: r, input: path.join(r, '..reviews', 'i.json') }, { context: 'c' }, deps()), /--input file is inside the reviewed repo/);
  });

  test('only the user can open the run folder', { skip: isWin && 'POSIX modes' }, async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const old = process.umask(0o022);
    try {
      const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps());
      assert.equal(statSync(init.run_dir).mode & 0o777, 0o700);
    } finally {
      process.umask(old);
    }
  });

  test('a Codex older than the minimum is refused', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    process.env.FAKE_CODEX_VERSION = '0.171.0';
    await assert.rejects(cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps()), /older than the supported minimum/);
  });

  test('a global AGENTS.md is detected and reported', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const home = path.join(tmp, `home${n++}`);
    mkdirSync(home);
    writeFileSync(path.join(home, 'AGENTS.md'), 'be nice');
    const res = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, { launcher, env: { ...process.env, CODEX_HOME: home } });
    assert.equal(res.notes.global_agents, path.join(home, 'AGENTS.md'));
  });

  test('a configured clean filter is listed', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    g(r, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f');
    const res = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps());
    assert.deepEqual(res.notes.filters, ['lfs']);
  });

  test('a filter configured only in a nested repository or submodule is listed with its path', async () => {
    const r = repo();
    const sub = repo();
    g(r, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', pathToFileURL(sub).href, 'sub');
    g(path.join(r, 'sub'), 'config', 'filter.s.clean', 'cat');
    const nested = path.join(r, 'nested');
    mkdirSync(nested);
    g(nested, 'init', '-q');
    g(nested, 'config', 'filter.n.process', 'cat');
    g(r, 'config', 'filter.lfs.clean', 'cat');
    const res = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps());
    assert.deepEqual(res.notes.filters.filter((f) => f.includes('(in ')), ['n (in nested)', 's (in sub)']);
    assert.ok(res.notes.filters.includes('lfs'));
  });

  test('usage errors: missing context, plan source conflicts, rounds out of range', async () => {
    const r = repo();
    await assert.rejects(cmdInit({ mode: 'code', repo: r }, { context: '' }, deps()), /non-empty "context"/);
    await assert.rejects(cmdInit({ mode: 'plan', repo: r }, { context: 'c' }, deps()), /exactly one of --plan/);
    await assert.rejects(cmdInit({ mode: 'code', repo: r, rounds: '7' }, { context: 'c' }, deps()), /--rounds must be 1\.\.6/);
  });
});

describe('round', () => {
  async function started(steps, extra = {}) {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const log = plan(steps);
    const init = await cmdInit({ mode: 'code', repo: r, out: out(), ...extra }, { context: 'Goal.' }, deps());
    return { r, log, runDir: init.run_dir };
  }

  test('missing or invalid decisions file is refused before any Codex call', async () => {
    const { runDir, log } = await started([{ thread: 'T', response: resp('changes_requested', [F('F1', 'major')]) }]);
    await cmdRound(runDir);
    await assert.rejects(cmdRound(runDir), /cannot read .*decisions-1\.json/);
    writeFileSync(path.join(runDir, 'decisions-1.json'), JSON.stringify({ round: 1, findings: {} }));
    await assert.rejects(cmdRound(runDir), (e) => /F1: open finding has no decision/.test(e.message) && /other_changes is required/.test(e.message));
    assert.equal(log().length, 1, 'no second Codex call');
  });

  test('a --base run whose resume fails: the fresh prompt has the frozen base and the full finding text', async () => {
    const r = repo();
    g(r, 'checkout', '-qb', 'feature');
    writeFileSync(path.join(r, 'b.js'), 'new');
    g(r, 'add', '-A');
    g(r, 'commit', '-qm', 'feature');
    const base = g(r, 'merge-base', 'main', 'HEAD');
    const log = plan([
      { thread: 'T1', response: resp('changes_requested', [F('F1', 'major')]) },
      { exit: 1, events: false },
      { thread: 'T2', response: resp('changes_requested', [F('F1', 'major', 'still_open')], [{ finding_id: 'F1', response: 'maintain', reason: 'no' }]) },
    ]);
    const init = await cmdInit({ mode: 'code', repo: r, base: 'main', out: out() }, { context: 'Goal.' }, deps());
    await cmdRound(init.run_dir);
    decide(init.run_dir, 1, { F1: 'rejected' });
    const r2 = await cmdRound(init.run_dir);
    assert.equal(r2.attempts, 2);
    const calls = log();
    assert.ok(calls[1].argv.includes('resume'));
    assert.ok(!calls[2].argv.includes('resume'), 'fallback is a fresh session');
    assert.match(calls[2].stdin, new RegExp(`git diff ${base}`));
    assert.match(calls[2].stdin, /Findings ledger[\s\S]*"problem": "F1 problem"/);
    assert.match(calls[2].stdin, /## Rejected[\s\S]*F1: rejected: note/);
  });

  test('HEAD moved between rounds -> error, no Codex call', async () => {
    const { r, runDir, log } = await started([{ thread: 'T', response: resp('changes_requested', [F('F1', 'major')]) }]);
    await cmdRound(runDir);
    decide(runDir, 1, { F1: 'fixed' });
    g(r, 'commit', '-qam', 'user commits mid-run');
    const res = await cmdRound(runDir);
    assert.equal(res.status, 'error');
    assert.match(res.error, /head_moved/);
    assert.equal(log().length, 1);
    const fin = await cmdFinalize(runDir);
    assert.equal(fin.status, 'error');
    assert.equal(fin.cleanup.run_dir_deleted, false, 'kept for diagnosis');
  });

  test('two overlapping commands: the second is refused before any Codex call', async () => {
    const { runDir, log } = await started([{ thread: 'T', response: resp('approve', []) }]);
    const lock = await acquireLock(runDir);
    await assert.rejects(cmdRound(runDir), /run is locked/);
    await lock.release();
    assert.equal(log().length, 0);
  });

  test('an abandoned lock is recovered and recorded', async () => {
    const { runDir } = await started([{ thread: 'T', response: resp('approve', []) }]);
    await acquireLock(runDir, { pid: 2 ** 22 + 12345 }); // a pid that does not exist
    const res = await cmdRound(runDir);
    assert.equal(res.status, 'ok');
    const ledger = JSON.parse(readFileSync(path.join(runDir, 'ledger.json'), 'utf8'));
    assert.equal(ledger.recovered.length, 1);
  });

  test('attempts reserved before a crash count toward the 2 per round', async () => {
    const crash = (runDir, attempt) => {
      const file = path.join(runDir, 'ledger.json');
      const ledger = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...ledger, calls: attempt, pending: { round: 1, attempt, kind: 'fresh' } }));
      writeFileSync(path.join(runDir, `round-1-${attempt}.events.jsonl`), JSON.stringify({ type: 'thread.started', thread_id: 'CRASHED' }) + '\n');
      return acquireLock(runDir, { pid: 2 ** 22 + 12345 });
    };
    const one = await started([{ thread: 'T', response: resp('approve', [F('F1', 'major')]) }]);
    await crash(one.runDir, 1);
    const res = await cmdRound(one.runDir);
    assert.equal(res.status, 'error');
    assert.match(res.error, /attempt 1: the runner was interrupted; attempt 2: .*approve with an open blocker/);
    assert.equal(one.log().length, 1, 'one attempt was left');
    const ledger = JSON.parse(readFileSync(path.join(one.runDir, 'ledger.json'), 'utf8'));
    assert.deepEqual([ledger.calls, ledger.threads], [2, ['CRASHED', 'T']]);

    const two = await started([{ thread: 'T', response: resp('approve', []) }]);
    await crash(two.runDir, 2);
    assert.equal((await cmdRound(two.runDir)).status, 'error');
    assert.equal(two.log().length, 0, 'no attempt was left');
    assert.equal((await cmdFinalize(two.runDir)).status, 'error');
  });

  test('Codex cannot be started -> two failed attempts, then finalize reports the error', async () => {
    const { runDir } = await started([]);
    const file = path.join(runDir, 'run.json');
    const run = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...run, launcher: { command: path.join(tmp, 'gone'), prefixArgs: [] } }));
    const res = await cmdRound(runDir);
    assert.deepEqual([res.status, res.attempts], ['error', 2]);
    assert.match(res.error, /attempt 1: could not start Codex.*attempt 2: could not start Codex/);
    assert.equal((await cmdFinalize(runDir)).status, 'error');
  });

  test('an event log that cannot be written stops Codex and ends in an error finalize can report', async () => {
    const { runDir, log } = await started([{ thread: 'T', response: resp('approve', []), sleep: 20000 }]);
    mkdirSync(path.join(runDir, 'round-1-1.events.jsonl'));
    const t0 = Date.now();
    const res = await cmdRound(runDir);
    assert.equal(res.status, 'error');
    assert.match(res.error, /could not write the event log/);
    assert.ok(Date.now() - t0 < 15000, 'Codex was stopped, not waited for');
    assert.ok(log().length <= 1, 'no second call');
    assert.equal((await cmdFinalize(runDir)).status, 'error');
  });

  test('a snapshot that cannot be taken -> error without a Codex call, then finalize reports it', async () => {
    const { runDir, log } = await started([{ thread: 'T', response: resp('approve', []) }]);
    const file = path.join(runDir, 'run.json');
    const run = JSON.parse(readFileSync(file, 'utf8'));
    run.scope.base_commit = '1'.repeat(40);
    writeFileSync(file, JSON.stringify(run));
    const res = await cmdRound(runDir);
    assert.equal(res.status, 'error');
    assert.match(res.error, /git diff/);
    assert.equal(log().length, 0);
    assert.equal((await cmdFinalize(runDir)).status, 'error');
  });

  test('unborn branch: the prompt covers staged files as well as untracked ones', async () => {
    const r = path.join(tmp, `repo${n++}`);
    mkdirSync(r);
    g(r, 'init', '-q');
    writeFileSync(path.join(r, 'a.js'), 'new');
    g(r, 'add', '-A');
    const log = plan([{ thread: 'T', response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'c' }, deps());
    await cmdRound(init.run_dir);
    assert.match(log()[0].stdin, new RegExp(`git diff ${init.scope.base_commit}[^\n]*untracked files`));
  });

  test('an invalid response twice -> error after exactly 2 calls', async () => {
    const { runDir, log } = await started([{ thread: 'T', response: resp('approve', [F('F1', 'major')]) }]);
    const res = await cmdRound(runDir);
    assert.equal(res.status, 'error');
    assert.match(res.error, /approve with an open blocker or major/);
    assert.equal(log().length, 2);
    assert.match(log()[1].stdin, /failed validation/);
  });
});

describe('CLI', () => {
  test('init reads JSON from stdin and prints one JSON object; bad arguments exit 1', () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const env = { ...process.env, CODEX_BIN: codexBin, CODEX_HOME: codexHome };
    const ok = spawnSync(process.execPath, [SCRIPT, 'init', '--mode', 'code', '--repo', r, '--out', out()], { input: JSON.stringify({ context: 'c' }), env });
    const res = JSON.parse(ok.stdout.toString());
    assert.equal(ok.status, 0, ok.stdout.toString());
    assert.equal(res.status, 'ready');
    const bad = spawnSync(process.execPath, [SCRIPT, 'init', '--bogus'], { input: '{}', env });
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout.toString()).kind, 'UsageError');
  });

  test('the script runs through a symlinked folder', () => {
    const link = path.join(tmp, `plugin${n++}`);
    symlinkSync(path.dirname(SCRIPT), link, 'junction');
    const res = spawnSync(process.execPath, [path.join(link, 'run_round.mjs'), 'init', '--bogus'], { input: '' });
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stdout.toString()).kind, 'UsageError');
  });

  test('init reads JSON from an --input file (a BOM is fine); a missing or invalid file exits 1', () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'changed');
    const env = { ...process.env, CODEX_BIN: codexBin, CODEX_HOME: codexHome };
    const input = path.join(tmp, `input${n++}.json`);
    writeFileSync(input, '\uFEFF' + JSON.stringify({ context: 'c' }));
    const run = (file) => spawnSync(process.execPath, [SCRIPT, 'init', '--mode', 'code', '--repo', r, '--out', out(), '--input', file], { input: '', env });
    const ok = run(input);
    assert.equal(ok.status, 0, ok.stdout.toString());
    assert.equal(JSON.parse(ok.stdout.toString()).status, 'ready');
    const missing = run(path.join(tmp, 'no-such-input.json'));
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stdout.toString()).error, /cannot read --input file/);
    writeFileSync(input, 'not json');
    const invalid = run(input);
    assert.equal(invalid.status, 1);
    assert.match(JSON.parse(invalid.stdout.toString()).error, /--input file must be a JSON object/);
  });
});

describe('managed configuration (Windows location)', () => {
  // The file is looked up through %ProgramData%, so the test runs on every system.
  const check = (text, file = ['OpenAI', 'Codex', 'requirements.toml']) => {
    const dir = path.join(tmp, `managed${n++}`);
    const f = path.join(dir, ...file);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, text);
    return managedConfig({ platform: 'win32', env: { ProgramData: dir, CODEX_HOME: dir } });
  };

  test('settings that override the isolation flags are detected; other settings are not', async () => {
    for (const t of ['[features]\nhooks = true\n', '[[hooks.SessionStart]]\n', '[mcp_servers.x]\n', '[features]\r\napps = true\r\n', '[features]\n"plugins"=true\n', 'features.apps = true\n', 'features = { apps = true }\n',
      '[skills]\ninclude_instructions = true\n', 'approval_policy = "on-request"\n', 'approval_policy = { granular = { rules = true } }\n', 'allowed_approval_policies = ["on-request"]\n', 'allowed_approval_policies = [\n  "untrusted", # not "never"\n  "on-request",\n]\n']) {
      const r = await check(t);
      assert.deepEqual([r.files.length, r.forcing], [1, true], t);
    }
    for (const t of ['[features]\napps = false\nplugins = false\n', '# apps = true\n', '[skills]\ninclude_instructions = false\n', 'approval_policy = "never"\n', "approval_policy = 'never'\n", '# approval_policy = "on-request"\n', 'allowed_approval_policies = [\n  "on-request",\n  "never",\n]\n', 'allowed_sandbox_modes = ["read-only"]\n']) {
      const r = await check(t);
      assert.deepEqual([r.files.length, r.forcing], [1, false], t);
    }
  });

  test('managed_config.toml in CODEX_HOME is not checked, since Codex ignores it on Windows', async () => {
    assert.deepEqual(await check('[mcp_servers.x]\n', ['managed_config.toml']), { files: [], forcing: false });
  });
});

describe('blind reviewer and the Windows sandbox setting', () => {
  test('an approve from a reviewer whose commands were all refused never ends as clean', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'let x = 2;\n');
    const log = plan([{ thread: 'T1', commands: 0, refused: 3, response: resp('approve', []) }]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'Goal.' }, deps());
    const r1 = await cmdRound(init.run_dir);
    assert.equal(r1.status, 'error');
    assert.match(r1.error, /attempt 1: no shell command completed successfully.*attempt 2: no shell command completed successfully/);
    assert.ok(r1.attempt_files.some((f) => f.endsWith('round-1-1.events.jsonl')) && r1.attempt_files.some((f) => f.endsWith('round-1-2.events.jsonl')));
    assert.equal(log().length, 2, 'one retry, never a third call');
    assert.match(log()[1].stdin, /no shell command completed successfully/);
    const fin = await cmdFinalize(init.run_dir);
    assert.equal(fin.status, 'error');
    assert.match(fin.stop.detail, /attempt 1: .*attempt 2: /);
  });

  test('round 1: an id from an earlier run is corrected on resume without new commands', async () => {
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'let x = 2;\n');
    const log = plan([
      { thread: 'T1', commands: 6, response: resp('changes_requested', [F('F3', 'major', 'still_open')]) },
      { thread: 'T1', commands: 0, response: resp('changes_requested', [F('F1', 'major')]) },
    ]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'Earlier run found F3.' }, deps());
    const r1 = await cmdRound(init.run_dir);
    assert.equal(r1.status, 'ok', r1.error);
    assert.equal(r1.attempts, 2);
    assert.deepEqual(r1.open_findings.map((f) => f.id), ['F1']);
    assert.match(log()[0].stdin, /ledger is empty: number your findings from F1/);
    assert.match(log()[1].stdin, /still_open on an unknown id/);
    assert.match(log()[1].stdin, /ledger is empty: number your findings from F1/);
  });

  test('windows.sandbox from the user config.toml is read and passed on every call', async () => {
    const { userWindowsSandbox } = await import('../plugins/codex-sparring/skills/review/scripts/run_round.mjs');
    const home = path.join(tmp, `home${n++}`);
    mkdirSync(home);
    const env = { CODEX_HOME: home };
    assert.equal(await userWindowsSandbox(env), null, 'no config.toml');
    writeFileSync(path.join(home, 'config.toml'), 'model = "x"\n[windows]\r\nsandbox = "elevated" # comment\n[other]\nsandbox = "no"\n');
    assert.equal(await userWindowsSandbox(env), 'elevated');
    writeFileSync(path.join(home, 'config.toml'), "windows.sandbox = 'unelevated'\n[profiles.a]\nwindows.sandbox = \"no\"\n");
    assert.equal(await userWindowsSandbox(env), 'unelevated');
    writeFileSync(path.join(home, 'config.toml'), '[other]\nwindows.sandbox = "no"\n[[arr]]\nsandbox = "no"\n');
    assert.equal(await userWindowsSandbox(env), null, 'only [windows] or top level count');

    writeFileSync(path.join(home, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
    const r = repo();
    writeFileSync(path.join(r, 'a.js'), 'let x = 2;\n');
    const log = plan([
      { thread: 'T1', response: resp('changes_requested', [F('F1', 'major')]) },
      { thread: 'T1', response: resp('approve', []) },
    ]);
    const init = await cmdInit({ mode: 'code', repo: r, out: out() }, { context: 'Goal.' }, { launcher, env: { ...process.env, CODEX_HOME: home } });
    assert.equal(init.notes.windows_sandbox, 'elevated');
    await cmdRound(init.run_dir);
    writeFileSync(path.join(r, 'a.js'), 'let x = 3;\n');
    decide(init.run_dir, 1, { F1: 'fixed' });
    await cmdRound(init.run_dir);
    const calls = log().filter((c) => c.argv[0] === 'exec');
    assert.equal(calls.length, 2);
    for (const c of calls) assert.ok(c.argv.includes('windows.sandbox="elevated"'), c.argv.join(' '));
  });
});

describe('doctor', () => {
  test('all checks pass with a supported Codex; notes for global AGENTS.md and project config', async () => {
    const r = repo();
    mkdirSync(path.join(r, '.codex'));
    const home = path.join(tmp, `home${n++}`);
    mkdirSync(home);
    writeFileSync(path.join(home, 'AGENTS.md'), 'x');
    const { cmdDoctor } = await import('../plugins/codex-sparring/skills/review/scripts/run_round.mjs');
    const res = await cmdDoctor({ repo: r }, { launcher, env: { ...process.env, CODEX_HOME: home } });
    const by = Object.fromEntries(res.checks.map((c) => [c.name, c]));
    assert.equal(res.status, 'ok', JSON.stringify(res.checks, null, 1));
    assert.equal(by['invocation:resume'].ok, true);
    assert.match(by.global_agents.detail, /is loaded during reviews/);
    assert.match(by.project_config.detail, /not loaded during reviews/);
  });

  test('an old Codex and a logged-out user are reported as problems', async () => {
    const { cmdDoctor } = await import('../plugins/codex-sparring/skills/review/scripts/run_round.mjs');
    process.env.FAKE_CODEX_VERSION = '0.170.0';
    process.env.FAKE_CODEX_LOGGED_OUT = '1';
    try {
      const res = await cmdDoctor({ repo: repo() }, { launcher, env: { ...process.env, CODEX_HOME: codexHome } });
      const by = Object.fromEntries(res.checks.map((c) => [c.name, c]));
      assert.equal(res.status, 'problems');
      assert.equal(by.codex.ok, false);
      assert.equal(by.login.ok, false);
    } finally {
      delete process.env.FAKE_CODEX_LOGGED_OUT;
    }
  });

  test('--probe makes one live call and fails when the reviewer cannot run a command', async () => {
    const { cmdDoctor } = await import('../plugins/codex-sparring/skills/review/scripts/run_round.mjs');
    const r = repo();
    const env = { ...process.env, CODEX_HOME: codexHome };
    let log = plan([{ commands: 1 }]);
    let by = Object.fromEntries((await cmdDoctor({ repo: r, probe: true }, { launcher, env })).checks.map((c) => [c.name, c]));
    assert.equal(by.read_probe.ok, true);
    const call = log().find((c) => c.argv[0] === 'exec');
    assert.ok(call.argv.includes('--ephemeral'));
    assert.equal(realpathSync.native(call.cwd), realpathSync.native(r));

    log = plan([{ commands: 0, refused: 2 }]);
    const res = await cmdDoctor({ repo: r, probe: true }, { launcher, env });
    by = Object.fromEntries(res.checks.map((c) => [c.name, c]));
    assert.equal(by.read_probe.ok, false);
    assert.equal(res.status, 'problems');

    log = plan([{ commands: 1 }]);
    const managed = { files: ['requirements.toml'], forcing: true };
    by = Object.fromEntries((await cmdDoctor({ repo: r, probe: true }, { launcher, env, managed })).checks.map((c) => [c.name, c]));
    assert.match(by.read_probe.detail, /^skipped/);
    assert.equal(log().filter((c) => c.argv[0] === 'exec').length, 0, 'no live call when isolation cannot be established');
    by = Object.fromEntries((await cmdDoctor({ repo: r, probe: true, allowUnisolated: true }, { launcher, env, managed })).checks.map((c) => [c.name, c]));
    assert.equal(by.read_probe.ok, true);

    log = plan([{ commands: 0 }]);
    by = Object.fromEntries((await cmdDoctor({ repo: r }, { launcher, env })).checks.map((c) => [c.name, c]));
    assert.equal(by.read_probe, undefined, 'no live call without --probe');
    assert.equal(log().filter((c) => c.argv[0] === 'exec').length, 0);
  });
});
