//! Display FEC: the repair datagram a peer sends and the Reed-Solomon decode
//! that rebuilds frames from it. Kani cannot run the codec (every path is NEON,
//! SSSE3 or simd128), so the decode is fuzzed; the header parse is proved.
use merkur_fec::repair::{
    REPAIR_HEADER_BYTES, REPAIR_LENGTH_BYTES, RepairHeader, encode_repair_body, parse_repair,
    recover_batch_into, repair_body_len, repair_header_bytes,
};
use merkur_fec::{FEC_MAX_DATA, FEC_MAX_RECOVERY, FEC_MAX_SHARD_BYTES, decode, encode};

mod seeds {
    include!("seeds.rs");
}
mod bounded {
    include!("bounded.rs");
}
use bounded::bounded;

const REPAIR_MSG_TYPE: u8 = 0x21;

/// Splits `bytes` into a batch the sender would protect: two to four frames of
/// lengths the input picks, the rest of the input as their bytes.
fn batch(bytes: &[u8]) -> (Vec<Vec<u8>>, usize, u32) {
    let control = |at: usize| bytes.get(at).copied().unwrap_or(0);
    let k = 2 + usize::from(control(0) % 3);
    let m = 1 + usize::from(control(1) % 2);
    let lost = u32::from(control(2));
    let body = bytes.get(3 + k..).unwrap_or_default();
    let mut frames = Vec::with_capacity(k);
    let mut rest = body;
    for index in 0..k {
        let want = 1 + usize::from(control(3 + index)) * 5;
        let take = want.min(rest.len()).min(FEC_MAX_SHARD_BYTES);
        let mut frame = rest[..take].to_vec();
        if frame.is_empty() {
            frame.push(index as u8);
        }
        rest = &rest[take..];
        frames.push(frame);
    }
    (frames, m, lost)
}

/// A sender's repair datagram for `frames`, as the daemon writes it.
fn repair_datagram(frames: &[Vec<u8>], m: usize, start: u32, generation: u32) -> Vec<u8> {
    let shard_size = frames.iter().map(Vec::len).max().unwrap_or(1);
    let refs: Vec<&[u8]> = frames.iter().map(Vec::as_slice).collect();
    let mut body = vec![0; repair_body_len(m, shard_size)];
    encode_repair_body(&refs, m, &mut body).expect("a protectable batch");
    let header = RepairHeader {
        batch_start_seq: start,
        data_shards: frames.len() as u8,
        recovery_shards: m as u8,
        shard_size: shard_size as u16,
        generation,
    };
    let length = u16::try_from(body.len()).expect("a body under 64 KiB");
    let mut out = repair_header_bytes(REPAIR_MSG_TYPE, &header, length).to_vec();
    out.extend_from_slice(&body);
    out
}

/// The repair a peer sends is read back to the header it was written from, and
/// every accepted datagram is exactly a header and the body its counts declare.
fn check_parse(bytes: &[u8]) {
    let Some((header, body)) = parse_repair(bytes) else {
        return;
    };
    assert_eq!(bytes.len(), REPAIR_HEADER_BYTES + body.len());
    assert_eq!(body, &bytes[REPAIR_HEADER_BYTES..]);
    assert!((1..=FEC_MAX_DATA).contains(&usize::from(header.data_shards)));
    assert!((1..=FEC_MAX_RECOVERY).contains(&usize::from(header.recovery_shards)));
    assert!((1..=FEC_MAX_SHARD_BYTES).contains(&usize::from(header.shard_size)));
    assert_eq!(
        body.len(),
        repair_body_len(
            usize::from(header.recovery_shards),
            usize::from(header.shard_size)
        )
    );
    let rewritten = repair_header_bytes(bytes[0], &header, body.len() as u16);
    // The flags byte is the caller's to refuse; every other header byte, the
    // declared body length included, is the one spelling of this repair.
    assert_eq!(&rewritten[..1], &bytes[..1]);
    assert_eq!(
        &rewritten[2..],
        &bytes[2..REPAIR_HEADER_BYTES],
        "an accepted repair declares a body length other than the body it carries"
    );
}

