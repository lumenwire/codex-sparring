#!/usr/bin/env node
// codex-sparring runner. Specification: docs/spec.md.
// Commands: init, round, finalize (spec section 4.1).
// This file is one script by design (spec section 12); internals are exported for tests.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, realpathSync, statSync } from 'node:fs';
import { lstat, readlink, readFile, stat, open, unlink, mkdir, writeFile, realpath, rm, copyFile, mkdtemp, utimes } from 'node:fs/promises';
import { hostname, tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Protocol core: ledger, decisions, response checks, stop decision, final status.
// Pure functions, no I/O. Spec sections 4.1, 6, 7.2, 7.3.
// ---------------------------------------------------------------------------

export const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
export const DECISIONS = ['fixed', 'rejected', 'ask_user'];
const BLOCKING = new Set(['blocker', 'major']);

export function isBlocking(severity) {
  return BLOCKING.has(severity);
}

export function newLedger() {
  return {
    version: 1,
    rounds: [], // { round, verdict, attempts, thread_id, snapshot }
    findings: {}, // id -> finding record
    final_decisions: null, // decisions file read by finalize
    stop: null, // { reason: 'approve'|'deadlock'|'cap'|'error', round, detail? }
    calls: 0,
  };
}

function lastOf(arr) {
  return arr.length ? arr[arr.length - 1] : undefined;
}

export function openFindings(ledger) {
  return Object.values(ledger.findings).filter((f) => f.state === 'open');
}

export function currentSeverity(f) {
  return lastOf(f.severity_history).severity;
}

/** Claude's decision for a finding in a given round, or undefined. */
function decisionIn(f, round) {
  return f.decisions.find((d) => d.round === round);
}

function rebuttalIn(f, round) {
  return f.rebuttals.find((r) => r.round === round);
}

function completedRounds(ledger) {
  return ledger.rounds.length;
}

// --- Decisions file (spec 4.1) ---------------------------------------------

/**
 * Validate a decisions file for the round that was just completed.
 * Every open finding needs exactly one entry; unknown ids and missing
 * other_changes are refused. Returns a list of error strings (empty = valid).
 */
export function validateDecisions(ledger, decisions, round) {
  const errors = [];
  if (decisions === null || typeof decisions !== 'object' || Array.isArray(decisions)) {
    return ['decisions file must be a JSON object'];
  }
  if (decisions.round !== round) {
    errors.push(`decisions.round must be ${round}, got ${JSON.stringify(decisions.round)}`);
  }
  if (typeof decisions.other_changes !== 'string') {
    errors.push('decisions.other_changes is required (use an empty string for none)');
  }
  const entries = decisions.findings;
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    errors.push('decisions.findings must be an object keyed by finding id');
    return errors;
  }
  const open = new Set(openFindings(ledger).map((f) => f.id));
  for (const [id, entry] of Object.entries(entries)) {
    if (!open.has(id)) {
      errors.push(`${id}: not an open finding`);
      continue;
    }
    if (!entry || !DECISIONS.includes(entry.decision)) {
      errors.push(`${id}: decision must be one of ${DECISIONS.join(', ')}`);
    }
    if (!entry || typeof entry.note !== 'string' || entry.note.trim() === '') {
      errors.push(`${id}: note is required`);
    }
  }
  for (const id of open) {
    if (!Object.hasOwn(entries, id)) errors.push(`${id}: open finding has no decision`);
  }
  return errors;
}

/** Record a validated decisions file in the ledger. */
export function applyDecisions(ledger, decisions) {
  for (const [id, entry] of Object.entries(decisions.findings)) {
    ledger.findings[id].decisions.push({ round: decisions.round, decision: entry.decision, note: entry.note });
  }
  const r = ledger.rounds.find((x) => x.round === decisions.round);
  if (r) r.other_changes = decisions.other_changes;
}

// --- Response checks (spec 6.3) ---------------------------------------------

/**
 * Check one Codex response for round `round` against the ledger.
 * Assumes the decisions for round-1 were already applied.
 * Order: rebuttal replies first, then which findings must be reported again.
 * Returns a list of error strings (empty = valid).
 */
export function checkResponse(ledger, response, round) {
  const errors = [];
  const prev = round - 1;
  const findings = Array.isArray(response?.findings) ? response.findings : [];
  const rebuttals = Array.isArray(response?.rebuttal_responses) ? response.rebuttal_responses : [];
  if (!response || !['approve', 'changes_requested'].includes(response.verdict)) {
    errors.push('verdict must be approve or changes_requested');
  }

  // Ids unique within the response.
  const seen = new Set();
  for (const f of findings) {
    if (seen.has(f.id)) errors.push(`${f.id}: duplicate id in response`);
    seen.add(f.id);
  }

  // Rebuttal replies: exactly one per finding rejected in the previous round, no others.
  const rejected = new Set(
    openFindings(ledger)
      .filter((f) => decisionIn(f, prev)?.decision === 'rejected')
      .map((f) => f.id),
  );
  const replied = new Map();
  for (const r of rebuttals) {
    if (replied.has(r.finding_id)) errors.push(`${r.finding_id}: more than one rebuttal reply`);
    else if (!rejected.has(r.finding_id)) errors.push(`${r.finding_id}: rebuttal reply to a finding that was not rejected in round ${prev}`);
    replied.set(r.finding_id, r.response);
  }
  for (const id of rejected) {
    if (!replied.has(id)) errors.push(`${id}: rejected in round ${prev} but has no rebuttal reply`);
  }
  const withdrawn = new Set([...replied].filter(([id, resp]) => resp === 'accept_rejection' && rejected.has(id)).map(([id]) => id));
  const maintained = new Set([...replied].filter(([id, resp]) => resp === 'maintain' && rejected.has(id)).map(([id]) => id));

  // Status validity per reported finding.
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const f of findings) {
    const known = ledger.findings[f.id];
    if (f.status === 'new') {
      if (known) errors.push(`${f.id}: status new reuses an existing id`);
    } else if (f.status === 'still_open') {
      if (!known) errors.push(`${f.id}: still_open on an unknown id`);
      else if (known.state !== 'open') errors.push(`${f.id}: still_open on a closed finding (use reopened)`);
    } else if (f.status === 'reopened') {
      if (!known) errors.push(`${f.id}: reopened on an unknown id`);
      else if (known.state !== 'closed') errors.push(`${f.id}: reopened on a finding that was never closed`);
    } else {
      errors.push(`${f.id}: invalid status ${JSON.stringify(f.status)}`);
    }
    if (!SEVERITIES.includes(f.severity)) errors.push(`${f.id}: invalid severity ${JSON.stringify(f.severity)}`);
  }

  // A withdrawn finding must not come back as still open.
  for (const id of withdrawn) {
    if (byId.has(id)) errors.push(`${id}: reported again after accept_rejection`);
  }
  // A maintained finding must be reported again as still open.
  for (const id of maintained) {
    if (byId.get(id)?.status !== 'still_open') errors.push(`${id}: maintained but not reported again as still_open`);
  }
  // Open findings are reported again, except those marked fixed and those withdrawn now.
  for (const f of openFindings(ledger)) {
    if (withdrawn.has(f.id) || maintained.has(f.id)) continue;
    if (decisionIn(f, prev)?.decision === 'fixed') continue;
    if (!byId.has(f.id)) errors.push(`${f.id}: open finding left out of the response`);
  }

  // Verdict matches severities, in both directions.
  const blockingOpen = findings.some((f) => isBlocking(f.severity));
  if (response?.verdict === 'approve' && blockingOpen) errors.push('verdict approve with an open blocker or major finding');
  if (response?.verdict === 'changes_requested' && !blockingOpen) errors.push('verdict changes_requested without an open blocker or major finding');
  return errors;
}

/** Apply a response that passed checkResponse. */
export function applyResponse(ledger, response, round, meta = {}) {
  const prev = round - 1;
  const reported = new Map(response.findings.map((f) => [f.id, f]));
  for (const r of response.rebuttal_responses) {
    ledger.findings[r.finding_id].rebuttals.push({ round, response: r.response, reason: r.reason });
  }
  // Close findings: fixed and omitted, or withdrawn.
  for (const f of openFindings(ledger)) {
    if (reported.has(f.id)) continue;
    const reb = rebuttalIn(f, round);
    const how = reb?.response === 'accept_rejection' ? 'withdrawn' : decisionIn(f, prev)?.decision === 'fixed' ? 'fixed' : null;
    if (!how) throw new Error(`internal: ${f.id} omitted without a valid closure`);
    f.state = 'closed';
    f.closed = { round, how };
  }
  // Record reported findings.
  for (const rf of response.findings) {
    let f = ledger.findings[rf.id];
    if (!f) {
      f = ledger.findings[rf.id] = {
        id: rf.id,
        raised_round: round,
        state: 'open',
        closed: null,
        severity_history: [],
        status_history: [],
        reports: [],
        decisions: [],
        rebuttals: [],
      };
    }
    f.state = 'open';
    if (rf.status === 'reopened') f.closed = null;
    if (lastOf(f.severity_history)?.severity !== rf.severity) f.severity_history.push({ round, severity: rf.severity });
    f.status_history.push({ round, status: rf.status });
    f.reports.push({ round, title: rf.title, location: rf.location, problem: rf.problem, suggestion: rf.suggestion });
  }
  ledger.rounds.push({ round, verdict: response.verdict, summary: response.summary, ...meta });
}

