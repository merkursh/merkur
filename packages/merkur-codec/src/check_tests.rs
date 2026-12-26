use super::*;

fn rows(of: &[usize]) -> Rows {
    let mut rows = Rows::default();
    of.iter().for_each(|&row| rows.insert(row));
    rows
}

#[test]
fn a_record_comes_back_and_covers_the_whole_screen_in_sixteen_bytes() {
    let hashes = [7u64, 8, 9, 10];
    for covered in [rows(&[0, 1, 2, 3]), rows(&[0, 3]), rows(&[1]), rows(&[])] {
        let check = ScreenCheck::of(covered, hashes);
        let mut out = Vec::new();
        check.write_record(3, 9, 4, &mut out);
        assert_eq!(
            out.len(),
            if covered == rows(&[0, 1, 2, 3]) {
                16
            } else {
                17
            }
        );
        let (generation, seq, read) = ScreenCheck::read_record(&out).unwrap();
        assert_eq!((generation, seq, read.hash), (3, 9, check.hash));
        assert!((0..4).all(|row| read.rows.contains(row) == covered.contains(row)));
    }
}

#[test]
fn a_check_waits_for_its_frame_and_then_judges_only_untouched_rows() {
    let hashes = [7u64, 8, 9];
    let check = ScreenCheck::of(rows(&[0, 2]), hashes);
    let wrong = [7u64, 8, 1];
    let mut checker = Checker::default();
    checker.offer(1, 5, check);
    assert_eq!(
        checker.settle(1, 4, &wrong, |_| 1),
        None,
        "its frame has not applied"
    );
    assert_eq!(
        checker.settle(1, 5, &wrong, |_| 1),
        Some(vec![(0, 7), (2, 1)])
    );
    assert_eq!(
        checker.settle(1, 5, &wrong, |_| 1),
        None,
        "a check is judged once"
    );
    checker.offer(1, 5, check);
    assert_eq!(
        checker.settle(1, 6, &wrong, |row| if row == 2 { 6 } else { 1 }),
        Some(vec![]),
        "said so"
    );
    checker.offer(1, 5, check);
    assert_eq!(
        checker.settle(2, 0, &wrong, |_| 0),
        None,
        "its generation is gone"
    );
    assert_eq!(checker.settle(1, 5, &wrong, |_| 1), None);
}

#[test]
fn a_confirmed_row_is_guarded_until_a_frame_writes_it() {
    let hashes = [7u64, 8, 9];
    let mut checker = Checker::default();
    checker.offer(1, 5, ScreenCheck::of(rows(&[0, 1, 2]), hashes));
    assert_eq!(checker.settle(1, 5, &hashes, |_| 1), None);
    assert_eq!(checker.recheck(&hashes, |_| 1), None);
    assert_eq!(
        checker.recheck(&[7, 0, 0], |row| if row == 1 { 6 } else { 1 }),
        Some(vec![(2, 0)])
    );
    assert_eq!(
        checker.recheck(&[7, 0, 0], |_| 1),
        None,
        "a difference is given once"
    );
    assert_eq!(checker.recheck(&[1, 0, 0], |_| 1), Some(vec![(0, 1)]));
}

#[test]
fn an_older_frame_that_arrives_late_does_not_end_the_guard() {
    let hashes = [7u64, 8];
    let mut checker = Checker::default();
    checker.offer(1, 5, ScreenCheck::of(rows(&[0, 1]), hashes));
    assert_eq!(checker.settle(1, 5, &hashes, |_| 1), None);
    assert_eq!(
        checker.recheck(&hashes, |_| 4),
        None,
        "the same content again"
    );
    assert_eq!(
        checker.recheck(&[7, 3], |_| 4),
        Some(vec![(1, 3)]),
        "other content"
    );
}

#[test]
fn a_check_overtaken_by_a_newer_one_never_replaces_it() {
    let hashes = [7u64, 8];
    let (narrow, wide) = (
        ScreenCheck::of(rows(&[0]), hashes),
        ScreenCheck::of(rows(&[0, 1]), hashes),
    );
    for order in [
        [(1, 5, narrow), (1, 5, wide)],
        [(1, 5, wide), (1, 5, narrow)],
        [(1, 5, wide), (1, 4, narrow)],
    ] {
        let mut checker = Checker::default();
        order
            .into_iter()
            .for_each(|(generation, seq, check)| checker.offer(generation, seq, check));
        assert_eq!(
            checker.settle(1, 5, &[7, 9], |_| 1),
            Some(vec![(0, 7), (1, 9)])
        );
    }
}
