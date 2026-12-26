#![expect(
    clippy::cast_possible_truncation,
    reason = "a test's own small counts, and bytes drawn from a random word"
)]

use super::super::tests::Rng;
use super::*;

fn run_body(rng: &mut Rng, base: u32, geometry: usize) -> Vec<u8> {
    let count = if rng.chance(80) {
        1
    } else {
        rng.below(20) as u8
    };
    let mut body = base.to_be_bytes().to_vec();
    body.extend([
        count,
        rng.below(4) as u8 | if geometry == 0 { 0 } else { RUN_GEOMETRY },
    ]);
    body.extend((0..geometry).map(|_| rng.next() as u8));
    let shadow = body.len();
    body.resize(shadow + usize::from(count).div_ceil(8), 0);
    for index in 0..usize::from(count) {
        body[shadow + index / 8] |= u8::from(rng.chance(70)) << (index % 8);
        let len = if rng.chance(90) {
            2
        } else {
            rng.below(90) as u16
        };
        body.extend(len.to_be_bytes());
        body.extend((0..len).map(|_| rng.next() as u8));
    }
    body
}

fn next_ack(rng: &mut Rng, ack: &mut Ack) {
    if rng.chance(3) {
        *ack = Ack {
            generation: rng.next() as u32,
            largest_seq: rng.next() as u32,
            received: u128::from(rng.next()) << 64 | u128::from(rng.next()),
            recovered: u128::from(rng.next()),
            grant: rng.next() as u32,
            mz_refusals: rng.next() as u32,
        };
        return;
    }
    let by = rng.below(4) as u32;
    ack.largest_seq = ack.largest_seq.wrapping_add(by);
    ack.received = moved(ack.received, by, true);
    ack.recovered = moved(ack.recovered, by, false);
    if by > 1 && rng.chance(20) {
        ack.received &= !2;
    }
    if rng.chance(5) {
        ack.recovered |= 1 << rng.below(20);
    }
    ack.grant = ack.grant.wrapping_add(rng.below(2) as u32);
    if rng.chance(2) {
        ack.generation = ack.generation.wrapping_add(1);
        (ack.largest_seq, ack.received, ack.recovered) = (0, 0, 0);
    }
}

/// Through loss, reordering and duplication, with the daemon's word reaching the browser late:
/// everything opened reads back as it was sent.
#[test]
fn every_datagram_comes_back_byte_for_byte() {
    let steps = if cfg!(miri) { 400 } else { 80_000 };
    let mut rng = Rng(0x1357_9bdf_2468_ace1);
    let (mut sender, mut receiver) = (UpSender::default(), UpReceiver::default());
    let mut ack = Ack {
        generation: 1,
        ..Ack::default()
    };
    let (mut base, mut out, mut plain) = (1, Vec::new(), Vec::new());
    // In flight: the counter, the bytes, and what they stand for.
    type Sent = (u64, Vec<u8>, Result<Ack, Vec<u8>>);
    let mut flight: Vec<Sent> = Vec::new();
    let (mut acks, mut whole) = (0, 0);
    for counter in 0..steps {
        if rng.chance(50) {
            next_ack(&mut rng, &mut ack);
            if rng.chance(4) {
                whole += 1;
                sender.note_full(counter, &ack);
                flight.push((counter, Vec::new(), Ok(ack)));
            } else {
                sender.ack(counter, &ack, &mut plain);
                acks += 1;
                flight.push((counter, plain.clone(), Ok(ack)));
            }
        } else {
            let geometry = if rng.chance(5) { 13 } else { 0 };
            let body = run_body(&mut rng, base, geometry);
            base = base.wrapping_add(u32::from(rng.chance(60)));
            assert!(sender.run(counter, &body, geometry, &mut plain));
            flight.push((counter, plain.clone(), Err(body)));
        }
        while flight.len() > 40 || (!flight.is_empty() && rng.chance(45)) {
            let at = if rng.chance(90) {
                0
            } else {
                rng.below(flight.len() as u64) as usize
            };
            let (counter, bytes, sent) = flight.remove(at);
            if rng.chance(8) {
                continue;
            }
            out.clear();
            match sent {
                Ok(ack) if bytes.is_empty() => receiver.note_full(counter, &ack),
                Ok(ack) => assert_eq!(receiver.expand(counter, &bytes, &mut out), Ok(Up::Ack(ack))),
                Err(body) => {
                    assert_eq!(receiver.expand(counter, &bytes, &mut out), Ok(Up::Run));
                    assert_eq!(out, body, "counter {counter}");
                }
            }
        }
        if rng.chance(20) {
            sender.note_opened(receiver.state());
        }
    }
    assert!(whole > 0 && acks > 0);
    assert!(sender.acknowledged() > Some(steps.saturating_sub(1_000)));
}

