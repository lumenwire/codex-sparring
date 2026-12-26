// Launch tests: spec sections 4.1 (lock), 4.2 (launching, attempts); test list in 10.1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, copyFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCodexArgs,
  buildProbeArgs,
  parseEvents,
  NO_COMMANDS,
  resolveCodex,
  resolveShim,
  runCodex,
  acquireLock,
  runAttempts,
  parseCodexVersion,
  compareVersions,
  MIN_CODEX_VERSION,
  LaunchError,
  LockError,
} from '../plugins/codex-sparring/skills/review/scripts/run_round.mjs';

const isWin = process.platform === 'win32';
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake', 'codex.mjs');
let tmp;
before(() => (tmp = mkdtempSync(path.join(tmpdir(), 'cs-launch-'))));
after(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A fake launcher with a scripted plan; returns { launcher, log() }. */
function fake(plan) {
  const dir = path.join(tmp, `f${n++}`);
  mkdirSync(dir);
  const planFile = path.join(dir, 'plan.json');
  writeFileSync(planFile, JSON.stringify(plan));
  const logFile = path.join(dir, 'log.jsonl');
  process.env.FAKE_CODEX_PLAN = planFile;
  process.env.FAKE_CODEX_LOG = logFile;
  return {
    dir,
    launcher: { command: process.execPath, prefixArgs: [FAKE] },
    log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
  };
}

describe('argument builder', () => {
  const base = { schemaPath: '/s.json', outputPath: '/o.json' };

  test('fresh and resumed forms; options, including isolation flags, come before resume', () => {
    const fresh = buildCodexArgs({ kind: 'fresh', ...base, model: 'gpt-5', effort: 'high' });
    const isolation = ['--ignore-user-config', '--ignore-rules', '-c', 'features.hooks=false', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'skills.include_instructions=false', '-c', 'approval_policy="never"'];
    assert.deepEqual(fresh.slice(0, 5 + isolation.length), ['exec', '--json', '--sandbox', 'read-only', ...isolation, '--output-schema']);
    assert.equal(fresh.at(-1), '-');
    assert.ok(!fresh.includes('resume'));
    const resumed = buildCodexArgs({ kind: 'resume', threadId: 'T1', ...base });
    const r = resumed.indexOf('resume');
    assert.deepEqual(resumed.slice(r), ['resume', 'T1', '-']);
    for (const opt of ['--sandbox', ...isolation.filter((a) => a !== '-c'), '--output-schema', '-o']) {
      assert.ok(resumed.indexOf(opt) < r, `${opt} before resume`);
    }
  });

  test('the user\'s windows.sandbox setting is carried over, before resume', () => {
    const resumed = buildCodexArgs({ kind: 'resume', threadId: 'T1', ...base, windowsSandbox: 'elevated' });
    const c = resumed.indexOf('windows.sandbox="elevated"');
    assert.ok(c > 0 && resumed[c - 1] === '-c');
    assert.ok(c < resumed.indexOf('resume'));
    assert.ok(!buildCodexArgs({ kind: 'fresh', ...base }).some((a) => a.startsWith('windows.')), 'nothing added without the setting');
    assert.throws(() => buildCodexArgs({ kind: 'fresh', ...base, windowsSandbox: 'x" -c y' }), LaunchError);
  });

  test('the doctor probe is ephemeral, isolated and read-only', () => {
    const a = buildProbeArgs({ windowsSandbox: 'elevated' });
    for (const opt of ['--ephemeral', '--ignore-user-config', '--ignore-rules', 'features.hooks=false', 'features.apps=false', 'features.plugins=false', 'skills.include_instructions=false', 'approval_policy="never"', 'windows.sandbox="elevated"']) assert.ok(a.includes(opt), opt);
    assert.deepEqual(a.slice(0, 4), ['exec', '--json', '--sandbox', 'read-only']);
    assert.equal(a.at(-1), '-');
  });

  test('unsafe model or effort values are refused', () => {
    assert.throws(() => buildCodexArgs({ kind: 'fresh', ...base, model: 'x; rm -rf /' }), LaunchError);
    assert.throws(() => buildCodexArgs({ kind: 'fresh', ...base, effort: 'high"' }), LaunchError);
  });
});

describe('resolving Codex', () => {
  test('CODEX_BIN must be an absolute path to a file', () => {
    assert.throws(() => resolveCodex({ env: { CODEX_BIN: 'codex' }, exists: () => true }), /absolute path/);
    const abs = isWin ? 'C:\\tools\\codex.exe' : '/opt/codex';
    assert.deepEqual(resolveCodex({ env: { CODEX_BIN: abs }, platform: isWin ? 'win32' : 'linux', exists: () => true }), { command: abs, prefixArgs: [] });
  });

  test('Windows PATH search respects PATHEXT and resolves the npm .cmd shim to node + codex.js', () => {
    const files = new Set(['C:\\npm\\codex.cmd', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js']);
    const exists = (p) => files.has(path.win32.normalize(p));
    const r = resolveCodex({ env: { PATH: 'C:\\other;C:\\npm', PATHEXT: '.EXE;.CMD' }, platform: 'win32', exists, nodePath: 'C:\\node\\node.exe' });
    assert.equal(r.command, 'C:\\node\\node.exe');
    assert.equal(path.win32.normalize(r.prefixArgs[0]), 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
  });

  test('an unknown .cmd shim stops with the CODEX_BIN message', () => {
    assert.throws(() => resolveCodex({ env: { PATH: 'C:\\x', PATHEXT: '.CMD' }, platform: 'win32', exists: (p) => p.toLowerCase().endsWith('codex.cmd') }), /Set CODEX_BIN/);
  });

  test('Codex missing gives install instructions', () => {
    assert.throws(() => resolveCodex({ env: { PATH: '/nowhere' }, platform: 'linux', exists: () => false }), /npm i -g @openai\/codex/);
  });

  test('a real npm-style shim layout resolves on this system', () => {
    const dir = path.join(tmp, 'npm prefix');
    mkdirSync(path.join(dir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    copyFileSync(FAKE, path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    writeFileSync(path.join(dir, 'codex.cmd'), '@echo off\r\n');
    const r = resolveShim(path.join(dir, 'codex.cmd'));
    assert.equal(r.command, process.execPath);
    assert.ok(existsSync(r.prefixArgs[0]));
  });

  test('version parsing and minimum', () => {
    assert.equal(parseCodexVersion('codex-cli 0.172.0\n'), '0.172.0');
    assert.ok(compareVersions('0.171.9', MIN_CODEX_VERSION) < 0);
    assert.ok(compareVersions('0.180.0', MIN_CODEX_VERSION) > 0);
  });
});

describe('running Codex (fake binary)', () => {
  const weird = isWin ? 'dir with spaces & ^ % ünï' : 'dir with spaces & ^ % "quote" ünï';

  test('arguments with spaces, Unicode and shell metacharacters arrive exactly; stdin is delivered and closed', async () => {
    const f = fake([{ thread: 'T1', response: { verdict: 'approve' } }]);
    const dir = path.join(f.dir, weird);
    mkdirSync(dir);
    const args = buildCodexArgs({ kind: 'fresh', schemaPath: path.join(dir, 'schema.json'), outputPath: path.join(dir, 'out.json'), effort: 'high' });
    const prompt = 'line 1\nline "2" & ^ % ünï\n'.repeat(2000); // larger than a pipe buffer
    const res = await runCodex({ launcher: f.launcher, args, cwd: dir, prompt, eventsPath: path.join(dir, 'events.jsonl') });
    assert.equal(res.code, 0);
    assert.equal(res.threadId, 'T1');
    const [call] = f.log();
    assert.deepEqual(call.argv, args);
    assert.equal(call.stdin, prompt, 'the fake only logs after stdin reached EOF');
    assert.equal(realpathSync.native(call.cwd), realpathSync.native(dir)); // macOS tmpdir is a symlink; Windows has 8.3 short names
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'out.json'), 'utf8')), { verdict: 'approve' });
  });

  test('startup failure is a LaunchError', async () => {
    const f = fake([{}]);
    await assert.rejects(
      runCodex({ launcher: { command: path.join(tmp, 'no-such-codex'), prefixArgs: [] }, args: [], cwd: tmp, prompt: '', eventsPath: path.join(f.dir, 'e.jsonl') }),
      LaunchError,
    );
  });

  test('a nonzero exit is reported', async () => {
    const f = fake([{ exit: 3, events: false }]);
    const res = await runCodex({ launcher: f.launcher, args: [], cwd: tmp, prompt: 'x', eventsPath: path.join(f.dir, 'e.jsonl') });
    assert.equal(res.code, 3);
    assert.equal(res.events, 0);
  });

  test('cancellation kills the process quickly and is reported as cancelled', async () => {
    const f = fake([{ sleep: 30000, thread: 'T1' }]);
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 300);
    const res = await runCodex({ launcher: f.launcher, args: [], cwd: tmp, prompt: 'x', eventsPath: path.join(f.dir, 'e.jsonl'), signal: ac.signal });
    assert.equal(res.cancelled, true);
    assert.ok(Date.now() - started < 10000, 'killed well before the 30 s sleep');
  });
});

describe('lock', () => {
  test('a second command is refused while the lock is held', async () => {
    const dir = mkdtempSync(path.join(tmp, 'lock-'));
    const l1 = await acquireLock(dir);
    await assert.rejects(acquireLock(dir), LockError);
    await l1.release();
    const l2 = await acquireLock(dir);
    await l2.release();
  });

  test('an abandoned lock on this host is removed and reported', async () => {
    const dir = mkdtempSync(path.join(tmp, 'lock-'));
    await acquireLock(dir, { pid: 999999 });
    const l = await acquireLock(dir, { alive: () => false });
    assert.equal(l.abandoned.pid, 999999);
    await l.release();
  });

  test('a lock from another host, or with a live owner, is never removed automatically', async () => {
    const dir = mkdtempSync(path.join(tmp, 'lock-'));
    await acquireLock(dir, { host: 'other-host', pid: 1 });
    await assert.rejects(acquireLock(dir, { alive: () => false }), /other-host/);
    const dir2 = mkdtempSync(path.join(tmp, 'lock-'));
    await acquireLock(dir2, { pid: 12345 });
    await assert.rejects(acquireLock(dir2, { alive: () => true }), LockError);
  });
});

describe('attempt table', () => {
  /** Build deps from a list of launch results; records every call. */
  function deps({ results, round = 2, threadId = 'T0', snaps, heads, valid = () => [] }) {
    const calls = [];
    const reserved = [];
    let snapI = 0;
    let headI = 0;
    return {
      calls,
      reserved,
      args: {
        round,
        threadId,
        reserve: async (kind) => reserved.push(kind),
        headMoved: async () => (heads ? heads[headI++] ?? false : false),
        snapshot: async () => (snaps ? snaps[snapI++] : 'S'),
        launch: async (a) => {
          calls.push(a);
          return results[calls.length - 1];
        },
        validate: valid,
      },
    };
  }
  const okRes = (extra = {}) => ({ code: 0, signal: null, events: 3, commands: 1, threadId: 'T0', response: { verdict: 'approve' }, ...extra });

  test('success on the first attempt', async () => {
    const d = deps({ results: [okRes()] });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, true);
    assert.equal(r.attempts, 1);
    assert.deepEqual(d.reserved, ['resume'], 'attempt reserved before launch');
  });

  test('round 1 starts fresh', async () => {
    const d = deps({ results: [okRes()], round: 1, threadId: null });
    await runAttempts(d.args);
    assert.equal(d.calls[0].kind, 'fresh');
  });

  test('resume fails before a response -> fresh session with the ledger', async () => {
    const d = deps({ results: [{ code: 1, events: 0, threadId: null }, okRes({ threadId: 'T9' })] });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, true);
    assert.deepEqual(d.calls.map((c) => [c.kind, Boolean(c.ledger)]), [['resume', false], ['fresh', true]]);
    assert.equal(r.threadId, 'T9');
  });

  test('failed check with a thread id -> resume that thread with the errors', async () => {
    let i = 0;
    const d = deps({ results: [okRes(), okRes()], valid: () => (i++ === 0 ? ['F1: duplicate id'] : []) });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, true);
    assert.equal(d.calls[1].kind, 'resume');
    assert.deepEqual(d.calls[1].errors, ['F1: duplicate id']);
  });

  test('empty output before any thread id exists -> fresh retry, not resume', async () => {
    const d = deps({ results: [{ code: 0, events: 0, threadId: null, response: null }, okRes({ threadId: 'T1' })], round: 1, threadId: null });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, true);
    assert.deepEqual(d.calls.map((c) => c.kind), ['fresh', 'fresh']);
    assert.equal(d.calls[1].ledger, true);
  });

  test('a nonzero exit after a valid approve is a failed attempt', async () => {
    const d = deps({ results: [okRes({ code: 1 }), okRes()] });
    const r = await runAttempts(d.args);
    assert.equal(r.attempts, 2);
    assert.match(d.calls[1].errors[0], /exited with code 1/);
  });

  test('files changed during the call -> result discarded, repeated as the second attempt', async () => {
    const d = deps({ results: [okRes(), okRes()], snaps: ['A', 'B', 'B', 'B'] });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, true);
    assert.equal(r.attempts, 2);
    assert.equal(d.calls[1].filesChanged, true);
  });

  test('an invalid or changed second attempt -> error, never a third call', async () => {
    const d = deps({ results: [okRes(), okRes(), okRes()], valid: () => ['bad'] });
    const r = await runAttempts(d.args);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'attempts_exhausted');
    assert.equal(d.calls.length, 2);
    const d2 = deps({ results: [okRes(), okRes(), okRes()], snaps: ['A', 'B', 'B', 'C'] });
    assert.equal((await runAttempts(d2.args)).reason, 'attempts_exhausted');
    assert.equal(d2.calls.length, 2);
  });

  test('cancelling the first attempt prevents a second launch', async () => {
    const d = deps({ results: [{ cancelled: true }, okRes()] });
    const r = await runAttempts(d.args);
    assert.deepEqual([r.ok, r.reason, r.attempts, d.calls.length], [false, 'cancelled', 1, 1]);
  });

  test('HEAD moved during a call stops the run and is never retried', async () => {
    const d = deps({ results: [okRes(), okRes()], heads: [false, true] });
    const r = await runAttempts(d.args);
    assert.deepEqual([r.ok, r.reason, d.calls.length], [false, 'head_moved', 1]);
  });
});

