#!/usr/bin/env node
// Fake Codex CLI for tests (spec 10.1). Behaviour per invocation comes from the
// JSON array in $FAKE_CODEX_PLAN; each call takes the next step. Every call is
// logged to $FAKE_CODEX_LOG as one JSON line: { argv, stdin, cwd }.
// Step fields: exit (code), thread (id for thread.started), response (object
// written to the -o file), events (false = print nothing), commands (number of
// successful command_execution items, default 1), refused (number of refused
// commands, default 0), sleep (ms before exit).
// `--version` prints $FAKE_CODEX_VERSION (default 0.172.0); `delete` is logged and
// exits with $FAKE_CODEX_DELETE_EXIT (default 0).
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const argv = process.argv.slice(2);
const log = (entry) => process.env.FAKE_CODEX_LOG && appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + '\n');

if (argv[0] === '--version') {
  process.stdout.write(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? '0.172.0'}\n`);
  process.exit(0);
}
if (argv.includes('--help')) {
  // Mimic argument validation before help: options after `resume` are rejected.
  const r = argv.indexOf('resume');
  if (r >= 0 && argv.slice(r + 1).some((a) => a.startsWith('--') && a !== '--help')) {
    process.stderr.write(`error: unexpected argument '${argv.slice(r + 1).find((a) => a.startsWith('--'))}' found\n`);
    process.exit(2);
  }
  process.stdout.write('Usage: codex exec [OPTIONS]\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stdout.write(process.env.FAKE_CODEX_LOGGED_OUT ? 'Not logged in\n' : 'Logged in using ChatGPT\n');
  process.exit(process.env.FAKE_CODEX_LOGGED_OUT ? 1 : 0);
}
if (argv[0] === 'delete') {
  log({ argv, stdin: '', cwd: process.cwd() });
  process.exit(Number(process.env.FAKE_CODEX_DELETE_EXIT ?? 0));
}

// Only `exec` calls consume a plan step.
const plan = process.env.FAKE_CODEX_PLAN ? JSON.parse(readFileSync(process.env.FAKE_CODEX_PLAN, 'utf8')) : [];
const counterFile = process.env.FAKE_CODEX_PLAN ? process.env.FAKE_CODEX_PLAN + '.n' : null;
const n = counterFile && existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
if (counterFile) writeFileSync(counterFile, String(n + 1));
const step = plan[n] ?? plan[plan.length - 1] ?? {};

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  log({ argv, stdin, cwd: process.cwd() });
  const o = argv.indexOf('-o');
  if (step.response && o >= 0) writeFileSync(argv[o + 1], JSON.stringify(step.response));
  let events = '';
  if (step.events !== false) {
    if (step.thread) events += JSON.stringify({ type: 'thread.started', thread_id: step.thread }) + '\n';
    events += JSON.stringify({ type: 'turn.started' }) + '\n';
    const item = (i, exit_code, status) => JSON.stringify({ type: 'item.completed', item: { id: `item_${i}`, type: 'command_execution', command: 'git status', aggregated_output: '', exit_code, status } }) + '\n';
    let i = 0;
    for (let k = 0; k < (step.refused ?? 0); k++) events += item(i++, 1, 'failed');
    for (let k = 0; k < (step.commands ?? 1); k++) events += item(i++, 0, 'completed');
    events += JSON.stringify({ type: 'turn.completed' }) + '\n';
  }
  // Exit only after stdout is flushed: process.exit() can drop pipe output on POSIX.
  process.stdout.write(events, () => setTimeout(() => process.exit(step.exit ?? 0), step.sleep ?? 0));
});
