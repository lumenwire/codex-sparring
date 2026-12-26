# Follow-up review — round {{ROUND}}

The author has responded to your previous review. Re-inspect the current state of the plan/code (do not rely on memory of the old version).

## Fixed (author claims)
{{FIXED}}

## Rejected (with author's reasons)
{{REJECTED}}

## Awaiting the user's decision
{{ASK_USER}}

## Other changes since last round
{{OTHER_CHANGES}}

Instructions:
- For each fixed finding: verify the fix. If it is not fixed or the fix is wrong, report it again with the same id and `status: still_open`. If it is fixed, omit it.
- For each rejected finding: add exactly one entry to `rebuttal_responses`: `accept_rejection` if the reason is valid, or `maintain` with a concrete counter-argument. Omit a finding whose rejection you accept. Report a maintained finding again with the same id and `status: still_open`.
- Report every finding awaiting the user's decision again with the same id and `status: still_open`.
- Do not add `rebuttal_responses` for findings that were not rejected in the previous round.
- Review the new changes for regressions introduced by the fixes; report those as new ids (continue the numbering) with `status: new`. Use `status: reopened` for a previously closed finding that came back. Never reuse the id of an existing finding for a new one.
- Do not raise new nitpicks on code that was already reviewed and unchanged.
- `verdict` is `approve` if and only if no blocker or major finding remains open; otherwise `changes_requested`.
