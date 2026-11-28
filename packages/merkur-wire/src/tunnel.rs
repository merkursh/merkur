//! Tunnel sessions: what a session is for.

use serde::{Deserialize, Serialize};

/// What a session is for, stated in the session request and carried to the daemon in the
/// server's authenticated control offer. A `Terminal` session drives the terminal: display,
/// input and geometry. A `Tunnel` session carries only flows (forwarded connections, exec,
/// SSH) and is never sent the display. Both grant the same delegation the same machine, so the
/// purpose authorizes nothing; it only decides which half of the daemon a peer reaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionPurpose {
    Terminal,
    Tunnel,
}

#[cfg(test)]
mod tests {
    use super::SessionPurpose;

    #[test]
    fn the_purpose_has_one_spelling_on_every_wire() {
        for (purpose, text) in [
            (SessionPurpose::Terminal, "\"terminal\""),
            (SessionPurpose::Tunnel, "\"tunnel\""),
        ] {
            assert_eq!(serde_json::to_string(&purpose).ok().as_deref(), Some(text));
            assert_eq!(
                serde_json::from_str::<SessionPurpose>(text).ok(),
                Some(purpose)
            );
        }
        assert!(serde_json::from_str::<SessionPurpose>("\"Terminal\"").is_err());
    }
}
