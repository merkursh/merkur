import { expect, test } from 'bun:test';
import { isRecoveryOutcome, isRecoveryOutcomeRow } from './recovery-outcome';

const row = {
  kind: 'recovery_outcome',
  at_ms: 1,
  owner_id: 'owner',
  attempt_id: 1,
  carrier_id: 0,
  issuance_id: '',
  merkur_session_id: '',
  recovery_trigger: 'initial',
  recovery_path: 'issuance',
  recovery_phase: 'issuance_requested',
  recovery_end_reason: 'issuance_failed',
  cancellation_initiator: 'attempt',
  duration_ms: 20,
  capability_remaining_ms: 0,
  retry_index: 0,
  backoff_delay_ms: 0,
  handshake_admission_ms: 0,
  signaling_outcome: 'not_started',
  interactive_outcome: 'not_started',
  bulk_outcome: 'not_started',
};
test('failed startup outcomes need no session binding', () => {
  expect(isRecoveryOutcomeRow(row)).toBe(true);
  expect(isRecoveryOutcomeRow({ ...row, kind: 'recovery_progress' })).toBe(true);
  expect(isRecoveryOutcomeRow({ ...row, recovery_end_reason: 'guessed' })).toBe(false);
  expect(isRecoveryOutcomeRow({ ...row, recovery_path: 'teleport' })).toBe(false);
  expect(isRecoveryOutcomeRow({ ...row, duration_ms: -1 })).toBe(false);
  expect(isRecoveryOutcomeRow({ ...row, session_token: 'secret' })).toBe(false);
});

// The exact JSON the client core's ledger serializes (`RecoveryOutcome` in
// merkur-client::session::recovery): one wire fact, two languages.
test("the client core's recovery JSON is the shared vocabulary", () => {
  expect(
    isRecoveryOutcome({
      ownerId: 'browser',
      attemptId: 3,
      carrierId: 7,
      issuanceId: 'issuance',
      sessionId: 'session',
      trigger: 'page-resumed',
      path: 'rebind',
      phase: 'session_ready',
      endReason: 'session_ready_failed',
      cancellationInitiator: 'none',
      durationMs: 410,
      capabilityRemainingMs: 0,
      retryIndex: 0,
      backoffDelayMs: 0,
      handshakeAdmissionMs: 12,
      signalingOutcome: 'ready',
      interactiveOutcome: 'not_started',
      bulkOutcome: 'not_started',
    }),
  ).toBe(true);
});
