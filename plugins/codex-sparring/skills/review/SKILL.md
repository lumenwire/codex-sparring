---
name: review
description: Use the OpenAI Codex CLI as a read-only reviewer of a plan or a code change, in a bounded review, fix, re-review loop where you can argue back. Start only when the user asks for a Codex review or runs /codex-sparring:review.
argument-hint: "plan|code [--rounds N] [--base REF|auto] [--model M] [--effort E] [--out DIR] [--keep] [--allow-unisolated] [focus...]"
disable-model-invocation: true
---

# Codex sparring review

Codex reviews; you are the only author. You triage every finding, apply fixes, and argue back when you disagree. Codex must accept or maintain each finding you reject. The runner script enforces the protocol and decides when to stop and what the final status is. Do not override it.

Runner: `node "${CLAUDE_SKILL_DIR}/scripts/run_round.mjs"`. It prints one JSON object per call. Use this exact invocation from Bash or PowerShell. Never call `codex` yourself.

## 1. Arguments

From `$ARGUMENTS`:
- `plan` or `code`. If missing: a plan was just drafted and nothing is implemented → `plan`; there are code changes → `code`; otherwise ask the user.
- `--rounds N` (default 3 for code, 2 for plan, at most 6), `--base REF` or `--base auto` (code only), `--model M`, `--effort E`, `--out DIR`, `--keep`, `--allow-unisolated`. Pass each one given to `init`.
- In plan mode, a path to an existing file in the arguments is the plan file (`--plan`), not a focus area.
- Remaining text: focus areas for the reviewer.

## 2. Check Node

Run `node --version`. If Node is missing or older than 22, stop and tell the user to install Node 22 or later. If anything else looks wrong later, suggest `/codex-sparring:doctor`.

## 3. Start the run

With the Write tool, write the input JSON to a file **outside the repository**: your scratchpad directory if this session has one, otherwise a new private folder (`mktemp -d` on Linux and macOS, a new folder in `%TEMP%` on Windows). A file inside the repo is refused.
- `context`: the goal in 1 to 3 sentences, the focus areas, and project facts Codex cannot discover from the repo (decisions the user made, constraints). Do not paste code; Codex reads the repo.
- `plan_text`: only in plan mode when the plan exists only in this conversation. Otherwise pass the plan file with `--plan`.

```json
{"context": "..."}
```

Then run `init` with the file. The same command works in Bash and PowerShell. Use literal absolute paths, not shell variables such as `$PWD`, and do not pipe or redirect the JSON:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/run_round.mjs" init --mode code --repo "<repo root>" --input "<input file>" [--base REF|auto] [--rounds N] [--model M] [--effort E] [--out DIR] [--keep] [--allow-unisolated]
```

After `init` returns, whatever its status, delete the input file (`rm` in Bash, `Remove-Item` in PowerShell): it can hold the plan text.

Plan mode: `--mode plan` plus either `--plan "<plan file>"` or `"plan_text"` in the JSON.

Results:
- `"status": "nothing to review"`: tell the user and stop.
- `"status": "ready"`: note `run_dir`. Mention any `notes` to the user: `windows_sandbox` (the user's Windows sandbox setting is passed to the reviewer), `global_agents` (their global AGENTS.md is loaded by the reviewer), `filters` (git filters such as LFS may run during snapshots), `unisolated`.
- `"status": "error"`: show the error. If it says the configuration cannot be isolated and the user did not pass `--allow-unisolated`, explain and ask the user before re-running with it.

## 4. Run rounds

```bash
node "${CLAUDE_SKILL_DIR}/scripts/run_round.mjs" round --run "<run_dir>"
```

A round can take several minutes: use a timeout of 600000 ms, or run it in the background and wait. The result lists `open_findings`, the `findings_file` (full text of each finding), `stop` and `next`.

After every round, read the findings file and triage **every** open finding:
- `fixed`: the finding is correct and worth fixing. Fix it now (plan mode: edit the plan source; code mode: edit the code and run quick relevant tests).
- `rejected`: it is wrong, out of scope, contradicts a user decision, or is a style preference. Give a one-line reason grounded in code, docs or the user's instructions.
- `ask_user`: a genuine product or design decision. Do not block the loop on it unless it makes further review meaningless.

Verify findings against the code; do not accept one just because Codex is confident. The user's CLAUDE.md and memory rules override Codex's suggestions.

Then write `<run_dir>/decisions-<round>.json` with the Write tool:

```json
{
  "round": 1,
  "findings": {
    "F1": { "decision": "fixed", "note": "what you changed" },
    "F2": { "decision": "rejected", "note": "why, grounded in facts" },
    "F3": { "decision": "ask_user", "note": "the question for the user" }
  },
  "other_changes": "changes since the last round not tied to a finding, or an empty string"
}
```

Every open finding needs exactly one entry. Be honest in `other_changes`: unrelated edits change the final status.

Follow `next`:
- `stop` is `continue`: write the decisions file, then run the next round.
- `stop` is `approve`, `deadlock` or `cap`: if findings are open, write the decisions file for this round, then finalize.
- `"status": "error"`: show the error and go to finalize; it keeps the run folder for diagnosis. If the error says no shell command completed, the reviewer could not read anything: suggest `/codex-sparring:doctor`.

Never start a round beyond the cap. Never run `init` again to get more rounds without asking the user.

## 5. Finalize

```bash
node "${CLAUDE_SKILL_DIR}/scripts/run_round.mjs" finalize --run "<run_dir>"
```

If the plan came from `plan_text`, the result has the final `plan`: the run folder that held it is usually deleted by now, so this is the only copy left.

After finalize, do not edit the reviewed files further as part of this review: the status describes the state at finalize.

## 6. Report

Keep it compact:
- First line: the final `status` exactly as finalize returned it (for example **clean** or **stopped at cap**), with rounds and Codex calls. If the status is `stopped at cap`, `clean with unverified fixes` or `unverified changes`, say which changes Codex has not verified and offer one more verification run.
- A table: id · severity · title · outcome (from `findings`).
- Disputed findings: both positions in one line each.
- Questions for the user (`ask_user` findings).
- Notes from `notes`: global AGENTS.md loaded, git filters, configuration not isolated. Always mention that gitignored files are not covered.
- If finalize returned a `plan`: the revised plan in full, unless no finding changed it.
- If `cleanup.sessions_not_deleted` is not empty: say that these Codex sessions, which can contain the user's code, are still stored, list the ids, and give the command to delete each one: `codex delete --force <id>`.
- The run folder path if it was kept.

Do not commit anything. Do not paste raw Codex output unless asked.
