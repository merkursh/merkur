//! The client's carrier-rebind chaining state.
//!
//! Every other session secret dies within seconds of the handshake that
//! produced it. This one is retained across a network outage so a returning
//! client can re-authenticate without the application server, which makes it
//! the longest-lived secret in the client and the root of the whole rebind
//! chain. The keeper never hands it out: the only operations are producing
//! proofs over it, completing a rebind, and disposal. Both clients hold one —
//! the browser through `e2e-wasm`, the native client directly — so the chain
//! is advanced by one implementation.
//!
//! Keep it in memory only. An on-disk copy would be an offline-attackable file
//! whose compromise unwinds every generation of the chain.

use zeroize::Zeroize;

use crate::{
    ML_KEM_CIPHERTEXT_BYTES, ML_KEM_ENCAPSULATION_KEY_BYTES, RebindClientBootstrap,
    SESSION_COMMITMENT_BYTES, SESSION_NONCE_BYTES, SESSION_REBIND_SECRET_BYTES,
    SESSION_SECRET_BYTES, SessionCryptoError,
};

pub struct RebindKeeper {
    secret: [u8; SESSION_REBIND_SECRET_BYTES],
    counter: u64,
    /// The last attempt issued at this generation; the next request names one
    /// more, so the daemon can refuse an earlier attempt replayed after it.
    attempts: u64,
    lineage: [u8; SESSION_COMMITMENT_BYTES],
    /// Successor derived but not yet proven committed by the daemon.
    pending: Option<PendingRebind>,
}

struct PendingRebind {
    secret: [u8; SESSION_REBIND_SECRET_BYTES],
    counter: u64,
    attempt: [u8; 64],
}

/// What a completed rebind yields for the successor session.
pub struct RebindOutcome {
    /// `noise_psk[32] || direct_upgrade_secret[32]`.
    pub transport_secrets: zeroize::Zeroizing<[u8; 2 * SESSION_SECRET_BYTES]>,
    /// SHA-512 of the rebind response transcript. The successor's Noise
    /// prologue binds the request preamble, not this digest.
    pub prologue_digest: [u8; 64],
}

impl RebindKeeper {
    /// Starts the chain from the genesis combiner's rebind secret and the
    /// signed response transcript that fixes its lineage.
    pub fn from_session(
        rebind_secret: &[u8; SESSION_REBIND_SECRET_BYTES],
        response_transcript: &[u8],
    ) -> Result<Self, SessionCryptoError> {
        Ok(Self {
            secret: *rebind_secret,
            counter: 0,
            attempts: 0,
            lineage: crate::compute_rebind_lineage_digest(response_transcript)?,
            pending: None,
        })
    }

    /// The generation this keeper will request next.
    pub fn counter(&self) -> u64 {
        self.counter
    }

    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn pending_attempt_digest(&self) -> Option<&[u8; 64]> {
        self.pending.as_ref().map(|pending| &pending.attempt)
    }

    pub fn reconciliation_transcript(
        &self,
        session: &str,
        browser: &str,
        daemon: &str,
        nonce: &[u8; 32],
    ) -> Result<Vec<u8>, SessionCryptoError> {
        let pending = self
            .pending
            .as_ref()
            .ok_or(SessionCryptoError::InvalidTranscript)?;
        crate::build_rebind_reconciliation(
            session,
            browser,
            daemon,
            &self.lineage,
            self.counter,
            &pending.attempt,
            nonce,
        )
    }

    pub fn reconciliation_mac(
        &self,
        request: &[u8],
        successor: bool,
    ) -> Result<[u8; 64], SessionCryptoError> {
        let secret = if successor {
            &self
                .pending
                .as_ref()
                .ok_or(SessionCryptoError::InvalidTranscript)?
                .secret
        } else {
            &self.secret
        };
        crate::compute_rebind_reconciliation_mac(secret, request)
    }

    /// A join of edge candidate `nonce` to the committed generation, and its
    /// MAC under that generation's secret.
    pub fn join(
        &self,
        session: &str,
        browser: &str,
        daemon: &str,
        nonce: &[u8; 32],
    ) -> Result<(Vec<u8>, [u8; 64]), SessionCryptoError> {
        let request =
            crate::build_rebind_join(session, browser, daemon, &self.lineage, self.counter, nonce)?;
        let mac = crate::compute_rebind_join_mac(&self.secret, &request)?;
        Ok((request, mac))
    }

    /// Whether the daemon proved it joined `request` under the generation it
    /// was made in.
    pub fn verify_joined(&self, request: &[u8], counter: u64, mac: &[u8]) -> bool {
        counter == self.counter
            && crate::verify_rebind_joined_mac(&self.secret, request, mac).is_ok()
    }

