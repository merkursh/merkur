//! What keyd does with its keys. Each operation answers one request; none
//! returns key material.

use std::collections::HashMap;
use std::io;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use merkur_authorization::{SESSION_CAPABILITY_CONTEXT, parse_session_capability};
use opaque_ke::errors::ProtocolError;
use opaque_ke::{
    CredentialFinalization, CredentialRequest, Identifiers, RegistrationRequest,
    RegistrationUpload, ServerLogin, ServerLoginParameters, ServerRegistration,
};
use p256::ecdsa::Signature;
use p256::ecdsa::signature::hazmat::PrehashSigner;
use rand_core::OsRng;
use ring::digest;
use ring::rand::{SecureRandom, SystemRandom};

use crate::budget::{Admission, Budget};
use crate::keys::{Keys, Suite};
use crate::locked::Locked;
use crate::registry::{RecordDigest, Registry, record_digest};
use crate::wire::{
    LOGIN_HANDLE_BYTES, Request, Response, STATUS_EXHAUSTED, STATUS_INTERNAL, STATUS_INVALID,
    STATUS_OK, STATUS_REFUSED, STATUS_UNAVAILABLE,
};

/// How far a capability's issue time may sit from keyd's clock, either way:
/// the daemon's own skew allowance, so keyd signs only what is live now.
const CAPABILITY_CLOCK_SKEW_MS: u64 = merkur_authorization::CLOCK_SKEW_MS;
/// The daemon's bound on a whole token; the payload segment is under it.
const MAX_CAPABILITY_SEGMENT_BYTES: usize = 8 * 1024;
/// RFC 8292 caps a VAPID JWT at 24 hours; the server reuses one for most of this.
pub const VAPID_LIFETIME_SECS: u64 = 12 * 60 * 60;
const MAX_VAPID_SUBJECT_BYTES: usize = 512;

/// How long a started login waits for its finish: the server's sign-in flow
/// lifetime, after which the flow is gone anyway.
pub(crate) const LOGIN_LIFETIME_MS: u64 = 2 * 60 * 1_000;
/// Resource bound: logins started and not finished. Each spent an attempt, so
/// an account holds at most `budget::MINUTE_LIMIT` per minute of
/// `LOGIN_LIFETIME_MS`; this caps the whole table against a server starting
/// logins for many accounts at once. At the bound a start is refused, never an
/// older login evicted.
const MAX_PENDING_LOGINS: usize = 1 << 16;
/// Prefixes the credential identifier of every evaluation keyd answers only so
/// both halves of a start look alike. No record is ever registered under it:
/// account ids are protocol ids, which never hold a NUL byte.
const DECOY_IDENTIFIER: &[u8] = b"merkur-opaque-decoy\0";

/// A login keyd started and holds until its one finish.
struct PendingLogin {
    user_id: String,
    server_identity: String,
    state: ServerLogin<Suite>,
    /// The record the login runs against; a finish after it was replaced fails.
    record: RecordDigest,
    password_change: bool,
    expires_at_ms: u64,
}

/// One accepted socket: its place in keyd's accept order, which is the order
/// the server dialed them in.
pub struct Connection {
    number: u64,
}

impl Connection {
    pub fn new(number: u64) -> Self {
        Self { number }
    }
}

/// The record registry and the fence, under one lock, so a fence and a record
/// write are ordered by it. A fence raises `floor` to the fencing connection's
/// number, and a record write commits only from a connection numbered at or
/// above it: once `FENCE` answers, no write from any connection accepted
/// before the fencing one commits, whatever that connection has or has not
/// read yet. The server fences when it gives up on a socket, so a write it
/// could not hear the end of has landed before it reads the account's state
/// again, or never lands.
struct Records {
    registry: Registry,
    floor: u64,
}

pub struct Service {
    keys: Locked<Keys>,
    budget: Mutex<Budget>,
    records: Mutex<Records>,
    pending: Mutex<HashMap<[u8; LOGIN_HANDLE_BYTES], PendingLogin>>,
    rng: SystemRandom,
}

impl Service {
    pub fn new(keys: Locked<Keys>, budget: Budget, registry: Registry) -> Self {
        Self {
            keys,
            budget: Mutex::new(budget),
            records: Mutex::new(Records { registry, floor: 0 }),
            pending: Mutex::new(HashMap::new()),
            rng: SystemRandom::new(),
        }
    }

    /// One framed response for one request body, on `connection`.
    pub fn handle(&self, body: &[u8], connection: &Connection) -> Vec<u8> {
        let now_ms = now_ms();
        let response = match crate::wire::decode(body) {
            None => Response::status(STATUS_INVALID),
            Some(request) => self.answer(request, connection, now_ms),
        };
        response.frame()
    }

    fn records(&self) -> MutexGuard<'_, Records> {
        self.records
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Whether a later connection fenced this one. Its socket is then ended:
    /// it could never write a record again, and its client redials.
    pub fn fenced(&self, connection: &Connection) -> bool {
        connection.number < self.records().floor
    }

    fn fence(&self, connection: &Connection) -> Response {
        let mut records = self.records();
        records.floor = records.floor.max(connection.number);
        Response::status(STATUS_OK)
    }