describe('read evidence per thread', () => {
  function run(results, { round = 1, threadId = null, snaps, valid } = {}) {
    const calls = [];
    let snapI = 0;
    let validI = 0;
    return runAttempts({
      round,
      threadId,
      reserve: async () => {},
      headMoved: async () => false,
      snapshot: async () => (snaps ? snaps[snapI++] : 'S'),
      launch: async (a) => {
        calls.push(a);
        return results[calls.length - 1];
      },
      validate: valid ?? (() => (validI++ === 0 ? ['F3: still_open on an unknown id'] : [])),
    }).then((r) => ({ r, calls }));
  }
  const res = (extra) => ({ code: 0, signal: null, events: 3, threadId: 'T1', response: { verdict: 'approve' }, ...extra });

  test('a corrective resume of a thread that already read the inputs needs no new command', async () => {
    const { r, calls } = await run([res({ commands: 6 }), res({ commands: 0 })]);
    assert.deepEqual([r.ok, r.attempts, r.threadId], [true, 2, 'T1']);
    assert.deepEqual(calls.map((c) => c.kind), ['fresh', 'resume']);
  });

  test('no command in either attempt of the same thread still fails', async () => {
    const { r, calls } = await run([res({ commands: 0 }), res({ commands: 0 })], { valid: () => [] });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'attempts_exhausted');
    assert.ok(calls[1].errors.includes(NO_COMMANDS));
    assert.match(r.detail, /attempt 2: no shell command completed successfully/);
  });

  test('the count does not carry over to a fresh thread after a failed resume', async () => {
    const { r, calls } = await run([{ code: 1, events: 0, commands: 3, threadId: null }, res({ commands: 0, threadId: 'T2' })], { round: 2, threadId: 'T0', valid: () => [] });
    assert.deepEqual(calls.map((c) => c.kind), ['resume', 'fresh']);
    assert.equal(r.ok, false);
    assert.match(r.detail, /attempt 2: no shell command completed successfully/);
  });

  test('a later-round resume does not count commands from earlier rounds', async () => {
    const { r } = await run([res({ commands: 0, threadId: 'T0' }), res({ commands: 0, threadId: 'T0' })], { round: 2, threadId: 'T0', valid: () => [] });
    assert.equal(r.ok, false);
    assert.match(r.detail, /no shell command completed successfully/);
  });

  test('files changed in attempt 1 -> the resume must run a command on the new state', async () => {
    const blind = await run([res({ commands: 4 }), res({ commands: 0 })], { snaps: ['A', 'B', 'B', 'B'], valid: () => [] });
    assert.equal(blind.r.ok, false);
    assert.match(blind.r.detail, /attempt 2: no shell command completed successfully/);
    const reverted = await run([res({ commands: 4 }), res({ commands: 0 })], { snaps: ['A', 'B', 'A', 'A'], valid: () => [] });
    assert.equal(reverted.r.ok, false, 'also when the edit was reverted');
    const { r, calls } = await run([res({ commands: 4 }), res({ commands: 1 })], { snaps: ['A', 'B', 'B', 'B'], valid: () => [] });
    assert.deepEqual([r.ok, r.attempts], [true, 2]);
    assert.equal(calls[1].kind, 'resume');
    assert.equal(calls[1].filesChanged, true);
  });

  test('files changed between two attempts -> earlier commands do not count', async () => {
    const { r } = await run([res({ commands: 4 }), res({ commands: 0 })], { snaps: ['A', 'A', 'B', 'B'] });
    assert.equal(r.ok, false);
    assert.match(r.detail, /attempt 2: no shell command completed successfully/);
  });

  test('attempts_exhausted lists the failure of every attempt', async () => {
    let i = 0;
    const { r } = await run([res({ commands: 6 }), res({ commands: 0 })], { valid: () => (i++ === 0 ? ['F3: still_open on an unknown id'] : ['F1: duplicate id']) });
    assert.equal(r.ok, false);
    assert.equal(r.detail, 'attempt 1: F3: still_open on an unknown id; attempt 2: F1: duplicate id');
  });
});