    /// The current-generation answer cancels exactly the uncertain successor;
    /// the successor-generation answer proves the daemon already committed it.
    pub fn reconcile(&mut self, request: &[u8], counter: u64, mac: &[u8]) -> bool {
        let Some(pending) = self.pending.as_ref() else {
            return false;
        };
        let secret = if counter == self.counter {
            &self.secret
        } else if counter == pending.counter {
            &pending.secret
        } else {
            return false;
        };
        if crate::verify_rebind_reconciliation_response_mac(secret, request, counter, mac).is_err()
        {
            return false;
        }
        let Some(pending) = self.pending.as_ref() else {
            return false;
        };
        let Some(attempt) = crate::rebind_commit::reconciliation_attempt(request) else {
            return false;
        };
        if !bool::from(subtle::ConstantTimeEq::ct_eq(
            &pending.attempt[..],
            &attempt[..],
        )) {
            return false;
        }
        if counter == self.counter {
            self.abandon();
            true
        } else {
            self.promote().is_ok()
        }
    }

    /// The genesis final's MAC: under the generation-zero secret, with the
    /// lineage digest (which commits to the signed response) as its attempt.
    pub fn genesis_final_mac(&self, message: &[u8]) -> Result<[u8; 64], SessionCryptoError> {
        if self.counter != 0 || self.pending.is_some() {
            return Err(SessionCryptoError::InvalidTranscript);
        }
        crate::compute_rebind_final_mac(&self.secret, &self.lineage, message)
    }

    pub fn final_mac(&self, message: &[u8]) -> Result<[u8; 64], SessionCryptoError> {
        let pending = self
            .pending
            .as_ref()
            .ok_or(SessionCryptoError::InvalidTranscript)?;
        crate::compute_rebind_final_mac(&pending.secret, &pending.attempt, message)
    }

    pub fn renewal_intent(
        &self,
        session_id: &str,
        browser_node_id: &str,
        daemon_id: &str,
        nonce: &[u8; SESSION_NONCE_BYTES],
    ) -> Result<Vec<u8>, SessionCryptoError> {
        crate::build_session_renewal_intent(
            session_id,
            browser_node_id,
            daemon_id,
            &self.lineage,
            nonce,
        )
    }

    pub fn renewal_request(
        &self,
        proof: &[u8],
        signature: &[u8],
    ) -> Result<Vec<u8>, SessionCryptoError> {
        crate::build_session_renewal_request_transcript(proof, signature, self.counter)
    }

    pub fn renewal_mac(&self, request: &[u8]) -> Result<[u8; 64], SessionCryptoError> {
        crate::compute_session_renewal_request_mac(&self.secret, request)
    }

    pub fn verify_renewal(
        &self,
        request: &[u8],
        expiry: u64,
        generation_base: u64,
        accepted: bool,
        mac: &[u8],
    ) -> bool {
        crate::verify_session_renewal_response_mac(
            &self.secret,
            request,
            expiry,
            generation_base,
            accepted,
            mac,
        )
        .is_ok()
    }

    /// Issues the next attempt at this generation.
    pub fn begin_attempt(&mut self) -> u64 {
        self.attempts = self.attempts.saturating_add(1);
        self.attempts
    }

    /// The request PREAMBLE — what the successor Noise prologue binds. Message 1
    /// is not in here and cannot be: it is written under that prologue.
    pub fn request_transcript(
        &self,
        session_id: &str,
        browser_node_id: &str,
        daemon_id: &str,
        attempt: u64,
        client_nonce: &[u8; SESSION_NONCE_BYTES],
        encapsulation_key: &[u8; ML_KEM_ENCAPSULATION_KEY_BYTES],
    ) -> Result<Vec<u8>, SessionCryptoError> {
        crate::build_rebind_request_transcript(
            session_id,
            browser_node_id,
            daemon_id,
            self.counter,
            attempt,
            &self.lineage,
            client_nonce,
            encapsulation_key,
        )
    }

    /// The possession proof over a request transcript.
    pub fn request_mac(&self, request_transcript: &[u8]) -> Result<[u8; 64], SessionCryptoError> {
        crate::compute_rebind_request_mac(&self.secret, request_transcript)
    }

    /// Refusals authenticate only the retained attempt, without consuming its
    /// one-use bootstrap or mutating either generation.
    pub fn verify_refusal(&self, request: &[u8], reason: &str, mac: &[u8]) -> bool {
        crate::verify_rebind_refusal_mac(&self.secret, request, reason, mac).is_ok()
    }

