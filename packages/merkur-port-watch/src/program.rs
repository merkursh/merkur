//! The BPF program, built from the tracepoint's own format: the fields it reads are wherever the
//! running kernel says `sock:inet_sock_set_state` keeps them, so no BTF or relocation is needed.

/// Wire fact: the tracepoint's format file, under tracefs.
pub const FORMAT: &str = "events/sock/inet_sock_set_state/format";
/// Wire fact: the tracepoint's id file, which `perf_event_open` takes.
pub const ID: &str = "events/sock/inet_sock_set_state/id";

/// Wire fact: `TCP_LISTEN` in `include/net/tcp_states.h`.
const TCP_LISTEN: i32 = 10;
/// Wire fact: `IPPROTO_TCP`.
const IPPROTO_TCP: i32 = 6;
/// Wire fact: helper ids in `include/uapi/linux/bpf.h`.
const GET_CURRENT_UID_GID: i32 = 15;
const RINGBUF_RESERVE: i32 = 131;
const RINGBUF_SUBMIT: i32 = 132;
const MAP_LOOKUP_ELEM: i32 = 1;
/// The atomic operation `BPF_ADD`.
const ATOMIC_ADD: i32 = 0;

/// Wire fact: one record the program writes, as [`crate::Transition`] reads it:
/// `u64(the socket's kernel address) ‖ u8(1 listening, 0 closed) ‖ pad ‖ u16(family) ‖ u16(port)
/// ‖ pad ‖ [u8; 4](IPv4) ‖ pad ‖ [u8; 16](IPv6)`, in the machine's byte order.
pub const RECORD_BYTES: usize = RECORD_SIZE.unsigned_abs() as usize;
const RECORD_SIZE: i32 = 40;

/// Where the tracepoint keeps the fields the program reads, as offsets into its record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    skaddr: i16,
    oldstate: i16,
    newstate: i16,
    sport: i16,
    family: i16,
    protocol: i16,
    saddr: i16,
    saddr_v6: i16,
}

impl Layout {
    /// The layout a format file states; `None` when a field is missing or is not the size the
    /// program reads.
    pub fn parse(format: &str) -> Option<Self> {
        let field = |name: &str, size: u32| -> Option<i16> {
            format.lines().find_map(|line| {
                let line = line.trim();
                let declared = line.strip_prefix("field:")?;
                let (declaration, rest) = declared.split_once(';')?;
                let named = declaration
                    .rsplit(|c: char| c.is_whitespace() || c == '*')
                    .next()?
                    .split('[')
                    .next()?;
                if named != name {
                    return None;
                }
                let value = |key: &str| -> Option<u32> {
                    rest.split(';')
                        .find_map(|part| part.trim().strip_prefix(key))?
                        .trim()
                        .parse()
                        .ok()
                };
                let offset = value("offset:")?;
                (value("size:")? == size).then(|| i16::try_from(offset).ok())?
            })
        };
        Some(Self {
            skaddr: field("skaddr", 8)?,
            oldstate: field("oldstate", 4)?,
            newstate: field("newstate", 4)?,
            sport: field("sport", 2)?,
            family: field("family", 2)?,
            protocol: field("protocol", 2)?,
            saddr: field("saddr", 4)?,
            saddr_v6: field("saddr_v6", 16)?,
        })
    }
}

/// One BPF instruction: `code ‖ dst:4 src:4 ‖ off ‖ imm`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct Instruction {
    pub code: u8,
    pub registers: u8,
    pub offset: i16,
    pub immediate: i32,
}

const fn op(code: u8, dst: u8, src: u8, offset: i16, immediate: i32) -> Instruction {
    Instruction {
        code,
        registers: (src << 4) | (dst & 0x0f),
        offset,
        immediate,
    }
}

// Opcodes (`include/uapi/linux/bpf_common.h`, `bpf.h`).
const MOV64_REG: u8 = 0xbf;
const MOV64_IMM: u8 = 0xb7;
const LOAD_W: u8 = 0x61;
const LOAD_H: u8 = 0x69;
const LOAD_DW: u8 = 0x79;
const STORE_B: u8 = 0x73;
const STORE_H: u8 = 0x6b;
const STORE_W: u8 = 0x63;
const STORE_DW: u8 = 0x7b;
const JEQ_IMM: u8 = 0x15;
const STORE_W_IMM: u8 = 0x62;
const ADD64_IMM: u8 = 0x07;
const ATOMIC_DW: u8 = 0xdb;
const JNE_IMM: u8 = 0x55;
const JNE32_IMM: u8 = 0x56;
const CALL: u8 = 0x85;
const EXIT: u8 = 0x95;
const LOAD_IMM64: u8 = 0x18;
/// `src` of a 64-bit immediate load that names a map by its file descriptor.
const PSEUDO_MAP_FD: u8 = 1;

/// Where a jump the program makes lands.
#[derive(Clone, Copy)]
enum To {
    /// The instruction `n` after the next.
    Ahead(i16),
    Exit,
    Dropped,
}

