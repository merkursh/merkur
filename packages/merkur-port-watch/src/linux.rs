//! Loading the program and reading what it writes: Linux's `bpf(2)`, `perf_event_open(2)` and a
//! memory-mapped ring buffer.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use tokio::io::unix::AsyncFd;

use crate::program::{self, Layout, RECORD_BYTES};
use crate::{Change, Listener, Open, Transition, proc_net};

/// Wire fact: where tracefs is mounted.
const TRACEFS: &str = "/sys/kernel/tracing";
/// Resource bound: the ring's bytes, a power of two of pages. A record is 40 bytes with its
/// header, so a burst of 6 000 changes fits before the oldest are dropped.
const RING_BYTES: u32 = 256 * 1024;

// Wire facts from `include/uapi/linux/bpf.h` and `perf_event.h`.
const BPF_MAP_CREATE: libc::c_long = 0;
const BPF_MAP_LOOKUP_ELEM: libc::c_long = 1;
const BPF_PROG_LOAD: libc::c_long = 5;
const BPF_MAP_TYPE_ARRAY: u32 = 2;
const BPF_MAP_TYPE_RINGBUF: u32 = 27;
const BPF_PROG_TYPE_TRACEPOINT: u32 = 5;
const PERF_TYPE_TRACEPOINT: u32 = 2;
const PERF_ATTR_SIZE_VER0: u32 = 64;
const PERF_FLAG_FD_CLOEXEC: libc::c_long = 8;
const PERF_EVENT_IOC_ENABLE: libc::c_ulong = 0x2400;
const PERF_EVENT_IOC_SET_BPF: libc::c_ulong = 0x4004_2408;
const RINGBUF_BUSY: u32 = 1 << 31;
const RINGBUF_DISCARD: u32 = 1 << 30;
const RINGBUF_HEADER_BYTES: u64 = 8;

/// The prefix of `union bpf_attr` that `BPF_MAP_CREATE` reads.
#[repr(C)]
struct MapCreate {
    map_type: u32,
    key_size: u32,
    value_size: u32,
    max_entries: u32,
    map_flags: u32,
}

/// The prefix of `union bpf_attr` that `BPF_MAP_LOOKUP_ELEM` reads.
#[repr(C)]
struct MapLookup {
    map_fd: u32,
    /// Named, so the bytes the kernel reads here are zero and not padding.
    pad: u32,
    key: u64,
    value: u64,
    flags: u64,
}

/// The prefix of `union bpf_attr` that `BPF_PROG_LOAD` reads.
#[repr(C)]
struct ProgramLoad {
    prog_type: u32,
    insn_cnt: u32,
    insns: u64,
    license: u64,
    log_level: u32,
    log_size: u32,
    log_buf: u64,
    kern_version: u32,
    /// Named, so the bytes the kernel reads here are zero and not padding.
    prog_flags: u32,
}

/// `struct perf_event_attr` as its first version laid it out.
#[repr(C)]
#[derive(Default)]
struct PerfAttr {
    kind: u32,
    size: u32,
    config: u64,
    sample_period: u64,
    sample_type: u64,
    read_format: u64,
    flags: u64,
    wakeup_events: u32,
    bp_type: u32,
    config1: u64,
}