    /// Checks a whole answer before the client publishes a carrier or consumes
    /// its bootstrap. Spoofed and stale answers change nothing.
    pub fn verify_response(
        &self,
        request: &[u8],
        daemon_nonce: &[u8; SESSION_NONCE_BYTES],
        ciphertext: &[u8; ML_KEM_CIPHERTEXT_BYTES],
        next_expected_input_seq: u32,
        noise_msg2: &[u8],
        mac: &[u8],
    ) -> bool {
        let Ok(response) = crate::build_rebind_response_transcript(
            request,
            daemon_nonce,
            ciphertext,
            next_expected_input_seq,
        ) else {
            return false;
        };
        crate::verify_rebind_response_mac(&self.secret, &response, noise_msg2, mac).is_ok()
    }

    /// Verifies the daemon's response proof, decapsulates, and derives the
    /// successor generation.
    ///
    /// The successor is held as **tentative**: this keeper still answers with
    /// generation *n* until [`Self::promote`]. The daemon commits its own side
    /// only when the successor Noise handshake completes, so promoting earlier
    /// would split the chain if the final handshake message were lost.
    ///
    /// The response transcript is rebuilt from the fields the caller will act
    /// on, never accepted as a blob off the wire, so the proof binds the exact
    /// `next_expected_input_seq` and ciphertext this session applies. The
    /// one-use bootstrap leaves its slot only once that proof verifies, so a
    /// spoofed answer leaves the attempt as it was.
    pub fn complete_rebind(
        &mut self,
        bootstrap: &mut Option<RebindClientBootstrap>,
        request_transcript: &[u8],
        daemon_nonce: &[u8; SESSION_NONCE_BYTES],
        ciphertext: &[u8; ML_KEM_CIPHERTEXT_BYTES],
        next_expected_input_seq: u32,
        noise_msg2: &[u8],
        response_mac: &[u8],
        checkpoint: &crate::NoiseCheckpoint,
    ) -> Result<RebindOutcome, SessionCryptoError> {
        let response_transcript = crate::build_rebind_response_transcript(
            request_transcript,
            daemon_nonce,
            ciphertext,
            next_expected_input_seq,
        )?;
        crate::verify_rebind_response_mac(
            &self.secret,
            &response_transcript,
            noise_msg2,
            response_mac,
        )?;
        let bootstrap = bootstrap
            .take()
            .ok_or(SessionCryptoError::InvalidTranscript)?;
        let secrets = bootstrap.complete(
            &self.secret,
            ciphertext,
            &response_transcript,
            noise_msg2,
            response_mac,
        )?;
        let secrets = secrets.bind_noise(checkpoint, &response_transcript)?;
        let prologue_digest = crate::hash_rebind_response_transcript(&response_transcript)?;
        let attempt = crate::compute_rebind_request_digest(request_transcript)?;
        if let Some(mut replaced) = self.pending.take() {
            replaced.secret.zeroize();
        }
        self.pending = Some(PendingRebind {
            secret: *secrets.rebind_secret(),
            counter: self.counter.saturating_add(1),
            attempt,
        });
        let mut transport_secrets = zeroize::Zeroizing::new([0u8; 2 * SESSION_SECRET_BYTES]);
        transport_secrets.copy_from_slice(&secrets.as_bytes()[..2 * SESSION_SECRET_BYTES]);
        Ok(RebindOutcome {
            transport_secrets,
            prologue_digest,
        })
    }

    /// Commits the tentative successor and wipes its predecessor. Call it only
    /// on proof the daemon committed too: its verified
    /// `session_rebind_reconciled` naming the successor.
    pub fn promote(&mut self) -> Result<(), SessionCryptoError> {
        let pending = self
            .pending
            .take()
            .ok_or(SessionCryptoError::InvalidTranscript)?;
        self.secret.zeroize();
        self.secret = pending.secret;
        self.counter = pending.counter;
        self.attempts = 0;
        Ok(())
    }

    /// Discards a tentative successor after a failed or abandoned rebind,
    /// keeping the current generation usable for another attempt.
    pub fn abandon(&mut self) {
        if let Some(mut pending) = self.pending.take() {
            pending.secret.zeroize();
        }
    }
}

impl Drop for RebindKeeper {
    fn drop(&mut self) {
        self.secret.zeroize();
        if let Some(pending) = self.pending.as_mut() {
            pending.secret.zeroize();
        }
    }
}

#[cfg(kani)]
mod proofs;

#[cfg(test)]
mod tests {
    use super::*;

