# codex-sparring specification

Status: released as 0.1.0. What has been verified, and what has not, is listed in section 5 and in the acceptance results (section 10.2).

## 1. Overview

codex-sparring is a Claude Code plugin. It uses the OpenAI Codex CLI as a read-only reviewer of a plan or a code change, in a bounded review → fix → re-review loop. Claude is the only author: it triages each finding, applies fixes, and argues back when it disagrees. Codex must accept or maintain each finding Claude rejects.

Every promise in this document is either **enforced** by the runner and covered by tests, or labelled as an **instruction** that Claude or Codex follows.

**Guiding rule:** the runner reports **clean** only with evidence: an explicit `approve` from Codex on a state that matches the current state, and no open blocker or major finding. Remaining minor and nit findings are listed with Claude's decision.

## 2. Usage

Commands: `/codex-sparring:review`, `/codex-sparring:doctor`.

```
/codex-sparring:review plan|code [--rounds N] [--base REF|auto] [--model M] [--effort E] [--out DIR] [--keep] [--allow-unisolated] [focus...]
```

- **`plan`:** review an implementation plan against the repo. The plan is a file, or text from the conversation that Claude writes to a file.
- **`code`:** review a code change. Scope in section 9.
- **Mode missing:** Claude infers it: a plan was just drafted and nothing is implemented → `plan`; there are code changes → `code`; otherwise Claude asks. *(instruction)*
- **`--rounds N`:** maximum valid rounds. Default 3 for `code`, 2 for `plan`, hard cap 6.
- **`--model`, `--effort`:** passed to Codex. They are checked against a safe character set only, since Codex's accepted values change over time.
- **`--out DIR`:** parent folder for the run folder (section 4.3). **`--keep`:** keep the run folder after a successful run.
- **Remaining text:** focus areas added to the reviewer prompt.
- **`--allow-unisolated`:** the isolation opt-out (section 5).
- **Auto-start:** off (`disable-model-invocation: true`). Each round costs Codex quota or API money, so the review starts only when the user asks.

## 3. The review loop