/// The descriptor a syscall returned, or its error.
fn owned(result: libc::c_long) -> io::Result<OwnedFd> {
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = RawFd::try_from(result).map_err(io::Error::other)?;
    // SAFETY: the kernel just returned this descriptor, open and owned by nobody else.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// A `bpf(2)` command that makes an object, whose descriptor it returns.
fn bpf<T>(command: libc::c_long, attr: &mut T) -> io::Result<OwnedFd> {
    owned(bpf_call(command, attr))
}

/// A `bpf(2)` command, its raw result: a descriptor only for the commands that make one.
fn bpf_call<T>(command: libc::c_long, attr: &mut T) -> libc::c_long {
    let size = std::mem::size_of::<T>();
    // SAFETY: `attr` is an initialized `#[repr(C)]` prefix of `union bpf_attr`, `size` bytes long,
    // which the kernel reads, and writes only within, for the call.
    unsafe { libc::syscall(libc::SYS_bpf, command, std::ptr::from_mut(attr), size) }
}

/// The TCP listeners of one user, watched.
pub struct Watch {
    ring: Ring,
    /// The records the full ring could not take, as the program counts them.
    drops: OwnedFd,
    dropped: u64,
    uid: u32,
    _event: OwnedFd,
    _program: OwnedFd,
}

/// What a watch saw.
#[derive(Debug, PartialEq, Eq)]
pub enum Seen {
    /// Sockets entering and leaving `LISTEN`, in the order they did.
    Changes(Vec<Transition>),
    /// The ring dropped some: the listening sockets now, read again, replace what was known.
    Stale(Vec<(u64, Listener)>),
}

impl Watch {
    /// Attaches the program for `uid`, then reads the listeners already open, so none is missed
    /// between the two: changes the ring holds from before the read are applied after it, in
    /// order, which leaves the true state. Must run inside a Tokio runtime.
    pub fn start(uid: u32) -> io::Result<(Self, Vec<(u64, Listener)>)> {
        let format = std::fs::read_to_string(format!("{TRACEFS}/{}", program::FORMAT))?;
        let layout = Layout::parse(&format)
            .ok_or_else(|| io::Error::other("inet_sock_set_state has an unknown format"))?;
        let id: u64 = std::fs::read_to_string(format!("{TRACEFS}/{}", program::ID))?
            .trim()
            .parse()
            .map_err(io::Error::other)?;
        let mut map = MapCreate {
            map_type: BPF_MAP_TYPE_RINGBUF,
            key_size: 0,
            value_size: 0,
            max_entries: RING_BYTES,
            map_flags: 0,
        };
        let ring = bpf(BPF_MAP_CREATE, &mut map)?;
        let mut counter = MapCreate {
            map_type: BPF_MAP_TYPE_ARRAY,
            key_size: 4,
            value_size: 8,
            max_entries: 1,
            map_flags: 0,
        };
        let drops = bpf(BPF_MAP_CREATE, &mut counter)?;
        let program = load(&program::program(
            layout,
            uid,
            ring.as_raw_fd(),
            drops.as_raw_fd(),
        ))?;
        let event = attach(id, &program)?;
        let ring = Ring::map(ring)?;
        let listeners = snapshot(uid)?;
        Ok((
            Self {
                ring,
                drops,
                dropped: 0,
                uid,
                _event: event,
                _program: program,
            },
            listeners,
        ))
    }

    /// What was written since the last call, waiting for something: the changes, or a fresh
    /// snapshot when the ring dropped some. Changes still in the ring after a snapshot are applied
    /// on top of it, which leaves the true state, as at the start.
    pub async fn changes(&mut self) -> io::Result<Seen> {
        loop {
            let mut guard = self.ring.fd.readable().await?;
            let changes = self.ring.drain();
            let dropped = self.dropped()?;
            if dropped != self.dropped {
                self.dropped = dropped;
                return Ok(Seen::Stale(snapshot(self.uid)?));
            }
            if changes.is_empty() {
                guard.clear_ready();
            } else {
                return Ok(Seen::Changes(changes));
            }
        }
    }

    /// The program's count of records the full ring could not take.
    fn dropped(&self) -> io::Result<u64> {
        let key = 0u32;
        let mut value = 0u64;
        let mut attr = MapLookup {
            map_fd: u32::try_from(self.drops.as_raw_fd()).map_err(io::Error::other)?,
            pad: 0,
            key: std::ptr::from_ref(&key) as u64,
            value: std::ptr::from_mut(&mut value) as u64,
            flags: 0,
        };
        // A lookup makes nothing: its result is zero or an error, never a descriptor.
        if bpf_call(BPF_MAP_LOOKUP_ELEM, &mut attr) < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(value)
    }
}

fn load(code: &[program::Instruction]) -> io::Result<OwnedFd> {
    let license = c"GPL";
    let mut log = vec![0u8; 64 * 1024];
    let attempt = |log: &mut [u8], level: u32| {
        let mut attr = ProgramLoad {
            prog_type: BPF_PROG_TYPE_TRACEPOINT,
            insn_cnt: u32::try_from(code.len()).unwrap_or(u32::MAX),
            insns: code.as_ptr() as u64,
            license: license.as_ptr() as u64,
            log_level: level,
            // The kernel takes a log only with a level.
            log_size: if level == 0 {
                0
            } else {
                u32::try_from(log.len()).unwrap_or(0)
            },
            log_buf: if level == 0 {
                0
            } else {
                log.as_mut_ptr() as u64
            },
            kern_version: 0,
            prog_flags: 0,
        };
        bpf(BPF_PROG_LOAD, &mut attr)
    };
    match attempt(&mut log, 0) {
        Ok(program) => Ok(program),
        Err(refused) => {
            // Load it again with the verifier's log, which says why.
            let _again = attempt(&mut log, 1);
            let end = log.iter().position(|&byte| byte == 0).unwrap_or(log.len());
            let said = String::from_utf8_lossy(log.get(..end).unwrap_or_default());
            Err(io::Error::new(
                refused.kind(),
                format!("the program was refused: {refused}: {said}"),
            ))
        }
    }
}

/// The listening sockets of `uid` now, each by its kernel address.
fn snapshot(uid: u32) -> io::Result<Vec<(u64, Listener)>> {
    proc_net::addresses_shown(&std::fs::read_to_string("/proc/sys/kernel/kptr_restrict")?)
        .map_err(io::Error::other)?;
    let mut sockets = Vec::new();
    for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let text = std::fs::read_to_string(table)?;
        sockets.extend(proc_net::listeners(&text, uid).map_err(io::Error::other)?);
    }
    Ok(sockets)
}

