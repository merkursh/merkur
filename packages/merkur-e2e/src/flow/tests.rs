use super::*;
use crate::content::ContentDomain;

fn pair(epoch: u8) -> (NoiseTransport, NoiseTransport) {
    let a = [0x11; 32];
    let b = [0x22; 32];
    let make = |send, receive, initiator| {
        NoiseTransport::new(
            transport_cipher(send).unwrap(),
            transport_cipher(receive).unwrap(),
            ContentDomain::new(send, receive, &[epoch; 64], initiator).unwrap(),
            FlowDomain::new(send, receive, &[epoch; 64], initiator).unwrap(),
        )
    };
    (make(&a, &b, true), make(&b, &a, false))
}

fn seal(sealer: &mut FlowSealer, plaintext: &[u8]) -> Vec<u8> {
    let mut out = vec![0; plaintext.len() + FLOW_TAG_BYTES];
    let written = sealer.seal_into(plaintext, &mut out).unwrap();
    out.truncate(written);
    out
}

fn open(opener: &mut FlowOpener, record: &[u8]) -> Result<Vec<u8>, FlowError> {
    let mut out = vec![0; record.len()];
    let opened = opener.open_into(record, &mut out)?;
    out.truncate(opened);
    Ok(out)
}

fn start(sealer: &mut FlowSealer, offset: u64) -> Vec<u8> {
    let mut out = [0; FLOW_START_RECORD_BYTES];
    sealer.seal_start(offset, &mut out).unwrap();
    out.to_vec()
}

fn admit(
    owner: &NoiseTransport,
    flow: u64,
    segment: u64,
    first: &[u8],
) -> Result<(FlowOpener, u64), FlowError> {
    owner.flows().opener(flow, segment, first)
}

#[test]
fn a_segment_opens_its_records_in_order_and_is_admitted_once() {
    let (client, daemon) = pair(1);
    let mut tx = client.flows().sealer(7).unwrap();
    assert_eq!(tx.segment(), 1);
    let first = start(&mut tx, 0);
    let second = seal(&mut tx, b"GET / HTTP/1.1\r\n\r\n");

    let (mut rx, offset) = admit(&daemon, 7, tx.segment(), &first).unwrap();
    assert_eq!(offset, 0);
    assert_eq!(open(&mut rx, &second).unwrap(), b"GET / HTTP/1.1\r\n\r\n");
    assert_eq!(
        admit(&daemon, 7, 1, &first).err(),
        Some(FlowError::Replay),
        "segment 1 was admitted once"
    );

    let mut tx = client.flows().sealer(7).unwrap();
    assert_eq!(tx.segment(), 2, "every segment number names a new key");
    let first = start(&mut tx, 18);
    let second = seal(&mut tx, b"b");
    let third = seal(&mut tx, b"c");
    let (mut rx, _) = admit(&daemon, 7, 2, &first).unwrap();
    assert_eq!(
        open(&mut rx, &third),
        Err(FlowError::Auth),
        "a record opens only at its own index"
    );
    assert_eq!(
        open(&mut rx, &second),
        Err(FlowError::Auth),
        "and a segment that failed once is dead"
    );
}

#[test]
fn a_header_nobody_sealed_admits_nothing() {
    let (client, daemon) = pair(2);
    let mut tx = client.flows().sealer(7).unwrap();
    let first = start(&mut tx, 0);

    // An on-path relay names the highest segment number with bytes it cannot seal: the
    // window must not move, or every genuine segment after it would read as a replay.
    let forged = vec![0x5a; first.len()];
    assert_eq!(
        admit(&daemon, 7, u64::MAX, &forged).err(),
        Some(FlowError::Auth)
    );
    assert_eq!(
        admit(&daemon, 7, tx.segment(), &forged).err(),
        Some(FlowError::Auth),
        "nor may it spend the number a genuine segment will carry"
    );
    let (_, offset) = admit(&daemon, 7, tx.segment(), &first).unwrap();
    assert_eq!(offset, 0);
}