    const CURRENT: [u8; SESSION_REBIND_SECRET_BYTES] = [0x11; SESSION_REBIND_SECRET_BYTES];
    const SUCCESSOR: [u8; SESSION_REBIND_SECRET_BYTES] = [0x22; SESSION_REBIND_SECRET_BYTES];
    const ATTEMPT: [u8; 64] = [0x33; 64];

    fn keeper() -> RebindKeeper {
        RebindKeeper::from_session(&CURRENT, b"merkur-response\0genesis").unwrap()
    }

    /// A keeper at generation `counter` holding a tentative successor, as a
    /// verified answer leaves it.
    fn pending(counter: u64) -> RebindKeeper {
        let mut keeper = keeper();
        keeper.counter = counter;
        keeper.pending = Some(PendingRebind {
            secret: SUCCESSOR,
            counter: counter + 1,
            attempt: ATTEMPT,
        });
        keeper
    }

    fn keeper_at(counter: u64) -> RebindKeeper {
        let mut keeper = keeper();
        keeper.counter = counter;
        keeper
    }

    fn reconciliation(keeper: &RebindKeeper) -> Vec<u8> {
        keeper
            .reconciliation_transcript("s", "b", "d", &[4; 32])
            .unwrap()
    }

    #[test]
    fn a_fresh_keeper_holds_generation_zero_and_no_successor() {
        let keeper = keeper();
        assert_eq!(keeper.counter(), 0);
        assert!(!keeper.has_pending());
        assert_eq!(keeper.pending_attempt_digest(), None);
        assert!(
            keeper
                .reconciliation_transcript("s", "b", "d", &[4; 32])
                .is_err()
        );
        assert!(keeper.final_mac(b"msg3").is_err());
        assert!(keeper.reconciliation_mac(b"x", true).is_err());
        // The genesis final is MACed under generation zero with the lineage.
        assert_eq!(
            keeper.genesis_final_mac(b"msg3").unwrap(),
            crate::compute_rebind_final_mac(&CURRENT, &keeper.lineage, b"msg3").unwrap()
        );
    }

    #[test]
    fn every_proof_is_under_the_generation_it_belongs_to() {
        let keeper = pending(4);
        assert_eq!(keeper.counter(), 4);
        assert!(keeper.has_pending());
        assert_eq!(keeper.pending_attempt_digest(), Some(&ATTEMPT));
        assert!(keeper.genesis_final_mac(b"msg3").is_err(), "not at genesis");
        // Either condition alone ends the genesis final: a later generation, or
        // a successor in flight at generation zero.
        assert!(
            pending(0).genesis_final_mac(b"msg3").is_err(),
            "a successor in flight"
        );
        let mut later = keeper_at(3);
        later.pending = None;
        assert!(
            later.genesis_final_mac(b"msg3").is_err(),
            "a later generation"
        );
        assert_eq!(
            keeper.final_mac(b"msg3").unwrap(),
            crate::compute_rebind_final_mac(&SUCCESSOR, &ATTEMPT, b"msg3").unwrap()
        );
        let request = reconciliation(&keeper);
        assert_eq!(
            crate::rebind_commit::reconciliation_attempt(&request),
            Some(ATTEMPT)
        );
        assert_eq!(
            keeper.reconciliation_mac(&request, false).unwrap(),
            crate::compute_rebind_reconciliation_mac(&CURRENT, &request).unwrap()
        );
        assert_eq!(
            keeper.reconciliation_mac(&request, true).unwrap(),
            crate::compute_rebind_reconciliation_mac(&SUCCESSOR, &request).unwrap()
        );
        let transcript = keeper
            .request_transcript(
                "s",
                "b",
                "d",
                2,
                &[5; 32],
                &[6; ML_KEM_ENCAPSULATION_KEY_BYTES],
            )
            .unwrap();
        assert_eq!(
            transcript,
            crate::build_rebind_request_transcript(
                "s",
                "b",
                "d",
                4,
                2,
                &keeper.lineage,
                &[5; 32],
                &[6; ML_KEM_ENCAPSULATION_KEY_BYTES]
            )
            .unwrap()
        );
        assert_eq!(
            keeper.request_mac(&transcript).unwrap(),
            crate::compute_rebind_request_mac(&CURRENT, &transcript).unwrap()
        );
        let bound = crate::bind_rebind_request_msg1(&transcript, b"msg1").unwrap();
        let refusal =
            crate::compute_rebind_refusal_mac(&CURRENT, &bound, "lineage_expired").unwrap();
        assert!(keeper.verify_refusal(&bound, "lineage_expired", &refusal));
        assert!(!keeper.verify_refusal(&bound, "control_link_stale", &refusal));
        let response = crate::build_rebind_response_transcript(
            &bound,
            &[7; SESSION_NONCE_BYTES],
            &[8; ML_KEM_CIPHERTEXT_BYTES],
            9,
        )
        .unwrap();
        let answer = crate::compute_rebind_response_mac(&CURRENT, &response, b"msg2").unwrap();
        assert!(keeper.verify_response(
            &bound,
            &[7; SESSION_NONCE_BYTES],
            &[8; ML_KEM_CIPHERTEXT_BYTES],
            9,
            b"msg2",
            &answer
        ));
        assert!(!keeper.verify_response(
            &bound,
            &[7; SESSION_NONCE_BYTES],
            &[8; ML_KEM_CIPHERTEXT_BYTES],
            10,
            b"msg2",
            &answer
        ));
    }