/// The program: for a TCP socket entering or leaving `LISTEN` in a task of `uid`, a record in the
/// ring buffer `ring` (a map file descriptor) saying which, with the family, port and address. A
/// record the full ring cannot take adds one to slot 0 of the array map `drops`, which tells the
/// reader its view may be stale.
pub fn program(layout: Layout, uid: u32, ring: i32, drops: i32) -> Vec<Instruction> {
    // r6 the tracepoint's record, r8 whether the socket now listens, r9 the reserved record.
    let jump =
        |code: u8, dst: u8, immediate: i32, to: To| (op(code, dst, 0, 0, immediate), Some(to));
    let plain = |instruction: Instruction| (instruction, None);
    let main = [
        plain(op(MOV64_REG, 6, 1, 0, 0)),
        plain(op(LOAD_W, 7, 6, layout.newstate, 0)),
        plain(op(MOV64_IMM, 8, 0, 0, 1)),
        // Into LISTEN: on to the protocol check.
        jump(JEQ_IMM, 7, TCP_LISTEN, To::Ahead(3)),
        plain(op(LOAD_W, 7, 6, layout.oldstate, 0)),
        // Neither into nor out of LISTEN: nothing to say.
        jump(JNE_IMM, 7, TCP_LISTEN, To::Exit),
        plain(op(MOV64_IMM, 8, 0, 0, 0)),
        plain(op(LOAD_H, 7, 6, layout.protocol, 0)),
        jump(JNE_IMM, 7, IPPROTO_TCP, To::Exit),
        plain(op(CALL, 0, 0, 0, GET_CURRENT_UID_GID)),
        // The low half is the uid.
        jump(
            JNE32_IMM,
            0,
            i32::from_ne_bytes(uid.to_ne_bytes()),
            To::Exit,
        ),
        plain(op(LOAD_IMM64, 1, PSEUDO_MAP_FD, 0, ring)),
        plain(op(0, 0, 0, 0, 0)),
        plain(op(MOV64_IMM, 2, 0, 0, RECORD_SIZE)),
        plain(op(MOV64_IMM, 3, 0, 0, 0)),
        plain(op(CALL, 0, 0, 0, RINGBUF_RESERVE)),
        jump(JEQ_IMM, 0, 0, To::Dropped),
        plain(op(MOV64_REG, 9, 0, 0, 0)),
        plain(op(LOAD_DW, 7, 6, layout.skaddr, 0)),
        plain(op(STORE_DW, 9, 7, 0, 0)),
        plain(op(STORE_B, 9, 8, 8, 0)),
        plain(op(LOAD_H, 7, 6, layout.family, 0)),
        plain(op(STORE_H, 9, 7, 10, 0)),
        plain(op(LOAD_H, 7, 6, layout.sport, 0)),
        plain(op(STORE_H, 9, 7, 12, 0)),
        plain(op(LOAD_W, 7, 6, layout.saddr, 0)),
        plain(op(STORE_W, 9, 7, 16, 0)),
        // Four words, which any 4-aligned layout the format can state allows.
        plain(op(LOAD_W, 7, 6, layout.saddr_v6, 0)),
        plain(op(STORE_W, 9, 7, 24, 0)),
        plain(op(LOAD_W, 7, 6, layout.saddr_v6 + 4, 0)),
        plain(op(STORE_W, 9, 7, 28, 0)),
        plain(op(LOAD_W, 7, 6, layout.saddr_v6 + 8, 0)),
        plain(op(STORE_W, 9, 7, 32, 0)),
        plain(op(LOAD_W, 7, 6, layout.saddr_v6 + 12, 0)),
        plain(op(STORE_W, 9, 7, 36, 0)),
        plain(op(MOV64_REG, 1, 9, 0, 0)),
        plain(op(MOV64_IMM, 2, 0, 0, 0)),
        plain(op(CALL, 0, 0, 0, RINGBUF_SUBMIT)),
    ];
    let exit = [
        plain(op(MOV64_IMM, 0, 0, 0, 0)),
        plain(op(EXIT, 0, 0, 0, 0)),
    ];
    let dropped = [
        // Slot 0's key, on the stack.
        plain(op(STORE_W_IMM, 10, 0, -4, 0)),
        plain(op(MOV64_REG, 2, 10, 0, 0)),
        plain(op(ADD64_IMM, 2, 0, 0, -4)),
        plain(op(LOAD_IMM64, 1, PSEUDO_MAP_FD, 0, drops)),
        plain(op(0, 0, 0, 0, 0)),
        plain(op(CALL, 0, 0, 0, MAP_LOOKUP_ELEM)),
        // A missing slot cannot be: it is an array's. On past the count, to the end.
        jump(JEQ_IMM, 0, 0, To::Ahead(2)),
        plain(op(MOV64_IMM, 1, 0, 0, 1)),
        plain(op(ATOMIC_DW, 0, 1, 0, ATOMIC_ADD)),
        plain(op(MOV64_IMM, 0, 0, 0, 0)),
        plain(op(EXIT, 0, 0, 0, 0)),
    ];
    let exit_at = main.len();
    let dropped_at = exit_at + exit.len();
    main.into_iter()
        .chain(exit)
        .chain(dropped)
        .enumerate()
        .map(|(index, (mut instruction, to))| {
            let target = match to {
                None => return instruction,
                Some(To::Ahead(count)) => return instruction_ahead(instruction, count),
                Some(To::Exit) => exit_at,
                Some(To::Dropped) => dropped_at,
            };
            let distance =
                i64::try_from(target).unwrap_or(0) - i64::try_from(index).unwrap_or(0) - 1;
            instruction.offset = i16::try_from(distance).unwrap_or(0);
            instruction
        })
        .collect()
}

fn instruction_ahead(mut instruction: Instruction, count: i16) -> Instruction {
    instruction.offset = count;
    instruction
}

#[cfg(test)]
mod tests;