/// Runs `program` on every hit of tracepoint `id`, on every CPU, from now on.
fn attach(id: u64, program: &OwnedFd) -> io::Result<OwnedFd> {
    let attr = PerfAttr {
        kind: PERF_TYPE_TRACEPOINT,
        size: PERF_ATTR_SIZE_VER0,
        config: id,
        sample_period: 1,
        wakeup_events: 1,
        ..PerfAttr::default()
    };
    // SAFETY: `attr` is an initialized `perf_event_attr` of the size it states; the kernel only
    // reads it. pid -1 with cpu 0 is one event for a tracepoint, which a program attached to it
    // serves on every CPU.
    let event = owned(unsafe {
        libc::syscall(
            libc::SYS_perf_event_open,
            std::ptr::from_ref(&attr),
            -1 as libc::c_long,
            0 as libc::c_long,
            -1 as libc::c_long,
            PERF_FLAG_FD_CLOEXEC,
        )
    })?;
    for (request, argument) in [
        (
            PERF_EVENT_IOC_SET_BPF,
            libc::c_long::from(program.as_raw_fd()),
        ),
        (PERF_EVENT_IOC_ENABLE, 0),
    ] {
        // SAFETY: both requests take an integer argument, not a pointer, on a perf event
        // descriptor this function owns.
        if unsafe { libc::ioctl(event.as_raw_fd(), request, argument) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(event)
}

/// The ring buffer the program writes, mapped: a consumer page this side writes, and the producer
/// page and the data, mapped twice over so a record that wraps reads as one.
struct Ring {
    fd: AsyncFd<OwnedFd>,
    consumer: *mut libc::c_void,
    producer: *mut libc::c_void,
    page: usize,
}

// SAFETY: the mappings belong to this value alone; only its `drain` touches them, through atomics,
// and its one owner, a `Watch`, calls that from `&mut self`.
unsafe impl Send for Ring {}

impl Ring {
    fn map(fd: OwnedFd) -> io::Result<Self> {
        // SAFETY: sysconf has no preconditions.
        let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
            .map_err(io::Error::other)?;
        let data = usize::try_from(RING_BYTES).map_err(io::Error::other)?;
        // SAFETY: a fresh shared mapping of the ring's consumer page, which the kernel lets the
        // map's owner read and write; the result is checked below.
        let consumer = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                page,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        if consumer == libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a fresh read-only mapping of the producer page and the data twice over, the
        // layout the kernel defines for a ring buffer map at offset one page.
        let producer = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                page + 2 * data,
                libc::PROT_READ,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                libc::off_t::try_from(page).map_err(io::Error::other)?,
            )
        };
        if producer == libc::MAP_FAILED {
            let error = io::Error::last_os_error();
            // SAFETY: the consumer mapping made above, unmapped once.
            unsafe { libc::munmap(consumer, page) };
            return Err(error);
        }
        // SAFETY: an `OwnedFd` owns its descriptor, which stays open, and the same, until it is
        // dropped with the `AsyncFd`.
        let fd = unsafe { AsyncFd::register_with_interest(fd, tokio::io::Interest::READABLE) }
            .map_err(|unregistered| io::Error::other(unregistered.to_string()))?;
        Ok(Self {
            fd,
            consumer,
            producer,
            page,
        })
    }

    /// Takes every record the producer has committed.
    fn drain(&self) -> Vec<Transition> {
        let mask = u64::from(RING_BYTES) - 1;
        // SAFETY: the consumer page is mapped for this value's life and starts with the 64-bit
        // position this side writes, read and written here as an atomic only.
        let consumer = unsafe { &*self.consumer.cast::<AtomicU64>() };
        // SAFETY: the producer page is mapped for this value's life and starts with the kernel's
        // 64-bit position, which it updates atomically and which is only read here.
        let producer = unsafe { &*self.producer.cast::<AtomicU64>() };
        let data = self.producer.cast::<u8>().wrapping_add(self.page);
        let mut position = consumer.load(Ordering::Acquire);
        let end = producer.load(Ordering::Acquire);
        let mut changes = Vec::new();
        while position < end {
            let offset = usize::try_from(position & mask).unwrap_or(0);
            // SAFETY: `offset` is inside the data, which is mapped twice over, and a record's
            // header is an aligned 32-bit length the kernel commits with a release store.
            let length =
                unsafe { &*data.wrapping_add(offset).cast::<AtomicU32>() }.load(Ordering::Acquire);
            if length & RINGBUF_BUSY != 0 {
                break;
            }
            let size = length & !(RINGBUF_BUSY | RINGBUF_DISCARD);
            if length & RINGBUF_DISCARD == 0 && usize::try_from(size) == Ok(RECORD_BYTES) {
                let mut record = [0u8; RECORD_BYTES];
                // SAFETY: the record's bytes follow its header inside the double mapping, so all
                // `RECORD_BYTES` are readable without wrapping; the kernel no longer writes them.
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        data.wrapping_add(offset + 8),
                        record.as_mut_ptr(),
                        RECORD_BYTES,
                    );
                }
                changes.extend(Transition::from_record(&record));
            }
            position += (u64::from(size) + RINGBUF_HEADER_BYTES).next_multiple_of(8);
            consumer.store(position, Ordering::Release);
        }
        changes
    }
}