    #[test]
    fn renewal_proofs_are_under_the_current_generation() {
        let keeper = pending(4);
        let intent = keeper
            .renewal_intent("s", "b", "d", &[9; SESSION_NONCE_BYTES])
            .unwrap();
        assert_eq!(
            intent,
            crate::build_session_renewal_intent("s", "b", "d", &keeper.lineage, &[9; 32]).unwrap()
        );
        let proof = crate::build_session_renewal_delegation_proof(&intent, "c", b"cert").unwrap();
        let renewal = keeper.renewal_request(&proof, b"signature").unwrap();
        assert_eq!(
            renewal,
            crate::build_session_renewal_request_transcript(&proof, b"signature", 4).unwrap()
        );
        assert_eq!(
            keeper.renewal_mac(&renewal).unwrap(),
            crate::compute_session_renewal_request_mac(&CURRENT, &renewal).unwrap()
        );
        let granted =
            crate::compute_session_renewal_response_mac(&CURRENT, &renewal, 50, 4, true).unwrap();
        assert!(keeper.verify_renewal(&renewal, 50, 4, true, &granted));
        assert!(!keeper.verify_renewal(&renewal, 51, 4, true, &granted));
    }

    #[test]
    fn attempts_count_up_from_one_and_restart_at_promotion() {
        let mut keeper = pending(0);
        assert_eq!(keeper.begin_attempt(), 1);
        assert_eq!(keeper.begin_attempt(), 2);
        keeper.promote().unwrap();
        assert_eq!(keeper.counter(), 1);
        assert_eq!(keeper.begin_attempt(), 1);
        assert!(keeper.promote().is_err(), "nothing left to promote");
    }

    #[test]
    fn reconcile_settles_only_its_own_attempt_under_a_proven_answer() {
        // The current generation's answer cancels the successor.
        let mut keeper = pending(4);
        let request = reconciliation(&keeper);
        let cancel =
            crate::compute_rebind_reconciliation_response_mac(&CURRENT, &request, 4).unwrap();
        assert!(
            !keeper.reconcile(&request, 4, &[0; 64]),
            "an unproven answer"
        );
        assert!(keeper.has_pending());
        assert!(keeper.reconcile(&request, 4, &cancel));
        assert!(!keeper.has_pending());
        assert_eq!(keeper.counter(), 4);
        assert_eq!(keeper.secret, CURRENT);

        // The successor's answer commits it.
        let mut keeper = pending(4);
        let commit =
            crate::compute_rebind_reconciliation_response_mac(&SUCCESSOR, &request, 5).unwrap();
        assert!(
            !keeper.reconcile(&request, 4, &commit),
            "under the wrong generation"
        );
        assert!(keeper.reconcile(&request, 5, &commit));
        assert_eq!(keeper.counter(), 5);
        assert_eq!(keeper.secret, SUCCESSOR);
        assert!(!keeper.has_pending());

        // Another generation, or another attempt, settles nothing.
        let mut keeper = pending(4);
        let other =
            crate::compute_rebind_reconciliation_response_mac(&CURRENT, &request, 6).unwrap();
        assert!(!keeper.reconcile(&request, 6, &other));
        let foreign = crate::build_rebind_reconciliation(
            "s",
            "b",
            "d",
            &keeper.lineage,
            4,
            &[0x44; 64],
            &[4; 32],
        )
        .unwrap();
        let foreign_mac =
            crate::compute_rebind_reconciliation_response_mac(&CURRENT, &foreign, 4).unwrap();
        assert!(!keeper.reconcile(&foreign, 4, &foreign_mac));
        assert!(keeper.has_pending());
        // With nothing pending there is nothing to reconcile.
        keeper.abandon();
        assert!(!keeper.reconcile(&request, 4, &cancel));
    }
}
