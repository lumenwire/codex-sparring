# codex-sparring

Claude Code plugin that uses the OpenAI Codex CLI as a read-only reviewer you can argue with.

`docs/spec.md` is the source of truth: when behaviour changes, update it and the tests in the same change. The runner is `plugins/codex-sparring/skills/review/scripts/run_round.mjs`.

## Tests
- `npm test`: unit tests with a fake Codex; no install needed.
- `node tests/acceptance/isolation.mjs plugins/codex-sparring/skills/review/scripts/run_round.mjs`: four live Codex calls. Run it after changing the isolation flags or how Codex is launched.

## Constraints
- The runner stays one script that uses only Node built-ins (Node 22+).
- Never start Codex through a shell; pass an argument array.
- Never change the reviewed repository; use only read-only git commands.
- Everything must work on Windows, Linux and macOS.
