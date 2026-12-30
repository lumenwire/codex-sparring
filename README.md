# codex-sparring

Codex as a read-only reviewer you can argue with: plan and code review, structured findings, a reply protocol for rejections, and support for Windows, Linux and macOS.

codex-sparring is a [Claude Code](https://code.claude.com) plugin. Claude asks the OpenAI Codex CLI to review a plan or a code change, fixes what Codex finds, and argues back when it disagrees. Codex has to accept each rejection or maintain the finding with a counter-argument. The loop runs for a fixed number of rounds and ends with a report that says exactly what Codex verified and what it did not.

> **Status:** 0.1.0, the first release. Tested on Windows, Linux and macOS.

## When to use it

- **Use this plugin** when you want to argue with the reviewer, review plans as well as code, and get a final report that says what was reviewed and what was not.
- **Use OpenAI's [codex-plugin-cc](https://github.com/openai/codex-plugin-cc)** for a quick second opinion: `/codex:review` and `/codex:adversarial-review` each run one review. It also has an optional review gate that reviews Claude's responses through a `Stop` hook.

## Requirements

| | |
|---|---|
| Claude Code | 2.1.246 or later (tested with 2.1.332) |
| Node.js | 22 or later |
| Codex CLI | 0.172.0 or later, logged in (`npm i -g @openai/codex`, then `codex login`) |
| Git | A version that supports `--no-lazy-fetch` and `--no-optional-locks`. `/codex-sparring:doctor` checks this. |

## Install

In Claude Code, run these one at a time:

```
/plugin marketplace add lumenwire/codex-sparring
```

```
/plugin install codex-sparring@codex-sparring
```

Then check your setup:

```
/codex-sparring:doctor
```

## Usage

```
/codex-sparring:review code
/codex-sparring:review code --base main
/codex-sparring:review plan
/codex-sparring:review code --rounds 2 --effort high focus on error handling
```

| Option | Meaning |
|---|---|
| `plan` / `code` | What to review. Without it, Claude picks `plan` if a plan was just drafted and nothing is implemented, `code` if there are code changes, and asks otherwise. |
| `--rounds N` | Maximum review rounds. Default 3 for code, 2 for plans, at most 6. |
| `--base REF` | Code mode: review the net change from the merge base with `REF` to your working tree, committed and uncommitted. Without it, only uncommitted changes (staged, unstaged and untracked) are reviewed. |
| `--base auto` | Like `--base`, with the base found from `origin/HEAD`, `origin/main`, `origin/master`, `main` or `master`. |
| `--model M`, `--effort E` | Passed to Codex. |
| `--keep` | Keep the run folder after a successful run. |
| `--out DIR` | Create the run folder under `DIR` instead of the system temp directory. `DIR` must be outside the repository. |
| `--allow-unisolated` | Run even if the reviewer's configuration cannot be isolated (see below). |
| other text | Focus areas for the reviewer. |

The review only starts when you ask for it. Claude never starts it on its own, because every round costs Codex usage.

## How it works

1. Claude starts a run with a short description of the goal. Codex reads the repository itself; no code is pasted.
2. Codex reviews and returns findings in a fixed JSON format, each with an id and a severity: blocker, major, minor or nit.
3. Claude decides on every finding: **fixed**, **rejected** (with a reason) or **ask the user**, and applies the fixes.
4. In the next round Codex verifies the fixes, answers every rejection with **accept** or **maintain**, and checks the new changes.
5. The loop stops when Codex approves the current state, when it is deadlocked on disputed findings, or at the round limit.

### What the runner enforces, and what is only instructed

The runner script checks every Codex response against a findings ledger and decides when to stop and what the final status is. Claude does not judge that.

**Enforced by code:**
- **Stable finding ids:** ids stay stable and are unique, and status changes are valid.
- **Rebuttals:** every rejected finding gets exactly one reply.
- **Open findings stay visible:** an open finding is reported again until it is fixed or Codex withdraws it.
- **Verdict:** `approve` is given if and only if no blocker or major finding is open.
- **Codex actually looked:** a Codex answer counts only if Codex ran at least one shell command successfully, so a reviewer that could not read anything can't approve.
- **Approval matches the current state:** an approval counts only for the exact state Codex reviewed. Any later edit voids it.
- **Call budget:** at most 2 Codex calls per round, and never a round beyond the limit without asking you.

**Instructions, not checked:** the quality of findings, severity judgement, and Claude's triage.

### Final statuses

| Status | Meaning |
|---|---|
| **clean** | Codex approved the current state. Remaining minor or nit findings are listed with Claude's decision. |
| **clean with unverified fixes** | Codex approved, then Claude fixed some minor or nit findings that Codex has not seen. |
| **unverified changes** | Codex approved, but something changed afterwards that no finding accounts for. |
| **needs decision** | A finding is waiting for your decision. |
| **disputed** | Claude and Codex disagree on a blocker or major finding. The report shows both positions. |
| **stopped at cap** | The round limit was reached with a blocker or major fix that Codex has not verified. |
| **deadlock** | Codex maintained every remaining blocker or major finding that Claude rejected, two rounds in a row. |
| **error** | A round could not be completed, or `HEAD` moved during the run. |

### What an approval covers

- **Code mode:** the reviewed diff, the contents of untracked files, unchanged files through the `HEAD` commit, and touched submodules.
- **Plan mode:** the exact plan text and the state of the repository it was checked against.

**Not covered:** gitignored files, and an edit made and reverted while Codex was reading. Committing, resetting or rebasing during a run stops it with **error**.

## Reviewer isolation

Codex runs in its read-only sandbox, so it cannot change your files through shell commands. On top of that, the plugin isolates Codex's configuration:

- **Your Codex config is skipped:** your `config.toml` is not loaded, including its MCP servers, profiles and plugins.
- **Apps, plugins and skills are off:** apps (connectors such as Google Drive) and plugins from your ChatGPT account are disabled, and neither your skills nor the repository's are offered to the reviewer.
- **Hooks are off:** hooks don't run, and `.rules` files are not loaded.
- **The repo's config is skipped:** the reviewed repository's own `.codex/` folder (config, MCP servers, hooks) is not loaded. Code under review is the least trusted source.
- **One setting is kept:** on Windows, your `windows.sandbox` setting is passed to Codex, because without it Codex's sandbox refuses every command and Codex can't read your code.
- **Your login is untouched:** your normal Codex home and login are used, and no credentials are copied.

Known limits:
- **Global `AGENTS.md`:** your global `~/.codex/AGENTS.md` is still loaded; Codex has no setting to skip it. The plugin detects it and says so in the report. The repository's `AGENTS.md` is loaded as project context.
- **Managed configuration:** an administrator's managed Codex configuration can turn hooks, MCP servers, apps, plugins or skills back on, or change the approval policy. If one is found, the review stops before calling Codex unless you pass `--allow-unisolated`, and the report then says the configuration was not isolated. Requirements delivered from the cloud leave no local file and cannot be detected in advance.
- **Git filters:** Git filters such as Git LFS can run while the plugin takes snapshots of your working tree. They are listed in the report.

## Cost and privacy

- **Cost:** each round is at least one Codex call. There are at most 2 per round, so at most 12 per run at the 6-round limit. The report shows the number of calls.
- **Privacy:** plans and code are sent to OpenAI through the Codex CLI. The plugin keeps prompts and Codex output in a run folder in your system's temp directory, which contains source code. It is deleted after a successful run, together with the Codex sessions the run created, unless you pass `--keep`. After an error it is kept for diagnosis. Before the run starts, Claude writes its input (the goal, and in plan mode a plan that exists only in the conversation) to a temporary file outside the repository, and deletes it once the run has started.

## Troubleshooting

Run `/codex-sparring:doctor`. It checks:
- your Node and Codex versions, and your Codex login;
- that Codex accepts the exact arguments the plugin uses;
- that the isolated reviewer can actually run a read-only command in your repository (one short Codex call);
- that git supports the read-only options;
- managed configuration, a global `AGENTS.md`, a project `.codex/` folder, and Git filters.

## Development

```
npm test
```

The tests use Node's built-in test runner and a fake `codex` binary; they need git but no Codex installation. The behaviour is specified in [docs/spec.md](docs/spec.md).

## License

[MIT](LICENSE)
