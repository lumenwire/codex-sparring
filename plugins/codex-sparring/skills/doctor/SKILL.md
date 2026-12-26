---
name: doctor
description: Check that the environment is ready for codex-sparring reviews (Node, git, Codex CLI version and login, reviewer isolation). Use when the user runs /codex-sparring:doctor or a review fails to start.
disable-model-invocation: true
---

# codex-sparring doctor

1. Run `node --version`. If Node is missing, tell the user to install Node 22 or later and stop: the check below needs Node.
2. Run, from the repository the user wants to review:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/review/scripts/run_round.mjs" doctor --repo "<repo root>" --probe
```

`--probe` makes one short live Codex call (about a minute; use a timeout of 300000 ms) to check that the isolated reviewer can actually run a read-only command. Leave it out only if the user asks for a check without Codex usage.

3. Report each check in one line. `ok: true` passed, `ok: false` is a problem, `ok: null` is a note. For each problem, give the fix:
   - `node`: install Node 22 or later.
   - `git`: update git; the review needs `--no-lazy-fetch` and `--no-optional-locks`.
   - `codex`: install or update with `npm i -g @openai/codex`, or set `CODEX_BIN` to the native Codex executable.
   - `login`: run `codex login`.
   - `invocation:fresh` / `invocation:resume`: this Codex version does not accept the arguments the runner builds. Report the version and the error; the supported minimum is in the codex line.
   - `read_probe`: the reviewer cannot run commands, so a review would see nothing. On Windows this usually means the Codex Windows sandbox is not set up: check `windows.sandbox` in the user's `~/.codex/config.toml` (the `windows_sandbox` line says what was found) and that plain `codex exec` can run `git status` in this repo. Show the detail.
   - `managed_config`: an administrator's Codex configuration may force hooks, MCP servers, apps, plugins, skills or approval requests; reviews then need `--allow-unisolated`, and the reviewer's configuration is not isolated. `read_probe` is then skipped; add `--allow-unisolated` to run it only if the user agrees.
4. Explain the notes briefly: `windows_sandbox` is the one setting from the user's `config.toml` that reviews use; a global `AGENTS.md` is loaded by the reviewer; a project `.codex/` folder is not loaded during reviews; git filters (for example LFS) may run while the runner takes snapshots.