impl Drop for Ring {
    fn drop(&mut self) {
        let data = usize::try_from(RING_BYTES).unwrap_or(0);
        // SAFETY: the consumer mapping `map` made, unmapped once, after which nothing reads it.
        unsafe { libc::munmap(self.consumer, self.page) };
        // SAFETY: the producer mapping `map` made, unmapped once, after which nothing reads it.
        unsafe { libc::munmap(self.producer, self.page + 2 * data) };
    }
}

/// Resource bound: the changes a reader may fall behind by before it is dropped; its next
/// connection starts from a fresh snapshot.
const READER_LAG: usize = 1024;
/// Resource bound: the readers served at once.
const READERS_MAX: usize = 16;

/// Serves `uid`'s listeners to the readers of `socket`, a listening Unix socket made for `uid`
/// alone (systemd's, in a box): each reader is sent a `+` line for every listener open when it
/// connects, then a line for every listener that opens or closes (`Change::line`). A reader past
/// the bound is closed at once. Must run inside a Tokio runtime with `CAP_BPF`, `CAP_PERFMON`,
/// `CAP_SYSLOG`, and a way to read tracefs.
pub async fn serve(uid: u32, socket: std::os::unix::net::UnixListener) -> io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let (mut watch, sockets) = Watch::start(uid)?;
    let mut open = Open::of(sockets);
    socket.set_nonblocking(true)?;
    let socket = tokio::net::UnixListener::from_std(socket)?;
    let readers = std::sync::Arc::new(tokio::sync::Semaphore::new(READERS_MAX));
    let (changed, _) = tokio::sync::broadcast::channel::<Change>(READER_LAG);
    loop {
        tokio::select! {
            accepted = socket.accept() => {
                let (mut reader, _peer) = accepted?;
                let Ok(place) = std::sync::Arc::clone(&readers).try_acquire_owned() else {
                    continue;
                };
                // The snapshot and the subscription are taken together: nothing falls between.
                let snapshot: String = open.listeners().map(|listener| Change::Listening(listener).line()).collect();
                let mut changes = changed.subscribe();
                tokio::spawn(async move {
                    let _place = place;
                    if reader.write_all(snapshot.as_bytes()).await.is_err() {
                        return;
                    }
                    // A reader that falls behind or goes is dropped.
                    while let Ok(change) = changes.recv().await {
                        if reader.write_all(change.line().as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
            seen = watch.changes() => {
                let changes = match seen? {
                    Seen::Changes(transitions) => transitions.into_iter().filter_map(|transition| open.apply(transition)).collect(),
                    Seen::Stale(sockets) => open.replace(sockets),
                };
                for change in changes {
                    // With no reader, nobody is told.
                    let _told = changed.send(change);
                }
            }
        }
    }
}

/// `merkur-dataplane port-watch --uid <uid>`: [`serve`] on the one listening socket systemd passes,
/// which it made for `uid` alone; the exit status. A box runs it under a user of its own with
/// `CAP_BPF`, `CAP_PERFMON`, `CAP_SYSLOG` and `CAP_DAC_READ_SEARCH` alone.
pub fn run_from_systemd(args: &[String]) -> i32 {
    use std::os::fd::FromRawFd;
    /// Wire fact: the first descriptor systemd passes (`SD_LISTEN_FDS_START`).
    const LISTEN_FDS_START: i32 = 3;
    let [flag, uid] = args else {
        return 2;
    };
    let Ok(uid) = uid.parse::<u32>() else {
        return 2;
    };
    if flag != "--uid" {
        return 2;
    }
    // The socket is this process's only when systemd says it passed one, to this process.
    let passed = std::env::var("LISTEN_PID").ok() == Some(std::process::id().to_string())
        && std::env::var("LISTEN_FDS").ok().as_deref() == Some("1");
    if !passed {
        eprintln!("merkur-dataplane port-watch: run it from its systemd socket");
        return 2;
    }
    // As `sd_listen_fds` does, the passed descriptors are no child's.
    // SAFETY: single-threaded, before any runtime, so nothing reads the environment meanwhile.
    unsafe { std::env::remove_var("LISTEN_PID") };
    // SAFETY: as above.
    unsafe { std::env::remove_var("LISTEN_FDS") };
    // SAFETY: systemd passed this process exactly one open descriptor, at 3, which nothing else
    // in it has taken.
    let socket = unsafe { std::os::unix::net::UnixListener::from_raw_fd(LISTEN_FDS_START) };
    // A unit that passed anything but a listening Unix socket fails here, not at the first accept.
    if socket.local_addr().is_err() || !accepts(&socket) {
        eprintln!("merkur-dataplane port-watch: systemd passed no listening Unix socket");
        return 2;
    }
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_unbuilt) => return 1,
    };
    match runtime.block_on(serve(uid, socket)) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("merkur-dataplane port-watch: {error}");
            1
        }
    }
}

/// Whether `socket` is listening (`SO_ACCEPTCONN`).
fn accepts(socket: &std::os::unix::net::UnixListener) -> bool {
    let mut value: libc::c_int = 0;
    let mut length = libc::socklen_t::try_from(std::mem::size_of::<libc::c_int>()).unwrap_or(0);
    // SAFETY: `value` and `length` are this frame's, sized for the option, which the kernel
    // writes within for the call on a descriptor `socket` owns.
    let read = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_ACCEPTCONN,
            std::ptr::from_mut(&mut value).cast(),
            &raw mut length,
        )
    };
    read == 0 && value != 0
}