    /// Runs one record write for `connection`, under the lock a fence takes,
    /// unless a later connection fenced it. A write that fails to reach the
    /// log, or a compaction that fails after its rename, ends keyd: memory and
    /// the log could disagree, and the replay at the next start is the one
    /// account of record writes there is.
    fn write(
        &self,
        connection: &Connection,
        write: impl FnOnce(&mut Registry) -> io::Result<Response>,
    ) -> Response {
        let mut records = self.records();
        if connection.number < records.floor {
            return Response::status(STATUS_REFUSED);
        }
        match write(&mut records.registry) {
            Ok(response) => response,
            Err(error) => {
                tracing::error!(%error, "keyd: record registry write failed; stopping");
                std::process::abort();
            }
        }
    }

    fn answer(&self, request: Request<'_>, connection: &Connection, now_ms: u64) -> Response {
        match request {
            Request::PublicKeys => Response::status(STATUS_OK)
                .bytes(&self.keys.opaque_public_key)
                .bytes(self.keys.capability.public_key())
                .bytes(
                    self.keys
                        .vapid
                        .as_ref()
                        .map_or(&[][..], |vapid| &vapid.public_key[..]),
                ),
            Request::AuthStart {
                user_id,
                server_identity,
                record,
                login_request,
                registration_request,
            } => self.auth_start(
                user_id,
                server_identity,
                record,
                login_request,
                registration_request,
                now_ms,
            ),
            Request::RegistrationResponse { user_id, request } => {
                self.registration_response(user_id, request, now_ms)
            }
            Request::LoginFinish {
                user_id,
                handle,
                finish,
            } => self.login_finish(user_id, handle, finish, now_ms),
            Request::Register { user_id, upload } => self.register(connection, user_id, upload),
            Request::PasswordChangeStart {
                user_id,
                server_identity,
                record,
                login_request,
                registration_request,
            } => self.password_change_start(
                user_id,
                server_identity,
                record,
                login_request,
                registration_request,
                now_ms,
            ),
            Request::PasswordChangeFinish {
                user_id,
                handle,
                finish,
                upload,
            } => self.password_change_finish(connection, user_id, handle, finish, upload, now_ms),
            Request::Reset { user_id, upload } => self.reset(connection, user_id, upload),
            Request::Forget { user_id } => self.forget(connection, user_id),
            Request::Restore {
                user_id,
                installed,
                record,
            } => self.restore(connection, user_id, installed, record),
            Request::Fence => self.fence(connection),
            Request::SignCapability { segment } => self.sign_capability(segment, now_ms),
            Request::VapidJwt { audience, subject } => self.vapid_jwt(audience, subject, now_ms),
        }
    }

    /// Spends the account's attempt, or answers why not. Inputs are decoded
    /// before this, so a malformed request costs nothing and yields nothing.
    fn spend(&self, user_id: &str, now_ms: u64) -> Option<Response> {
        let mut budget = self
            .budget
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        match budget.spend(user_id, now_ms) {
            Ok(Admission::Admitted) => None,
            Ok(Admission::Exhausted { retry_after_ms }) => Some(
                Response::status(STATUS_EXHAUSTED)
                    .u32(u32::try_from(retry_after_ms.div_ceil(1_000)).unwrap_or(u32::MAX)),
            ),
            Err(error) => {
                tracing::error!(%error, "keyd: attempt log write failed");
                Some(Response::status(STATUS_INTERNAL))
            }
        }
    }

    /// The digest of `user_id`'s registered record, `Ok(None)` when keyd holds
    /// none, or an invalid answer when the record the server sent is not that
    /// one: keyd, not the server, decides which record an exchange runs against.
    fn registered_record(
        &self,
        user_id: &str,
        record: Option<&[u8]>,
    ) -> Result<Option<(RecordDigest, ServerRegistration<Suite>)>, Response> {
        let current = self.records().registry.current(user_id);
        match (current, record) {
            (None, None) => Ok(None),
            (Some(digest), Some(record)) if digest == record_digest(record) => {
                match ServerRegistration::<Suite>::deserialize(record) {
                    Ok(record) => Ok(Some((digest, record))),
                    Err(error) => {
                        tracing::error!(%error, "keyd: a registered record does not deserialize");
                        Err(Response::status(STATUS_INVALID))
                    }
                }
            }
            _ => Err(Response::status(STATUS_INVALID)),
        }
    }

    /// One start answers a login and a registration, so the browser learns
    /// nothing about whether the account exists before it proves a password.
    /// Exactly one half runs under the account's key and costs an attempt:
    /// the login for a registered account, the registration for one keyd holds
    /// no record for. The other half runs under an identifier no record is
    /// ever registered under, so it is no guess and costs nothing; both look
    /// alike, and every start costs the same.
    fn auth_start(
        &self,
        user_id: &str,
        server_identity: &str,
        record: Option<&[u8]>,
        login_request: &[u8],
        registration_request: &[u8],
        now_ms: u64,
    ) -> Response {
        let registered = match self.registered_record(user_id, record) {
            Ok(registered) => registered,
            Err(refusal) => return refusal,
        };
        let (Ok(login_request), Ok(registration_request)) = (
            CredentialRequest::<Suite>::deserialize(login_request),
            RegistrationRequest::<Suite>::deserialize(registration_request),
        ) else {
            return Response::status(STATUS_INVALID);
        };
        let decoy = decoy_identifier(user_id);
        let (login_identifier, registration_identifier) = if registered.is_some() {
            (user_id.as_bytes(), decoy.as_slice())
        } else {
            (decoy.as_slice(), user_id.as_bytes())
        };
        if let Some(refusal) = self.spend(user_id, now_ms) {
            return refusal;
        }
        let (digest, record) = registered.unzip();
        let login = ServerLogin::start(
            &mut OsRng,
            &self.keys.opaque,
            record,
            login_request,
            login_identifier,
            parameters(user_id, server_identity),
        );
        let registration = ServerRegistration::<Suite>::start(
            &self.keys.opaque,
            registration_request,
            registration_identifier,
        );
        let (Ok(login), Ok(registration)) = (login, registration) else {
            return Response::status(STATUS_INVALID);
        };
        // An unregistered account's login can never finish; its handle names
        // nothing, so a finish against it fails like a wrong password.
        let handle = match digest {
            Some(digest) => {
                self.hold_login(user_id, server_identity, login.state, digest, false, now_ms)
            }
            None => self.random_handle(),
        };
        let Some(handle) = handle else {
            return Response::status(STATUS_INTERNAL);
        };
        Response::status(STATUS_OK)
            .bytes(&handle)
            .bytes(&login.message.serialize())
            .bytes(&registration.message.serialize())
    }

