//! EXPERIMENT (experiments/small-updates): the small-update wire design.

/// Arm switches, read once from `MERKUR_SMALL_ARMS`. Measurement only: a
/// shipped design has none.
pub const ARM_HEADER: u32 = 1;
pub const ARM_ECHO: u32 = 2;
pub const ARM_CHECK: u32 = 4;
pub const ARM_BODY: u32 = 8;

pub fn arms() -> u32 {
    static ARMS: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *ARMS.get_or_init(|| std::env::var("MERKUR_SMALL_ARMS").ok().and_then(|v| v.parse().ok()).unwrap_or(0))
}
