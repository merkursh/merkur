//! The sealed-frame open path and the content-transfer records: everything a
//! peer's bytes reach after the handshake, on an established XXpsk3 session.
//! Kani proves this crate's rebind keeper in place; nothing here is a proof.
#![cfg(not(kani))]

use std::cell::RefCell;

use merkur_e2e::*;

mod seeds {
    include!("seeds.rs");
}

/// One established session, initiator and responder, through the same
/// handshake the browser and the daemon run.
fn established() -> (NoiseTransport, NoiseTransport) {
    let psk = [0x9d; 32];
    let prologue = derive_prologue("fuzz-session", "fuzz-daemon", &[7; 64]);
    let mut initiator =
        NoiseHandshake::new_initiator(&[0x11; 32], &psk, &prologue).expect("an initiator");
    let mut responder =
        NoiseHandshake::new_responder(&[0x22; 32], &psk, &prologue).expect("a responder");
    let msg1 = initiator.write_message(&[]).expect("message 1");
    responder.read_message(&msg1).expect("message 1 reads");
    let msg2 = responder.write_message(&[]).expect("message 2");
    initiator.read_message(&msg2).expect("message 2 reads");
    let msg3 = initiator.write_message(&[]).expect("message 3");
    responder.read_message(&msg3).expect("message 3 reads");
    (
        initiator.into_transport().expect("initiator transport"),
        responder.into_transport().expect("responder transport"),
    )
}

struct Session {
    sender: NoiseTransport,
    receiver: NoiseTransport,
    requests: ContentRequests,
    request: u64,
}

thread_local! {
    // A handshake per input would spend most of a campaign in X25519; the
    // session persists, and every check below holds whatever it has seen.
    static SESSION: RefCell<Session> = RefCell::new({
        let (sender, receiver) = established();
        Session { sender, receiver, requests: ContentRequests::default(), request: 0 }
    });
}

fn seal(transport: &mut NoiseTransport, lane: usize, datagram: bool, plaintext: &[u8]) -> Vec<u8> {
    let sealed = if datagram {
        transport.seal_datagram(lane, plaintext)
    } else {
        transport.seal_stream(lane, plaintext)
    };
    sealed.expect("a live lane seals")
}

fn open(
    transport: &mut NoiseTransport,
    lane: usize,
    datagram: bool,
    framed: &[u8],
) -> Result<Vec<u8>, OpenReject> {
    if datagram {
        transport.open_datagram(lane, framed)
    } else {
        transport.open_stream(lane, framed)
    }
}

/// Opens `framed` through both entry points, as a peer's bytes arrive.
fn refused(transport: &mut NoiseTransport, lane: usize, datagram: bool, framed: &[u8]) {
    let mut out = vec![0; framed.len()];
    assert!(
        transport
            .open_into(lane, datagram, framed, &mut out)
            .is_err()
    );
    assert!(open(transport, lane, datagram, framed).is_err());
    // A buffer one byte short of the plaintext and tag refuses before decrypting.
    if framed.len() > COUNTER_BYTES {
        let mut short = vec![0; framed.len() - COUNTER_BYTES - 1];
        assert_eq!(
            transport.open_into(lane, datagram, framed, &mut short),
            Err(OpenReject::Auth)
        );
    }
}

fn check_open(bytes: &[u8]) {
    SESSION.with(|session| {
        let session = &mut *session.borrow_mut();
        let control = bytes.first().copied().unwrap_or(0);
        let lane = usize::from(control % 6);
        let datagram = control & 0x80 != 0;
        let framed = bytes.get(1..).unwrap_or_default();
        if lane >= LANE_COUNT {
            assert!(session.sender.seal_stream(lane, framed).is_err());
            assert_eq!(
                open(&mut session.receiver, lane, datagram, framed),
                Err(OpenReject::Auth)
            );
            return;
        }

        // Two genuine frames, the first held back as a reordered path would.
        let held = seal(&mut session.sender, lane, datagram, b"held");
        let next = seal(&mut session.sender, lane, datagram, framed);
        assert_eq!(next.len(), framed.len() + FRAME_OVERHEAD);

        // The peer's bytes, as they came, then under the held frame's counter
        // and the counters a window shift would need: none authenticates.
        refused(&mut session.receiver, lane, datagram, framed);
        let mut forged = held[..COUNTER_BYTES].to_vec();
        forged.extend_from_slice(framed);
        refused(&mut session.receiver, lane, datagram, &forged);
        let held_counter =
            u64::from_be_bytes([0, 0, 0, held[0], held[1], held[2], held[3], held[4]]);
        for ahead in [1u64, 1_024, 1 << 39] {
            let counter = (held_counter + ahead).to_be_bytes();
            let mut forged = counter[8 - COUNTER_BYTES..].to_vec();
            forged.extend_from_slice(framed);
            refused(&mut session.receiver, lane, datagram, &forged);
        }

        // A genuine frame changed where the input says is refused too.
        let mut tampered = next.clone();
        let at = usize::from(bytes.get(1).copied().unwrap_or(0)) % tampered.len();
        tampered[at] ^= bytes.get(2).copied().unwrap_or(1).max(1);
        refused(&mut session.receiver, lane, datagram, &tampered);
        // Neither the other sub-lane nor another lane opens it.
        refused(&mut session.receiver, lane, !datagram, &next);
        refused(
            &mut session.receiver,
            (lane + 1) % LANE_COUNT,
            datagram,
            &next,
        );

        // No refusal moved the window: both genuine frames open, out of order,
        // exactly once each.
        assert_eq!(
            open(&mut session.receiver, lane, datagram, &next).as_deref(),
            Ok(framed)
        );
        assert_eq!(
            open(&mut session.receiver, lane, datagram, &held).as_deref(),
            Ok(&b"held"[..])
        );
        assert_eq!(
            open(&mut session.receiver, lane, datagram, &next),
            Err(OpenReject::Replay)
        );
        let mut out = vec![0; held.len()];
        assert_eq!(
            session.receiver.open_into(lane, datagram, &held, &mut out),
            Err(OpenReject::Replay)
        );
        assert!(!session.sender.exhausted());
        if datagram {
            check_short(session, lane, bytes, framed);
        }
    });
}