// --- Stop decision (spec 7.2) -----------------------------------------------

/**
 * After round `round` was applied: 'approve' | 'deadlock' | 'cap' | 'continue'.
 * Deadlock: every open blocker/major was rejected by Claude and maintained by
 * Codex on two consecutive rounds. Deadlock wins over the cap.
 */
export function stopDecision(ledger, round, maxRounds) {
  const last = ledger.rounds.find((r) => r.round === round);
  if (last?.verdict === 'approve') return 'approve';
  const blocking = openFindings(ledger).filter((f) => isBlocking(currentSeverity(f)));
  const deadlocked =
    blocking.length > 0 &&
    blocking.every((f) => rebuttalIn(f, round)?.response === 'maintain' && rebuttalIn(f, round - 1)?.response === 'maintain');
  if (deadlocked) return 'deadlock';
  if (round >= maxRounds) return 'cap';
  return 'continue';
}

// --- Final status (spec 7.3) -------------------------------------------------

export const STATUSES = [
  'error',
  'deadlock',
  'stopped at cap',
  'disputed',
  'needs decision',
  'unverified changes',
  'clean with unverified fixes',
  'clean',
];

/**
 * Compute the final status.
 * - stop: ledger.stop ({ reason })
 * - finalDecisions: the decisions file for the last round, or null if the last
 *   round left no open findings
 * - snapshotMatches: current snapshot equals the last reviewed one
 */
export function finalStatus(ledger, finalDecisions, snapshotMatches) {
  const reason = ledger.stop?.reason;
  if (!reason || reason === 'error') return 'error';
  if (reason === 'deadlock') return 'deadlock';
  const open = openFindings(ledger);
  const final = (f) => finalDecisions?.findings?.[f.id]?.decision;
  const blocking = open.filter((f) => isBlocking(currentSeverity(f)));
  if (reason === 'cap' && blocking.some((f) => final(f) === 'fixed')) return 'stopped at cap';
  if (blocking.some((f) => final(f) === 'rejected')) return 'disputed';
  if (open.some((f) => final(f) === 'ask_user')) return 'needs decision';
  if (reason === 'cap') {
    // Unreachable when invariants hold: at the cap every open blocker/major has a decision.
    throw new Error('internal: cap without a matching status');
  }
  // reason === 'approve'
  if (snapshotMatches) return 'clean';
  const minorFixed = open.some((f) => !isBlocking(currentSeverity(f)) && final(f) === 'fixed');
  const otherChanges = (finalDecisions?.other_changes ?? '').trim() !== '';
  if (!minorFixed || otherChanges) return 'unverified changes';
  return 'clean with unverified fixes';
}

/** Per-finding outcome rows for the final report. */
export function findingTable(ledger, finalDecisions) {
  return Object.values(ledger.findings).map((f) => {
    const final = finalDecisions?.findings?.[f.id];
    let outcome;
    if (f.state === 'closed') outcome = f.closed.how === 'withdrawn' ? 'withdrawn' : 'fixed';
    else if (final?.decision === 'fixed') outcome = 'fixed, not verified by Codex';
    else if (final?.decision === 'rejected') outcome = 'disputed';
    else if (final?.decision === 'ask_user') outcome = 'needs your decision';
    else outcome = 'open';
    return {
      id: f.id,
      severity: currentSeverity(f),
      title: lastOf(f.reports).title,
      final_decision: final?.decision ?? null,
      outcome,
    };
  });
}

// ---------------------------------------------------------------------------
// Git: read-only invocation, scope resolution, repo fingerprint.
// Spec sections 4.3 (read-only git), 7.1 (snapshots), 9 (scope).
// ---------------------------------------------------------------------------


/** Options that keep the runner's git commands read-only (spec 4.3). */
export const GIT_READONLY = ['--no-optional-locks', '--no-lazy-fetch', '-c', 'core.fsmonitor=false'];
/** Diff options: no external diff or text-conversion programs, submodule changes never hidden. */
const DIFF_OPTS = ['--no-ext-diff', '--no-textconv', '--binary', '--no-color', '--ignore-submodules=none'];

export class ScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScopeError';
  }
}