describe('did the reviewer look', () => {
  test('parseEvents counts only shell commands that completed with exit code 0', () => {
    const ev = (o) => JSON.stringify(o);
    const text = [
      ev({ type: 'thread.started', thread_id: 'T' }),
      ev({ type: 'item.started', item: { type: 'command_execution', status: 'in_progress' } }),
      ev({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, status: 'completed' } }),
      ev({ type: 'item.completed', item: { type: 'command_execution', exit_code: 1, status: 'failed' } }),
      ev({ type: 'item.completed', item: { type: 'agent_message', text: 'Execution policy rejected read-only commands' } }),
      ev({ type: 'turn.completed' }),
    ].join('\n');
    const r = parseEvents(text);
    assert.equal(r.commands, 1);
    assert.equal(r.threadId, 'T');
  });

  test('a valid approve with no successful command fails the attempt and is retried with the reason', async () => {
    const launches = [];
    const res = await runAttempts({
      round: 1,
      threadId: null,
      reserve: async () => {},
      headMoved: async () => false,
      snapshot: async () => 'S',
      launch: async (a) => {
        launches.push(a);
        return { code: 0, events: 3, commands: 0, threadId: 'T1', response: { verdict: 'approve', summary: '', findings: [], rebuttal_responses: [] } };
      },
      validate: () => [],
    });
    assert.equal(res.ok, false);
    assert.equal(launches.length, 2);
    assert.equal(launches[1].kind, 'resume');
    assert.ok(launches[1].errors.includes(NO_COMMANDS));
    assert.match(res.detail, /no shell command completed successfully/);
  });
});