    /// A password change proves the current password and registers the new
    /// one in one exchange. Both halves run under the account's key, so both
    /// cost an attempt; only the login's comes back, with the right password.
    fn password_change_start(
        &self,
        user_id: &str,
        server_identity: &str,
        record: &[u8],
        login_request: &[u8],
        registration_request: &[u8],
        now_ms: u64,
    ) -> Response {
        let Some((digest, record)) = (match self.registered_record(user_id, Some(record)) {
            Ok(registered) => registered,
            Err(refusal) => return refusal,
        }) else {
            return Response::status(STATUS_INVALID);
        };
        let (Ok(login_request), Ok(registration_request)) = (
            CredentialRequest::<Suite>::deserialize(login_request),
            RegistrationRequest::<Suite>::deserialize(registration_request),
        ) else {
            return Response::status(STATUS_INVALID);
        };
        for _ in 0..2 {
            if let Some(refusal) = self.spend(user_id, now_ms) {
                return refusal;
            }
        }
        let login = ServerLogin::start(
            &mut OsRng,
            &self.keys.opaque,
            Some(record),
            login_request,
            user_id.as_bytes(),
            parameters(user_id, server_identity),
        );
        let registration = ServerRegistration::<Suite>::start(
            &self.keys.opaque,
            registration_request,
            user_id.as_bytes(),
        );
        let (Ok(login), Ok(registration)) = (login, registration) else {
            return Response::status(STATUS_INVALID);
        };
        let Some(handle) =
            self.hold_login(user_id, server_identity, login.state, digest, true, now_ms)
        else {
            return Response::status(STATUS_INTERNAL);
        };
        Response::status(STATUS_OK)
            .bytes(&handle)
            .bytes(&login.message.serialize())
            .bytes(&registration.message.serialize())
    }

    /// Keeps a started login until its finish, under a fresh random handle.
    /// `None` when randomness fails or the table is at its bound.
    fn hold_login(
        &self,
        user_id: &str,
        server_identity: &str,
        state: ServerLogin<Suite>,
        record: RecordDigest,
        password_change: bool,
        now_ms: u64,
    ) -> Option<[u8; LOGIN_HANDLE_BYTES]> {
        let handle = self.random_handle()?;
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        pending.retain(|_, login| login.expires_at_ms > now_ms);
        if pending.len() >= MAX_PENDING_LOGINS {
            tracing::warn!("keyd: pending login table is full");
            return None;
        }
        pending.insert(
            handle,
            PendingLogin {
                user_id: user_id.to_string(),
                server_identity: server_identity.to_string(),
                state,
                record,
                password_change,
                expires_at_ms: now_ms.saturating_add(LOGIN_LIFETIME_MS),
            },
        );
        Some(handle)
    }

    fn random_handle(&self) -> Option<[u8; LOGIN_HANDLE_BYTES]> {
        let mut handle = [0u8; LOGIN_HANDLE_BYTES];
        self.rng.fill(&mut handle).ok()?;
        Some(handle)
    }

    /// Takes the login `handle` names for `user_id`, of the kind asked for,
    /// if it is live and still runs against the account's current record.
    fn take_login(
        &self,
        user_id: &str,
        handle: &[u8; LOGIN_HANDLE_BYTES],
        password_change: bool,
        now_ms: u64,
    ) -> Option<PendingLogin> {
        let login = self
            .pending
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(handle)?;
        let current = self.records().registry.current(user_id);
        (login.user_id == user_id
            && login.password_change == password_change
            && login.expires_at_ms > now_ms
            && current == Some(login.record))
        .then_some(login)
    }

    /// Verifies a taken login's finish; a right password hands its attempt back.
    fn verify_login(
        &self,
        login: PendingLogin,
        finish: &[u8],
        now_ms: u64,
    ) -> Result<bool, Response> {
        let Ok(finish) = CredentialFinalization::<Suite>::deserialize(finish) else {
            return Err(Response::status(STATUS_INVALID));
        };
        match login
            .state
            .finish(finish, parameters(&login.user_id, &login.server_identity))
        {
            Ok(_) => {
                let mut budget = self
                    .budget
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                if let Err(error) = budget.refund(&login.user_id, now_ms) {
                    tracing::error!(%error, "keyd: attempt log write failed");
                    return Err(Response::status(STATUS_INTERNAL));
                }
                Ok(true)
            }
            Err(ProtocolError::InvalidLoginError) => Ok(false),
            Err(_) => Err(Response::status(STATUS_INVALID)),
        }
    }