/// The short form on a lane whose every datagram so far was opened: the peer's bytes, a genuine one
/// changed anywhere and one read as the other form are refused, and leave the genuine ones to open
/// once each, out of order, under their own counters.
fn check_short(session: &mut Session, lane: usize, bytes: &[u8], plaintext: &[u8]) {
    let next = session
        .sender
        .next_datagram_counter(lane)
        .expect("a live lane");
    let mut seal = |plaintext: &[u8]| {
        let mut wire = vec![0; plaintext.len() + SHORT_OVERHEAD];
        session
            .sender
            .seal_short_into(lane, next.checked_sub(1), plaintext, &mut wire)
            .expect("the last counter was opened");
        wire
    };
    let (first, second) = (seal(b"held"), seal(plaintext));
    let receiver = &mut session.receiver;
    let mut out = vec![0; second.len().max(first.len()).max(bytes.len())];
    let mut tampered = second.clone();
    let at = usize::from(bytes.get(1).copied().unwrap_or(0)) % tampered.len();
    tampered[at] ^= bytes.get(2).copied().unwrap_or(1).max(1);
    for forged in [bytes, &tampered] {
        if let Some((&byte, rest)) = forged.split_first() {
            assert!(
                receiver
                    .open_short_into(lane, byte, rest, &mut out)
                    .is_err()
            );
        }
    }
    refused(receiver, lane, true, &second);
    refused(receiver, lane, true, &second[1..]);
    for (wire, counter, expected) in [(&second, next + 1, plaintext), (&first, next, &b"held"[..])]
    {
        let opened = receiver.open_short_into(lane, wire[0], &wire[1..], &mut out);
        assert_eq!(opened, Ok((counter, expected.len())));
        assert_eq!(&out[..expected.len()], expected);
    }
    for wire in [&first, &second] {
        assert!(
            receiver
                .open_short_into(lane, wire[0], &wire[1..], &mut out)
                .is_err()
        );
    }
}

/// A descriptor the input chooses, within one small object so a transfer
/// stays cheap: one to three chunks, any range of them.
fn descriptor(bytes: &[u8], request: u64) -> ContentDescriptor {
    let control = |at: usize| bytes.get(at).copied().unwrap_or(0);
    let object_bytes =
        1 + (u32::from(control(0)) << 8 | u32::from(control(1))) % (3 * CONTENT_CHUNK_BYTES as u32);
    let chunks = (object_bytes as usize).div_ceil(CONTENT_CHUNK_BYTES) as u32;
    let first = u32::from(control(2)) % chunks;
    let count = 1 + u32::from(control(3)) % (chunks - first);
    ContentDescriptor::new(
        request,
        [control(4); 32],
        [control(5); 32],
        object_bytes,
        first,
        count,
    )
    .expect("an in-bounds descriptor")
}

