use super::*;

/// The raw frame of a delta whose one row is `text`.
fn frame(text: &str) -> Vec<u8> {
    let cells: Vec<merkur_codec::CellRepr> = text
        .chars()
        .map(|c| merkur_codec::CellRepr { codepoint: c.into(), ..merkur_codec::CellRepr::BLANK })
        .collect();
    let mut frame = Vec::new();
    let mut header = crate::pty::TerminalState::new(80, 24, crossbeam_channel::unbounded().0)
        .current_display_header(merkur_codec::FrameKind::Delta);
    header.row_count = 1;
    let row = merkur_codec::RowRef { graphics: &[], row_index: 1, left: 0, cells: &cells };
    merkur_codec::encode_frame_into(&mut frame, &header, std::iter::once(row));
    frame
}

fn send(peer: &PeerMz, seq: u32, frame: &[u8]) {
    let mut state = peer.lock();
    let held = state.hold(frame, true, false);
    state.sender.sent(seq, held);
}

#[test]
fn a_frame_teaches_only_once_it_is_acknowledged() {
    let peer = PeerMz::default();
    peer.push(MzFact::Generation(1));
    send(&peer, 1, &frame("one line of output"));
    assert_eq!(peer.lock().row_regime(), 0);
    peer.push(MzFact::Applied { seq: 1, told: None });
    assert_eq!(peer.lock().row_regime(), 1);
}

#[test]
fn a_refusal_unlearns_everything_and_changes_the_trust() {
    let peer = PeerMz::default();
    peer.push(MzFact::Generation(1));
    send(&peer, 1, &frame("one line of output"));
    peer.push(MzFact::Applied { seq: 1, told: None });
    let trust = peer.lock().trust();
    peer.push(MzFact::Reset);
    peer.push(MzFact::Reset);
    assert_eq!(peer.facts.lock().unwrap().len(), 1, "a report repeated changes nothing");
    let state = peer.lock();
    assert_eq!(state.row_regime(), 0);
    assert_eq!(state.trust(), trust + 1);
}

#[test]
fn an_echo_is_what_an_input_may_have_drawn_and_a_monitors_row_is_not() {
    let mut state = MzPeerState::default();
    assert!(!state.may_echo(0), "no input yet");
    assert!(state.may_echo(1));
    assert!(state.may_echo(1), "coding a flush answers nothing");
    state.apply(MzFact::Answered(1));
    assert!(!state.may_echo(1), "the input was answered");
    assert!(state.may_echo(2));
    let reaches = |rows: &[u16]| one_character_reaches(5, rows.iter().copied());
    assert!(reaches(&[]) && reaches(&[5]));
    assert!(reaches(&[4, 5]), "it wrapped");
    assert!(!reaches(&[3, 5]), "an editor's ruler");
}
