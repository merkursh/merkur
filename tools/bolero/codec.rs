//! Bounded proofs of the display frame header, which the browser and the
//! native viewer parse from untrusted datagrams, and fuzzing of the headers
//! told against acknowledged ones, both ways.
use merkur_codec::link::up::{Ack, Up, UpReceiver, UpSender};
use merkur_codec::link::{Beside, LinkReceiver, LinkSender};
use merkur_codec::*;

mod seeds {
    include!("seeds.rs");
}
mod bounded {
    include!("bounded.rs");
}
use bounded::bounded;

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// Every field read stays inside the length the parser checked, and each
/// in-place patch offset names the bytes the parser reads for that field.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(76))]
fn proof_frame_header() {
    const HEADER_BYTES: usize = STREAM_HEADER_BYTES + FRAME_HEADER_BODY_BYTES;
    let header_bytes = HEADER_BYTES;
    bounded::<{ HEADER_BYTES + 1 }>(|bytes: &[u8]| {
        let Ok((header, rows_start)) = parse_frame_header_and_rows_start(bytes) else {
            return;
        };
        #[cfg(kani)]
        kani::cover!(
            bytes.len() > header_bytes,
            "a header followed by rows parses"
        );
        assert_eq!(rows_start, header_bytes);
        assert_eq!(bytes[DISPLAY_VERSION_OFFSET], VERSION);
        assert_eq!(header.frame_id, u32_at(bytes, DISPLAY_FRAME_ID_OFFSET));
        assert_eq!(
            header.presentation_id,
            u32_at(bytes, DISPLAY_PRESENTATION_ID_OFFSET)
        );
        assert_eq!(
            header.chunk_index,
            u16_at(bytes, DISPLAY_CHUNK_INDEX_OFFSET)
        );
        assert_eq!(
            header.chunk_count,
            u16_at(bytes, DISPLAY_CHUNK_COUNT_OFFSET)
        );
        assert_eq!(header.row_count, u16_at(bytes, DISPLAY_ROW_COUNT_OFFSET));
        assert_eq!(
            header.presentation_member_index,
            u16_at(bytes, DISPLAY_PRESENTATION_MEMBER_INDEX_OFFSET)
        );
        assert_eq!(
            header.presentation_member_count,
            u16_at(bytes, DISPLAY_PRESENTATION_MEMBER_COUNT_OFFSET)
        );
        assert_eq!(
            header.row_predecessor_presentation_id,
            u32_at(bytes, DISPLAY_ROW_PREDECESSOR_PRESENTATION_ID_OFFSET)
        );
        assert_eq!(
            header.demand_serial,
            u32_at(bytes, DISPLAY_DEMAND_SERIAL_OFFSET)
        );
        assert_eq!(
            header.closure_digest,
            (u64::from(u32_at(bytes, DISPLAY_CLOSURE_DIGEST_OFFSET)) << 32)
                | u64::from(u32_at(bytes, DISPLAY_CLOSURE_DIGEST_OFFSET + 4))
        );
        assert_eq!(
            header.scroll_serial,
            u32_at(bytes, DISPLAY_SCROLL_SERIAL_OFFSET)
        );
        assert_eq!(
            header.echo_horizon,
            u32_at(bytes, DISPLAY_ECHO_HORIZON_OFFSET)
        );
        let flags = bytes[DISPLAY_PATCH_FLAGS_OFFSET];
        assert_eq!(
            header.presentation_end,
            flags & PATCH_FLAG_PRESENTATION_END != 0
        );
        assert_eq!(header.memory_only, flags & PATCH_FLAG_MEMORY_ONLY != 0);
        assert!(parse_frame_header_and_rows_start(&bytes[..header_bytes - 1]).is_err());
    });
}

/// One program of opened datagrams, each `[step][length][plaintext]`, read by a browser's and a
/// daemon's end that keep what they accepted: `step` is how far the counter moves, back from 128.
fn check_link(bytes: &[u8]) {
    let (mut down, mut up) = (LinkReceiver::default(), UpReceiver::default());
    let (mut frame, mut run, mut counter) = (Vec::new(), Vec::new(), 4_000u64);
    let mut rest = bytes;
    while let Some((&[step, len], after)) = rest.split_first_chunk::<2>() {
        let (plain, after) = after.split_at(usize::from(len).min(after.len()));
        rest = after;
        counter = counter.saturating_add_signed(i64::from(step as i8));
        if down.expand(counter, plain, &mut frame).is_ok() {
            // What it rebuilt is a wire frame, and goes whole as what it is.
            wire::parse_wire(&frame).expect("an expanded frame is a wire frame");
            down.note_full(counter, &frame);
        }
        run.clear();
        match up.expand(counter, plain, &mut run) {
            Ok(Up::Run) => {
                // A run without geometry is one the sender's end codes back to the same body.
                if run[5] & 1 == 0 && run[5] < 16 {
                    let (mut plain, mut again) = (Vec::new(), Vec::new());
                    if UpSender::default().run(counter, &run, 0, &mut plain) {
                        assert!(matches!(
                            UpReceiver::default().expand(counter, &plain, &mut again),
                            Ok(Up::Run)
                        ));
                        assert_eq!(again, run);
                    }
                }
            }
            Ok(Up::Ack(_)) => assert!(run.is_empty()),
            Err(_) => {}
        }
        // The counter it would state is one it opened or none.
        assert!(up.state() <= 1 + 4_000 + 128 * bytes.len() as u64);
    }
}

#[test]
fn fuzz_link() {
    let datagram = |plain: &[u8]| [&[1, plain.len() as u8][..], plain].concat();
    let ack = Ack {
        generation: 1,
        largest_seq: 9,
        received: 0x1ff,
        grant: 80_000,
        ..Ack::default()
    };
    let (mut sender, mut plain) = (UpSender::default(), Vec::new());
    sender.ack(4_001, &ack, &mut plain);
    let mut upstream = datagram(&plain);
    assert!(sender.run(
        4_002,
        &[0, 0, 0, 9, 1, 0, 0, 0, 2, b'l', b's'],
        0,
        &mut plain
    ));
    upstream.extend(datagram(&plain));
    // The frame some one-byte datagram stands for, from a peer that has sent nothing else.
    let (mut receiver, mut message) = (LinkReceiver::default(), Vec::new());
    let first = (0..=u8::MAX)
        .find(|&byte| receiver.expand(4_001, &[byte], &mut message).is_ok())
        .expect("some byte is a whole frame");
    assert!(
        LinkSender::default().compact(4_001, &message, &Beside::default(), &mut plain),
        "{first}"
    );
    let seeds = vec![
        ("encoder-upstream", upstream),
        ("encoder-display-header", datagram(&plain)),
    ];
    seeds::persist(&seeds);
    for (_, seed) in &seeds {
        check_link(seed);
    }
    bolero::check!().with_max_len(4096).for_each(check_link);
}
