//! The listeners already open: `/proc/net/tcp` and `/proc/net/tcp6`.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::Listener;

/// Wire fact: the state column's value for `TCP_LISTEN`.
const LISTEN: &str = "0A";

/// The listening sockets of `uid` in one of those files' text, each by its kernel address. The
/// kernel prints a socket's address only to a reader that may see kernel pointers (`CAP_SYSLOG`
/// under `kptr_restrict`), and zero to others: a zero is refused, as it names no socket.
pub fn listeners(text: &str, uid: u32) -> Result<Vec<(u64, Listener)>, Hidden> {
    let mut sockets = Vec::new();
    for line in text.lines().skip(1) {
        let columns: Vec<&str> = line.split_whitespace().collect();
        let (Some(local), Some(state), Some(owner), Some(pointer)) = (
            columns.get(1),
            columns.get(3),
            columns.get(7),
            columns.get(11),
        ) else {
            continue;
        };
        if *state != LISTEN || owner.parse::<u32>().ok() != Some(uid) {
            continue;
        }
        let Some((address, port)) = local.split_once(':') else {
            continue;
        };
        let (Some(address), Ok(port)) = (address_of(address), u16::from_str_radix(port, 16)) else {
            continue;
        };
        let socket = u64::from_str_radix(pointer, 16).unwrap_or(0);
        if socket == 0 {
            return Err(Hidden);
        }
        sockets.push((socket, Listener { address, port }));
    }
    Ok(sockets)
}

/// Whether `kptr_restrict` (`/proc/sys/kernel/kptr_restrict`) prints raw socket addresses to a
/// reader with `CAP_SYSLOG`: only at 1. At 0 they are hashed, which no record's address matches,
/// and at 2 they are zero.
pub fn addresses_shown(kptr_restrict: &str) -> Result<(), Hidden> {
    (kptr_restrict.trim() == "1").then_some(()).ok_or(Hidden)
}

/// The kernel hid its sockets' addresses from this reader.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hidden;

impl std::fmt::Display for Hidden {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(
            "the kernel hides socket addresses: CAP_SYSLOG and kernel.kptr_restrict = 1 are needed",
        )
    }
}

impl std::error::Error for Hidden {}

/// An address as the kernel prints it: each 32-bit word in hex, in the machine's byte order.
fn address_of(hex: &str) -> Option<IpAddr> {
    let words = |count: usize| -> Option<Vec<[u8; 4]>> {
        (0..count)
            .map(|index| {
                let word = hex.get(index * 8..index * 8 + 8)?;
                Some(u32::from_str_radix(word, 16).ok()?.to_ne_bytes())
            })
            .collect()
    };
    match hex.len() {
        8 => Some(Ipv4Addr::from(*words(1)?.first()?).into()),
        32 => {
            let mut bytes = [0; 16];
            let (slots, _) = bytes.as_chunks_mut::<4>();
            for (slot, word) in slots.iter_mut().zip(words(4)?) {
                *slot = word;
            }
            Some(Ipv6Addr::from(bytes).into())
        }
        _ => None,
    }
}
