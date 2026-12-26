// Protocol core tests: spec sections 4.1, 6, 7.2, 7.3; test list in 10.1.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  newLedger,
  validateDecisions,
  applyDecisions,
  checkResponse,
  applyResponse,
  stopDecision,
  finalStatus,
  findingTable,
} from '../plugins/codex-sparring/skills/review/scripts/run_round.mjs';

// --- helpers ---------------------------------------------------------------

function finding(id, severity, status = 'new') {
  return { id, severity, status, title: `${id} title`, location: 'a.js:1', problem: 'p', suggestion: 's' };
}

function response(verdict, findings = [], rebuttals = []) {
  return { verdict, summary: 'sum', findings, rebuttal_responses: rebuttals };
}

function reply(finding_id, resp) {
  return { finding_id, response: resp, reason: 'r' };
}

function decisions(round, map, other_changes = '') {
  const findings = {};
  for (const [id, decision] of Object.entries(map)) findings[id] = { decision, note: `${decision} note` };
  return { round, findings, other_changes };
}

/** Apply a round: check it is valid, then apply. */
function play(ledger, round, resp) {
  const errors = checkResponse(ledger, resp, round);
  assert.deepEqual(errors, [], `round ${round} should be valid`);
  applyResponse(ledger, resp, round);
}

function decide(ledger, round, map, other = '') {
  const d = decisions(round, map, other);
  assert.deepEqual(validateDecisions(ledger, d, round), []);
  applyDecisions(ledger, d);
  return d;
}

/** Assert a response is refused with an error matching `pattern`. */
function refused(ledger, round, resp, pattern) {
  const errors = checkResponse(ledger, resp, round);
  assert.ok(errors.some((e) => pattern.test(e)), `expected error ${pattern}, got ${JSON.stringify(errors)}`);
}

// --- decisions file ----------------------------------------------------------

describe('decisions file', () => {
  test('missing open finding, unknown id and missing other_changes are refused', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'minor')]));
    const errs = validateDecisions(l, { round: 1, findings: { F1: { decision: 'fixed', note: 'x' }, F9: { decision: 'fixed', note: 'x' } } }, 1);
    assert.ok(errs.some((e) => /F2: open finding has no decision/.test(e)));
    assert.ok(errs.some((e) => /F9: not an open finding/.test(e)));
    assert.ok(errs.some((e) => /other_changes is required/.test(e)));
  });

  test('invalid decision value, empty note and wrong round are refused', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    const errs = validateDecisions(l, { round: 2, findings: { F1: { decision: 'maybe', note: ' ' } }, other_changes: '' }, 1);
    assert.ok(errs.some((e) => /decisions.round must be 1/.test(e)));
    assert.ok(errs.some((e) => /decision must be one of/.test(e)));
    assert.ok(errs.some((e) => /note is required/.test(e)));
  });
});

// --- response checks -----------------------------------------------------------