    /// A new account's first record. An account keyd already holds a record
    /// for is never registered over: that is a reset.
    fn register(&self, connection: &Connection, user_id: &str, upload: &[u8]) -> Response {
        let record = match finished_record(upload) {
            Ok(record) => record,
            Err(refusal) => return refusal,
        };
        self.write(connection, |registry| {
            if registry.current(user_id).is_some() {
                return Ok(Response::status(STATUS_REFUSED));
            }
            registry.install(user_id, &record)?;
            Ok(Response::status(STATUS_OK).bytes(&record))
        })
    }

    /// Replaces the record only once the current password verified in the
    /// same operation, so no caller can change a password it does not know.
    fn password_change_finish(
        &self,
        connection: &Connection,
        user_id: &str,
        handle: &[u8; LOGIN_HANDLE_BYTES],
        finish: &[u8],
        upload: &[u8],
        now_ms: u64,
    ) -> Response {
        let Some(login) = self.take_login(user_id, handle, true, now_ms) else {
            return Response::status(STATUS_OK).u8(0);
        };
        let record = match finished_record(upload) {
            Ok(record) => record,
            Err(refusal) => return refusal,
        };
        match self.verify_login(login, finish, now_ms) {
            Ok(true) => self.write(connection, |registry| {
                registry.install(user_id, &record)?;
                Ok(Response::status(STATUS_OK).u8(1).bytes(&record))
            }),
            Ok(false) => Response::status(STATUS_OK).u8(0),
            Err(refusal) => refusal,
        }
    }

    /// A reset replaces the record on the server's word: the mailbox proof is
    /// the server's to check, and the owner sees it, since the old password
    /// stops working.
    fn reset(&self, connection: &Connection, user_id: &str, upload: &[u8]) -> Response {
        let record = match finished_record(upload) {
            Ok(record) => record,
            Err(refusal) => return refusal,
        };
        self.write(connection, |registry| {
            if registry.current(user_id).is_none() {
                return Ok(Response::status(STATUS_REFUSED));
            }
            registry.install(user_id, &record)?;
            Ok(Response::status(STATUS_OK).bytes(&record))
        })
    }

    fn forget(&self, connection: &Connection, user_id: &str) -> Response {
        self.write(connection, |registry| {
            registry.forget(user_id)?;
            Ok(Response::status(STATUS_OK))
        })
    }

    /// Takes back a write whose database half failed: puts `record` back (or
    /// none, for an account the database holds no row for) only while keyd
    /// still holds `installed`, the record that write asked for. A record any
    /// other write put there since is newer than the server's view and stays.
    /// This grants nothing a reset or a forget does not: it can only replace
    /// the record the server named, and only with one the server holds.
    fn restore(
        &self,
        connection: &Connection,
        user_id: &str,
        installed: &[u8],
        record: Option<&[u8]>,
    ) -> Response {
        let installed = match finished_record(installed) {
            Ok(installed) => record_digest(&installed),
            Err(refusal) => return refusal,
        };
        let record = match record.map(finished_record).transpose() {
            Ok(record) => record,
            Err(refusal) => return refusal,
        };
        self.write(connection, |registry| {
            if registry.current(user_id) != Some(installed) {
                return Ok(Response::status(STATUS_OK).u8(0));
            }
            match &record {
                Some(record) => {
                    registry.install(user_id, record)?;
                }
                None => registry.forget(user_id)?,
            }
            Ok(Response::status(STATUS_OK).u8(1))
        })
    }

    fn registration_response(&self, user_id: &str, request: &[u8], now_ms: u64) -> Response {
        let Ok(request) = RegistrationRequest::<Suite>::deserialize(request) else {
            return Response::status(STATUS_INVALID);
        };
        if let Some(refusal) = self.spend(user_id, now_ms) {
            return refusal;
        }
        match ServerRegistration::<Suite>::start(&self.keys.opaque, request, user_id.as_bytes()) {
            Ok(started) => Response::status(STATUS_OK).bytes(&started.message.serialize()),
            Err(_) => Response::status(STATUS_INVALID),
        }
    }

    /// Answers whether the password was right; a right one hands the
    /// account's attempt back. Earning that takes knowing the password of the
    /// record keyd holds, and each started login can earn it once: the login
    /// state never leaves keyd, so no finish can be replayed.
    fn login_finish(
        &self,
        user_id: &str,
        handle: &[u8; LOGIN_HANDLE_BYTES],
        finish: &[u8],
        now_ms: u64,
    ) -> Response {
        let Some(login) = self.take_login(user_id, handle, false, now_ms) else {
            return Response::status(STATUS_OK).u8(0);
        };
        match self.verify_login(login, finish, now_ms) {
            Ok(verified) => Response::status(STATUS_OK).u8(u8::from(verified)),
            Err(refusal) => refusal,
        }
    }

    /// Signs a capability that is live now. A taken-over server can still ask
    /// for one, but cannot bank them: each expires within five minutes of the
    /// moment keyd signed it.
    fn sign_capability(&self, segment: &str, now_ms: u64) -> Response {
        if segment.len() > MAX_CAPABILITY_SEGMENT_BYTES {
            return Response::status(STATUS_INVALID);
        }
        let Ok(capability) = parse_session_capability(segment) else {
            return Response::status(STATUS_INVALID);
        };
        let payload = &capability.payload;
        if payload.iat > now_ms.saturating_add(CAPABILITY_CLOCK_SKEW_MS)
            || payload.iat.saturating_add(CAPABILITY_CLOCK_SKEW_MS) < now_ms
            || payload.e <= now_ms
        {
            return Response::status(STATUS_REFUSED);
        }
        let mut randomness = [0u8; 32];
        if self.rng.fill(&mut randomness).is_err() {
            return Response::status(STATUS_INTERNAL);
        }
        match self.keys.capability.sign_with_context(
            SESSION_CAPABILITY_CONTEXT,
            segment.as_bytes(),
            randomness,
        ) {
            Ok(signature) => Response::status(STATUS_OK).bytes(&signature),
            Err(_) => Response::status(STATUS_INTERNAL),
        }
    }