function gitEnv() {
  const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/**
 * Run git read-only. Resolves { code, stdout (Buffer), stderr (string) }.
 * With opts.hash, stdout is streamed into a sha256 and returned as opts.hash result.
 * opts.indexFile: use this index instead of the repository's own.
 */
export function git(args, { cwd, input, hash = false, allowFail = false, indexFile } = {}) {
  return new Promise((resolve, reject) => {
    // stdin is a pipe only when there is input; otherwise git could exit before
    // reading it and the write would fail with EPIPE.
    const env = gitEnv();
    if (indexFile) env.GIT_INDEX_FILE = indexFile;
    const child = spawn('git', [...GIT_READONLY, ...args], { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    const h = hash ? createHash('sha256') : null;
    let size = 0;
    let stderr = '';
    child.stdout.on('data', (d) => {
      size += d.length;
      if (h) h.update(d);
      else chunks.push(d);
    });
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      const res = { code, stdout: h ? null : Buffer.concat(chunks), digest: h ? h.digest('hex') : null, size, stderr };
      if (code !== 0 && !allowFail) {
        reject(new ScopeError(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`));
      } else resolve(res);
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function gitText(args, opts) {
  return (await git(args, opts)).stdout.toString('utf8').trim();
}

/**
 * Digest of the diff from `commit` to the working tree, and whether it is empty.
 * `git diff` refreshes the index even with --no-optional-locks, and turning that
 * off (diff.autoRefreshIndex) would list files whose timestamp alone changed. So
 * it runs on a temporary copy of the index, deleted afterwards (spec 4.3).
 */
async function diffState(dir, commit) {
  const index = path.resolve(dir, await gitText(['rev-parse', '--git-path', 'index'], { cwd: dir }));
  const tmp = await mkdtemp(path.join(tmpdir(), 'codex-sparring-index-'));
  try {
    const indexFile = path.join(tmp, 'index');
    try {
      const { mtimeMs } = await stat(index);
      await copyFile(index, indexFile);
      // Git re-reads files modified at or after the index's own timestamp. A newer
      // copy would hide such edits, so keep the original time, rounded down.
      const t = Math.floor(mtimeMs / 1000);
      await utimes(indexFile, t, t);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // no index yet: git treats a missing file as empty
    }
    const { digest } = await git(['diff', ...DIFF_OPTS, commit], { cwd: dir, hash: true, indexFile });
    const quiet = await git(['diff', ...DIFF_OPTS, '--quiet', commit], { cwd: dir, allowFail: true, indexFile });
    if (quiet.code !== 0 && quiet.code !== 1) throw new ScopeError(`git diff failed: ${quiet.stderr.trim()}`);
    return { digest, empty: quiet.code === 0 };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Probe that git accepts the read-only options (spec 4.3). Returns null or an error message. */
export async function probeGit() {
  for (const opt of [['--no-optional-locks'], ['--no-lazy-fetch'], ['-c', 'core.fsmonitor=false']]) {
    const r = await new Promise((resolve) => {
      const c = spawn('git', [...opt, 'version'], { env: gitEnv(), windowsHide: true });
      let err = '';
      c.stderr.on('data', (d) => (err += d));
      c.on('error', (e) => resolve({ code: -1, err: e.message }));
      c.on('close', (code) => resolve({ code, err }));
    });
    if (r.code === -1) return `git not found: ${r.err}`;
    if (r.code !== 0) return `this git does not support ${opt.join(' ')}; please update git`;
  }
  return null;
}

export async function repoRoot(cwd) {
  const r = await git(['rev-parse', '--show-toplevel'], { cwd, allowFail: true });
  if (r.code !== 0) throw new ScopeError(`not a git repository: ${cwd}`);
  return path.resolve(r.stdout.toString('utf8').trim());
}

/** HEAD commit id, or null on an unborn branch. */
export async function headCommit(root) {
  const r = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: root, allowFail: true });
  return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
}

async function emptyTree(root) {
  return gitText(['hash-object', '-t', 'tree', '--stdin'], { cwd: root, input: '' });
}

async function resolveCommit(root, ref) {
  const r = await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: root, allowFail: true });
  if (/ambiguous/i.test(r.stderr)) throw new ScopeError(`ambiguous ref: ${ref}`);
  if (r.code !== 0) return null;
  return r.stdout.toString('utf8').trim();
}

const AUTO_BASES = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];

/**
 * Resolve the scope once at init (spec 9).
 * mode: 'code' | 'plan'; base: undefined | 'auto' | ref.
 * Returns { mode, base_ref, base_commit, head, unborn }.
 */
export async function resolveScope(root, { mode, base }) {
  const head = await headCommit(root);
  if (mode === 'plan' || !base) {
    return { mode, base_ref: head ? 'HEAD' : null, base_commit: head ?? (await emptyTree(root)), head, unborn: !head };
  }
  if (!head) throw new ScopeError('--base cannot be used on a branch without commits');
  let ref = base;
  let commit = null;
  if (base === 'auto') {
    for (const cand of AUTO_BASES) {
      commit = await resolveCommit(root, cand);
      if (commit) {
        ref = cand;
        break;
      }
    }
    if (!commit) throw new ScopeError(`--base auto found none of: ${AUTO_BASES.join(', ')}`);
  } else {
    commit = await resolveCommit(root, base);
    if (!commit) throw new ScopeError(`unknown ref: ${base}`);
  }
  const mb = await git(['merge-base', commit, head], { cwd: root, allowFail: true });
  if (mb.code !== 0) {
    const shallow = (await gitText(['rev-parse', '--is-shallow-repository'], { cwd: root })) === 'true';
    throw new ScopeError(shallow ? `shallow clone: no merge base between ${ref} and HEAD (fetch more history)` : `no merge base between ${ref} and HEAD`);
  }
  return { mode, base_ref: ref, base_commit: mb.stdout.toString('utf8').trim(), head, unborn: false };
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Deterministic hash of untracked entries: path, type, mode and contents,
 * sorted by path. Symlinks are hashed by their target string, never followed.
 * Git lists an untracked nested repository as one directory entry, so its own
 * state is fingerprinted like the reviewed repo's.
 */
export async function untrackedFingerprint(root) {
  const out = (await git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root })).stdout.toString('utf8');
  const paths = out.split('\0').filter(Boolean).sort();
  const lines = [];
  for (const p of paths) {
    const abs = path.join(root, p);
    let st;
    try {
      st = await lstat(abs);
    } catch {
      lines.push(`${p}\0gone`);
      continue;
    }
    if (st.isSymbolicLink()) lines.push(`${p}\0symlink\0${sha256(await readlink(abs))}`);
    else if (st.isDirectory()) {
      if (!(await isCheckedOut(root, p))) throw new ScopeError(`cannot read the untracked folder ${p} as a git repository, so its contents cannot be tracked; ignore or remove it`);
      const head = await headCommit(abs);
      const fp = await repoFingerprint(abs, { base_commit: head ?? (await emptyTree(abs)), unborn: !head });
      lines.push(`${p}\0repository\0${fp.hash}`);
    }
    else {
      const exec = process.platform !== 'win32' && (st.mode & 0o111) !== 0;
      lines.push(`${p}\0file\0${exec ? 'x' : '-'}\0${sha256(await readFile(abs))}`);
    }
  }
  return { count: paths.length, paths, hash: sha256(lines.join('\n')) };
}

/** Split a `meta<TAB>path` record from git at the first tab: the path may hold tabs itself. */
function splitRecord(rec) {
  const tab = rec.indexOf('\t');
  return [rec.slice(0, tab), rec.slice(tab + 1)];
}

/** Gitlinks (submodule commits) in a tree-ish, as Map(path -> commit). */
async function gitlinksInTree(root, treeish) {
  const out = (await git(['ls-tree', '-r', '-z', treeish], { cwd: root })).stdout.toString('utf8');
  const map = new Map();
  for (const rec of out.split('\0').filter(Boolean)) {
    const [meta, p] = splitRecord(rec);
    const [mode, , obj] = meta.split(' ');
    if (mode === '160000') map.set(p, obj);
  }
  return map;
}

async function gitlinksInIndex(root) {
  const out = (await git(['ls-files', '-s', '-z'], { cwd: root })).stdout.toString('utf8');
  const map = new Map();
  for (const rec of out.split('\0').filter(Boolean)) {
    const [meta, p] = splitRecord(rec);
    const [mode, obj] = meta.split(' ');
    if (mode === '160000') map.set(p, obj);
  }
  return map;
}

/**
 * True if `p` in the repository `root` is a checked-out repository of its own.
 * A path that goes through a symlink is not: it can lead out of the reviewed repo
 * or back to a parent, and git itself tracks such a link only as a link.
 */
async function isCheckedOut(root, p) {
  const dir = path.join(root, p);
  try {
    let cur = root;
    for (const part of p.split('/').filter(Boolean)) {
      cur = path.join(cur, part);
      if ((await lstat(cur)).isSymbolicLink()) return false;
    }
    await stat(path.join(dir, '.git'));
    const r = await git(['rev-parse', '--show-toplevel'], { cwd: dir, allowFail: true });
    // git prints the real path; compare real paths so a symlink in the repo path
    // (macOS /var -> /private/var, a linked home folder) still matches.
    return r.code === 0 && (await realpath(r.stdout.toString('utf8').trim())) === (await realpath(dir));
  } catch {
    return false;
  }
}

/**
 * Submodule states (spec 9): touched if the recorded commit changed in scope,
 * or the checkout has any change including untracked files only. Submodules of a
 * checked-out submodule are read the same way, against its HEAD.
 */
export async function submoduleStates(root, baseCommit, unborn) {
  const inBase = unborn ? new Map() : await gitlinksInTree(root, baseCommit);
  const inIndex = await gitlinksInIndex(root);
  const all = [...new Set([...inBase.keys(), ...inIndex.keys()])].sort();
  const states = [];
  for (const p of all) {
    const recordedBase = inBase.get(p) ?? null;
    const recordedNow = inIndex.get(p) ?? null;
    const dir = path.join(root, p);
    const s = { path: p, recorded_base: recordedBase, recorded_now: recordedNow };
    if (!recordedNow) s.state = 'removed';
    else if (!(await isCheckedOut(root, p))) s.state = 'not initialized';
    else {
      s.state = 'checked out';
      s.head = await headCommit(dir);
      const d = await diffState(dir, 'HEAD');
      s.diff = d.digest;
      s.diff_empty = d.empty;
      s.untracked = await untrackedFingerprint(dir);
      // The diff above only marks a dirty inner submodule as dirty, whatever it holds.
      s.nested = (await submoduleStates(dir, s.head, !s.head)).filter((n) => n.touched);
    }
    const commitChanged = recordedBase !== recordedNow || (s.head && s.head !== recordedNow);
    const dirty = s.state === 'checked out' && (!s.diff_empty || s.untracked.count > 0 || s.nested.length > 0);
    s.touched = Boolean(commitChanged || dirty);
    states.push(s);
  }
  return states;
}

/** What a touched submodule contributes to the fingerprint, inner submodules included. */
function submoduleKey(s) {
  return [s.path, s.state, s.recorded_base, s.recorded_now, s.head ?? null, s.diff ?? null, s.untracked?.hash ?? null, (s.nested ?? []).map(submoduleKey)];
}

/**
 * Repo fingerprint shared by both modes (spec 7.1).
 * Returns { head, diff, diff_empty, untracked, submodules, hash }.
 */
export async function repoFingerprint(root, scope) {
  const head = await headCommit(root);
  const diff = await diffState(root, scope.base_commit);
  const untracked = await untrackedFingerprint(root);
  const subs = (await submoduleStates(root, scope.base_commit, scope.unborn)).filter((s) => s.touched);
  const subKey = subs.map(submoduleKey);
  const hash = sha256(JSON.stringify([head, scope.base_commit, diff.digest, untracked.hash, subKey]));
  return { head, diff: diff.digest, diff_empty: diff.empty, untracked, submodules: subs, hash };
}

/** Snapshot for a round (spec 7.1). planCopy: Buffer of the plan copy in plan mode. */
export async function takeSnapshot(root, scope, planCopy = null) {
  const fp = await repoFingerprint(root, scope);
  const plan = planCopy ? sha256(planCopy) : null;
  return { head: fp.head, plan, repo: fp.hash, hash: sha256(JSON.stringify([scope.mode, scope.base_commit, plan, fp.hash])), fingerprint: fp };
}

/** True when a code-mode scope has nothing to review (spec 9). */
export function nothingToReview(fp) {
  return fp.diff_empty && fp.untracked.count === 0 && fp.submodules.length === 0;
}

// ---------------------------------------------------------------------------
// Launching Codex: resolution, arguments, process, events, cancellation, lock,
// attempts. Spec sections 4.1 (lock, budget), 4.2.
// ---------------------------------------------------------------------------

export const MIN_CODEX_VERSION = '0.172.0';
/**
 * Isolation flags (spec 5); always placed before `resume`. With approval policy
 * `never` Codex cannot ask to run a command outside the read-only sandbox. Apps
 * (connectors such as Google Drive) and plugins can come from the user's ChatGPT
 * account, not from config.toml, and app tools do not run in the sandbox.
 */
export const ISOLATION_ARGS = [
  '--ignore-user-config',
  '--ignore-rules',
  ...['features.hooks=false', 'features.apps=false', 'features.plugins=false', 'skills.include_instructions=false', 'approval_policy="never"'].flatMap((v) => ['-c', v]),
];
const SAFE_VALUE = /^[A-Za-z0-9._:-]{1,64}$/;

export class LaunchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LaunchError';
  }
}

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Turn a Windows .cmd/.bat launcher into a direct command. Only the known npm
 * layout is supported: <dir>/node_modules/@openai/codex/bin/codex.js, started
 * with the current Node. Never goes through cmd.exe.
 */
export function resolveShim(shimPath, { nodePath = process.execPath, exists = isFile, platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const entry = pathMod.join(pathMod.dirname(shimPath), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (exists(entry)) return { command: nodePath, prefixArgs: [entry], via: shimPath };
  throw new LaunchError(`unsupported Codex launcher: ${shimPath}. Set CODEX_BIN to the native codex executable (codex.exe).`);
}

/**
 * Resolve how to start Codex (spec 4.2): CODEX_BIN, then PATH (PATHEXT on Windows).
 * Returns { command, prefixArgs }.
 */
export function resolveCodex({ env = process.env, platform = process.platform, exists = isFile, nodePath = process.execPath } = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const isShim = (p) => isWin && /\.(cmd|bat)$/i.test(p);
  if (env.CODEX_BIN) {
    const bin = env.CODEX_BIN;
    if (!pathMod.isAbsolute(bin) || !exists(bin)) throw new LaunchError(`CODEX_BIN must be an absolute path to an existing file: ${bin}`);
    return isShim(bin) ? resolveShim(bin, { nodePath, exists, platform }) : { command: bin, prefixArgs: [] };
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(isWin ? ';' : ':').filter(Boolean);
  const exts = isWin ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const cand = pathMod.join(dir, `codex${ext.toLowerCase()}`);
      if (exists(cand)) return isShim(cand) ? resolveShim(cand, { nodePath, exists, platform }) : { command: cand, prefixArgs: [] };
    }
  }
  throw new LaunchError('Codex CLI not found. Install it with `npm i -g @openai/codex` and run `codex login`, or set CODEX_BIN.');
}

export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Parse `codex --version` output ("codex-cli 0.172.0"). */
export function parseCodexVersion(text) {
  const m = /(\d+\.\d+\.\d+)/.exec(text);
  return m ? m[1] : null;
}

/**
 * The one argument builder (spec 4.2). Options always precede `resume`.
 * kind: 'fresh' | 'resume'.
 */
export function buildCodexArgs({ kind, threadId, schemaPath, outputPath, model, effort, windowsSandbox }) {
  if (model !== undefined && !SAFE_VALUE.test(model)) throw new LaunchError(`unsafe --model value: ${model}`);
  if (effort !== undefined && !SAFE_VALUE.test(effort)) throw new LaunchError(`unsafe --effort value: ${effort}`);
  const args = ['exec', '--json', '--sandbox', 'read-only', ...isolationArgs(windowsSandbox), '--output-schema', schemaPath, '-o', outputPath];
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  if (kind === 'resume') {
    if (!threadId) throw new LaunchError('resume needs a thread id');
    args.push('resume', threadId);
  }
  args.push('-');
  return args;
}

/**
 * Isolation flags plus the one user setting carried over: `windows.sandbox`.
 * `--ignore-user-config` drops it, and without it the Windows read-only sandbox
 * refuses every command, so Codex cannot read anything (spec 5).
 */
export function isolationArgs(windowsSandbox) {
  if (windowsSandbox === undefined || windowsSandbox === null) return [...ISOLATION_ARGS];
  if (!SAFE_VALUE.test(windowsSandbox)) throw new LaunchError(`unsafe windows.sandbox value: ${windowsSandbox}`);
  return [...ISOLATION_ARGS, '-c', `windows.sandbox="${windowsSandbox}"`];
}

/**
 * Arguments for doctor's live probe: one ephemeral, isolated read-only call
 * without an output schema (spec 11).
 */
export function buildProbeArgs({ windowsSandbox } = {}) {
  return ['exec', '--json', '--sandbox', 'read-only', ...isolationArgs(windowsSandbox), '--ephemeral', '-c', 'model_reasoning_effort="low"', '-'];
}

/**
 * Read the thread id, the number of shell commands that completed with exit
 * code 0, and failure hints from a JSONL event stream.
 */
export function parseEvents(text) {
  let threadId = null;
  let events = 0;
  let commands = 0;
  let turnCompleted = false;
  const errors = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    events++;
    if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id;
    if (ev.type === 'turn.completed') turnCompleted = true;
    if (ev.type === 'item.completed' && ev.item?.type === 'command_execution' && ev.item.exit_code === 0) commands++;
    if (ev.type === 'turn.failed' || ev.type === 'error') errors.push(ev.error?.message ?? ev.message ?? ev.type);
  }
  return { threadId, events, commands, turnCompleted, errors };
}

/** Kill a process tree (spec 4.2, cancellation). */
export function killTree(child, platform = process.platform) {
  if (!child.pid || child.exitCode !== null) return;
  if (platform === 'win32') {
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM'); // child leads its own process group
    } catch {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, 3000).unref();
  }
}

/**
 * Start one Codex process. The prompt goes to stdin, which is then closed;
 * stdout (JSONL events) goes to eventsPath. Resolves
 * { code, signal, cancelled, threadId, events, commands, turnCompleted, errors }.
 */
export function runCodex({ launcher, args, cwd, prompt, eventsPath, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ code: null, signal: null, cancelled: true, threadId: null, events: 0, commands: 0, errors: [] });
    const child = spawn(launcher.command, [...launcher.prefixArgs, ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = createWriteStream(eventsPath);
    let logError = null;
    out.on('error', (e) => {
      logError ??= e;
      killTree(child); // the review cannot be recorded, so stop it; 'close' reports the error
    });
    let stdoutText = '';
    let stderr = '';
    let cancelled = false;
    child.stdout.on('data', (d) => {
      out.write(d);
      stdoutText += d;
    });
    child.stderr.on('data', (d) => (stderr += d));
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      out.end();
      reject(new LaunchError(`could not start Codex (${launcher.command}): ${e.message}`));
    });
    child.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      out.end((e) => {
        logError ??= e;
        if (logError && !cancelled) reject(new Error(`could not write the event log ${eventsPath}: ${logError.message}`));
        else resolve({ code, signal: sig, cancelled, stderr, ...parseEvents(stdoutText) });
      });
    });
    child.stdin.on('error', () => {}); // Codex may exit before reading all input
    child.stdin.end(prompt);
  });
}

// --- Lock (spec 4.1) ---------------------------------------------------------

export class LockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockError';
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * Take the run lock. Returns { release, abandoned } where abandoned is the
 * previous lock record if a dead owner on this host left it behind.
 */
export async function acquireLock(runDir, { host = hostname(), pid = process.pid, alive = pidAlive } = {}) {
  const file = path.join(runDir, 'run.lock');
  const record = { pid, host, started: new Date().toISOString() };
  let abandoned = null;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fh = await open(file, 'wx');
      await fh.writeFile(JSON.stringify(record));
      await fh.close();
      return { abandoned, release: () => unlink(file).catch(() => {}) };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let prev = null;
      try {
        prev = JSON.parse(await readFile(file, 'utf8'));
      } catch {}
      if (prev && prev.host === host && !alive(prev.pid)) {
        abandoned = prev;
        await unlink(file).catch(() => {});
        continue;
      }
      const who = prev ? `process ${prev.pid} on ${prev.host} since ${prev.started}` : 'an unreadable lock file';
      throw new LockError(`run is locked by ${who}. If no runner is active, delete ${file}.`);
    }
  }
  throw new LockError(`could not take the lock ${file}`);
}

// --- Attempts within a round (spec 4.2) ------------------------------------------

/**
 * Run at most two attempts for one round. All side effects are injected:
 *   reserve(kind)        persist the attempt count before launch
 *   headMoved()          true if HEAD differs from the original HEAD
 *   snapshot()           snapshot hash of the current state
 *   launch({kind, threadId, errors, filesChanged}) -> runCodex-like result + { response }
 *   validate(response)   -> list of errors (parse, schema and protocol checks)
 * Resolves { ok: true, response, threadId, attempts, snapshot } or
 *          { ok: false, reason, detail, attempts }.
 * `used`: attempts of this round already spent by a runner that was interrupted.
 */
export const NO_COMMANDS =
  'no shell command completed successfully, so the reviewer could not have read the plan or the repository. ' +
  'Run commands to inspect the inputs before answering; if every command is refused, report that instead of approving.';

export async function runAttempts({ round, threadId, reserve, headMoved, snapshot, launch, validate, used = 0, maxAttempts = 2 }) {
  let kind = round === 1 || !threadId ? 'fresh' : 'resume';
  let note = { errors: [], filesChanged: false };
  const failures = Array.from({ length: used }, (_, i) => `attempt ${i + 1}: the runner was interrupted`);
  // Successful commands in the current thread during this round, on one state of
  // the inputs. A resume of the same thread on the same state keeps the count (the
  // reviewer already read the inputs there); a fresh attempt, a thread id that
  // changes, or changed files start again at 0.
  let evidence = { thread: null, snapshot: null, commands: 0 };
  for (let attempt = used + 1; attempt <= maxAttempts; attempt++) {
    if (await headMoved()) return { ok: false, reason: 'head_moved', detail: 'HEAD moved during the run', attempts: attempt - 1 };
    await reserve(kind);
    const before = await snapshot();
    let res;
    try {
      res = await launch({ kind, threadId, ...note });
    } catch (e) {
      if (!(e instanceof LaunchError)) throw e;
      res = { code: null, events: 0, commands: 0, threadId: null, launchError: e.message };
    }
    if (res.cancelled) return { ok: false, reason: 'cancelled', detail: 'the runner was cancelled', attempts: attempt };
    if (await headMoved()) return { ok: false, reason: 'head_moved', detail: 'HEAD moved during a Codex call', attempts: attempt };
    const after = await snapshot();
    const tid = res.threadId ?? (kind === 'resume' ? threadId : null);
    if (kind === 'fresh' || !tid || tid !== evidence.thread || before !== evidence.snapshot) evidence = { thread: tid, snapshot: before, commands: 0 };
    evidence.commands += res.commands ?? 0;

    if (kind === 'resume' && res.code !== 0 && res.events === 0) {
      failures.push(`attempt ${attempt}: resume failed before a response${res.launchError ? `: ${res.launchError}` : ''}`);
      kind = 'fresh';
      note = { errors: [], filesChanged: false, ledger: true };
      threadId = null;
      continue;
    }
    if (before !== after) {
      evidence.snapshot = null; // some commands may have read the old state
      failures.push(`attempt ${attempt}: files changed during the Codex call`);
      note = { errors: [], filesChanged: true, ledger: !tid };
      kind = tid ? 'resume' : 'fresh';
      threadId = tid;
      continue;
    }
    if (res.launchError) {
      failures.push(`attempt ${attempt}: ${res.launchError}`);
      note = { errors: [], filesChanged: false, ledger: true };
      continue; // only a fresh attempt gets here, and the next one is fresh again
    }
    const errors = [];
    if (res.code !== 0 || res.signal) errors.push(`Codex exited with ${res.signal ? `signal ${res.signal}` : `code ${res.code}`}`);
    if (evidence.commands === 0) errors.push(NO_COMMANDS);
    if (!res.response) errors.push('no valid response was written');
    else errors.push(...validate(res.response));
    if (errors.length === 0) return { ok: true, response: res.response, threadId: tid, attempts: attempt, snapshot: after };
    failures.push(`attempt ${attempt}: ${errors.join('; ')}`);
    note = { errors, filesChanged: false, ledger: !tid };
    kind = tid ? 'resume' : 'fresh';
    threadId = tid;
  }
  return { ok: false, reason: 'attempts_exhausted', detail: failures.join('; '), attempts: maxAttempts };
}

// ---------------------------------------------------------------------------
// Commands: init, round, finalize. Spec sections 3, 4.1, 4.3, 5, 7, 9.
// ---------------------------------------------------------------------------

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ROUNDS = 6;
const DEFAULT_ROUNDS = { code: 3, plan: 2 };

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}
async function writeJson(file, data) {
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}
const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');

function isInside(child, parent) {
  const r = path.relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}

/** Resolve a path through symlinks even if its tail does not exist yet. */
async function realpathLoose(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Create a fresh run folder (spec 4.3): always a new child of the parent,
 * never inside the reviewed repo (symlinks resolved).
 */
export async function createRunDir(parent, repoRootPath, now = new Date()) {
  const realParent = await realpathLoose(parent);
  const realRepo = await realpath(repoRootPath);
  if (isInside(realParent, realRepo)) throw new UsageError(`run folder would be inside the reviewed repo (${realParent}); choose --out outside ${realRepo}`);
  await mkdir(realParent, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (let i = 0; i < 5; i++) {
    const dir = path.join(realParent, `codex-sparring-${stamp}-${randomBytes(2).toString('hex')}`);
    try {
      await mkdir(dir, { mode: 0o700 }); // private to the user; fails if it exists: never reuse a folder
      return dir;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('could not create a unique run folder');
}

// --- Isolation notes (spec 5) ---------------------------------------------------

function codexHome(env = process.env) {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homedir(), '.codex');
}

async function nonEmptyFile(p) {
  try {
    return (await readFile(p, 'utf8')).trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * The user's `windows.sandbox` setting from CODEX_HOME/config.toml, or null.
 * Accepts `[windows]` + `sandbox = "..."` and a top-level `windows.sandbox = "..."`.
 */
export async function userWindowsSandbox(env = process.env) {
  let text;
  try {
    text = await readFile(path.join(codexHome(env), 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  let table = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+|\s+$/g, '');
    const header = /^\[\s*([^\[\]]+?)\s*\](\s*#.*)?$/.exec(line);
    if (line.startsWith('[')) {
      table = header ? header[1].replace(/\s+/g, '') : '[[array]]';
      continue;
    }
    const key = table === 'windows' ? 'sandbox' : table === '' ? 'windows\\.sandbox' : null;
    if (!key) continue;
    const m = new RegExp(`^${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')\\s*(#.*)?$`).exec(line);
    if (m) return m[1] ?? m[2];
  }
  return null;
}

/** Global AGENTS.md that Codex will load (accepted, reported). */
export async function globalAgentsFile(env = process.env) {
  const home = codexHome(env);
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const p = path.join(home, name);
    if (await nonEmptyFile(p)) return p;
  }
  return null;
}

/**
 * True when managed TOML may override the isolation flags: it can force hooks, MCP
 * servers, apps, plugins or skills on, or rule out the approval policy `never`.
 */
function overridesIsolation(text) {
  const allowed = /^[^#\n]*\ballowed_approval_policies["']?\s*=\s*\[([^\]]*)\]/m.exec(text);
  return (
    /^\s*\[{0,2}\s*["']?(hooks|mcp_servers)\b/m.test(text) ||
    /features\.hooks|allow_managed_hooks_only/.test(text) ||
    /^[^#\n]*\b(apps|connectors|plugins|include_instructions)["']?\s*=\s*true\b/m.test(text) ||
    /^[^#\n]*\bapproval_policy["']?\s*=\s*(?!["']never["'])\S/m.test(text) ||
    (allowed !== null && !/["']never["']/.test(allowed[1].replace(/#.*/g, '')))
  );
}

/**
 * Managed configuration that may override the reviewer's isolation.
 * Returns { files, forcing }. Codex ignores CODEX_HOME/managed_config.toml on Windows.
 */
export async function managedConfig({ platform = process.platform, env = process.env } = {}) {
  const files =
    platform === 'win32'
      ? [path.join(env.ProgramData ?? 'C:\\ProgramData', 'OpenAI', 'Codex', 'requirements.toml')]
      : ['/etc/codex/requirements.toml', '/etc/codex/managed_config.toml'];
  const found = [];
  let forcing = false;
  for (const f of files) {
    let text;
    try {
      text = await readFile(f, 'utf8');
    } catch {
      continue;
    }
    found.push(f);
    if (overridesIsolation(text)) forcing = true;
  }
  if (platform === 'darwin') {
    const r = await new Promise((resolve) => {
      const c = spawn('defaults', ['read', 'com.openai.codex'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.on('error', () => resolve(''));
      c.on('close', (code) => resolve(code === 0 ? out : ''));
    });
    if (r) {
      found.push('macOS preferences com.openai.codex');
      for (const m of r.matchAll(/_toml_base64\s*=\s*"?([A-Za-z0-9+/=]+)"?/g)) {
        const text = Buffer.from(m[1], 'base64').toString('utf8');
        if (overridesIsolation(text)) forcing = true;
      }
    }
  }
  return { files: found, forcing };
}

/** `filter.<name>.clean|process` settings in effect in one repository, as Map(config line -> name). */
async function filterSettings(dir) {
  const r = await git(['config', '--get-regexp', '^filter\\..*\\.(clean|process)$'], { cwd: dir, allowFail: true });
  const map = new Map();
  for (const line of r.stdout.toString('utf8').split('\n')) {
    const m = /^filter\.(.+)\.(clean|process)\s/.exec(line);
    if (m) map.set(line, m[1]);
  }
  return map;
}

/**
 * Configured clean/process filters (Git LFS and similar) that may run during
 * snapshots (spec 4.3). Submodules and untracked nested repositories have their
 * own git configuration; a filter only they configure is listed with its path.
 */
export async function configuredFilters(root) {
  const own = await filterSettings(root);
  const names = new Set(own.values());
  const visit = async (dir, prefix) => {
    const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: dir })).stdout.toString('utf8').split('\0');
    for (const p of [...(await gitlinksInIndex(dir)).keys(), ...untracked.filter((u) => u.endsWith('/')).map((u) => u.slice(0, -1))]) {
      const sub = path.join(dir, p);
      if (!(await isCheckedOut(dir, p))) continue;
      for (const [line, name] of await filterSettings(sub)) if (!own.has(line)) names.add(`${name} (in ${prefix}${p})`);
      await visit(sub, `${prefix}${p}/`);
    }
  };
  await visit(root, '');
  return [...names].sort();
}

// --- Prompts (spec 3) -------------------------------------------------------------

async function role(name) {
  return readFile(path.join(SKILL_DIR, 'roles', `${name}.md`), 'utf8');
}

/** The scope block, rebuilt before every attempt (spec 3). */
export function scopeBlock(run, fp, planCopyPath) {
  const lines = ['## What to review', '', `Repository: ${run.repo}`];
  if (run.mode === 'plan') {
    lines.push(`Plan: ${planCopyPath} (a read-only copy made for this round). Check it against the repository.`);
  } else if (run.scope.unborn) {
    lines.push(`The branch has no commits yet: every file is new. Review \`git diff ${run.scope.base_commit}\` (files already added to the index, against the empty tree) plus untracked files from \`git status --porcelain\`.`);
  } else if (run.scope.base_ref === 'HEAD') {
    lines.push(`Uncommitted changes: \`git diff ${run.scope.base_commit}\` (staged and unstaged) plus untracked files from \`git status --porcelain\`.`);
  } else {
    lines.push(
      `The net change from the merge base with ${run.scope.base_ref}: \`git diff ${run.scope.base_commit}\` (committed and uncommitted changes against the working tree) plus untracked files from \`git status --porcelain\`. You may read individual commits for context.`,
    );
  }
  const subs = fp?.submodules ?? [];
  if (subs.length) {
    lines.push('', 'Touched submodules:');
    const list = (states, prefix) => {
      for (const s of states) {
        const p = `${prefix}${s.path}`;
        if (s.state === 'checked out') lines.push(`- ${p}: changed; run git inside it (\`git -C ${p} diff\`, \`git -C ${p} status\`).`);
        else lines.push(`- ${p}: ${s.state}; recorded commit ${s.recorded_base ?? 'none'} -> ${s.recorded_now ?? 'none'}.`);
        list(s.nested ?? [], `${p}/`);
      }
    };
    list(subs, '');
  }
  const nested = (fp?.untracked?.paths ?? []).filter((p) => p.endsWith('/'));
  if (nested.length) lines.push('', 'Untracked nested repositories (review their contents too; run git inside them):', ...nested.map((p) => `- ${p}`));
  return lines.join('\n');
}

function listOrNone(items) {
  return items.length ? items.join('\n') : '(none)';
}

/** Follow-up prompt from the previous round's decisions. */
export async function followupPrompt(ledger, decisions, round) {
  const t = await role('followup');
  const by = (kind) =>
    Object.entries(decisions.findings)
      .filter(([, e]) => e.decision === kind)
      .map(([id, e]) => `- ${id}: ${e.note}`);
  return t
    .replaceAll('{{ROUND}}', String(round))
    .replace('{{FIXED}}', listOrNone(by('fixed')))
    .replace('{{REJECTED}}', listOrNone(by('rejected')))
    .replace('{{ASK_USER}}', listOrNone(by('ask_user')))
    .replace('{{OTHER_CHANGES}}', decisions.other_changes.trim() || '(none)');
}

/** The ledger as given to a fresh session: every finding with its complete text. */
export function ledgerForPrompt(ledger) {
  const findings = Object.values(ledger.findings).map((f) => ({
    id: f.id,
    state: f.state,
    closed: f.closed,
    severity: currentSeverity(f),
    reports: f.reports,
    decisions: f.decisions,
    rebuttals: f.rebuttals,
  }));
  return ['## Findings ledger from earlier rounds', '', 'Keep these ids. Open findings must be handled as the follow-up instructions say.', '', '```json', JSON.stringify(findings, null, 2), '```'].join('\n');
}

export const ROUND1_IDS =
  'This is round 1 and the findings ledger is empty: number your findings from F1, give every finding `status: new`, and leave `rebuttal_responses` empty. ' +
  'Finding ids mentioned in the context above come from an earlier, separate review; they are not ledger ids, so do not reuse them or mark anything `still_open` or `reopened`.';

/** Build the prompt for one attempt. */
export async function buildPrompt({ run, ledger, round, kind, errors, filesChanged, decisions, scope, context }) {
  const parts = [];
  const resumeRetry = kind === 'resume' && (errors?.length || filesChanged);
  if (resumeRetry) {
    if (filesChanged) parts.push('Files changed while you were reviewing. Re-inspect the current state and produce your response for this round again.');
    if (errors?.length) parts.push(`Your previous response for round ${round} failed validation:\n${errors.map((e) => `- ${e}`).join('\n')}\n\nProduce a corrected response for round ${round}.`);
    if (round === 1) parts.push(ROUND1_IDS);
    parts.push(scope);
    return parts.join('\n\n');
  }
  if (kind === 'fresh') {
    parts.push(await role(run.mode === 'plan' ? 'plan-reviewer' : 'code-reviewer'));
    parts.push(`## Context\n\n${context.trim()}`);
    parts.push(scope);
    if (round > 1) parts.push(ledgerForPrompt(ledger));
    else parts.push(ROUND1_IDS);
  } else {
    parts.push(scope);
  }
  if (round > 1) parts.push(await followupPrompt(ledger, decisions, round));
  if (filesChanged) parts.push('Note: files changed during an earlier attempt for this round; review the current state.');
  if (errors?.length) parts.push(`An earlier attempt for this round failed validation:\n${errors.map((e) => `- ${e}`).join('\n')}`);
  return parts.join('\n\n');
}

// --- Response file ------------------------------------------------------------------

/** Parse the -o output file; returns the response object or null. */
export async function readResponse(file) {
  try {
    const r = JSON.parse(await readFile(file, 'utf8'));
    if (r && typeof r === 'object' && Array.isArray(r.findings) && Array.isArray(r.rebuttal_responses) && typeof r.verdict === 'string') return r;
  } catch {}
  return null;
}

// --- init ---------------------------------------------------------------------------

/**
 * init (spec 4.1). opts: { mode, repo, plan, rounds, base, model, effort, out, keep, allowUnisolated, input }.
 * input: { context, plan_text? } (JSON from the --input file, or stdin). deps: { launcher, env }.
 */
export async function cmdInit(opts, input, deps = {}) {
  const env = deps.env ?? process.env;
  if (!['code', 'plan'].includes(opts.mode)) throw new UsageError('--mode must be code or plan');
  if (!input || typeof input.context !== 'string' || !input.context.trim()) throw new UsageError('the input must be JSON with a non-empty "context"');
  const rounds = opts.rounds === undefined ? DEFAULT_ROUNDS[opts.mode] : Number(opts.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) throw new UsageError(`--rounds must be 1..${MAX_ROUNDS}`);
  if (opts.mode === 'plan') {
    if (Boolean(opts.plan) === (typeof input.plan_text === 'string')) throw new UsageError('plan mode needs exactly one of --plan FILE or "plan_text" in the input');
    if (opts.base) throw new UsageError('--base is for code mode only');
  } else if (opts.plan || input.plan_text !== undefined) throw new UsageError('--plan and plan_text are for plan mode only');
  buildCodexArgs({ kind: 'fresh', schemaPath: 'x', outputPath: 'y', model: opts.model, effort: opts.effort }); // validates values

  const gitProblem = await probeGit();
  if (gitProblem) throw new ScopeError(gitProblem);
  const root = await repoRoot(path.resolve(opts.repo ?? '.'));
  // An input file inside the repo would be an untracked change in the review scope.
  if (opts.input && isInside(await realpathLoose(opts.input), await realpath(root))) {
    throw new UsageError(`--input file is inside the reviewed repo (${path.resolve(opts.input)}); write it outside ${root}, for example in the system temp folder`);
  }

  const launcher = deps.launcher ?? resolveCodex({ env });
  const versionText = await new Promise((resolve, reject) => {
    const c = spawn(launcher.command, [...launcher.prefixArgs, '--version'], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.on('error', (e) => reject(new LaunchError(`could not start Codex: ${e.message}`)));
    c.on('close', () => resolve(out));
  });
  const codexVersion = parseCodexVersion(versionText);
  if (!codexVersion || compareVersions(codexVersion, MIN_CODEX_VERSION) < 0) {
    throw new LaunchError(`Codex ${codexVersion ?? '(unknown version)'} is older than the supported minimum ${MIN_CODEX_VERSION}; run \`npm i -g @openai/codex\``);
  }

  const managed = await managedConfig({ env });
  if (managed.forcing && !opts.allowUnisolated) {
    throw new LaunchError(`managed Codex configuration may force hooks, MCP servers, apps, plugins, skills or approval requests (${managed.files.join(', ')}), so the reviewer's configuration cannot be isolated. Re-run with --allow-unisolated to continue anyway.`);
  }
  const windowsSandbox = await userWindowsSandbox(env);
  if (windowsSandbox !== null) isolationArgs(windowsSandbox); // refuse unsafe values before creating anything
  const notes = {
    global_agents: await globalAgentsFile(env),
    windows_sandbox: windowsSandbox,
    managed_config: managed.files,
    unisolated: Boolean(managed.forcing && opts.allowUnisolated),
    filters: await configuredFilters(root),
  };

  const scope = await resolveScope(root, { mode: opts.mode, base: opts.base });
  if (opts.mode === 'code' && nothingToReview(await repoFingerprint(root, scope))) {
    return { status: 'nothing to review', repo: root, scope: { base_ref: scope.base_ref, base_commit: scope.base_commit } };
  }
  let planSource = null;
  if (opts.mode === 'plan' && opts.plan) {
    planSource = path.resolve(opts.plan);
    await readFile(planSource); // must exist and be readable
  }

  const runDir = await createRunDir(opts.out ?? tmpdir(), root);
  await writeFile(path.join(runDir, 'context.md'), input.context);
  if (typeof input.plan_text === 'string') {
    planSource = path.join(runDir, 'plan.md');
    await writeFile(planSource, input.plan_text);
  }
  const run = {
    version: 1,
    created: new Date().toISOString(),
    repo: root,
    mode: opts.mode,
    scope,
    original_head: scope.head,
    plan_source: planSource,
    plan_from_input: typeof input.plan_text === 'string',
    rounds,
    model: opts.model ?? null,
    effort: opts.effort ?? null,
    windows_sandbox: windowsSandbox,
    keep: Boolean(opts.keep),
    launcher,
    codex_version: codexVersion,
    notes,
  };
  await writeJson(path.join(runDir, 'run.json'), run);
  const ledger = newLedger();
  ledger.thread_id = null;
  await writeJson(path.join(runDir, 'ledger.json'), ledger);
  return { status: 'ready', run_dir: runDir, repo: root, mode: run.mode, rounds, scope: { base_ref: scope.base_ref, base_commit: scope.base_commit, unborn: scope.unborn }, notes };
}

// --- round --------------------------------------------------------------------------

async function loadRun(runDir) {
  const run = await readJson(path.join(runDir, 'run.json'));
  const ledger = await readJson(path.join(runDir, 'ledger.json'));
  return { run, ledger };
}

async function withLock(runDir, fn) {
  const lock = await acquireLock(runDir);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}

async function planCopyFor(run, runDir, round) {
  if (run.mode !== 'plan') return { path: null, bytes: null };
  const dest = path.join(runDir, `plan-copy-${round}.md`);
  await copyFile(run.plan_source, dest);
  return { path: dest, bytes: await readFile(dest) };
}

/** round (spec 4.1, 4.2). deps: { signal }. */
export async function cmdRound(runDir, deps = {}) {
  return withLock(runDir, async (lock) => {
    const { run, ledger } = await loadRun(runDir);
    const save = () => writeJson(path.join(runDir, 'ledger.json'), ledger);
    if (ledger.stop) throw new UsageError(`the loop already stopped (${ledger.stop.reason}); run finalize`);
    const round = ledger.rounds.length + 1;
    if (round > run.rounds) throw new UsageError(`round cap ${run.rounds} reached; a round beyond the cap needs the user's approval and a new run`);
    if (lock.abandoned) ledger.recovered = [...(ledger.recovered ?? []), { round, lock: lock.abandoned }];

    let decisions = null;
    if (round > 1) {
      const file = path.join(runDir, `decisions-${round - 1}.json`);
      try {
        decisions = await readJson(file);
      } catch (e) {
        throw new UsageError(`cannot read ${file}: ${e.message}`);
      }
      const already = Object.values(ledger.findings).some((f) => f.decisions.some((d) => d.round === round - 1));
      if (!already) {
        const errs = validateDecisions(ledger, decisions, round - 1);
        if (errs.length) throw new UsageError(`invalid ${path.basename(file)}:\n- ${errs.join('\n- ')}`);
        applyDecisions(ledger, decisions);
        await save();
      }
    }

    const context = await readFile(path.join(runDir, 'context.md'), 'utf8');
    const schemaPath = path.join(SKILL_DIR, 'schema', 'findings.schema.json');
    // Attempts of this round reserved by a runner that never finished them still count.
    const used = ledger.pending?.round === round ? ledger.pending.attempt : 0;
    let attemptNo = used;
    if (used) {
      const events = await readFile(path.join(runDir, `round-${round}-${used}.events.jsonl`), 'utf8').catch(() => '');
      const { threadId } = parseEvents(events);
      if (threadId) ledger.threads = [...new Set([...(ledger.threads ?? []), threadId])]; // so finalize deletes it
    }
    let lastSnapshot = null;
    let plan = { path: null, bytes: null };
    const snapshot = async () => (lastSnapshot = await takeSnapshot(run.repo, run.scope, plan.bytes)).hash;

    const attempts = async () => {
      plan = await planCopyFor(run, runDir, round);
      return runAttempts({
        round,
        used,
        threadId: ledger.thread_id,
        reserve: async (kind) => {
          attemptNo++;
          ledger.calls++;
          ledger.pending = { round, attempt: attemptNo, kind };
          await save();
        },
        headMoved: async () => (await headCommit(run.repo)) !== run.original_head,
        snapshot,
        launch: async ({ kind, threadId, errors, filesChanged }) => {
          const scope = scopeBlock(run, lastSnapshot?.fingerprint, plan.path);
          const prompt = await buildPrompt({ run, ledger, round, kind, errors, filesChanged, decisions, scope, context });
          const base = path.join(runDir, `round-${round}-${attemptNo}`);
          await writeFile(`${base}.prompt.md`, prompt);
          const args = buildCodexArgs({ kind, threadId, schemaPath, outputPath: `${base}.json`, model: run.model ?? undefined, effort: run.effort ?? undefined, windowsSandbox: run.windows_sandbox ?? undefined });
          const res = await runCodex({ launcher: run.launcher, args, cwd: run.repo, prompt, eventsPath: `${base}.events.jsonl`, signal: deps.signal });
          if (res.threadId) ledger.threads = [...new Set([...(ledger.threads ?? []), res.threadId])];
          return { ...res, response: await readResponse(`${base}.json`) };
        },
        validate: (response) => checkResponse(ledger, response, round),
      });
    };
    // Any failure here ends the run with a recorded error, so finalize can report it.
    const result = await attempts().catch((e) => ({ ok: false, reason: 'failed', detail: e.message, attempts: attemptNo }));

    delete ledger.pending;
    if (!result.ok) {
      ledger.stop = { reason: 'error', round, detail: `${result.reason}: ${result.detail}` };
      await save();
      const attemptFiles = [];
      for (let k = 1; k <= attemptNo; k++) {
        for (const ext of ['json', 'events.jsonl']) {
          const f = path.join(runDir, `round-${round}-${k}.${ext}`);
          if (existsSync(f)) attemptFiles.push(f);
        }
      }
      return { status: 'error', round, attempts: result.attempts, error: ledger.stop.detail, attempt_files: attemptFiles };
    }
    applyResponse(ledger, result.response, round, { attempts: result.attempts, thread_id: result.threadId, snapshot: result.snapshot });
    ledger.thread_id = result.threadId ?? ledger.thread_id;
    const decision = stopDecision(ledger, round, run.rounds);
    if (decision !== 'continue') ledger.stop = { reason: decision, round };
    await save();
    return {
      status: 'ok',
      round,
      verdict: result.response.verdict,
      stop: decision,
      attempts: result.attempts,
      findings_file: path.join(runDir, `round-${round}-${result.attempts}.json`),
      open_findings: openFindings(ledger).map((f) => ({ id: f.id, severity: currentSeverity(f), title: lastOf(f.reports).title })),
      next: decision === 'continue' ? `write decisions-${round}.json, then run round` : openFindings(ledger).length ? `write decisions-${round}.json, then run finalize` : 'run finalize',
    };
  });
}

// --- finalize -----------------------------------------------------------------------

async function deleteSessions(run, threads) {
  const failed = [];
  for (const id of threads) {
    const ok = await new Promise((resolve) => {
      const c = spawn(run.launcher.command, [...run.launcher.prefixArgs, 'delete', '--force', id], { shell: false, windowsHide: true, stdio: 'ignore' });
      c.on('error', () => resolve(false));
      c.on('close', (code) => resolve(code === 0));
    });
    if (!ok) failed.push(id);
  }
  return failed;
}

/** finalize (spec 4.1, 7.3). */
export async function cmdFinalize(runDir) {
  const out = await withLock(runDir, async () => {
    const { run, ledger } = await loadRun(runDir);
    const save = () => writeJson(path.join(runDir, 'ledger.json'), ledger);
    if (!ledger.stop) throw new UsageError('the loop has not stopped yet; run another round first');
    const last = ledger.rounds.length;
    let finalDecisions = null;
    if (ledger.stop.reason !== 'error' && openFindings(ledger).length > 0) {
      const file = path.join(runDir, `decisions-${last}.json`);
      try {
        finalDecisions = await readJson(file);
      } catch (e) {
        throw new UsageError(`finalize needs ${path.basename(file)} for the open findings: ${e.message}`);
      }
      const errs = validateDecisions(ledger, finalDecisions, last);
      if (errs.length) throw new UsageError(`invalid ${path.basename(file)}:\n- ${errs.join('\n- ')}`);
      if (!Object.values(ledger.findings).some((f) => f.decisions.some((d) => d.round === last))) applyDecisions(ledger, finalDecisions);
    } else if (ledger.stop.reason !== 'error' && existsSync(path.join(runDir, `decisions-${last}.json`))) {
      finalDecisions = await readJson(path.join(runDir, `decisions-${last}.json`));
    }
    ledger.final_decisions = finalDecisions;

    let status;
    let headMoved = false;
    let planBytes = null;
    if ((await headCommit(run.repo)) !== run.original_head) {
      headMoved = true;
      ledger.stop = { reason: 'error', round: last, detail: 'head_moved: HEAD moved during the run' };
      status = 'error';
    } else if (ledger.stop.reason === 'error') {
      status = 'error';
    } else {
      const lastRound = ledger.rounds[last - 1];
      if (run.mode === 'plan') planBytes = await readFile(run.plan_source);
      const now = await takeSnapshot(run.repo, run.scope, planBytes);
      status = finalStatus(ledger, finalDecisions, now.hash === lastRound.snapshot);
    }
    // A plan that came from the conversation exists only in the run folder. Return the
    // bytes the status was computed from; after an error the folder is kept anyway.
    const ownPlan = Boolean(run.plan_from_input);
    if (ownPlan && !planBytes) planBytes = await readFile(run.plan_source).catch(() => null);
    // Repositories or filters may have been added since init.
    const filters = [...new Set([...(run.notes.filters ?? []), ...(await configuredFilters(run.repo).catch(() => []))])].sort();
    ledger.final_status = status;
    await save();
    return {
      status,
      stop: ledger.stop,
      rounds: ledger.rounds.length,
      calls: ledger.calls,
      findings: findingTable(ledger, finalDecisions),
      notes: {
        ...run.notes,
        filters,
        head_moved: headMoved,
        not_covered: 'gitignored files; edits made and reverted during a Codex call',
      },
      ...(ownPlan ? { plan: planBytes?.toString('utf8') ?? null } : {}),
      run_dir: runDir,
      run,
      threads: ledger.threads ?? [],
    };
  });
  const { run, threads, ...report } = out;
  if (report.status !== 'error' && !run.keep) {
    const failed = await deleteSessions(run, threads);
    await rm(runDir, { recursive: true, force: true });
    report.cleanup = { run_dir_deleted: true, sessions_deleted: threads.length - failed.length, sessions_not_deleted: failed };
    report.run_dir = null;
  } else {
    report.cleanup = { run_dir_deleted: false, reason: report.status === 'error' ? 'kept for diagnosis' : '--keep' };
  }
  return report;
}

// --- doctor (spec 11) ------------------------------------------------------------------

const MIN_NODE_MAJOR = 22;

function runCapture(command, args, { cwd } = {}) {
  return new Promise((resolve) => {
    const c = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('error', (e) => resolve({ code: -1, out, err: e.message }));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

const PROBE_PROMPT =
  'Connectivity check for a read-only reviewer. Run the shell command `git rev-parse --show-toplevel` in the current directory, ' +
  'then reply with one line: OK if it succeeded, or the exact error if it was refused. Do not run anything else.';

/** Live check: can the isolated reviewer actually run a read-only command? Returns [ok, detail]. */
async function readProbe(launcher, cwd, windowsSandbox, signal) {
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-sparring-doctor-'));
  try {
    const res = await runCodex({ launcher, args: buildProbeArgs({ windowsSandbox: windowsSandbox ?? undefined }), cwd, prompt: PROBE_PROMPT, eventsPath: path.join(dir, 'probe.events.jsonl'), signal });
    if (res.commands > 0) return [true, 'the isolated reviewer ran a read-only command (one Codex call)'];
    const why = res.errors[0] ?? (res.stderr ?? '').trim().split('\n').at(-1) ?? '';
    return [false, `the isolated reviewer could not run a read-only command, so reviews would see nothing${why ? `: ${why}` : ''} (exit ${res.code})`];
  } catch (e) {
    return [false, e.message];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * doctor: environment report (spec 11). Each check is { name, ok, detail };
 * ok is true, false, or null for notes that are not failures.
 */
export async function cmdDoctor(opts = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= MIN_NODE_MAJOR, `Node ${process.versions.node} (minimum ${MIN_NODE_MAJOR})`);

  const gitProblem = await probeGit();
  add('git', gitProblem === null, gitProblem ?? 'git accepts --no-optional-locks, --no-lazy-fetch and core.fsmonitor=false');

  const windowsSandbox = await userWindowsSandbox(env);
  if (windowsSandbox !== null) add('windows_sandbox', null, `windows.sandbox = "${windowsSandbox}" from your config.toml is passed to the reviewer`);
  else if ((deps.platform ?? process.platform) === 'win32') add('windows_sandbox', null, 'no windows.sandbox setting in your config.toml; if the read probe fails, set up the Windows sandbox in Codex (windows.sandbox in config.toml) and run doctor again');

  const managed = deps.managed ?? (await managedConfig({ env }));

  let root = null;
  try {
    root = await repoRoot(path.resolve(opts.repo ?? '.'));
  } catch {}

  let launcher = deps.launcher ?? null;
  if (!launcher) {
    try {
      launcher = resolveCodex({ env });
    } catch (e) {
      add('codex', false, e.message);
    }
  }
  if (launcher) {
    const v = await runCapture(launcher.command, [...launcher.prefixArgs, '--version']);
    const version = parseCodexVersion(v.out);
    const okVersion = Boolean(version) && compareVersions(version, MIN_CODEX_VERSION) >= 0;
    add('codex', okVersion, version ? `Codex ${version} (minimum ${MIN_CODEX_VERSION}) at ${launcher.prefixArgs[0] ?? launcher.command}` : `could not read the Codex version: ${(v.err || v.out).trim()}`);
    const login = await runCapture(launcher.command, [...launcher.prefixArgs, 'login', 'status']);
    add('login', login.code === 0, (login.out || login.err).trim() || `codex login status exited ${login.code}`);
    for (const kind of ['fresh', 'resume']) {
      const args = buildCodexArgs({ kind, threadId: '00000000-0000-0000-0000-000000000000', schemaPath: 'schema.json', outputPath: 'out.json', effort: 'low', windowsSandbox: windowsSandbox ?? undefined });
      args[args.length - 1] = '--help'; // parse the exact invocation without running it
      const r = await runCapture(launcher.command, [...launcher.prefixArgs, ...args]);
      add(`invocation:${kind}`, r.code === 0, r.code === 0 ? 'Codex accepts the arguments the runner builds' : (r.err || r.out).trim().split('\n')[0]);
    }
    if (opts.probe && managed.forcing && !opts.allowUnisolated) add('read_probe', null, 'skipped: managed Codex configuration may force hooks, MCP servers, apps, plugins, skills or approval requests, so a live call would not be isolated (add --allow-unisolated to run it anyway)');
    else if (opts.probe) add('read_probe', ...(await readProbe(launcher, root ?? path.resolve(opts.repo ?? '.'), windowsSandbox, deps.signal)));
  }

  add('managed_config', managed.forcing ? false : null, managed.files.length ? `${managed.files.join(', ')}${managed.forcing ? ': may force hooks, MCP servers, apps, plugins, skills or approval requests; reviews need --allow-unisolated' : ''}` : 'none found');
  const agents = await globalAgentsFile(env);
  add('global_agents', null, agents ? `${agents} exists and is loaded during reviews` : 'none');

  if (root) {
    add('project_config', null, existsSync(path.join(root, '.codex')) ? `${path.join(root, '.codex')} exists; it is not loaded during reviews` : 'none');
    const filters = await configuredFilters(root);
    add('filters', null, filters.length ? `git filters that may run during snapshots: ${filters.join(', ')}` : 'none');
  }
  return { status: checks.some((c) => c.ok === false) ? 'problems' : 'ok', checks };
}

// --- CLI ------------------------------------------------------------------------------

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const flags = { '--keep': 'keep', '--allow-unisolated': 'allowUnisolated', '--probe': 'probe' };
  const values = { '--mode': 'mode', '--repo': 'repo', '--plan': 'plan', '--rounds': 'rounds', '--base': 'base', '--model': 'model', '--effort': 'effort', '--out': 'out', '--run': 'run', '--input': 'input' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (flags[a]) opts[flags[a]] = true;
    else if (values[a]) {
      if (i + 1 >= rest.length) throw new UsageError(`${a} needs a value`);
      opts[values[a]] = rest[++i];
    } else throw new UsageError(`unknown argument: ${a}`);
  }
  return { command, opts };
}

async function readStdin() {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

export async function main(argv = process.argv.slice(2)) {
  const ac = new AbortController();
  const onSignal = () => ac.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let result;
  let code = 0;
  try {
    const { command, opts } = parseArgs(argv);
    if (command === 'init') {
      let raw;
      if (opts.input) {
        try {
          raw = await readFile(path.resolve(opts.input), 'utf8');
        } catch (e) {
          throw new UsageError(`cannot read --input file: ${e.message}`);
        }
      } else raw = await readStdin();
      const source = opts.input ? 'the --input file' : 'stdin';
      let input;
      try {
        input = JSON.parse(raw.replace(/^\uFEFF/, ''));
      } catch {
        throw new UsageError(`${source} must be a JSON object: {"context": "...", "plan_text": "..."}`);
      }
      result = await cmdInit(opts, input);
    } else if (command === 'doctor') {
      result = await cmdDoctor(opts, { signal: ac.signal });
    } else if (command === 'round' || command === 'finalize') {
      if (!opts.run) throw new UsageError(`${command} needs --run DIR`);
      result = command === 'round' ? await cmdRound(path.resolve(opts.run), { signal: ac.signal }) : await cmdFinalize(path.resolve(opts.run));
      if (result.status === 'error' && command === 'round') code = 1;
    } else {
      throw new UsageError('usage: run_round.mjs init|round|finalize|doctor [options] (see SKILL.md)');
    }
  } catch (e) {
    result = { status: 'error', error: e.message, kind: e.name };
    code = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return code;
}

/** True when this file is the program being run, also through a symlinked folder. */
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // no script argument, or not a file
  }
}

if (isMain()) {
  // Set the exit code instead of calling process.exit(): on POSIX, stdout to a
  // pipe is asynchronous and process.exit() can drop the JSON result.
  main().then((code) => (process.exitCode = code));
}
