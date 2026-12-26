# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-26

First release.

### Added

- `/codex-sparring:review`: plan and code review by the Codex CLI in a bounded review, fix, re-review loop, with a reply protocol for findings Claude rejects.
- `/codex-sparring:doctor`: checks Node, git, the Codex version and login, the exact Codex invocations, reviewer isolation, and (with one live Codex call) that the reviewer can read the repository.
- Runner script `run_round.mjs` (commands `init`, `round`, `finalize`, `doctor`):
  - checks every Codex response against a findings ledger: stable ids, valid status changes, one reply per rejection, open findings reported again, verdict consistent with severities;
  - computes the stop decision (approval, deadlock, round limit) and one of eight final statuses;
  - ties approvals to a snapshot of the reviewed state, covering the diff, untracked files, submodules and the plan text;
  - runs Codex with its configuration isolated: user and project config, hooks, rules and skills are not loaded, and apps and plugins from the user's ChatGPT account are off;
  - limits each round to 2 Codex calls, recovers from a failed `resume` with a fresh session that gets the full ledger, and handles cancellation without starting another call;
  - accepts a Codex answer only if Codex ran at least one shell command successfully, so a reviewer that could not read the code never approves;
  - passes the user's `windows.sandbox` setting to Codex, so the read-only sandbox on Windows can run commands;
  - reads the `init` input from a file (`--input`) instead of a heredoc, which Claude Code's Bash safety check refuses;
  - uses only read-only git commands for scope and snapshots;
  - deletes the run folder and the Codex sessions it created after a successful run.
- Unit tests with a fake `codex` binary, and CI on Windows, Linux and macOS with Node 22 and 26.