    /// An RFC 8292 VAPID JWT for one push service, signed with ES256.
    fn vapid_jwt(&self, audience: &str, subject: &str, now_ms: u64) -> Response {
        let Some(vapid) = &self.keys.vapid else {
            return Response::status(STATUS_UNAVAILABLE);
        };
        if !audience.starts_with("https://")
            || merkur_authorization::require_origin(audience).is_err()
            || !valid_subject(subject)
        {
            return Response::status(STATUS_INVALID);
        }
        let expires_at = now_ms / 1_000 + VAPID_LIFETIME_SECS;
        let claims = serde_json::json!({ "aud": audience, "exp": expires_at, "sub": subject });
        let signing_input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let digest = digest::digest(&digest::SHA256, signing_input.as_bytes());
        let signature: Signature = match vapid.key.sign_prehash(digest.as_ref()) {
            Ok(signature) => signature,
            Err(_) => return Response::status(STATUS_INTERNAL),
        };
        let jwt = format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        );
        Response::status(STATUS_OK)
            .bytes(jwt.as_bytes())
            .u64(expires_at)
    }
}

/// The record a registration upload finishes, in the one encoding keyd stores
/// and digests.
fn finished_record(upload: &[u8]) -> Result<Vec<u8>, Response> {
    let Ok(upload) = RegistrationUpload::<Suite>::deserialize(upload) else {
        return Err(Response::status(STATUS_INVALID));
    };
    Ok(ServerRegistration::<Suite>::finish(upload)
        .serialize()
        .to_vec())
}

/// The credential identifier of the half of a start that is no guess.
fn decoy_identifier(user_id: &str) -> Vec<u8> {
    let mut identifier = Vec::with_capacity(DECOY_IDENTIFIER.len() + user_id.len());
    identifier.extend_from_slice(DECOY_IDENTIFIER);
    identifier.extend_from_slice(user_id.as_bytes());
    identifier
}

fn parameters<'i>(
    user_id: &'i str,
    server_identity: &'i str,
) -> ServerLoginParameters<'static, 'i> {
    ServerLoginParameters {
        context: None,
        identifiers: Identifiers {
            client: Some(user_id.as_bytes()),
            server: Some(server_identity.as_bytes()),
        },
    }
}