1. Claude writes a JSON object to a file outside the repo and passes it to `init` with `--input`: `context` (the goal in a few sentences, focus areas, and project facts Codex can't discover from the repo) and, for a plan that exists only in the conversation, `plan_text`. `init` resolves mode, scope and base, checks isolation, creates the run folder (section 4) and saves the context there as `context.md`. Code is not pasted; Codex reads the repo itself. *(the content of the context is an instruction)*
2. Round 1: the runner builds the prompt from the role prompt (plan reviewer or code reviewer), `context.md`, and the **scope block**: exactly what to review (mode, the frozen base with `--base`, the current plan copy path in plan mode, and touched submodules with their state).
3. Claude triages each finding as `fixed`, `rejected` (with a reason grounded in code, docs or user decisions) or `ask_user`, applies the fixes, and writes the decisions file (section 4.1). Claude does not accept findings just because Codex is confident, and the user's CLAUDE.md and memory rules override Codex's suggestions. *(instruction)*
4. Later rounds: the runner builds the follow-up prompt from the decisions file: what was fixed per finding, what was rejected and why, and other changes since the last round. Codex verifies fixes, answers every rejection, and reviews the new changes for regressions. *(instruction to Codex; the answers are checked, section 6)*
5. The runner decides when to stop (section 7): approval on the current state, deadlock, or the round cap. It never runs a round beyond the cap without asking the user.
6. `finalize` returns the final status (section 7.3). Claude reports: rounds and calls, why the loop stopped, a table of id · severity · title · outcome, disputed findings with both positions in one line, questions for the user, and the run folder path.

Claude does not commit anything during a review. *(instruction)*

**Context between rounds:** rounds after the first resume the same Codex session (`codex exec resume <thread_id>`). **Scope block per attempt:** the runner builds the scope block before every attempt, from the same state as that attempt's "before" snapshot. The base, mode and plan source stay fixed from `run.json`; the touched submodules and the current plan copy path are refreshed. Every prompt, fresh or resumed, includes it. When an attempt has to start a fresh session (section 4.2), the prompt holds the role prompt, `context.md`, the current scope block, the full ledger with every finding's complete text, and the follow-up, not a prose summary.

## 4. Runner

### 4.1 Commands

`run_round.mjs` is one Node.js script with three review commands, plus `doctor` (section 11). Claude calls them; the runner keeps the state and makes every stop and status decision.

| Command | Input | Does | Output |
|---|---|---|---|
| `init` | mode, repo root, JSON `{context, plan_text?}` from the `--input` file (stdin when `--input` is absent), plan file path (plan mode, unless `plan_text` is given), options from section 2 | Resolves scope and base, records the original `HEAD`, checks that isolation can be established, creates the run folder, and writes `context.md`, `plan.md` when `plan_text` was given (this file is then the editable plan source), `run.json` (effective options, resolved scope, base, original `HEAD`, plan source path, whether the plan came from `plan_text`) and an empty ledger. | run folder path and scope summary, or "nothing to review", or an error |
| `round` | run folder; from round 2, `decisions-<k-1>.json` | Validates the decisions, builds the prompt, runs the attempts for one round (section 4.2), validates the response against the ledger, updates the ledger. | round result: findings path, attempts used, stop decision (`continue`, `approve`, `deadlock`, `cap`) or an error |
| `finalize` | run folder; `decisions-<last>.json` if the last round left open findings | Records the last decisions, recomputes the snapshot, computes the final status (section 7.3). | final status, rounds and calls, and per finding: id, severity, title, final decision, outcome |

All outputs are one JSON object on stdout. Later commands read every option and the fixed parts of the scope (mode, base, plan source) from `run.json`, never from repeated arguments. The rest of the scope block is rebuilt per attempt (section 3).

**One command at a time:** `round` and `finalize` take an exclusive lock on the run folder (a lock file created atomically, holding the process id, host name and start time) before reading or changing anything, and release it when done. A second command against the same run while the lock is held is refused before any Codex call. Attempts are reserved under the lock.

**Abandoned lock:** if the lock's host is this machine and its process no longer exists, the lock is abandoned. The next command removes it, records any attempt that was reserved but never completed as a failed attempt (it still counts toward the 2 per round), and continues with what is left. If nothing is left, the round ends with **error**. A lock from another host, or one whose owner is alive, is never removed automatically; the message tells the user how to remove it.

**Decisions file:** after each round, Claude writes `decisions-<k>.json` in the run folder:

```json
{
  "round": 1,
  "findings": {
    "F1": { "decision": "fixed",    "note": "what was changed" },
    "F2": { "decision": "rejected", "note": "reason, grounded in code, docs or user decisions" },
    "F3": { "decision": "ask_user", "note": "the question for the user" }
  },
  "other_changes": "changes since the last round not tied to a finding, or an empty string for none"
}
```

Every open finding needs exactly one entry. `other_changes` is required; an empty string means there were none. The runner refuses the file if an open finding is missing, an id is unknown, or `other_changes` is absent. `finalize` reads the decisions for the last round, so they are never lost.

**Call budget:** two separate limits.
- **Rounds:** valid rounds, as set by `--rounds`.
- **Attempts:** at most 2 Codex calls per round (section 4.2). The attempt count is written to the ledger before each launch, so a crash can't reset it.
- The worst case is 12 calls. `finalize` reports both counts.

### 4.2 Launching Codex

- **`CODEX_BIN`** is one executable path, never a command string.
- **Search order:** `CODEX_BIN`, then a PATH search that respects `PATHEXT` on Windows.
- **Native executables** (`.exe` and POSIX binaries) are started directly with `spawn` and `shell: false`.
- **`.cmd` and `.bat` launchers on Windows:** Node refuses to start these without a shell. The runner resolves known npm launcher layouts to their target (the native `codex.exe` shipped with the npm package, or `node.exe` plus Codex's JS entry point) and starts that directly. An unknown launcher stops with a message to set `CODEX_BIN` to the native executable. The runner never starts Codex through `cmd.exe` and never builds a command string.
- **Prompt:** always sent through stdin, which is then closed.
- **Options:** validated before launch (model and effort match a safe character set; paths exist).
- **Arguments:** one argument builder produces both forms, fresh (`exec <options> -`) and resumed (`exec <options> resume <thread_id> -`). `<options>` always include the isolation flags (section 5), `--sandbox read-only`, `--json` and `--output-schema`. They go **before** `resume`; Codex 0.172.0 rejects `--sandbox` after it (verified). The runner, `doctor` and the fake-binary tests all use this builder.
- **Codex version:** `init` and `doctor` read `codex --version` and refuse versions below the minimum (section 12).
- **Output:** `--output-schema` with `findings.schema.json` (section 6.1). The thread id is read from the JSON event stream (for example `thread.started`).
- **Cancellation:** when the runner itself is cancelled (Ctrl+C, or a signal to the runner), it kills the Codex process tree (`taskkill /T` on Windows), records the attempt as used, and stops the run with **error** (reason: cancelled). Runner-initiated cancellation takes precedence over the attempt table: it never leads to another Codex call.
- **Codex missing:** the runner stops with install instructions (`npm i -g @openai/codex`, `codex login`) or a hint to set `CODEX_BIN`.
- **Node missing:** the script can't report this itself. `SKILL.md` checks for Node before calling it, and `doctor` reports it.

**Attempts within a round.** At most 2. Before each attempt, the runner checks that `HEAD` still equals the original `HEAD`; a move stops the run with **error** (section 9) and takes precedence over any retry.

A Codex exit caused by the runner's own cancellation is not a failed attempt; it ends the run (see Cancellation above). Otherwise, an attempt **succeeds** only when the Codex process exits with code 0, **and** the thread that produced the response shows at least one shell command that completed with exit code 0 (an `item.completed` event of type `command_execution`) during this round, **and** that attempt wrote a valid response that passes the checks (section 6.3). A nonzero exit or a signal is a failure even if a valid-looking response exists. Without a successful command, Codex cannot have read the plan copy or the repository, so its answer is a failed attempt and never an approval (observed on Windows, where a sandbox that refuses every command produced an empty `approve`). Commands count per thread, not per attempt: a resume that only corrects its response after a failed check may run no new command, because the first attempt in that thread already read the inputs. The count starts at 0 again for a fresh attempt, and when the files changed since those commands ran: an approval needs a command run on the state it approves. When both attempts fail, the error lists the failure of each attempt.

| Attempt 1 | Outcome | Attempt 2 |
|---|---|---|
| fresh (round 1, or no thread id known) or resume | success | none |
| resume | resume fails before a response (no events, or a launch error) | fresh session with the full ledger (section 3) |
| any | nonzero exit or signal, invalid or empty output, no successful shell command, or a failed check (section 6.3), **with** a thread id | resume that thread with the errors |
| any | the same, **without** a thread id | fresh session with the full ledger and the errors |
| any | working tree changed during the call (section 7.1) | same as above, with a note that files changed; the result of attempt 1 is discarded |

A launch error is a failed attempt. Any other failure during a round, such as a snapshot that cannot be taken or an event log that cannot be written, stops the run with **error** at once. The error is recorded, so `finalize` can always report it.

If attempt 2 fails for any reason, the run stops with **error**. There is never a third call.

### 4.3 Run folder

- **Location:** a new folder named with a timestamp plus random suffix, for example `codex-sparring-20261129-101500-a3f9/`, created by `init` in the system temp folder, or under the folder given with `--out`. The runner always creates a fresh folder and never reuses an existing one. On Linux and macOS only the user can open it (mode 0700).
- **Containment:** `init` resolves the final path (following symlinks) and refuses it if it lies inside the reviewed repo or one of its submodules, because the run files would then enter the review scope.
- **Contents:** `context.md`, `run.json`, prompts, plan copies, decisions, the ledger, findings and event logs.
- **Cleanup:** the runner deletes only the folder it created, together with its Codex sessions (section 5). Both are deleted after a successful run unless `--keep` is given, and kept after an error for diagnosis.
- **Privacy:** prompts, plan copies and event logs contain source code.
- **Input file:** before `init`, Claude writes the `--input` JSON (context, and `plan_text` when given) to a file outside the repo, and deletes it after `init` returns, whatever the status. *(instruction)*
- **No other writes:** apart from that input file, the run folder and Codex session data in `CODEX_HOME/sessions` (section 5) are the only things the plugin writes. The runner's own git commands are read-only: they run with `git --no-optional-locks` so git doesn't refresh `.git/index`, with `git --no-lazy-fetch` so a partial clone never downloads missing objects, and diffs use `--no-ext-diff --no-textconv` so no configured diff or text-conversion program runs. An object that is needed but not available locally is a scope error. Untracked files are hashed by reading them directly, and symlinks are never followed. Git runs with `-c core.fsmonitor=false`, so no filesystem monitor is started.
  - **Index copy:** `git diff` refreshes the index even with `--no-optional-locks`, so each diff runs on a copy of the index in the system temp folder, deleted right after. The copy keeps the original's timestamp, rounded down to the second, so git still notices edits made in the same second as the last index write.
  - **Known exception:** clean and process filters configured through `.gitattributes` (for example Git LFS) can run while git compares working-tree files, and may write to their own storage, such as `.git/lfs`. The runner doesn't block them, because that would exclude every LFS repo. `doctor` and `init` list the filters that apply to the repo, including those configured only in a submodule or an untracked nested repository (with its path), and the final report names them.
  - **Options, not environment variables:** an older git silently ignores an unknown environment variable but rejects an unknown option. `init` and `doctor` probe `git --no-optional-locks --no-lazy-fetch -c core.fsmonitor=false version`; if git rejects it, the run stops and names the missing option.

### 4.4 Paths in SKILL.md

- `${CLAUDE_SKILL_DIR}` for the review skill's own scripts, `${CLAUDE_PLUGIN_ROOT}` for shared resources. Both are substituted in a plugin skill's Markdown body and in `allowed-tools` Bash rules (Claude Code docs, skills page). They are **not** environment variables in commands Claude runs, so `SKILL.md` writes them literally in the body, and Claude Code replaces them when it loads the skill. Expanded paths are always quoted.
- The script is called as `node "<skill dir>/scripts/run_round.mjs" …`, so it works from Bash and PowerShell.
- `init` input goes in a file Claude writes with the Write tool, passed with `--input`, not a heredoc or pipe: Claude Code's Bash safety check refuses a heredoc holding JSON (braces with quotes), and a command with an expanded variable such as `$PWD` in quotes. Found in the end-to-end runs on 2026-11-29. The file must be outside the repo, or it would be an untracked change in scope; `init` refuses it otherwise. A UTF-8 byte-order mark is ignored.

## 5. Reviewer isolation

The reviewer runs in a read-only sandbox (`codex exec --sandbox read-only`) **with an isolated configuration**. The read-only sandbox limits the shell commands Codex runs, but on its own it doesn't stop tools or hooks from Codex's configuration. Hence the isolation.

The plugin does not claim that Codex "can never edit files" until the acceptance tests in section 10.2 have passed.

- **Layers:** Codex can load configuration from three layers: the user's (`config.toml`, `hooks.json` and `AGENTS.md` in `CODEX_HOME`), the project's (a `.codex/` folder in the reviewed repo) and an administrator's managed configuration. Project configuration matters most, because the repo under review is the least trusted source.
- **Method:** Codex runs with the user's own `CODEX_HOME`, so authentication is untouched and nothing is copied. Every call, fresh and resumed, adds:
  - `--ignore-user-config`: the user's `config.toml` is not loaded, including its MCP servers, profiles and plugin settings. Project trust is stored there, so Codex treats the repo as untrusted and the project `.codex/` layer (config, MCP servers, hooks, rules) is not loaded either;
  - `-c features.hooks=false`: hooks from `hooks.json` and any other non-managed source don't run (`--ignore-user-config` alone does not stop them);
  - `-c features.apps=false` and `-c features.plugins=false`: apps (connectors such as Google Drive or GitLab) and plugins can be enabled in the user's ChatGPT account. Codex loads those without `config.toml`, so `--ignore-user-config` does not stop them, and app tools do not run in the read-only sandbox;
  - `-c skills.include_instructions=false`: skills from `CODEX_HOME/skills`, `~/.agents/skills` and the reviewed repo's `.agents/skills` are not offered to the reviewer. Codex loads the repo's skills even when the project is untrusted;
  - `--ignore-rules`: user and project `.rules` files are not loaded;
  - `-c approval_policy="never"`: Codex can't ask to run a command outside the sandbox. Without it, Codex 0.180.0 ran `exec` with `on-request` even with `--ignore-user-config` (seen on macOS): the requests were rejected only because `exec` has no one to approve them.

  Model and effort are passed explicitly. One user setting is carried over: if the user's `config.toml` sets `windows.sandbox` (as `[windows]` `sandbox = "..."` or a top-level `windows.sandbox`), the runner passes it as `-c windows.sandbox="<value>"` on every call. `--ignore-user-config` drops it otherwise, and on Windows the read-only sandbox then refuses every command, including reads (observed with `sandbox = "elevated"`). The value must match the safe character set; it only selects how Codex's own sandbox is set up and adds no tools.
- **Verified** on Codex 0.172.0, Linux, 2026-11-29, with a marker MCP server and a marker hook in the user and project layers: all four fire without the flags, none fires with them, in a fresh and a resumed run. A shell write is denied by the read-only sandbox in both.
- **Verified** 2026-12-26 with `tests/acceptance/isolation.mjs`, which uses the runner's own isolation flags: Codex 0.172.0 on Linux and 0.180.0 on macOS. All four markers fire without the flags and none with them, fresh and resumed.
- **Verified** 2026-12-26 with the extended `isolation.mjs`, Codex 0.172.0 on Linux and 0.180.0 on Windows and macOS: without the flags, a marker memory, a user skill, a repo skill and the account's apps reach the model; with them, none does, fresh and resumed. Before the apps, plugins and skills flags were added, the account's apps, its plugins' skills, and user and repo skills all reached the isolated reviewer (seen on Windows). Memories did not: they are off unless `config.toml` enables them.
- **AGENTS.md:** the reviewed repo's `AGENTS.md` loads, since it is project context in text form. The global `~/.codex/AGENTS.md` (or `AGENTS.override.md`) **also loads**: Codex reads it from `CODEX_HOME` and has no setting to skip it. It is text the user wrote, not tools or hooks, so this is accepted. `init` detects the file, and the final report says it was loaded.
- **Managed configuration:** `requirements.toml` can force managed hooks, apps or plugins on, which the flags above cannot override (verified on Windows with a managed hook and with forced apps, Codex 0.180.0). `init` checks the known locations (`/etc/codex/managed_config.toml` and `/etc/codex/requirements.toml` on Linux and macOS, `%ProgramData%\OpenAI\Codex\requirements.toml` on Windows, the `com.openai.codex` preference domain on macOS). `managed_config.toml` in `CODEX_HOME` is not checked on Windows, because Codex ignores it there (verified on 0.172.0 and 0.180.0). If a checked location configures managed hooks or MCP servers, forces apps, plugins or skills on, or rules out the approval policy `never`, isolation cannot be established. Requirements delivered from the cloud leave no file and cannot be detected before launch; the README says so.
- **When isolation cannot be established:** `init` stops before any Codex call and explains why. `--allow-unisolated` lets the run continue, and the report then says "read-only sandbox, configuration not isolated".
- **Session data:** Codex saves its sessions in `CODEX_HOME/sessions`, which `resume` needs (`--ephemeral` can't be used, because an ephemeral session can't be resumed). This is the one expected write outside the run folder. When the run folder is deleted (section 4.3), the runner also deletes its sessions with `codex delete --force <thread_id>`. Sessions it could not delete are listed in the final report. Without a terminal, Codex 0.172.0 refuses to delete unless `--force` and a session UUID are given (verified).
- **Managed configuration on Linux, verified** 2026-12-26 with Codex 0.172.0 and a private `/etc/codex` per run:
  - `managed_config.toml` that turns hooks and apps on and adds an MCP server: all three take effect despite the flags, and `init` refuses to start. The same holds for `requirements.toml` that forces apps on.
  - A hook in `requirements.toml` without `[features] hooks = true` does not run with the flags; `init` still refuses, to be safe.
  - `managed_config.toml` can also change the approval policy to `on-request` and offer skills to the reviewer again, and `requirements.toml` can rule out `never` with `allowed_approval_policies`. `init` refuses to start in these cases too. The sandbox stays read-only: `sandbox_mode = "workspace-write"` there did not override `--sandbox read-only`.
- **Managed configuration on macOS, verified** 2026-12-26 with Codex 0.180.0 and test policies in `/etc/codex`:
  - `managed_config.toml` that turns hooks, apps and skills on, adds an MCP server and sets the approval policy to `on-request`: all of it takes effect despite the flags, and `init` refuses to start. The sandbox stays read-only, even with `sandbox_mode = "workspace-write"` there.
  - `requirements.toml` that forces a managed hook or apps on: they take effect despite the flags, and `init` refuses to start. It also refuses when `allowed_approval_policies` rules out `never`, and starts when `requirements.toml` agrees with the flags.
- **Not tested:** policies delivered through macOS device management (MDM). `init` reads the `com.openai.codex` preference domain, but this was not tried with a real MDM policy.

## 6. Findings, ledger and checks

### 6.1 Response format

`findings.schema.json` fixes the shape of each Codex response:
- `verdict`: `approve` or `changes_requested`;
- `summary`;
- `findings`: each with `id`, `severity` (`blocker`, `major`, `minor`, `nit`), `status` (`new`, `still_open`, `reopened`), `title`, `location`, `problem`, `suggestion`;
- `rebuttal_responses`: each with `finding_id`, `response` (`accept_rejection` or `maintain`) and `reason`.

The schema fixes only the shape. The protocol rules are checked by the runner (section 6.3).

### 6.2 Ledger and finding states

The runner keeps `ledger.json` in the run folder. Per finding it records: id, the complete finding text from each round it was reported (title, location, problem, suggestion), severity history, status history, the round raised, Claude's decision and note per round, and Codex's rebuttal responses. A fresh session can therefore answer a rejection by id with the full original finding in front of it.

**Finding states:** open → closed → reopened. A finding closes only in one of two ways:
- **fixed:** Claude marked it `fixed`, and Codex leaves it out of the next response;
- **withdrawn:** Claude marked it `rejected`, and Codex answers `accept_rejection`.

Every other open finding is carried forward until it closes. Codex must report it again as `still_open`.

- **`ask_user` findings** stay open. No rebuttal reply is expected, and Codex keeps reporting them.
- **Severity** may change between rounds, for example when a partial fix turns a major into a minor. The ledger keeps the history, and the report shows the latest.

### 6.3 Checks per response

| Check | Example of a failure |
|---|---|
| Ids unique within the response | two findings `F3` |
| Still-open and reopened ids exist in the ledger | `still_open` on an unknown id |
| New ids do not reuse an existing id | Codex renumbers a maintained finding |
| Valid status changes | `reopened` on a finding that was never closed |
| Open findings are reported again, except those marked `fixed` and those withdrawn by an `accept_rejection` in the same response | an `ask_user` or maintained finding left out |
| A withdrawn finding does not come back as still open | `still_open` after `accept_rejection` |
| Exactly one rebuttal reply per finding rejected in the last round, and no others | missing reply; reply to an unknown id |
| A maintained finding is reported again as still open | `maintain` without the finding |
| Verdict matches severities, in both directions | `approve` with an open blocker or major; `changes_requested` with only minor and nit findings |

Before these checks, the attempt itself must show a successful shell command (section 4.2); a response from a reviewer that read nothing is never checked as an answer.

**Order:** the runner validates rebuttal replies first, then computes which findings must be reported again.

**Verdict rule:** `approve` if and only if no blocker or major finding is open.

**Failed check:** handled as the second attempt of the round (section 4.2), not as a new round. Empty or unparsable output is handled the same way.

**Enforced vs instructed:** the stop decision, the deadlock decision and the final status are computed from the ledger by the runner. Finding quality, severity judgement and Claude's triage are instructions.

## 7. Snapshots, stopping and final status

### 7.1 Snapshots

Each round records the state Codex reviewed. Both modes share one **repo fingerprint**: `HEAD`; a hash of the diff from the base (`HEAD` in default and plan mode, the merge base with `--base`) to the working tree; a deterministic hash of every untracked file's path, entry type (file, symlink, executable bit) and contents, sorted by path, where a symlink's contents are its target string, never the file it points to (as git does); an untracked nested repository, which git lists only as a folder, is fingerprinted the same way as the reviewed repo; and for each touched submodule (section 9) its state. For a checked-out submodule the state is its `HEAD`, diff hash, untracked files hashed the same way, and the states of its own touched submodules, recursively. For a removed or uninitialized submodule it is the recorded commit change and the checkout state (`removed` or `not initialized`).

- **Plan mode:** for each round the runner copies the plan into the run folder and points Codex at the copy, so the plan can't change during the round. The snapshot is the hash of the copy plus the repo fingerprint, because Codex judged the plan against the repo.
- **Code mode:** the snapshot is the base commit plus the repo fingerprint.
- **Before and after:** the runner takes the snapshot before **and** after each Codex call. A moved `HEAD` stops the run (section 9). Any other difference discards the attempt's result (section 4.2).
- **Known limit:** an edit made and reverted during a call is not detected.

**What an approval covers:** in code mode, the reviewed diff and untracked file contents, unchanged files through the `HEAD` commit, and touched submodules as above. In plan mode, the plan bytes and the same repo fingerprint. Gitignored files are not covered, and the report says so.

**Approval voided by edits:** an `approve` is valid only for its snapshot. `finalize` recomputes it: in plan mode it hashes the **original** plan file (the source path in `run.json`) and compares it with the last reviewed copy, plus the repo fingerprint. Any difference voids the approval.

### 7.2 Stopping and deadlock

The loop stops at the first of:
1. **Approval:** Codex returns `approve` (which, by the verdict rule, means no open blocker or major finding).
2. **Deadlock:** every remaining blocker or major finding was rejected by Claude and maintained by Codex on two consecutive rounds.
3. **Cap:** the round limit is reached.

- **Mixed case:** while any blocker or major finding is still fixable, the loop continues. Disputed findings are carried forward.
- **Deadlock needs 3 rounds:** it can't trigger with the plan-mode default of 2. A maintained finding then ends as **disputed** at the cap (section 7.3), which still prevents a clean result.
- **Precedence:** if the cap and a deadlock are reached in the same round, the status is **deadlock**.
- **Extra rounds:** never without asking the user. The report can offer one verification round.

### 7.3 Final statuses

`finalize` computes the status from the stop reason, the findings still open, Claude's final decision for each (the last decisions file), and whether the current snapshot matches the last reviewed one. For a plan given as `plan_text`, the result also contains the plan text the status was computed from, because cleanup deletes the run folder that holds it. Every open finding has a final decision, because the decisions file must cover all of them. When several statuses apply, the first in this list wins.

| Status | When |
|---|---|
| **error** | the runner could not complete a round (launch failure, second attempt failed, scope error), or `HEAD` moved |
| **deadlock** | the loop stopped for deadlock (section 7.2) |
| **stopped at cap** | the loop stopped at the cap, and an open blocker or major finding has the final decision `fixed`: the fix was not verified by Codex |
| **disputed** | an open blocker or major finding is in dispute now: its final decision is `rejected`, and Codex either maintained it in the last round or never answered because the rejection came after the last round |
| **needs decision** | an open finding of any severity has the final decision `ask_user` |
| **unverified changes** | the last round was an `approve`, the snapshot no longer matches, and either no open minor or nit finding has the final decision `fixed`, or the final `other_changes` is not empty: something changed that no finding accounts for |
| **clean with unverified fixes** | the last round was an `approve`, the snapshot no longer matches, open minor or nit findings have the final decision `fixed`, and the final `other_changes` is empty; the fixes are listed as "fixed, not verified by Codex". That the edits are only those fixes is an instruction to Claude, not something the runner can check. |
| **clean** | the last round was an `approve` on a snapshot that matches the current state. Open minor and nit findings may remain; each is listed with its final decision. |

At the cap, every open blocker or major finding is `fixed`, `rejected` or `ask_user`, so the cap always ends in one of the first five statuses. **disputed** counts only findings that are still open, not disputes that closed in a later round.

## 8. Plan review

- **Plan source:** the user's plan file, or `plan.md` in the run folder when the plan came from the conversation. `run.json` records its path. Claude edits the source; it is never the copy Codex reads.
- The plan is copied into the run folder before each round (section 7.1). Claude edits the source; the next round reviews a fresh copy, and `finalize` compares the original with the last copy.
- `HEAD` is recorded and must not move, as in code mode (section 9).
- Codex checks the plan against the actual code: wrong assumptions about existing code, missing steps and edge cases, breakage of callers the plan doesn't mention, a much simpler approach, risky steps without a safeguard, and weak verification. Every finding points to a plan step or a `file:line`. *(instruction, in the plan-reviewer role prompt)*
- **Severity meaning** (both modes): `blocker` = will not work or causes damage; `major` = significant bug or gap; `minor` = worth fixing, low risk; `nit` = optional. *(instruction)*

## 9. Code review scope

- **Default:** uncommitted changes only (staged, unstaged and untracked), as one diff from `HEAD` to the working tree plus untracked files.
- **`--base REF`:** one net diff from `merge-base(REF, HEAD)` to the working tree, plus untracked files. This is what would land. Codex may still read individual commits for context.
- **`--base auto`** (opt-in): the base is detected from `origin/HEAD`, then `origin/main`, `origin/master`, `main`, `master`.
- **Base fixed for the whole run:** `init` resolves the ref and merge base once and keeps that commit for every round.
- **`HEAD` must not move:** a commit, reset or rebase during the run changes the scope. `init` records the original `HEAD`; the runner compares it before and after every Codex call and in `finalize`, in plan and code mode. Any change stops the run with **error** and a message. This takes precedence over the retry for a changed working tree.
- **Unborn branch** (no commits yet): supported in default mode, with the diff taken against the empty tree, so staged files are covered as well as untracked ones. With `--base`, it is an error.
- **Empty diff:** a clear "nothing to review" exit, not an error.
- **`--base auto` without a remote:** not an error by itself. A local `main` or `master` is used if it exists. It is an error only when none of the candidate refs exists.
- **Errors, with a clear message instead of guessing:** shallow clone without the merge base; `--base auto` with no candidate ref; ambiguous ref.
- **Submodules:** a submodule is **touched** if its recorded commit changed in scope **or** its working tree has any change, including untracked files only. Discovery runs with `--ignore-submodules=none`, so a submodule's `ignore` setting can't hide changes. Touched submodules are listed in the scope block with their state. For a checked-out submodule, Codex is told to run git inside it. A removed or uninitialized one is described by its recorded commit change only. A submodule path replaced by a symlink is never followed; newer git versions refuse to diff it, which is a scope error. Submodules inside a checked-out submodule are handled the same way, against its `HEAD`, and listed with their full path. All are part of the snapshot (section 7.1); an object needed for this that isn't available locally is a scope error.

## 10. Tests and acceptance

### 10.1 Unit tests with a fake `codex`

They run in CI on Windows, Linux and macOS. The fake records the arguments and stdin it received, and the tests check those, not just that a process started.

- **Launching:**
  - `.exe` launcher; `.cmd` launchers in the known npm layouts resolved to their native or Node target; an unknown `.cmd` shim stops with the `CODEX_BIN` message;
  - fresh and resumed arguments from the shared builder, with global options before `resume`;
  - paths with spaces, Unicode and shell metacharacters (`&`, `^`, `%`, `"`);
  - stdin closed after the prompt;
  - startup failure;
  - cancellation.
- **Commands and files:** decisions file with a missing open finding, an unknown id or no `other_changes` is refused; last-round decisions read by `finalize`; later commands read options from `run.json`; a fresh session's prompt contains the full text of a rejected finding.
- **Protocol:**
  - duplicate ids;
  - unknown rebuttal ids;
  - missing replies;
  - contradictory verdict in both directions (`approve` with an open major; `changes_requested` with only minor findings);
  - reopened findings;
  - renumbered maintained finding;
  - an open finding not marked `fixed` left out of the response (for example an `ask_user` finding);
  - `accept_rejection` with the finding left out passes; the same reply with the finding reported again as still open fails;
  - severity change logged;
  - a mix of disputed and fixable findings (deadlock rule);
  - cap and deadlock in the same round (deadlock wins).
- **Final statuses:** one test per status in section 7.3, including precedence when several apply, and:
  - `approve` with an open minor, Claude fixes it → **clean with unverified fixes**;
  - `approve` with no findings, then an edit → **unverified changes**;
  - `approve` with an open minor, Claude fixes it and lists an unrelated edit in `other_changes` → **unverified changes**;
  - plan mode at the default 2 rounds, a major maintained in round 2 → **disputed**, not **stopped at cap**;
  - a rejection in the last round, never answered → **disputed**;
  - a dispute that closed in a later round does not cause **disputed**.
- **Snapshots:**
  - an approval is voided by a later edit;
  - a file changed during a call discards that attempt's result and repeats it as the second attempt;
  - plan mode reviews the copy, so editing the original during a round leaves that round's input intact, but `finalize` sees the edit and voids the approval;
  - plan mode: an uncommitted repo change after the approval voids it;
  - an edit inside a touched submodule voids the approval;
  - a run whose only change is an untracked file inside a submodule, including one with `ignore=untracked`, is in scope and in the snapshot;
  - renaming an untracked file without changing its contents voids the approval;
  - retargeting an untracked symlink between two files with equal contents voids the approval; a dangling symlink is fingerprinted without error;
  - a staged submodule removal and an uninitialized submodule are fingerprinted by recorded commit and state, without a checkout.
- **Scope:**
  - default, `--base REF` and `--base auto`;
  - `--base` uses one net diff: a committed change reverted locally is not in it;
  - `HEAD` moves during a call, between rounds, and before `finalize`, in default mode, with `--base` and in plan mode; it stops with **error** and is never retried;
  - a submodule replaced by a symlink to a parent repository is not followed: filter discovery ends, and a snapshot either ends or is a scope error;
  - changes inside an untracked nested repository change the snapshot;
  - unborn branch in default mode is reviewed against the empty tree, staged files included; with `--base` it is an error;
  - empty diff exits with "nothing to review";
  - `--base auto` with no remote but a local `main` uses `main`; with no candidate ref it is an error;
  - shallow clone without the merge base, ambiguous ref.
- **Failures and budget:**
  - one test per row of the attempt table in section 4.2, including empty output before any thread id exists (fresh retry, not resume);
  - a nonzero exit after a valid `approve` is a failed attempt;
  - a `--base REF` run whose resume fails: the fresh prompt contains the frozen base in its scope block;
  - two overlapping `round` calls on the same run: the second is refused before any Codex call;
  - a crash after an attempt was reserved: the next command detects the abandoned lock, counts the attempt, and can continue or finalize;
  - cancelling the runner during the first attempt: no second launch, status **error** (cancelled), the attempt counted;
  - the touched-submodule list changes between rounds and between attempts: every prompt carries the current list;
  - `resume` fails, then a fresh session receives the ledger, and if that also fails → **error**;
  - an invalid or changed second attempt → **error**, never a third call;
  - the attempt count survives a crash between launches, and a crash after both attempts leaves none;
  - commands run before the files changed do not count for a later attempt;
  - a Codex that cannot be started, a snapshot that cannot be taken and an event log that cannot be written end in **error**, and `finalize` reports it;
  - `finalize` reports rounds and calls.
- **Run folder and git:**
  - `--out` pointing to an existing folder with user files: a fresh child folder is created, and cleanup deletes only that folder;
  - `--out` resolving inside the repo (also through a symlink) is refused;
  - an `--input` file inside the repo (also through a symlink) is refused; `init` reads the JSON from `--input`, a byte-order mark is fine, and a missing or invalid file is a usage error;
  - a repo folder whose name starts with `..` counts as inside the repo; only the user can open the run folder (POSIX);
  - `finalize` returns the text of a conversation-only plan it computed the status from, even if the file changes meanwhile, and lists sessions it could not delete;
  - the script runs through a symlinked folder;
  - a git that rejects `--no-lazy-fetch` stops `init` with a message naming the option;
  - snapshotting leaves `.git/index` untouched (also in submodules), a file whose timestamp alone changed is not a change, an edit as old as the index is still seen, and a configured text-conversion or external diff program is not run;
  - snapshotting a partial clone with a missing object neither contacts the remote nor writes objects, and ends in a scope error;
  - `init` writes `context.md` from its input into the new run folder; nothing is written before the folder exists;
  - a conversation-only plan (`plan_text`) becomes `plan.md` in the run folder; editing it after an approval voids the approval at `finalize`;
  - with a configured filesystem monitor, snapshotting does not start it; a configured clean filter is listed by `init` and in the report, also when only a submodule or nested repository configures it.
- **Did the reviewer look:** a valid `approve` with no successful shell command in the events (all refused) is a failed attempt, retried once, and ends with **error**, never **clean**; only `command_execution` items with exit code 0 count; `doctor --probe` fails when the probe call runs no command and makes no call without `--probe` or when managed configuration prevents isolation.
- **Windows sandbox setting:** `windows.sandbox` is read from `[windows]` and from a top-level dotted key, not from other tables; it is passed before `resume` on every call; an unsafe value is refused.
- **Isolation:** every fresh and resumed invocation contains `--ignore-user-config`, `--ignore-rules`, `-c features.hooks=false`, `-c features.apps=false`, `-c features.plugins=false`, `-c skills.include_instructions=false` and `-c approval_policy="never"` before `resume`; managed hooks and MCP servers, forced apps, plugins or skills, and an approval policy other than `never` are detected, and settings that agree with the isolation flags are not; a managed `requirements.toml` with hooks makes `init` stop, and the opt-out flag downgrades the report's wording; a global `AGENTS.md` is detected and named in the report.

### 10.2 Manual acceptance with real Codex

On each system before each release. A fake binary can't prove these.

- **Fresh and resumed runs:** each works with `--output-schema`.
- **Sandbox:** a shell write attempt is denied, in a fresh run and in a resumed run, while read-only commands succeed; on Windows with the user's `windows.sandbox` setting carried over. `doctor --probe` passes.
- **Isolation:** with a marker MCP server and a marker hook in each layer (user `config.toml` and `hooks.json`, a trusted project's `.codex/`, managed where available): a baseline run without the isolation flags shows every marker, and runs with them show none, fresh and resumed. The same holds for a marker memory, a user skill, a repo skill and the account's apps (if it has any). A global `AGENTS.md` is detected and reported; the repo's `AGENTS.md` loads. `node tests/acceptance/isolation.mjs <path to run_round.mjs>` checks all of this except the managed layer (four live calls).
- **Session cleanup:** after a successful run, the runner's sessions are gone from `CODEX_HOME/sessions`; with `--keep` or after an error they remain.
- **Plugin itself:**
  - installs and the skills are found;
  - a full plan review completes;
  - a full code review completes, including a rejection and the reply to it.

**Results**

- **macOS, 2026-12-26, Codex 0.180.0:** passed: `doctor --probe`; fresh and resumed runs; a code review with a rejection and the reply; a plan review (started with `claude -p`); writes denied in a fresh and a resumed `codex exec` call with the isolation flags; isolation, including apps, skills and memories; plugin install; session cleanup after success, and `--keep`; the managed layer (`managed_config.toml` and `requirements.toml` in `/etc/codex`: hooks and apps run despite the flags, and `init` refuses to start). Not run: managed policies delivered through MDM, and keeping sessions after an error.
- **Windows 11 Pro (build 26300), 2026-12-26, Codex 0.180.0 (npm), `windows.sandbox = "elevated"`:** passed: `doctor --probe`; writes denied and reads allowed in a fresh and a resumed `codex exec` call with the isolation flags; isolation, including apps, skills and memories; the managed layer (`requirements.toml`: its hook runs despite the flags, and `init` refuses to start); plugin install from a local marketplace; both skills found; a code review with a rejection and the reply; a plan review (reviews started with `claude -p`, Claude Code 2.1.358); session cleanup after success, and `--keep`. Without the carried-over `windows.sandbox`, a read was refused too. Not run: keeping sessions after an error.

## 11. `doctor` skill

The skill runs `run_round.mjs doctor --repo <dir>`, which returns one JSON object with a list of checks (`ok`: true, false, or null for a note). Reports:
- the Node version, or that Node is missing;
- the Codex version against the minimum, and the git option probe (section 4.3);
- whether the user is logged in (`codex login status`);
- whether Codex accepts the fresh and resumed invocations built by the runner's shared argument builder (section 4.2), checked by parsing, not by searching help text for flag names;
- with `--probe` (the skill passes it): whether the isolated reviewer can actually run a read-only command, by one short live call (`--ephemeral`, same isolation flags, low effort) asking Codex to run `git rev-parse --show-toplevel` in the repo; it fails unless the events show a successful command. It is skipped when managed configuration prevents isolation, unless `--allow-unisolated` is given. Parsing alone cannot catch a sandbox that refuses every command;
- the `windows.sandbox` value carried over from the user's `config.toml` (section 5), or a note on Windows if there is none;
- whether the isolated config can be applied: managed config check; a note if the current repo has project config in `.codex/` (it is not loaded during reviews); a note if a global `AGENTS.md` exists (it is loaded);
- clean or process filters (for example Git LFS) that apply to the current repo, since they may run during snapshots (section 4.3).

It contains no machine-specific install paths.

## 12. Supported versions and layout

| Component | Requirement |
|---|---|
| Node.js | 22 or later. CI tests the minimum and the current LTS. |
| Codex CLI | **0.172.0** (stable, 2026-11-24), the version the isolation, sandbox and argument tests were first run on (section 5); macOS acceptance passed on 0.180.0 (section 10.2). Codex releases about weekly and changed isolation-relevant behaviour recently (0.169.0: project config disabled in untrusted directories for `codex exec`; 0.172.0: `exec resume` restores saved sandbox settings unless overridden, which is why `--sandbox` is always passed). Lowering the minimum or supporting a newer release requires rerunning the acceptance tests in section 10.2. |
| Claude Code | The version used for the end-to-end runs (currently 2.1.332). Not lower than 2.1.246, which fixed a doubled plugin prefix in skill names. No earlier minimum is claimed. |
| Git | No fixed number: support is probed at runtime (section 4.3). Tested with 2.56.1. |

```
codex-sparring/
├─ .claude-plugin/marketplace.json
├─ plugins/codex-sparring/
│  ├─ .claude-plugin/plugin.json        # name, version, description, license, repository
│  └─ skills/
│     ├─ review/
│     │  ├─ SKILL.md
│     │  ├─ roles/  schema/
│     │  └─ scripts/run_round.mjs
│     └─ doctor/SKILL.md
├─ tests/                               # fake codex binary + tests from section 10.1
├─ docs/
├─ README.md  LICENSE  CHANGELOG.md
└─ .github/workflows/ci.yml             # windows-latest, ubuntu-latest, macos-latest
```

Versioning: `version` in `plugin.json` follows semantic versioning, with `CHANGELOG.md`.