fn check_recovery(bytes: &[u8]) {
    // A batch built from the input, protected, then losing up to `m` frames,
    // rebuilds exactly what was lost at exactly its length.
    let (frames, m, lost_bits) = batch(bytes);
    let k = frames.len();
    let datagram = repair_datagram(&frames, m, 7, 3);
    let (header, body) = parse_repair(&datagram).expect("a written repair parses");
    let mut lost = Vec::new();
    for index in 0..k {
        if lost.len() < m && lost_bits & (1 << index) != 0 {
            lost.push(index);
        }
    }
    let received: Vec<Option<&[u8]>> = frames
        .iter()
        .enumerate()
        .map(|(index, frame)| (!lost.contains(&index)).then_some(frame.as_slice()))
        .collect();
    let span = k * usize::from(header.shard_size);
    let mut padded = vec![0xa5; span];
    let mut output = vec![0x5a; span];
    let mut lengths = [0u16; FEC_MAX_DATA];
    let restored = recover_batch_into(
        &header,
        &received,
        body,
        &mut padded,
        &mut output,
        &mut lengths,
    );
    let expected = lost.iter().fold(0u32, |mask, index| mask | 1 << index);
    assert_eq!(restored, expected);
    for &index in &lost {
        let start = index * usize::from(header.shard_size);
        let len = usize::from(lengths[index]);
        assert_eq!(&output[start..start + len], frames[index].as_slice());
    }

    // The same batch with the input's bytes as the recovery body and received
    // frames: whatever a peer sends, recovery restores only missing shards, at
    // lengths that fit one, or nothing.
    let hostile_body = bytes
        .iter()
        .copied()
        .cycle()
        .take(body.len())
        .collect::<Vec<u8>>();
    let mut lengths = [u16::MAX; FEC_MAX_DATA];
    let restored = recover_batch_into(
        &header,
        &received,
        &hostile_body,
        &mut padded,
        &mut output,
        &mut lengths,
    );
    assert_eq!(restored & !expected, 0);
    for index in 0..k {
        if restored & (1 << index) != 0 {
            assert!(lengths[index] <= header.shard_size);
        }
    }
    // A received shard longer than the batch's shard size is refused whole.
    if let Some(&index) = (0..k).find(|index| !lost.contains(index)).as_ref() {
        let long = vec![0; usize::from(header.shard_size) + 1];
        let mut received = received.clone();
        received[index] = Some(&long);
        assert_eq!(
            recover_batch_into(
                &header,
                &received,
                body,
                &mut padded,
                &mut output,
                &mut lengths
            ),
            0
        );
    }
}

/// The raw codec under masks, shard lengths and buffers the input chooses:
/// it writes only the slots it reports, and only when every shard it reads is
/// the one length.
fn check_codec(bytes: &[u8]) {
    let control = |at: usize| bytes.get(at).copied().unwrap_or(0);
    let k = usize::from(control(0) % 6);
    let m = usize::from(control(1) % 4);
    let data_mask = u32::from(control(2));
    let recovery_mask = u32::from(control(3));
    let pool = bytes.get(8..).unwrap_or_default();
    let shard = |at: usize| {
        let len = usize::from(control(4 + at % 4)) % 40;
        let start = (at * 13).min(pool.len());
        pool[start..(start + len).min(pool.len())].to_vec()
    };
    let data: Vec<Vec<u8>> = (0..k).map(shard).collect();
    let recovery: Vec<Vec<u8>> = (0..m).map(|j| shard(j + 4)).collect();
    let data_refs: Vec<&[u8]> = data.iter().map(Vec::as_slice).collect();
    let recovery_refs: Vec<&[u8]> = recovery.iter().map(Vec::as_slice).collect();
    let mut outputs: Vec<Vec<u8>> = (0..k)
        .map(|i| vec![0xee; usize::from(control(i)) % 48])
        .collect();
    let before = outputs.clone();
    let mut output_refs: Vec<&mut [u8]> = outputs.iter_mut().map(Vec::as_mut_slice).collect();
    let restored = decode(
        data_mask,
        recovery_mask,
        &data_refs,
        &recovery_refs,
        &mut output_refs,
    );
    let all = if k == 0 { 0 } else { (1u32 << k) - 1 };
    assert_eq!(
        restored & !(all & !data_mask),
        0,
        "restored a shard it was given"
    );
    for index in 0..k {
        if restored & (1 << index) == 0 {
            assert_eq!(
                outputs[index], before[index],
                "wrote a slot it did not restore"
            );
        }
    }

    // Encode then decode: with the input's data and any loss the parity
    // covers, every lost shard comes back.
    if (1..=FEC_MAX_DATA).contains(&k) && (1..=FEC_MAX_RECOVERY).contains(&m) {
        let shard_len = data.iter().map(Vec::len).max().unwrap_or(0).max(1);
        let padded: Vec<Vec<u8>> = data
            .iter()
            .map(|shard| {
                let mut padded = shard.clone();
                padded.resize(shard_len, 0);
                padded
            })
            .collect();
        let mut parity = vec![vec![0u8; shard_len]; m];
        {
            let mut parity_refs: Vec<&mut [u8]> =
                parity.iter_mut().map(Vec::as_mut_slice).collect();
            encode(&data_refs, &mut parity_refs).expect("a valid batch encodes");
        }
        let missing = (data_mask as usize % (1 << k)) as u32;
        if missing.count_ones() as usize <= m && missing != 0 {
            let received_mask = ((1u32 << k) - 1) & !missing;
            let padded_refs: Vec<&[u8]> = padded.iter().map(Vec::as_slice).collect();
            let parity_refs: Vec<&[u8]> = parity.iter().map(Vec::as_slice).collect();
            let mut rebuilt = vec![vec![0u8; shard_len]; k];
            let mut rebuilt_refs: Vec<&mut [u8]> =
                rebuilt.iter_mut().map(Vec::as_mut_slice).collect();
            let restored = decode(
                received_mask,
                (1 << m) - 1,
                &padded_refs,
                &parity_refs,
                &mut rebuilt_refs,
            );
            assert_eq!(restored, missing);
            for index in 0..k {
                if missing & (1 << index) != 0 {
                    assert_eq!(rebuilt[index], padded[index]);
                }
            }
        }
    }
}