#[test]
fn a_record_is_bound_to_its_flow_segment_and_session() {
    let (client, daemon) = pair(3);
    let mut tx = client.flows().sealer(7).unwrap();
    let first = start(&mut tx, 41);
    assert_eq!(
        admit(&daemon, 8, 1, &first).err(),
        Some(FlowError::Auth),
        "another flow's key"
    );
    assert_eq!(
        admit(&daemon, 7, 2, &first).err(),
        Some(FlowError::Auth),
        "another segment's key"
    );
    let (client_again, _) = pair(3);
    assert_eq!(
        admit(&client_again, 7, 1, &first).err(),
        Some(FlowError::Auth),
        "the sender's own receive key, which the other Split key derives"
    );
    let (_, other_session) = pair(4);
    assert_eq!(
        admit(&other_session, 7, 1, &first).err(),
        Some(FlowError::Auth),
        "a key cut gives every segment new keys"
    );
    assert_eq!(admit(&daemon, 7, 1, &first).unwrap().1, 41);
}

#[test]
fn a_tampered_or_truncated_record_kills_its_segment() {
    let (client, daemon) = pair(5);
    let mut tx = client.flows().sealer(1).unwrap();
    let first = start(&mut tx, 0);
    let mut tampered = seal(&mut tx, b"rsync data");
    let intact = tampered.clone();
    if let Some(byte) = tampered.first_mut() {
        *byte ^= 1;
    }
    let (mut rx, _) = admit(&daemon, 1, 1, &first).unwrap();
    assert_eq!(open(&mut rx, &tampered), Err(FlowError::Auth));
    assert_eq!(open(&mut rx, &intact), Err(FlowError::Auth));

    let mut tx = client.flows().sealer(1).unwrap();
    let first = start(&mut tx, 0);
    let (mut rx, _) = admit(&daemon, 1, 2, &first).unwrap();
    let short = [0; FLOW_TAG_BYTES - 1];
    assert_eq!(rx.open_into(&short, &mut [0; 64]), Err(FlowError::Invalid));
    assert_eq!(
        open(&mut rx, &seal(&mut tx, b"next")),
        Err(FlowError::Auth),
        "a malformed record kills the segment too"
    );
}

#[test]
fn every_bound_is_exact_and_a_refused_seal_spends_nothing() {
    let (client, daemon) = pair(6);
    let mut tx = client.flows().sealer(1).unwrap();
    let mut data_first = vec![0; 8 + FLOW_TAG_BYTES];
    assert_eq!(
        tx.seal_into(&[0; 8], &mut data_first),
        Err(FlowError::Invalid),
        "only the start offset is sealed as record 0"
    );
    let first = start(&mut tx, 7);
    let mut again = [0; FLOW_START_RECORD_BYTES];
    assert_eq!(
        tx.seal_start(8, &mut again),
        Err(FlowError::Invalid),
        "record 0 is sealed once, first"
    );
    let largest = vec![9; FLOW_RECORD_PLAINTEXT_MAX_BYTES];
    let mut short = vec![0; largest.len() + FLOW_TAG_BYTES - 1];
    assert_eq!(tx.seal_into(&largest, &mut short), Err(FlowError::Invalid));
    let mut over = vec![0; largest.len() + 1 + FLOW_TAG_BYTES];
    assert_eq!(
        tx.seal_into(&[9; FLOW_RECORD_PLAINTEXT_MAX_BYTES + 1], &mut over),
        Err(FlowError::Invalid)
    );
    let record = seal(&mut tx, &largest);
    assert_eq!(
        record.len(),
        FLOW_RECORD_PLAINTEXT_MAX_BYTES + FLOW_TAG_BYTES
    );
    let empty = seal(&mut tx, &[]);
    assert_eq!(empty.len(), FLOW_TAG_BYTES);

    assert_eq!(
        daemon.flows().opener(1, 0, &first).err(),
        Some(FlowError::Invalid)
    );
    assert_eq!(
        daemon.flows().opener(1, 1, &record).err(),
        Some(FlowError::Invalid),
        "a record 0 that is not exactly an offset admits nothing"
    );
    let (mut rx, offset) = admit(&daemon, 1, 1, &first).unwrap();
    assert_eq!(offset, 7, "and nothing was spent");
    let mut cramped = vec![0; record.len() - 1];
    assert_eq!(
        rx.open_into(&record, &mut cramped),
        Err(FlowError::Invalid),
        "an output must hold the whole record, so the cipher decrypts in place"
    );
    let mut tx = client.flows().sealer(1).unwrap();
    let first = start(&mut tx, 7);
    let record = seal(&mut tx, &largest);
    let empty = seal(&mut tx, &[]);
    let (mut rx, _) = admit(&daemon, 1, 2, &first).unwrap();
    assert_eq!(open(&mut rx, &record).unwrap(), largest);
    assert_eq!(open(&mut rx, &empty).unwrap(), b"");
}