describe('response checks', () => {
  test('duplicate ids', () => {
    refused(newLedger(), 1, response('changes_requested', [finding('F1', 'major'), finding('F1', 'minor')]), /F1: duplicate id/);
  });

  test('round 1 with a rebuttal reply to an unknown id', () => {
    refused(newLedger(), 1, response('changes_requested', [finding('F1', 'major')], [reply('F7', 'maintain')]), /F7: rebuttal reply to a finding that was not rejected/);
  });

  test('missing rebuttal reply', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'rejected' });
    refused(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open')]), /F1: rejected in round 1 but has no rebuttal reply/);
  });

  test('contradictory verdict in both directions', () => {
    refused(newLedger(), 1, response('approve', [finding('F1', 'major')]), /approve with an open blocker or major/);
    refused(newLedger(), 1, response('changes_requested', [finding('F1', 'minor')]), /changes_requested without an open blocker or major/);
  });

  test('reopened on a finding that was never closed, and still_open on a closed one', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'major')]));
    decide(l, 1, { F1: 'fixed', F2: 'ask_user' });
    refused(l, 2, response('changes_requested', [finding('F2', 'major', 'reopened')]), /F2: reopened on a finding that was never closed/);
    play(l, 2, response('changes_requested', [finding('F2', 'major', 'still_open')])); // F1 closes as fixed
    assert.equal(l.findings.F1.state, 'closed');
    decide(l, 2, { F2: 'ask_user' });
    refused(l, 3, response('changes_requested', [finding('F1', 'major', 'still_open'), finding('F2', 'major', 'still_open')]), /F1: still_open on a closed finding/);
    play(l, 3, response('changes_requested', [finding('F1', 'major', 'reopened'), finding('F2', 'major', 'still_open')]));
    assert.equal(l.findings.F1.state, 'open');
  });

  test('renumbered maintained finding: new id reuses an existing one, and the maintained one is missing', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'rejected' });
    const errs = checkResponse(l, response('changes_requested', [finding('F2', 'major')], [reply('F1', 'maintain')]), 2);
    assert.ok(errs.some((e) => /F1: maintained but not reported again/.test(e)));
    refused(l, 2, response('changes_requested', [finding('F1', 'major', 'new')], [reply('F1', 'maintain')]), /F1: status new reuses an existing id/);
  });

  test('an open ask_user finding left out of the response', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'minor')]));
    decide(l, 1, { F1: 'fixed', F2: 'ask_user' });
    refused(l, 2, response('approve', []), /F2: open finding left out/);
  });

  test('accept_rejection with the finding left out passes; reported again fails', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'rejected' });
    refused(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open')], [reply('F1', 'accept_rejection')]), /F1: reported again after accept_rejection/);
    play(l, 2, response('approve', [], [reply('F1', 'accept_rejection')]));
    assert.deepEqual(l.findings.F1.closed, { round: 2, how: 'withdrawn' });
  });

  test('severity change is allowed and logged', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'fixed' });
    play(l, 2, response('approve', [finding('F1', 'minor', 'still_open')]));
    assert.deepEqual(l.findings.F1.severity_history, [
      { round: 1, severity: 'major' },
      { round: 2, severity: 'minor' },
    ]);
  });

  test('the ledger keeps the complete finding text', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    assert.deepEqual(l.findings.F1.reports[0], { round: 1, title: 'F1 title', location: 'a.js:1', problem: 'p', suggestion: 's' });
  });
});

// --- stop decision ---------------------------------------------------------------

describe('stop decision', () => {
  test('approve stops the loop', () => {
    const l = newLedger();
    play(l, 1, response('approve', [finding('F1', 'minor')]));
    assert.equal(stopDecision(l, 1, 3), 'approve');
  });

  test('a mix of disputed and fixable findings continues', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'major')]));
    decide(l, 1, { F1: 'rejected', F2: 'fixed' });
    play(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open'), finding('F3', 'major')], [reply('F1', 'maintain')]));
    decide(l, 2, { F1: 'rejected', F3: 'fixed' });
    play(l, 3, response('changes_requested', [finding('F1', 'major', 'still_open'), finding('F4', 'blocker')], [reply('F1', 'maintain')]));
    assert.equal(stopDecision(l, 3, 6), 'continue', 'F4 is fixable, so no deadlock');
  });

  test('deadlock after two consecutive maintains; it wins over the cap', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'rejected' });
    play(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open')], [reply('F1', 'maintain')]));
    assert.equal(stopDecision(l, 2, 6), 'continue', 'one maintain is not a deadlock');
    decide(l, 2, { F1: 'rejected' });
    play(l, 3, response('changes_requested', [finding('F1', 'major', 'still_open')], [reply('F1', 'maintain')]));
    assert.equal(stopDecision(l, 3, 3), 'deadlock');
  });

  test('cap', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    assert.equal(stopDecision(l, 1, 1), 'cap');
  });
});