#[test]
fn fuzz_fec_repair() {
    let frames = vec![
        b"frame-zero".to_vec(),
        b"frame-one-longer".to_vec(),
        b"f2".to_vec(),
    ];
    let seeds = vec![
        ("encoder-repair-one", repair_datagram(&frames, 1, 41, 2)),
        ("encoder-repair-two", repair_datagram(&frames, 2, 1, 9)),
        (
            "encoder-repair-four",
            repair_datagram(
                &[vec![1; 300], vec![2; 1200], vec![3; 7], vec![4; 1]],
                2,
                1_000,
                1,
            ),
        ),
        (
            "encoder-batch",
            [&[1u8, 1, 3, 10, 20, 4, 9, 9][..], &[0x42; 200][..]].concat(),
        ),
    ];
    seeds::persist(&seeds);
    let check = |bytes: &[u8]| {
        check_parse(bytes);
        check_recovery(bytes);
    };
    for (_, seed) in &seeds {
        check(seed);
    }
    bolero::check!().with_max_len(4096).for_each(check);
}

#[test]
fn fuzz_fec_decode() {
    let seeds = vec![
        (
            "encoder-two-lost",
            [&[2u8, 1, 0b101, 3, 9, 9, 9, 9][..], &[0x17; 120][..]].concat(),
        ),
        (
            "encoder-one-lost",
            [&[4u8, 2, 0b10, 3, 30, 5, 30, 1][..], &[0x99; 120][..]].concat(),
        ),
    ];
    seeds::persist(&seeds);
    for (_, seed) in &seeds {
        check_codec(seed);
    }
    bolero::check!().with_max_len(512).for_each(check_codec);
}

/// Minimised from `fuzz_fec_repair`'s crash: the shortest repair `parse_repair`
/// accepts, two data shards and one one-byte recovery shard, whose header
/// declares a body of 0 bytes over the 3 it carries. Every declared length
/// other than 3 is accepted the same way, so one repair has 65,536 spellings.
#[test]
fn fuzz_regression_repair_declared_length() {
    let mut repair = vec![REPAIR_MSG_TYPE, 0, 0, 0, 0, 0, 0, 1, 2, 1, 0, 1, 0, 0, 0, 1];
    repair.extend_from_slice(&[0x11, 0x22, 0x33]);
    check_parse(&repair);
}

/// An accepted repair is exactly its 16-byte header and the body its counts
/// declare, every header field is the byte that names it, and both counts and
/// the shard size are inside what the codec takes. The shortest accepted
/// repair is 19 bytes: one recovery shard of one byte and its length stripe.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(26))]
fn proof_fec_repair_header() {
    bounded::<24>(|bytes: &[u8]| {
        if let Some((header, body)) = parse_repair(bytes) {
            #[cfg(kani)]
            kani::cover!(header.recovery_shards == 2, "a two-shard repair decodes");
            assert_eq!(bytes.len(), REPAIR_HEADER_BYTES + body.len());
            assert_eq!(
                body.len(),
                usize::from(header.recovery_shards)
                    * (REPAIR_LENGTH_BYTES + usize::from(header.shard_size))
            );
            assert!(header.data_shards >= 1 && usize::from(header.data_shards) <= FEC_MAX_DATA);
            assert!(
                header.recovery_shards >= 1
                    && usize::from(header.recovery_shards) <= FEC_MAX_RECOVERY
            );
            assert!(header.shard_size >= 1);
            let rewritten = repair_header_bytes(bytes[0], &header, body.len() as u16);
            assert_eq!(rewritten[0], bytes[0]);
            assert_eq!(&rewritten[4..], &bytes[4..REPAIR_HEADER_BYTES]);
        }
    });
}