#[test]
fn a_segment_outliving_its_session_is_retired() {
    let (client, daemon) = pair(7);
    let mut tx = client.flows().sealer(1).unwrap();
    let first = start(&mut tx, 0);
    let second = seal(&mut tx, b"more");
    let (mut rx, _) = admit(&daemon, 1, 1, &first).unwrap();
    let (sending, receiving) = (client.flows(), daemon.flows());
    assert!(sending.is_live());
    drop(client);
    drop(daemon);
    let mut out = vec![0; 64];
    assert_eq!(tx.seal_into(b"x", &mut out), Err(FlowError::Retired));
    assert_eq!(rx.open_into(&second, &mut out), Err(FlowError::Retired));
    assert!(!sending.is_live());
    assert_eq!(
        sending.sealer(1).err(),
        Some(FlowError::Retired),
        "a handle outlives no transport"
    );
    assert_eq!(
        receiving.opener(1, 2, &first).err(),
        Some(FlowError::Retired)
    );
    assert!(
        sending.keys.lock().unwrap().is_none(),
        "the seeds go with the transport, not with the last handle"
    );
}

#[test]
fn handles_of_one_session_share_its_segment_numbers_and_admissions() {
    let (client, daemon) = pair(7);
    let (first_handle, second_handle) = (client.flows(), client.flows());
    assert!(first_handle.is_same_session(&second_handle));
    assert!(!first_handle.is_same_session(&daemon.flows()));
    let mut one = first_handle.sealer(4).unwrap();
    let mut two = second_handle.sealer(4).unwrap();
    assert_eq!(
        (one.segment(), two.segment()),
        (1, 2),
        "no number is handed out twice"
    );
    let first = start(&mut one, 0);
    assert!(daemon.flows().opener(4, 1, &first).is_ok());
    assert_eq!(
        daemon.flows().opener(4, 1, &first).err(),
        Some(FlowError::Replay),
        "another handle sees the admission"
    );
    let _ = start(&mut two, 0);
}

fn vector() -> serde_json::Value {
    let hex = |bytes: &[u8]| bytes.iter().map(|v| format!("{v:02x}")).collect::<String>();
    let (a, b) = pair(6);
    let plaintext: Vec<u8> = (0..41).map(|v| v * 5).collect();
    let records: Vec<_> = [&a, &b]
        .into_iter()
        .map(|owner| {
            let segments: Vec<_> = [0u64, 41]
                .into_iter()
                .map(|offset| {
                    let mut tx = owner.flows().sealer(3).unwrap();
                    let first = start(&mut tx, offset);
                    let second = seal(&mut tx, &plaintext);
                    let third = seal(&mut tx, &[]);
                    serde_json::json!({
                        "segment": tx.segment(),
                        "offset": offset,
                        "records_hex": [hex(&first), hex(&second), hex(&third)],
                    })
                })
                .collect();
            serde_json::json!({ "flow": 3, "segments": segments })
        })
        .collect();
    serde_json::json!({
        "i2r_split_hex": hex(&[0x11; 32]),
        "r2i_split_hex": hex(&[0x22; 32]),
        "epoch_hex": hex(&[6; 64]),
        "plaintexts_hex": [hex(&plaintext), ""],
        "initiator_to_responder": records[0],
        "responder_to_initiator": records[1],
    })
}

fn vector_path() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("test manifest directory"))
        .join("../shared/test-vectors/flow-segment.json")
}

#[test]
fn committed_flow_vector_reproduces() {
    let expected: serde_json::Value =
        serde_json::from_slice(&std::fs::read(vector_path()).unwrap()).unwrap();
    assert_eq!(vector(), expected);
}

#[test]
#[ignore = "explicit regeneration of the flow wire contract"]
fn write_flow_vector() {
    std::fs::write(
        vector_path(),
        format!("{}\n", serde_json::to_string_pretty(&vector()).unwrap()),
    )
    .unwrap();
}
