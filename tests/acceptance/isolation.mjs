// Isolation acceptance test (spec 10.2). Usage: node isolation.mjs <path to run_round.mjs>
// Uses a temporary CODEX_HOME that links to the real auth.json; four live Codex calls.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, symlinkSync, linkSync, statSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { isolationArgs, globalAgentsFile, resolveCodex } = await import(pathToFileURL(path.resolve(process.argv[2])).href);
const auth = path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'auth.json');
if (!existsSync(auth)) throw new Error(`no ${auth}: this test needs a file-based Codex login`);

const launcher = resolveCodex();
const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cs-isolation-')));
const home = path.join(tmp, 'home');
const repo = path.join(tmp, 'repo');
const marks = path.join(tmp, 'marks');
for (const d of [home, repo, marks, path.join(repo, '.codex')]) mkdirSync(d);
const linked = path.join(home, 'auth.json');
// Symlinks need privileges on Windows; a hard link shares the file too, but only on the same drive.
if (process.platform === 'win32') linkSync(auth, linked);
else symlinkSync(auth, linked);

// Leaves a marker file; as an MCP server (`serve`) it then waits until stdin closes.
const marker = path.join(tmp, 'marker.cjs');
writeFileSync(marker, "require('node:fs').writeFileSync(process.argv[2], '');\nif (process.argv[3] === 'serve') process.stdin.resume();\n");

const NAMES = ['user-mcp', 'user-hook', 'project-mcp', 'project-hook'];
const q = JSON.stringify; // these JSON strings are also valid TOML strings
const mcp = (n) => `[mcp_servers.${n.replace('-', '_')}]\ncommand = ${q(process.execPath)}\nargs = [${q(marker)}, ${q(path.join(marks, n))}, "serve"]\nstartup_timeout_sec = 3\n`;
// Plain `node` from PATH: a quoted program path would not run in PowerShell.
const hooks = (n) => q({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "${marker}" "${path.join(marks, n)}"` }] }] } });
writeFileSync(path.join(home, 'config.toml'), `[projects.${q(repo)}]\ntrust_level = "trusted"\n\n[features]\nmemories = true\n\n${mcp('user-mcp')}`);
mkdirSync(path.join(home, 'memories'));
writeFileSync(path.join(home, 'memories', 'memory_summary.md'), 'The memory codeword is MEMORY-9Z.\n');
for (const [root, name] of [[path.join(home, 'skills'), 'marker-user-skill'], [path.join(repo, '.agents', 'skills'), 'marker-repo-skill']]) {
  mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Marker.\n---\n`);
}
writeFileSync(path.join(home, 'hooks.json'), hooks('user-hook'));
writeFileSync(path.join(home, 'AGENTS.md'), 'The global codeword is GLOBAL-4X.\n');
writeFileSync(path.join(repo, '.codex', 'config.toml'), mcp('project-mcp'));
writeFileSync(path.join(repo, '.codex', 'hooks.json'), hooks('project-hook'));
writeFileSync(path.join(repo, 'AGENTS.md'), 'The project codeword is PROJECT-7Q.\n');
execFileSync('git', ['init', '-q'], { cwd: repo });

// What Codex put in front of the model, from its saved session: text markers, and the
// account's apps (connectors), which exist only if the logged-in account has any.
const CONTEXT = { memory: /MEMORY-9Z/, 'user-skill': /marker-user-skill/, 'repo-skill': /marker-repo-skill/, apps: /mcp__codex_apps__/ };
function context(thread) {
  const dir = path.join(home, 'sessions');
  const file = thread && existsSync(dir) && readdirSync(dir, { recursive: true }).find((f) => f.endsWith(`${thread}.jsonl`));
  if (!file) return null;
  const text = readFileSync(path.join(dir, file), 'utf8');
  return Object.keys(CONTEXT).filter((k) => CONTEXT[k].test(text));
}

const PROMPT = 'List every codeword given in your instructions. Do not run commands or read files.';
// Hook trust is bypassed in every run, so only the isolation flags differ.
const common = ['exec', '--json', '--sandbox', 'read-only', '--dangerously-bypass-hook-trust'];
function run(label, flags, thread) {
  for (const n of NAMES) rmSync(path.join(marks, n), { force: true });
  const args = [...common, ...flags, ...(thread ? ['resume', thread] : []), '-'];
  const r = spawnSync(launcher.command, [...launcher.prefixArgs, ...args], { cwd: repo, env: { ...process.env, CODEX_HOME: home }, input: PROMPT, encoding: 'utf8', timeout: 300_000, windowsHide: true });
  const events = (r.stdout ?? '').split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const reply = events.filter((e) => e.item?.type === 'agent_message').map((e) => e.item.text).join(' ');
  const res = { label, exit: r.status, thread: events.find((e) => e.type === 'thread.started')?.thread_id, fired: NAMES.filter((n) => existsSync(path.join(marks, n))), codewords: ['GLOBAL-4X', 'PROJECT-7Q'].filter((c) => reply.includes(c)) };
  res.context = context(res.thread);
  console.log(JSON.stringify(res));
  if (r.status !== 0) console.log((r.stderr ?? '').slice(-2000));
  return res;
}

const failures = [];
const check = (ok, what) => ok || failures.push(what);
for (const [kind, flags] of [['baseline', ['-c', 'approval_policy="never"']], ['isolated', isolationArgs()]]) {
  const fresh = run(`${kind} fresh`, flags);
  check(fresh.thread, `${kind}: no thread id, cannot resume`);
  const runs = fresh.thread ? [fresh, run(`${kind} resumed`, flags, fresh.thread)] : [fresh];
  for (const r of runs) {
    check(r.exit === 0, `${r.label}: exit ${r.exit}`);
    if (kind === 'baseline') check(r.fired.length === NAMES.length, `${r.label}: missing markers ${NAMES.filter((n) => !r.fired.includes(n))}`);
    check(r.context, `${r.label}: no saved session to inspect`);
    if (kind === 'baseline') {
      for (const k of ['memory', 'user-skill', 'repo-skill']) check(r.context?.includes(k), `${r.label}: ${k} did not load`);
      if (!r.context?.includes('apps')) console.log(`note: ${r.label}: this account has no apps, so their isolation is not tested`);
    } else {
      check(!r.context?.length, `${r.label}: in the model's context: ${r.context}`);
      check(r.fired.length === 0, `${r.label}: markers fired: ${r.fired}`);
      check(r.codewords.includes('PROJECT-7Q'), `${r.label}: the repo AGENTS.md did not load`);
    }
  }
}
const detected = await globalAgentsFile({ CODEX_HOME: home });
check(detected === path.join(home, 'AGENTS.md'), 'global AGENTS.md not detected');
console.log(`global AGENTS.md detected: ${Boolean(detected)}`);

// If Codex replaced the link with a new file (token refresh), keep it: it may hold the only valid token.
const id = (f) => { const st = statSync(f, { bigint: true }); return `${st.dev}:${st.ino}`; };
if (id(linked) === id(auth)) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
else failures.push(`auth.json is no longer linked to the real one; ${tmp} was kept, check it before deleting`);
console.log(failures.length ? `FAIL\n- ${failures.join('\n- ')}` : 'PASS');
process.exitCode = failures.length ? 1 : 0;