// --- final statuses ------------------------------------------------------------

describe('final status', () => {
  function stopped(l, reason) {
    l.stop = { reason };
    return l;
  }

  test('error and deadlock come first', () => {
    assert.equal(finalStatus(stopped(newLedger(), 'error'), null, true), 'error');
    assert.equal(finalStatus(newLedger(), null, true), 'error', 'no stop recorded');
    assert.equal(finalStatus(stopped(newLedger(), 'deadlock'), null, true), 'deadlock');
  });

  test('stopped at cap: a blocker fix not verified by Codex', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'major')]));
    const d = decisions(1, { F1: 'fixed', F2: 'rejected' });
    assert.equal(finalStatus(stopped(l, 'cap'), d, false), 'stopped at cap', 'stopped at cap wins over disputed');
  });

  test('plan default of 2 rounds, a major maintained in round 2 -> disputed, not stopped at cap', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    decide(l, 1, { F1: 'rejected' });
    play(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open')], [reply('F1', 'maintain')]));
    assert.equal(stopDecision(l, 2, 2), 'cap');
    const d = decisions(2, { F1: 'rejected' });
    assert.equal(finalStatus(stopped(l, 'cap'), d, true), 'disputed');
  });

  test('a rejection in the last round, never answered -> disputed', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major')]));
    assert.equal(finalStatus(stopped(l, 'cap'), decisions(1, { F1: 'rejected' }), true), 'disputed');
  });

  test('a dispute that closed in a later round does not cause disputed', () => {
    const l = newLedger();
    play(l, 1, response('changes_requested', [finding('F1', 'major'), finding('F2', 'major')]));
    decide(l, 1, { F1: 'rejected', F2: 'fixed' });
    play(l, 2, response('changes_requested', [finding('F1', 'major', 'still_open')], [reply('F1', 'maintain')]));
    decide(l, 2, { F1: 'fixed' });
    play(l, 3, response('approve', []));
    assert.equal(finalStatus(stopped(l, 'approve'), null, true), 'clean');
  });

  test('needs decision: an open ask_user finding of any severity', () => {
    const l = newLedger();
    play(l, 1, response('approve', [finding('F1', 'nit')]));
    assert.equal(finalStatus(stopped(l, 'approve'), decisions(1, { F1: 'ask_user' }), true), 'needs decision');
  });

  test('approve with an open minor, Claude fixes it -> clean with unverified fixes', () => {
    const l = newLedger();
    play(l, 1, response('approve', [finding('F1', 'minor')]));
    assert.equal(finalStatus(stopped(l, 'approve'), decisions(1, { F1: 'fixed' }), false), 'clean with unverified fixes');
  });

  test('approve with an open minor fixed plus an unrelated edit -> unverified changes', () => {
    const l = newLedger();
    play(l, 1, response('approve', [finding('F1', 'minor')]));
    assert.equal(finalStatus(stopped(l, 'approve'), decisions(1, { F1: 'fixed' }, 'also renamed a helper'), false), 'unverified changes');
  });

  test('approve with no findings, then an edit -> unverified changes', () => {
    const l = newLedger();
    play(l, 1, response('approve', []));
    assert.equal(finalStatus(stopped(l, 'approve'), null, false), 'unverified changes');
  });

  test('clean: approve on a matching snapshot; open minors are listed with their decision', () => {
    const l = newLedger();
    play(l, 1, response('approve', [finding('F1', 'minor'), finding('F2', 'nit')]));
    const d = decisions(1, { F1: 'rejected', F2: 'fixed' });
    assert.equal(finalStatus(stopped(l, 'approve'), d, true), 'clean');
    const rows = findingTable(l, d);
    assert.deepEqual(rows.map((r) => [r.id, r.outcome]), [
      ['F1', 'disputed'],
      ['F2', 'fixed, not verified by Codex'],
    ]);
  });
});