/// On a link that loses nothing, with keys and the frames that answer them, an acknowledgement
/// says next to nothing: it goes as it was expected.
#[test]
fn a_steady_links_acknowledgements_take_a_few_bytes() {
    let (mut sender, mut receiver) = (UpSender::default(), UpReceiver::default());
    let mut ack = Ack {
        generation: 1,
        ..Ack::default()
    };
    let (mut plain, mut out) = (Vec::new(), Vec::new());
    let (mut acks, mut bytes) = (0, 0);
    for counter in 0..if cfg!(miri) { 200 } else { 2_000u64 } {
        if counter % 2 == 0 {
            let base = (counter / 2) as u32 + 1;
            let mut body = base.to_be_bytes().to_vec();
            body.extend([1, 0, 0, 0, 2, 0, b'a']);
            assert!(sender.run(counter, &body, 0, &mut plain));
        } else {
            ack.largest_seq += 1;
            ack.received = moved(ack.received, 1, true);
            sender.ack(counter, &ack, &mut plain);
            if counter > 200 {
                (acks, bytes) = (acks + 1, bytes + plain.len());
            }
        }
        out.clear();
        receiver
            .expand(counter, &plain, &mut out)
            .expect("in order and whole");
        sender.note_opened(receiver.state());
    }
    // Whole, one takes 48.
    assert!(bytes <= 3 * acks, "{bytes} bytes for {acks}");
}

/// A body cut short is no run, wherever it is cut.
#[test]
fn a_run_cut_short_is_refused() {
    let body = [0, 0, 0, 1, 2, 0, 0, 0, 1, b'a', 0, 1, b'b'];
    let mut plain = Vec::new();
    assert!(UpSender::default().run(0, &body, 0, &mut plain));
    assert!((0..body.len()).all(|end| !UpSender::default().run(0, &body[..end], 0, &mut plain)));
}

/// The length of a run says how many records it has and how long they are, not what they say.
#[test]
fn a_runs_length_does_not_depend_on_what_was_typed() {
    let mut rng = Rng(99);
    let mut plain = Vec::new();
    for lengths in [
        &[2][..],
        &[3],
        &[2, 2],
        &[2; 8],
        &[2, 3, 9],
        &[40],
        &[30, 40],
    ] {
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..if cfg!(miri) { 20 } else { 2_000 } {
            let modelled = rng.next() as u8 & ((1u16 << lengths.len()) - 1) as u8;
            let mut body = vec![0, 0, 0, 9, lengths.len() as u8, 0, modelled];
            for &len in lengths {
                body.extend([0, len]);
                body.extend((0..len).map(|_| rng.next() as u8));
            }
            assert!(UpSender::default().run(5, &body, 0, &mut plain));
            seen.insert(plain.len());
        }
        assert_eq!(seen.len(), 1, "{lengths:?} took {seen:?}");
    }
}

/// Bytes no browser sent are read or refused, and never run the reader past what they hold.
#[test]
fn garbage_and_damaged_runs_are_read_or_refused() {
    let steps = if cfg!(miri) { 300 } else { 100_000 };
    let mut rng = Rng(11);
    let (mut receiver, mut out, mut plain) = (UpReceiver::default(), Vec::new(), Vec::new());
    let (mut read, mut refused) = (0, 0);
    for counter in 0..steps {
        if rng.chance(50) {
            plain.clear();
            plain.extend((0..rng.below(60)).map(|_| rng.next() as u8));
        } else {
            let body = run_body(&mut rng, 7, 0);
            assert!(UpSender::default().run(counter, &body, 0, &mut plain));
            let at = rng.below(plain.len() as u64) as usize;
            plain[at] ^= 1 << rng.below(8);
        }
        out.clear();
        match receiver.expand(counter, &plain, &mut out) {
            Ok(_) => read += 1,
            Err(_) => refused += 1,
        }
        assert!(out.len() <= RUN_HEADER_BYTES + 32 + 2 * 255 + plain.len().max(CODED_RECORD_BYTES));
    }
    assert!(read > 0 && refused > 0, "{read} read, {refused} refused");
}

/// An acknowledgement that went whole is something the next one can be told against.
#[test]
fn a_whole_acknowledgement_is_a_reference() {
    let (mut sender, mut receiver) = (UpSender::default(), UpReceiver::default());
    let mut ack = Ack {
        generation: 7,
        largest_seq: 900,
        received: u128::MAX,
        grant: 80_000,
        ..Ack::default()
    };
    sender.note_full(40, &ack);
    receiver.note_full(40, &ack);
    sender.note_opened(receiver.state());
    ack.largest_seq += 1;
    let mut plain = Vec::new();
    sender.ack(41, &ack, &mut plain);
    assert!(plain.len() <= 3, "{} bytes", plain.len());
    assert_eq!(
        receiver.expand(41, &plain, &mut Vec::new()),
        Ok(Up::Ack(ack))
    );
}

/// The latest a datagram can come and still be admitted, told against the oldest one a browser
/// names: the daemon still knows which that was, wherever the blocks fall.
#[test]
fn the_latest_datagram_the_replay_window_admits_finds_its_reference() {
    let ack = Ack {
        generation: 1,
        largest_seq: 500,
        received: u128::MAX,
        ..Ack::default()
    };
    for reference in 200..200 + RESTATE {
        let (mut sender, mut receiver) = (UpSender::default(), UpReceiver::default());
        sender.note_full(reference, &ack);
        receiver.note_full(reference, &ack);
        sender.note_opened(receiver.state());
        assert_eq!(sender.acknowledged(), Some(reference));
        let late = reference + REACH;
        let mut plain = Vec::new();
        sender.ack(late, &ack, &mut plain);
        for counter in reference + 1..late + crate::link::REPLAY as u64 {
            if counter != late {
                receiver.note_full(counter, &ack);
                receiver.state();
            }
        }
        assert_eq!(
            receiver.expand(late, &plain, &mut Vec::new()),
            Ok(Up::Ack(ack)),
            "reference {reference}"
        );
    }
}
