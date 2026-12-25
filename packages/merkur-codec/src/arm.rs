//! Which ideas of `experiments/small-updates` are on. Every one is, unless `MERKUR_SMALL_ARM`
//! names an arm to measure; a shipped build would have neither this module nor its branches.

use std::sync::OnceLock;

/// One idea.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Idea {
    /// 1: headers against acknowledged ones, and the short record counter.
    Header = 1,
    /// 2: an echo named by its key.
    Echo = 2,
    /// 3: one check over the screen.
    Check = 4,
    /// What was left to take after those.
    Rest = 8,
}

/// Whether `idea` is on.
#[inline]
pub fn on(idea: Idea) -> bool {
    static ON: OnceLock<u8> = OnceLock::new();
    *ON.get_or_init(|| match std::env::var("MERKUR_SMALL_ARM").as_deref() {
        Ok("today") => 0,
        Ok("1") => 1,
        Ok("3") => 4,
        Ok("1+3") => 5,
        Ok("1+2+3") => 7,
        Ok("1+3+rest") => 13,
        _ => 15,
    }) & idea as u8
        != 0
}
