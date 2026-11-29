use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use merkur_identity_seal::{
    self as identity_seal, Backend, IdentitySealWire, KeyCustody, SealError,
};
use ring::rand::{SecureRandom, SystemRandom};
use std::io::{Read, Write};
use zeroize::Zeroizing;

/// The custody holds no secret to derive from: its ML-DSA key never leaves
/// the chip. Such a machine has no secret delivery key.
const NO_DELIVERY_KEY_EXIT_CODE: i32 = 6;
/// Salt for the delivery key's seed, apart from every other storage key a
/// custody derives.
const SECRET_DELIVERY_SALT: &[u8] = b"merkur-secret-delivery";
/// The largest stdin an `open-secrets` call reads: the seal and one sealed
/// delivery, base64url, inside a JSON object.
const OPEN_SECRETS_INPUT_MAX_BYTES: usize = 64 * 1024;

pub fn run(args: &[String]) -> i32 {
    match execute(
        args,
        &mut std::io::stdin().lock(),
        &mut std::io::stdout().lock(),
    ) {
        Ok(()) => 0,
        Err(SealError::InvalidMaterial) => 2,
        Err(SealError::TpmAccessDenied) => 4,
        Err(SealError::SoftwareChoiceRequired) => 5,
        Err(SealError::Unavailable) => NO_DELIVERY_KEY_EXIT_CODE,
        Err(_) => identity_seal::IDENTITY_UNSEALABLE_EXIT_CODE,
    }
}

fn execute(
    args: &[String],
    input: &mut impl Read,
    output: &mut impl Write,
) -> Result<(), SealError> {
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["create"] | ["create", "--backend", "software"] => {
            let backend = if args.len() == 3 {
                Backend::Software
            } else {
                identity_seal::probe()?
            };
            if args.len() != 3 && backend == Backend::Software {
                return Err(SealError::SoftwareChoiceRequired);
            }
            let (seal, custody) = identity_seal::create(backend)?;
            serde_json::to_writer(
                &mut *output,
                &serde_json::json!({
                    "backend": seal.backend,
                    "material": seal.material,
                    "public_key": URL_SAFE_NO_PAD.encode(custody.public_key()),
                    "p256_public_key": URL_SAFE_NO_PAD.encode(custody.p256_public_key()),
                }),
            )
            .map_err(std::io::Error::from)?;
        }
        ["inspect"] => {
            let custody = identity_seal::open(&read_seal(input)?)?;
            serde_json::to_writer(
                &mut *output,
                &serde_json::json!({
                    "public_key": URL_SAFE_NO_PAD.encode(custody.public_key()),
                    "p256_public_key": URL_SAFE_NO_PAD.encode(custody.p256_public_key()),
                }),
            )
            .map_err(std::io::Error::from)?;
        }
        ["secret-key", daemon_id] => {
            let custody = identity_seal::open(&read_seal(input)?)?;
            let key = delivery_key(&*custody)?;
            let statement =
                merkur_e2e::secret_delivery_key_statement(daemon_id, key.encapsulation_key())
                    .map_err(|_unnameable| SealError::InvalidMaterial)?;
            let mut randomness = [0u8; merkur_e2e::DAEMON_IDENTITY_SIGNING_RANDOM_BYTES];
            SystemRandom::new()
                .fill(&mut randomness)
                .map_err(|_unspecified| SealError::Crypto)?;
            let signature = custody
                .sign_with_context(
                    merkur_e2e::SECRET_DELIVERY_KEY_CONTEXT,
                    &statement,
                    randomness,
                )
                .map_err(|_unsigned| SealError::Crypto)?;
            let p256_signature = custody.sign_p256(&merkur_e2e::daemon_p256_digest(
                merkur_e2e::SECRET_DELIVERY_KEY_CONTEXT,
                &statement,
            ))?;
            serde_json::to_writer(
                &mut *output,
                &serde_json::json!({
                    "publicKey": URL_SAFE_NO_PAD.encode(key.encapsulation_key()),
                    "signature": URL_SAFE_NO_PAD.encode(signature),
                    "p256Signature": URL_SAFE_NO_PAD.encode(p256_signature),
                }),
            )
            .map_err(std::io::Error::from)?;
        }
        ["open-secrets", daemon_id, challenge] => {
            open_secrets(daemon_id, challenge, input, output)?
        }
        _ => return Err(SealError::InvalidMaterial),
    }
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