fn check_content(bytes: &[u8]) {
    // Any 84 bytes the descriptor decoder takes are its own encoding, and name
    // a range inside the object.
    if let Some(raw) = bytes.get(..CONTENT_DESCRIPTOR_BYTES)
        && let Ok(decoded) = ContentDescriptor::decode(raw)
    {
        assert_eq!(decoded.encode().as_slice(), raw);
        let range = decoded.range();
        assert!(decoded.request() != 0 && decoded.count() >= 1);
        assert!(range.start < range.end && range.end <= decoded.object_bytes() as usize);
        assert_eq!(
            decoded.wire_bytes(),
            range.len() + CONTENT_HEADER_BYTES + decoded.count() as usize * CONTENT_CHUNK_OVERHEAD
        );
        assert_eq!(
            ContentDescriptor::new(
                decoded.request(),
                *decoded.source(),
                *decoded.object(),
                decoded.object_bytes(),
                decoded.first(),
                decoded.count()
            ),
            Ok(decoded)
        );
    }
    assert!(ContentDescriptor::decode(bytes).is_err() || bytes.len() == CONTENT_DESCRIPTOR_BYTES);

    SESSION.with(|session| {
        let session = &mut *session.borrow_mut();
        session.request += 1;
        let descriptor = descriptor(bytes, session.request);
        session
            .requests
            .range(descriptor)
            .expect("a fresh request registers");
        let mut sender = session.sender.content_sender(descriptor).expect("a sender");

        // A header the peer wrote, whole or cut to the header's length, is
        // refused and consumes neither the request nor the transfer identity.
        for header in [bytes, bytes.get(..CONTENT_HEADER_BYTES).unwrap_or(bytes)] {
            assert!(
                session
                    .receiver
                    .content_receiver(&mut session.requests, header)
                    .is_err()
            );
        }
        let mut forged = *sender.header();
        forged
            [8 + usize::from(bytes.first().copied().unwrap_or(0)) % (CONTENT_HEADER_BYTES - 8)] ^=
            1;
        assert!(
            session
                .receiver
                .content_receiver(&mut session.requests, &forged)
                .is_err()
        );
        let mut receiver = session
            .receiver
            .content_receiver(&mut session.requests, sender.header())
            .expect("the genuine header is admitted after every refusal");
        assert!(receiver.descriptor() == descriptor);
        // Admission is once.
        assert_eq!(
            session
                .receiver
                .content_receiver(&mut session.requests, sender.header())
                .err(),
            Some(ContentError::Replay)
        );

        let range = descriptor.range();
        let object: Vec<u8> = (0..descriptor.object_bytes())
            .map(|index| index as u8 ^ bytes.len() as u8)
            .collect();
        let mut out = vec![0; CONTENT_CHUNK_BYTES + 16];
        for chunk in object[range].chunks(CONTENT_CHUNK_BYTES) {
            let mut record = vec![0; chunk.len() + CONTENT_CHUNK_OVERHEAD];
            let ordinal = sender.next_ordinal();
            let len = sender.seal_next(chunk, &mut record).expect("a chunk seals");
            assert_eq!(len, record.len());
            // The peer's record, and the genuine one changed where the input
            // says: both refused, and neither marks the chunk received.
            assert!(receiver.open_chunk(bytes, &mut out).is_err());
            let mut tampered = record.clone();
            let at = usize::from(bytes.get(1).copied().unwrap_or(0)) % tampered.len();
            tampered[at] ^= bytes.get(2).copied().unwrap_or(1).max(1);
            assert!(receiver.open_chunk(&tampered, &mut out).is_err());
            let opened = receiver
                .open_chunk(&record, &mut out)
                .expect("the genuine chunk opens");
            assert_eq!(opened.object_index, descriptor.first() + ordinal);
            assert!(!opened.duplicate);
            assert_eq!(&out[..opened.len], chunk);
            let again = receiver
                .open_chunk(&record, &mut out)
                .expect("a duplicate still opens");
            assert!(again.duplicate);
        }
    });
}

#[test]
fn fuzz_noise_open() {
    let (mut sender, _) = established();
    let seeds = vec![
        (
            "encoder-stream-ctrl",
            [&[1u8][..], &seal(&mut sender, 1, false, b"hello")[..]].concat(),
        ),
        (
            "encoder-datagram-display",
            [&[0x82u8][..], &seal(&mut sender, 2, true, &[0x4d; 64])[..]].concat(),
        ),
        (
            "encoder-empty-pty",
            [&[0u8][..], &seal(&mut sender, 0, false, b"")[..]].concat(),
        ),
    ];
    seeds::persist(&seeds);
    for (_, seed) in &seeds {
        check_open(seed);
    }
    bolero::check!().with_max_len(4096).for_each(check_open);
}

#[test]
fn fuzz_content() {
    let descriptor =
        ContentDescriptor::new(9, [1; 32], [2; 32], 40_000, 1, 2).expect("a descriptor");
    let seeds = vec![
        ("encoder-descriptor", descriptor.encode().to_vec()),
        ("encoder-small-object", vec![0, 200, 0, 0, 3, 4]),
        ("encoder-three-chunks", vec![0xbf, 0xff, 1, 1, 7, 7]),
    ];
    seeds::persist(&seeds);
    for (_, seed) in &seeds {
        check_content(seed);
    }
    bolero::check!().with_max_len(4096).for_each(check_content);
}