/// A `mailto:` or `https:` contact, as the server's configuration admits it.
fn valid_subject(subject: &str) -> bool {
    (subject.starts_with("mailto:") || subject.starts_with("https://"))
        && subject.len() <= MAX_VAPID_SUBJECT_BYTES
        && !subject.chars().any(char::is_control)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{OP_SIGN_CAPABILITY, OP_VAPID_JWT};

    fn service(name: &str) -> (Service, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("merkur-keyd-ops-{name}-{}", std::process::id()));
        if dir.exists() {
            std::fs::remove_dir_all(&dir).unwrap();
        }
        crate::keys::testing::generate(&dir.join("keys")).unwrap();
        let keys = crate::keys::load(&dir.join("keys")).unwrap();
        let budget = Budget::open(&dir.join("budget.log"), now_ms()).unwrap();
        let registry = Registry::open(&dir.join("registry.log")).unwrap();
        (Service::new(keys, budget, registry), dir)
    }

    impl Service {
        /// One request on a connection keyd just accepted.
        fn call(&self, body: &[u8]) -> Vec<u8> {
            use std::sync::atomic::{AtomicU64, Ordering};
            static ACCEPTED: AtomicU64 = AtomicU64::new(1_000);
            self.handle(
                body,
                &Connection::new(ACCEPTED.fetch_add(1, Ordering::Relaxed)),
            )
        }
    }

    fn request(op: u8, fields: &[&[u8]]) -> Vec<u8> {
        let mut body = vec![op];
        for field in fields {
            body.extend_from_slice(&u16::try_from(field.len()).unwrap().to_le_bytes());
            body.extend_from_slice(field);
        }
        body
    }

    fn segment(iat: u64, e: u64) -> String {
        let hash = URL_SAFE_NO_PAD.encode([7u8; 64]);
        URL_SAFE_NO_PAD.encode(format!(
            r#"{{"u":"user-1","g":"del-1","b":"node-1","d":"daemon-1","s":"session-1","k":"{hash}","q":"{hash}","iat":{iat},"e":{e}}}"#
        ))
    }

    #[test]
    fn a_live_capability_is_signed_and_verifies_under_the_session_context() {
        let (service, dir) = service("capability");
        let now = now_ms();
        let segment = segment(now, now + 60_000);
        let frame = service.call(&request(OP_SIGN_CAPABILITY, &[segment.as_bytes()]));
        assert_eq!(frame[4], STATUS_OK);
        let signature = &frame[7..];
        assert_eq!(signature.len(), merkur_authorization::SIGNATURE_BYTES);
        merkur_e2e::verify_ml_dsa87(
            service.keys.capability.public_key(),
            SESSION_CAPABILITY_CONTEXT,
            segment.as_bytes(),
            signature,
        )
        .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Reads the variable fields of an OK response.
    fn fields(frame: &[u8]) -> Vec<Vec<u8>> {
        assert_eq!(frame[4], STATUS_OK, "status {}", frame[4]);
        let mut rest = &frame[5..];
        let mut out = Vec::new();
        while rest.len() >= 2 {
            let length = usize::from(u16::from_le_bytes([rest[0], rest[1]]));
            out.push(rest[2..2 + length].to_vec());
            rest = &rest[2 + length..];
        }
        out
    }

    mod opaque {
        use super::*;
        use crate::wire::{
            OP_AUTH_START, OP_FORGET, OP_LOGIN_FINISH, OP_PASSWORD_CHANGE_FINISH,
            OP_PASSWORD_CHANGE_START, OP_REGISTER, OP_REGISTRATION_RESPONSE, OP_RESET, OP_RESTORE,
        };
        use opaque_ke::{
            ClientLogin, ClientLoginFinishParameters, ClientRegistration,
            ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
        };

        const USER: &str = "user-1";
        const ORIGIN: &str = "https://merkur.example";

        fn identifiers() -> Identifiers<'static> {
            Identifiers {
                client: Some(USER.as_bytes()),
                server: Some(ORIGIN.as_bytes()),
            }
        }

        /// The upload a client registering `password` sends, from `response`.
        fn upload(
            client: opaque_ke::ClientRegistrationStartResult<Suite>,
            password: &[u8],
            response: &[u8],
        ) -> Vec<u8> {
            client
                .state
                .finish(
                    &mut OsRng,
                    password,
                    RegistrationResponse::deserialize(response).unwrap(),
                    ClientRegistrationFinishParameters::new(identifiers(), None),
                )
                .unwrap()
                .message
                .serialize()
                .to_vec()
        }

        /// Registers `password` the way sign-up does: a start for an account
        /// keyd holds no record for, then the install. Returns the record.
        fn sign_up(service: &Service, password: &[u8]) -> Vec<u8> {
            let login = ClientLogin::<Suite>::start(&mut OsRng, password).unwrap();
            let client = ClientRegistration::<Suite>::start(&mut OsRng, password).unwrap();
            let started = fields(&service.call(&request(
                OP_AUTH_START,
                &[
                    USER.as_bytes(),
                    ORIGIN.as_bytes(),
                    b"",
                    &login.message.serialize(),
                    &client.message.serialize(),
                ],
            )));
            let upload = upload(client, password, &started[2]);
            fields(&service.call(&request(OP_REGISTER, &[USER.as_bytes(), &upload]))).remove(0)
        }

        /// Starts a sign-in against `record` and answers its finish, or `None`
        /// when the client cannot finish (a wrong password).
        fn start_sign_in(
            service: &Service,
            record: &[u8],
            password: &[u8],
        ) -> (Vec<u8>, Option<Vec<u8>>) {
            let login = ClientLogin::<Suite>::start(&mut OsRng, password).unwrap();
            let registration = ClientRegistration::<Suite>::start(&mut OsRng, password).unwrap();
            let started = fields(&service.call(&request(
                OP_AUTH_START,
                &[
                    USER.as_bytes(),
                    ORIGIN.as_bytes(),
                    record,
                    &login.message.serialize(),
                    &registration.message.serialize(),
                ],
            )));
            let finish = login
                .state
                .finish(
                    &mut OsRng,
                    password,
                    CredentialResponse::deserialize(&started[1]).unwrap(),
                    ClientLoginFinishParameters::new(None, identifiers(), None),
                )
                .ok()
                .map(|finish| finish.message.serialize().to_vec());
            (started[0].clone(), finish)
        }

        fn finish(service: &Service, handle: &[u8], finish: &[u8]) -> bool {
            let answer = service.call(&request(
                OP_LOGIN_FINISH,
                &[USER.as_bytes(), handle, finish],
            ));
            assert_eq!(answer[4], STATUS_OK);
            answer[5] == 1
        }

        #[test]
        fn a_registered_password_signs_in_once_per_start() {
            let (service, dir) = service("opaque-sign-in");
            let record = sign_up(&service, b"correct horse");
            let (handle, right) = start_sign_in(&service, &record, b"correct horse");
            let right = right.expect("the right password finishes");
            assert!(finish(&service, &handle, &right));
            assert!(
                !finish(&service, &handle, &right),
                "a replayed finish earned a second refund"
            );
            let (_, wrong) = start_sign_in(&service, &record, b"battery staple");
            assert!(wrong.is_none());
            std::fs::remove_dir_all(dir).unwrap();
        }

        /// A server that hands keyd a record of its own making for a password
        /// it knows gets no exchange against it, and so no refund.
        #[test]
        fn a_record_keyd_did_not_install_is_refused() {
            let (service, dir) = service("opaque-forged");
            sign_up(&service, b"correct horse");
            let client = ClientRegistration::<Suite>::start(&mut OsRng, b"known").unwrap();
            let response = fields(&service.call(&request(
                OP_REGISTRATION_RESPONSE,
                &[USER.as_bytes(), &client.message.serialize()],
            )));
            let forged = ServerRegistration::<Suite>::finish(
                RegistrationUpload::deserialize(&upload(client, b"known", &response[0])).unwrap(),
            )
            .serialize();
            let login = ClientLogin::<Suite>::start(&mut OsRng, b"known").unwrap();
            let registration = ClientRegistration::<Suite>::start(&mut OsRng, b"known").unwrap();
            for record in [&forged[..], b""] {
                let answer = service.call(&request(
                    OP_AUTH_START,
                    &[
                        USER.as_bytes(),
                        ORIGIN.as_bytes(),
                        record,
                        &login.message.serialize(),
                        &registration.message.serialize(),
                    ],
                ));
                assert_eq!(answer[4], STATUS_INVALID);
            }
            std::fs::remove_dir_all(dir).unwrap();
        }

        /// Only one half of a start is evaluated under the account's key: the
        /// registration half for an account keyd holds no record for, the login
        /// half once it holds one.
        #[test]
        fn the_registration_half_is_under_the_account_key_only_before_registration() {
            let (service, dir) = service("opaque-decoy");
            let client = ClientRegistration::<Suite>::start(&mut OsRng, b"guess").unwrap();
            let blinded = client.message.serialize();
            let real = fields(&service.call(&request(
                OP_REGISTRATION_RESPONSE,
                &[USER.as_bytes(), &blinded],
            )))
            .remove(0);
            let start = |record: &[u8]| {
                let login = ClientLogin::<Suite>::start(&mut OsRng, b"guess").unwrap();
                fields(&service.call(&request(
                    OP_AUTH_START,
                    &[
                        USER.as_bytes(),
                        ORIGIN.as_bytes(),
                        record,
                        &login.message.serialize(),
                        &blinded,
                    ],
                )))
                .remove(2)
            };
            assert_eq!(start(b""), real, "sign-up registers under the account key");
            let record = sign_up(&service, b"correct horse");
            assert_ne!(
                start(&record),
                real,
                "a registered account's registration half is a guess"
            );
            std::fs::remove_dir_all(dir).unwrap();
        }

        /// Every start costs one attempt, registered or not, so the budget
        /// does not say whether an account exists.
        #[test]
        fn a_start_costs_one_attempt_whether_or_not_the_account_exists() {
            for registered in [false, true] {
                let (service, dir) = service(&format!("opaque-cost-{registered}"));
                let record = if registered {
                    let record = sign_up(&service, b"correct horse");
                    // Sign-up spent one of the minute's attempts.
                    std::fs::remove_file(dir.join("budget.log")).unwrap();
                    *service.budget.lock().unwrap() =
                        Budget::open(&dir.join("budget.log"), now_ms()).unwrap();
                    record
                } else {
                    Vec::new()
                };
                for _ in 0..crate::budget::MINUTE_LIMIT {
                    start_sign_in(&service, &record, b"wrong");
                }
                let login = ClientLogin::<Suite>::start(&mut OsRng, b"wrong").unwrap();
                let registration =
                    ClientRegistration::<Suite>::start(&mut OsRng, b"wrong").unwrap();
                let answer = service.call(&request(
                    OP_AUTH_START,
                    &[
                        USER.as_bytes(),
                        ORIGIN.as_bytes(),
                        &record,
                        &login.message.serialize(),
                        &registration.message.serialize(),
                    ],
                ));
                assert_eq!(answer[4], STATUS_EXHAUSTED, "registered: {registered}");
                std::fs::remove_dir_all(dir).unwrap();
            }
        }

        fn change_password(
            service: &Service,
            record: &[u8],
            old: &[u8],
            new: &[u8],
        ) -> Option<Vec<u8>> {
            let login = ClientLogin::<Suite>::start(&mut OsRng, old).unwrap();
            let client = ClientRegistration::<Suite>::start(&mut OsRng, new).unwrap();
            let started = fields(&service.call(&request(
                OP_PASSWORD_CHANGE_START,
                &[
                    USER.as_bytes(),
                    ORIGIN.as_bytes(),
                    record,
                    &login.message.serialize(),
                    &client.message.serialize(),
                ],
            )));
            let finish = login
                .state
                .finish(
                    &mut OsRng,
                    old,
                    CredentialResponse::deserialize(&started[1]).unwrap(),
                    ClientLoginFinishParameters::new(None, identifiers(), None),
                )
                .map_or_else(
                    |_| vec![0; 64],
                    |finish| finish.message.serialize().to_vec(),
                );
            let upload = upload(client, new, &started[2]);
            let answer = service.call(&request(
                OP_PASSWORD_CHANGE_FINISH,
                &[USER.as_bytes(), &started[0], &finish, &upload],
            ));
            assert_eq!(answer[4], STATUS_OK);
            (answer[5] == 1).then(|| {
                let length = usize::from(u16::from_le_bytes([answer[6], answer[7]]));
                answer[8..8 + length].to_vec()
            })
        }

        #[test]
        fn a_password_change_needs_the_current_password_and_replaces_the_record() {
            let (service, dir) = service("opaque-change");
            let record = sign_up(&service, b"correct horse");
            assert!(
                change_password(&service, &record, b"battery staple", b"new").is_none(),
                "a wrong current password changed the record"
            );
            let changed = change_password(&service, &record, b"correct horse", b"new")
                .expect("the right current password changes it");
            let (handle, _) = start_sign_in(&service, &changed, b"new");
            assert!(!handle.is_empty());
            let stale = service.call(&request(
                OP_AUTH_START,
                &[
                    USER.as_bytes(),
                    ORIGIN.as_bytes(),
                    &record,
                    &[0; 96],
                    &[0; 32],
                ],
            ));
            assert_eq!(stale[4], STATUS_INVALID, "the replaced record still ran");
            std::fs::remove_dir_all(dir).unwrap();
        }

        #[test]
        fn registration_refuses_a_registered_account_until_it_is_forgotten() {
            let (service, dir) = service("opaque-forget");
            sign_up(&service, b"correct horse");
            let client = ClientRegistration::<Suite>::start(&mut OsRng, b"other").unwrap();
            let response = fields(&service.call(&request(
                OP_REGISTRATION_RESPONSE,
                &[USER.as_bytes(), &client.message.serialize()],
            )));
            let upload = upload(client, b"other", &response[0]);
            let refused = service.call(&request(OP_REGISTER, &[USER.as_bytes(), &upload]));
            assert_eq!(refused[4], STATUS_REFUSED);
            assert_eq!(
                service.call(&request(OP_FORGET, &[USER.as_bytes()]))[4],
                STATUS_OK
            );
            let registered = service.call(&request(OP_REGISTER, &[USER.as_bytes(), &upload]));
            assert_eq!(registered[4], STATUS_OK);
            std::fs::remove_dir_all(dir).unwrap();
        }

        /// A registration upload for `password`, from a fresh registration start.
        fn new_upload(service: &Service, password: &[u8]) -> Vec<u8> {
            let client = ClientRegistration::<Suite>::start(&mut OsRng, password).unwrap();
            let response = fields(&service.call(&request(
                OP_REGISTRATION_RESPONSE,
                &[USER.as_bytes(), &client.message.serialize()],
            )));
            upload(client, password, &response[0])
        }

        #[test]
        fn a_restore_takes_back_only_the_record_its_write_installed() {
            let (service, dir) = service("opaque-restore");
            let first = sign_up(&service, b"correct horse");
            let second = new_upload(&service, b"battery staple");
            let reset = fields(&service.call(&request(OP_RESET, &[USER.as_bytes(), &second])));
            let current = |service: &Service| service.records().registry.current(USER);
            assert_eq!(current(&service), Some(record_digest(&reset[0])));

            // A restore naming a record keyd does not hold changes nothing.
            let answer = service.call(&request(OP_RESTORE, &[USER.as_bytes(), &first, &first]));
            assert_eq!((answer[4], answer[5]), (STATUS_OK, 0));
            assert_eq!(current(&service), Some(record_digest(&second)));

            // The write that installed `second` failed in the database: put `first` back.
            let answer = service.call(&request(OP_RESTORE, &[USER.as_bytes(), &second, &first]));
            assert_eq!((answer[4], answer[5]), (STATUS_OK, 1));
            assert_eq!(current(&service), Some(record_digest(&first)));

            // No row in the database: the restore forgets the account it installed.
            let answer = service.call(&request(OP_RESTORE, &[USER.as_bytes(), &first, b""]));
            assert_eq!((answer[4], answer[5]), (STATUS_OK, 1));
            assert_eq!(current(&service), None);
            std::fs::remove_dir_all(dir).unwrap();
        }

        #[test]
        fn a_fence_stops_every_write_from_a_connection_accepted_before_it() {
            let (service, dir) = service("opaque-fence");
            let upload = new_upload(&service, b"correct horse");
            let register = request(OP_REGISTER, &[USER.as_bytes(), &upload]);
            // `stuck` was accepted first and has read nothing yet; the server gave up
            // on it and fenced from `next`, accepted after it.
            let stuck = Connection::new(1);
            let next = Connection::new(2);
            assert_eq!(
                service.handle(&request(crate::wire::OP_FENCE, &[]), &next)[4],
                STATUS_OK
            );
            assert_eq!(service.handle(&register, &stuck)[4], STATUS_REFUSED);
            assert_eq!(service.records().registry.current(USER), None);
            // Reads still answer on it; only record writes are cut off.
            assert_eq!(
                service.handle(&request(crate::wire::OP_PUBLIC_KEYS, &[]), &stuck)[4],
                STATUS_OK
            );
            // The fencing connection, and any accepted later, write.
            assert_eq!(service.handle(&register, &next)[4], STATUS_OK);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_capability_issued_far_from_now_is_refused() {
        let (service, dir) = service("stale");
        let now = now_ms();
        for (iat, e) in [
            (now - 120_000, now - 60_000),
            (now + 120_000, now + 180_000),
            (now - 40_000, now + 200_000),
        ] {
            let frame = service.call(&request(OP_SIGN_CAPABILITY, &[segment(iat, e).as_bytes()]));
            assert_eq!(frame[4], STATUS_REFUSED, "iat {iat} e {e}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_vapid_jwt_verifies_with_the_public_key() {
        use p256::ecdsa::VerifyingKey;
        use p256::ecdsa::signature::hazmat::PrehashVerifier;
        let (service, dir) = service("vapid");
        let frame = service.call(&request(
            OP_VAPID_JWT,
            &[b"https://push.example", b"mailto:ops@merkur.example"],
        ));
        assert_eq!(frame[4], STATUS_OK);
        let length = usize::from(u16::from_le_bytes([frame[5], frame[6]]));
        let jwt = std::str::from_utf8(&frame[7..7 + length]).unwrap();
        let (signing_input, signature) = jwt.rsplit_once('.').unwrap();
        let claims: serde_json::Value = serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(signing_input.split('.').nth(1).unwrap())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(claims["aud"], "https://push.example");
        let public =
            VerifyingKey::from_sec1_bytes(&service.keys.vapid.as_ref().unwrap().public_key)
                .unwrap();
        let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
        public
            .verify_prehash(
                digest::digest(&digest::SHA256, signing_input.as_bytes()).as_ref(),
                &signature,
            )
            .unwrap();
        let refused = service.call(&request(
            OP_VAPID_JWT,
            &[b"http://push.example", b"mailto:a@b"],
        ));
        assert_eq!(refused[4], STATUS_INVALID);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