/// Opens a secret delivery sealed to this daemon's delivery key for `challenge`, and writes
/// its plaintext as base64url.
fn open_secrets(
    daemon_id: &str,
    challenge: &str,
    input: &mut impl Read,
    output: &mut impl Write,
) -> Result<(), SealError> {
    let challenge: [u8; merkur_e2e::SECRET_DELIVERY_CHALLENGE_BYTES] = URL_SAFE_NO_PAD
        .decode(challenge)
        .map_err(|_not_base64url| SealError::InvalidMaterial)?
        .try_into()
        .map_err(|_wrong_length| SealError::InvalidMaterial)?;
    let mut bytes = Zeroizing::new(Vec::new());
    input
        .take(OPEN_SECRETS_INPUT_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > OPEN_SECRETS_INPUT_MAX_BYTES {
        return Err(SealError::InvalidMaterial);
    }
    let request: OpenSecretsRequest =
        serde_json::from_slice(&bytes).map_err(|_malformed| SealError::InvalidMaterial)?;
    let sealed = URL_SAFE_NO_PAD
        .decode(&request.sealed)
        .map_err(|_not_base64url| SealError::InvalidMaterial)?;
    let custody = identity_seal::open(&request.seal)?;
    let key = delivery_key(&*custody)?;
    let plaintext = key
        .open(&sealed, daemon_id, &challenge)
        .map_err(|_unopened| SealError::Crypto)?;
    // Written from the wiped buffer itself: a `json!` value would hold an unwiped copy.
    // base64url needs no JSON escaping.
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(&*plaintext));
    output.write_all(b"{\"plaintext\":\"")?;
    output.write_all(encoded.as_bytes())?;
    output.write_all(b"\"}")?;
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenSecretsRequest {
    seal: IdentitySealWire,
    sealed: String,
}

fn read_seal(input: &mut impl Read) -> Result<IdentitySealWire, SealError> {
    let mut bytes = Zeroizing::new(Vec::new());
    input.take(12_289).read_to_end(&mut bytes)?;
    if bytes.len() > 12_288 {
        return Err(SealError::InvalidMaterial);
    }
    serde_json::from_slice(&bytes).map_err(|_malformed| SealError::InvalidMaterial)
}

/// The daemon's secret delivery key, expanded from 64 bytes its custody
/// derives: the same key on every run, and no key at all on a custody whose
/// secret never leaves its chip.
fn delivery_key(custody: &dyn KeyCustody) -> Result<merkur_e2e::SecretDeliveryKey, SealError> {
    let mut seed = Zeroizing::new([0u8; 64]);
    seed[..32].copy_from_slice(&*custody.derive_storage_key(SECRET_DELIVERY_SALT, &[b"d"])?);
    seed[32..].copy_from_slice(&*custody.derive_storage_key(SECRET_DELIVERY_SALT, &[b"z"])?);
    merkur_e2e::SecretDeliveryKey::from_seed(&mut *seed).map_err(|_unexpanded| SealError::Crypto)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_cli_shapes_roundtrip_without_secret_in_inspection() {
        let mut output = Vec::new();
        execute(
            &["create".into(), "--backend".into(), "software".into()],
            &mut &[][..],
            &mut output,
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(value.as_object().unwrap().len(), 4);
        assert_eq!(value["backend"], "software");
        let input = serde_json::to_vec(
            &serde_json::json!({"backend": value["backend"], "material": value["material"]}),
        )
        .unwrap();
        let mut inspected = Vec::new();
        execute(&["inspect".into()], &mut input.as_slice(), &mut inspected).unwrap();
        let inspected: serde_json::Value = serde_json::from_slice(&inspected).unwrap();
        assert_eq!(inspected.as_object().unwrap().len(), 2);
        assert_eq!(inspected["public_key"], value["public_key"]);
        assert_eq!(inspected["p256_public_key"], value["p256_public_key"]);
        let mut announced = Vec::new();
        execute(
            &["secret-key".into(), "daemon-1".into()],
            &mut input.as_slice(),
            &mut announced,
        )
        .unwrap();
        let announced: serde_json::Value = serde_json::from_slice(&announced).unwrap();
        let bytes =
            |value: &serde_json::Value| URL_SAFE_NO_PAD.decode(value.as_str().unwrap()).unwrap();
        merkur_e2e::verify_secret_delivery_key(
            &bytes(&value["public_key"]),
            &bytes(&value["p256_public_key"]),
            "daemon-1",
            &bytes(&announced["publicKey"]),
            &bytes(&announced["signature"]),
            &bytes(&announced["p256Signature"]),
        )
        .expect("the identity vouches for its delivery key");
        let challenge = [7; merkur_e2e::SECRET_DELIVERY_CHALLENGE_BYTES];
        let sealed = merkur_e2e::seal_secret_delivery(
            &bytes(&announced["publicKey"]),
            "daemon-1",
            &challenge,
            b"[]",
            [4; 32],
        )
        .unwrap();
        let request = serde_json::to_vec(&serde_json::json!({
            "seal": {"backend": value["backend"], "material": value["material"]},
            "sealed": URL_SAFE_NO_PAD.encode(&sealed),
        }))
        .unwrap();
        let mut opened = Vec::new();
        execute(
            &[
                "open-secrets".into(),
                "daemon-1".into(),
                URL_SAFE_NO_PAD.encode(challenge),
            ],
            &mut request.as_slice(),
            &mut opened,
        )
        .unwrap();
        let opened: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        assert_eq!(bytes(&opened["plaintext"]), b"[]");
        let mut next = challenge;
        next[0] ^= 1;
        for other in [
            URL_SAFE_NO_PAD.encode(next),
            URL_SAFE_NO_PAD.encode([7; 31]),
            "7".into(),
        ] {
            assert!(
                execute(
                    &["open-secrets".into(), "daemon-1".into(), other],
                    &mut request.as_slice(),
                    &mut Vec::new()
                )
                .is_err(),
                "a delivery opens only under its own challenge"
            );
        }
        for refused in [
            ["create", "--backend", "hardware"],
            ["create", "--backend", "none"],
        ] {
            assert!(execute(&refused.map(String::from), &mut &[][..], &mut Vec::new()).is_err());
        }
    }
}
