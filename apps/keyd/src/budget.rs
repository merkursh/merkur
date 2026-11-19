//! Each account's password-attempt budget, which keyd keeps itself.
//!
//! Every OPRF evaluation under an account's key is a password guess to whoever
//! holds the reply, so keyd spends one attempt before it answers one, whatever
//! the caller says. A verified sign-in hands its attempt back. Nothing the
//! application server can write (Redis, the database) feeds this: the budget
//! must hold against a server that has been taken over.
//!
//! Any name costs an entry, registered or not, and every name is counted the
//! same way: whether an account exists never changes what the budget answers.
//! Counts live in two tiers. The exact tier holds each recent name's attempts
//! and is all a normal load ever uses. When a spray of made-up names fills it,
//! the least recently spent name is folded into an overflow sketch instead of a
//! new name being refused: a count-min sketch of unrefunded attempts in four-hour
//! slices, which can only overcount. So the table never locks a name out for
//! lack of room, and no eviction ever hands a caller back an account's spent
//! attempts. A name's day count is its exact attempts plus its sketch estimate.
//!
//! Attempts are appended to a log and fsynced before the reply leaves, and the
//! log is replayed at start, so neither a restart nor a crash resets a count.
//! Compaction saves the sketch's changed slices beside the log before it
//! rewrites the log, so a crash between the two, or a log rewrite deferred for
//! a full disk, counts a folded attempt twice, never zero times.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use ring::digest;
use ring::rand::{SecureRandom, SystemRandom};

/// Attempts one account may take in any minute. Owner policy; matches the
/// application server's per-name sign-in limit.
pub const MINUTE_LIMIT: usize = 10;
pub const MINUTE_MS: u64 = 60_000;
/// Attempts one account may take and not hand back in any 24 hours. Owner policy.
pub const DAY_LIMIT: usize = 20;
pub const DAY_MS: u64 = 86_400_000;
/// Resource bound: names the exact tier holds at once. A full tier folds its
/// least recently spent name into the sketch.
pub const MAX_TRACKED_ACCOUNTS: usize = 1 << 20;
/// A name spent on within this long is never folded. It covers the minute
/// window, which only the exact tier counts, and a started login's lifetime
/// (`ops::LOGIN_LIFETIME_MS`) with a minute to spare, so a verified finish
/// still finds the attempt it hands back. A full tier whose oldest name is this
/// fresh is being filled at over 5,800 new names a second, beyond keyd's fsync
/// per spend, and refuses every new name alike.
const FOLD_AFTER_MS: u64 = 3 * MINUTE_MS;
const _: () = assert!(FOLD_AFTER_MS >= crate::ops::LOGIN_LIFETIME_MS + MINUTE_MS);
/// Resource bound: the sketch's rows and counters per row, about 112 MiB in
/// all, allocated at the first fold. A fresh name reads as spent only when
/// every row's counter for it holds 20 folded attempts. A folded attempt
/// counts about 26 hours, so `n` folded spends a second load each counter with
/// about `n × 93,600 / SKETCH_WIDTH` attempts. Updated plainly, the first fresh
/// names would read as spent from about 750 a second sustained for a day, and
/// most of them past 1,100. The update is conservative (only a name's lowest
/// counters rise), which slows that growth for a spray of one-attempt names.
/// keyd's own ceiling is one fsync per spend.
const SKETCH_ROWS: usize = 4;
const SKETCH_WIDTH: usize = 1 << 22;
/// Folded attempts are kept by four-hour slice, and a slice counts until its
/// newest possible attempt is a day old: an attempt counts 24 to 28 hours,
/// never less. Seven slices cover that window.
const SLICE_MS: u64 = 4 * 60 * 60 * 1_000;
const SLICES: usize = 7;

const KEY_BYTES: usize = 16;
const RECORD_BYTES: usize = 1 + KEY_BYTES + 8;
const SPEND: u8 = 1;
const REFUND: u8 = 2;
/// Resource bound on the log between compactions: appended records beyond
/// four times what is live, with a floor so a quiet log is not rewritten often.
const COMPACTION_FLOOR: usize = 65_536;
const SALT_BYTES: usize = 32;
const NO_SLICE: u64 = u64::MAX;

type AccountKey = [u8; KEY_BYTES];

#[derive(Clone, Copy)]
struct Attempt {
    at_ms: u64,
    refunded: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    Admitted,
    Exhausted { retry_after_ms: u64 },
}

/// The sizes the budget runs with; tests shrink them to reach their edges.
#[derive(Clone, Copy)]
struct Bounds {
    accounts: usize,
    sketch_width: usize,
}

const PRODUCTION: Bounds = Bounds {
    accounts: MAX_TRACKED_ACCOUNTS,
    sketch_width: SKETCH_WIDTH,
};

/// A name's recent attempts, and when it was last spent on.
struct Entry {
    attempts: VecDeque<Attempt>,
    touched_ms: u64,
}

/// Unrefunded attempts folded out of the exact tier, by slice and row.
struct Sketch {
    salt: [u8; SALT_BYTES],
    width: usize,
    /// The slice each slot holds, or `NO_SLICE`.
    slices: [u64; SLICES],
    /// `SLICES × SKETCH_ROWS × width` saturating counters, slot by slot.
    counters: Vec<u8>,
    /// Slots changed since they were last saved, and whether the salt was.
    dirty: [bool; SLICES],
    salt_saved: bool,
}

impl Sketch {
    fn new(width: usize) -> io::Result<Self> {
        let mut salt = [0u8; SALT_BYTES];
        SystemRandom::new().fill(&mut salt).map_err(|error| {
            io::Error::other(format!("no randomness for the attempt sketch: {error}"))
        })?;
        Ok(Self {
            salt,
            width,
            slices: [NO_SLICE; SLICES],
            counters: vec![0; SLICES * SKETCH_ROWS * width],
            dirty: [false; SLICES],
            salt_saved: false,
        })
    }

    fn slot_bytes(&self) -> usize {
        SKETCH_ROWS * self.width
    }

    fn columns(&self, key: &AccountKey) -> [usize; SKETCH_ROWS] {
        let mut context = digest::Context::new(&digest::SHA256);
        context.update(&self.salt);
        context.update(key);
        let hashed = context.finish();
        // Four independent 32-bit columns from one digest; the width is far
        // under 2^32, so a column's modulo bias is negligible.
        let mut words = hashed
            .as_ref()
            .as_chunks::<4>()
            .0
            .iter()
            .map(|word| u32::from_le_bytes(*word) as usize);
        std::array::from_fn(|_| words.next().unwrap_or(0) % self.width)
    }

    fn index(&self, slot: usize, row: usize, column: usize) -> usize {
        slot * self.slot_bytes() + row * self.width + column
    }

    /// Counts one unrefunded attempt made at `at_ms`, unless its slice is
    /// older than any the sketch still holds (then it no longer counts). The
    /// update is conservative: each of the name's counters rises to one past
    /// the lowest of them, and no further. Every counter of a name therefore
    /// still holds at least the name's own attempts in that slice.
    fn add(&mut self, key: &AccountKey, at_ms: u64) {
        let slice = at_ms / SLICE_MS;
        let slot = (slice % SLICES as u64) as usize;
        let held = self.slices[slot];
        if held != slice {
            if held != NO_SLICE && held > slice {
                return;
            }
            let start = slot * self.slot_bytes();
            let end = start + self.slot_bytes();
            if let Some(counters) = self.counters.get_mut(start..end) {
                counters.fill(0);
            }
            self.slices[slot] = slice;
        }
        let columns = self.columns(key);
        let mut rows = 0..SKETCH_ROWS;
        let cells: [usize; SKETCH_ROWS] =
            columns.map(|column| self.index(slot, rows.next().unwrap_or_default(), column));
        let lowest = cells
            .iter()
            .filter_map(|cell| self.counters.get(*cell).copied())
            .min()
            .unwrap_or(0);
        let raised = lowest.saturating_add(1);
        for cell in cells {
            if let Some(counter) = self.counters.get_mut(cell) {
                *counter = (*counter).max(raised);
            }
        }
        self.dirty[slot] = true;
    }

    /// The live slices, each with when it stops counting and the folded
    /// attempts each row holds for `key` in it.
    fn contributions(&self, key: &AccountKey, now_ms: u64) -> Vec<(u64, [u32; SKETCH_ROWS])> {
        let columns = self.columns(key);
        (0..SLICES)
            .filter(|slot| self.slices[*slot] != NO_SLICE)
            .filter_map(|slot| {
                let expires_ms = (self.slices[slot] + 1) * SLICE_MS + DAY_MS;
                (expires_ms > now_ms).then(|| {
                    let counts = std::array::from_fn(|row| {
                        let cell = self.index(slot, row, columns[row]);
                        u32::from(self.counters.get(cell).copied().unwrap_or(u8::MAX))
                    });
                    (expires_ms, counts)
                })
            })
            .collect()
    }

    /// Saves the salt once and each slot changed since it was last saved,
    /// each through its own durable replace. A sketch's first save writes
    /// every slot, so no slot file another salt wrote outlives its salt.
    /// `false` when staging one failed (a full disk): what was saved is
    /// complete, and the rest waits.
    fn save(&mut self, log: &Path) -> bool {
        if !self.salt_saved {
            self.dirty = [true; SLICES];
            if !replace_durably(&salt_path(log), &[&self.salt]) {
                return false;
            }
            self.salt_saved = true;
        }
        for slot in 0..SLICES {
            if !self.dirty[slot] {
                continue;
            }
            let start = slot * self.slot_bytes();
            let counters = self
                .counters
                .get(start..start + self.slot_bytes())
                .unwrap_or_default();
            let header = self.slices[slot].to_le_bytes();
            if !replace_durably(&slot_path(log, slot), &[&header, counters]) {
                return false;
            }
            self.dirty[slot] = false;
        }
        true
    }

    /// The sketch saved beside `log`, if one was, read into place.
    fn load(log: &Path, width: usize) -> io::Result<Option<Self>> {
        let salt = match fs::read(salt_path(log)) {
            Ok(salt) => salt,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let invalid = || io::Error::new(io::ErrorKind::InvalidData, "attempt sketch is damaged");
        let salt: [u8; SALT_BYTES] = salt.as_slice().try_into().map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("attempt sketch salt: {error}"),
            )
        })?;
        let mut sketch = Self {
            salt,
            width,
            slices: [NO_SLICE; SLICES],
            counters: vec![0; SLICES * SKETCH_ROWS * width],
            dirty: [false; SLICES],
            salt_saved: true,
        };
        let slot_bytes = sketch.slot_bytes();
        for slot in 0..SLICES {
            let mut file = match File::open(slot_path(log, slot)) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            if file.metadata()?.len() != (8 + slot_bytes) as u64 {
                return Err(invalid());
            }
            let mut slice = [0u8; 8];
            file.read_exact(&mut slice)?;
            sketch.slices[slot] = u64::from_le_bytes(slice);
            let start = slot * slot_bytes;
            let counters = sketch
                .counters
                .get_mut(start..start + slot_bytes)
                .ok_or_else(invalid)?;
            file.read_exact(counters)?;
        }
        Ok(Some(sketch))
    }
}

/// Both tiers, and the one way an attempt enters them: replay and a live
/// spend run the same code, so a replayed log folds what was folded.
struct Tally {
    bounds: Bounds,
    entries: HashMap<AccountKey, Entry>,
    /// The exact tier ordered by last spend, oldest first.
    recency: BTreeSet<(u64, AccountKey)>,
    /// Attempts the exact tier holds, kept as they change.
    held: usize,
    sketch: Option<Sketch>,
}

impl Tally {
    fn new(bounds: Bounds, sketch: Option<Sketch>) -> Self {
        Self {
            bounds,
            entries: HashMap::new(),
            recency: BTreeSet::new(),
            held: 0,
            sketch,
        }
    }

    /// Makes room for one more name, folding the least recently spent one.
    /// `false` when the oldest is too fresh to fold, unless `force`: a replayed
    /// spend was admitted, so its replay always makes room.
    fn make_room(&mut self, now_ms: u64, force: bool) -> io::Result<bool> {
        while self.entries.len() >= self.bounds.accounts {
            let Some(&(touched_ms, key)) = self.recency.first() else {
                return Ok(true);
            };
            if !force && now_ms.saturating_sub(touched_ms) < FOLD_AFTER_MS {
                return Ok(false);
            }
            self.recency.remove(&(touched_ms, key));
            let Some(entry) = self.entries.remove(&key) else {
                continue;
            };
            self.held -= entry.attempts.len();
            let live: Vec<u64> = entry
                .attempts
                .iter()
                .filter(|attempt| {
                    !attempt.refunded && now_ms.saturating_sub(attempt.at_ms) < DAY_MS
                })
                .map(|attempt| attempt.at_ms)
                .collect();
            if live.is_empty() {
                continue;
            }
            let sketch = match &mut self.sketch {
                Some(sketch) => sketch,
                None => self.sketch.insert(Sketch::new(self.bounds.sketch_width)?),
            };
            for at_ms in live {
                sketch.add(&key, at_ms);
            }
        }
        Ok(true)
    }

    /// Records a spend that was admitted; `make_room` has already run for a
    /// new name.
    fn spend(&mut self, key: AccountKey, at_ms: u64) {
        let entry = self.entries.entry(key).or_insert_with(|| Entry {
            attempts: VecDeque::new(),
            touched_ms: at_ms,
        });
        self.recency.remove(&(entry.touched_ms, key));
        let pruned = prune(&mut entry.attempts, at_ms);
        entry.attempts.push_back(Attempt {
            at_ms,
            refunded: false,
        });
        entry.touched_ms = entry.touched_ms.max(at_ms);
        self.recency.insert((entry.touched_ms, key));
        self.held = self.held + 1 - pruned;
    }

    fn replay_spend(&mut self, key: AccountKey, at_ms: u64) -> io::Result<()> {
        if !self.entries.contains_key(&key) {
            self.make_room(at_ms, true)?;
        }
        self.spend(key, at_ms);
        Ok(())
    }

    fn refund(&mut self, key: &AccountKey, at_ms: u64) {
        if let Some(entry) = self.entries.get_mut(key) {
            self.held -= prune(&mut entry.attempts, at_ms);
            if let Some(attempt) = entry
                .attempts
                .iter_mut()
                .rev()
                .find(|attempt| !attempt.refunded)
            {
                attempt.refunded = true;
            }
        }
    }

    fn holds_unrefunded(&self, key: &AccountKey) -> bool {
        self.entries
            .get(key)
            .is_some_and(|entry| entry.attempts.iter().any(|attempt| !attempt.refunded))
    }

    /// Drops what no window still counts, and the names left with nothing.
    fn prune_all(&mut self, now_ms: u64) {
        let recency = &mut self.recency;
        let mut pruned = 0;
        self.entries.retain(|key, entry| {
            pruned += prune(&mut entry.attempts, now_ms);
            let keep = !entry.attempts.is_empty();
            if !keep {
                recency.remove(&(entry.touched_ms, *key));
            }
            keep
        });
        self.held -= pruned;
    }

    /// When the next attempt is allowed, if not now.
    fn exhausted(&mut self, key: &AccountKey, now_ms: u64) -> Option<u64> {
        let attempts: Vec<Attempt> = match self.entries.get_mut(key) {
            Some(entry) => {
                self.held -= prune(&mut entry.attempts, now_ms);
                entry.attempts.iter().copied().collect()
            }
            None => Vec::new(),
        };
        let folded = self
            .sketch
            .as_ref()
            .map(|sketch| sketch.contributions(key, now_ms))
            .unwrap_or_default();
        let minute = minute_wait(&attempts, now_ms);
        let day = day_wait(&attempts, &folded, now_ms);
        match (minute, day) {
            (None, None) => None,
            (minute, day) => Some(minute.unwrap_or(0).max(day.unwrap_or(0)).max(1)),
        }
    }
}

pub struct Budget {
    tally: Tally,
    path: PathBuf,
    log: File,
    appended: usize,
    /// When a full tier last said so, so a spray logs once a minute.
    warned_full_ms: Option<u64>,
}

impl Budget {
    /// Replays the log at `path` onto the sketch saved beside it, then rewrites
    /// both holding only what is live. A torn final record (a crash
    /// mid-append) is dropped; any other damage refuses to start, since a
    /// budget read wrong is a budget reset.
    pub fn open(path: &Path, now_ms: u64) -> io::Result<Self> {
        Self::open_bounded(path, now_ms, PRODUCTION)
    }

    fn open_bounded(path: &Path, now_ms: u64, bounds: Bounds) -> io::Result<Self> {
        let mut tally = Tally::new(bounds, Sketch::load(path, bounds.sketch_width)?);
        match File::open(path) {
            Ok(mut file) => {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                for record in bytes.as_chunks::<RECORD_BYTES>().0 {
                    let (kind, key, at_ms) = parse_record(record)?;
                    match kind {
                        SPEND => tally.replay_spend(key, at_ms)?,
                        REFUND => tally.refund(&key, at_ms),
                        _ => unreachable!("parse_record admits only the two kinds"),
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        tally.prune_all(now_ms);
        let log = match compact(path, &mut tally)? {
            Some(log) => log,
            None => OpenOptions::new().create(true).append(true).open(path)?,
        };
        Ok(Self {
            tally,
            path: path.to_path_buf(),
            log,
            appended: 0,
            warned_full_ms: None,
        })
    }

    /// Spends one attempt for `user_id`, durably, or says when one frees up.
    pub fn spend(&mut self, user_id: &str, now_ms: u64) -> io::Result<Admission> {
        let key = account_key(user_id);
        if let Some(retry_after_ms) = self.tally.exhausted(&key, now_ms) {
            return Ok(Admission::Exhausted { retry_after_ms });
        }
        if !self.tally.entries.contains_key(&key) && !self.tally.make_room(now_ms, false)? {
            if self
                .warned_full_ms
                .is_none_or(|warned| now_ms.saturating_sub(warned) >= MINUTE_MS)
            {
                tracing::warn!("keyd: attempt table full of names spent within three minutes");
                self.warned_full_ms = Some(now_ms);
            }
            return Ok(Admission::Exhausted {
                retry_after_ms: FOLD_AFTER_MS,
            });
        }
        self.append(SPEND, &key, now_ms)?;
        self.tally.spend(key, now_ms);
        self.compact_if_due(now_ms)?;
        Ok(Admission::Admitted)
    }

    /// Hands back the account's newest attempt not yet handed back.
    pub fn refund(&mut self, user_id: &str, now_ms: u64) -> io::Result<()> {
        let key = account_key(user_id);
        if !self.tally.holds_unrefunded(&key) {
            return Ok(());
        }
        self.append(REFUND, &key, now_ms)?;
        self.tally.refund(&key, now_ms);
        self.compact_if_due(now_ms)
    }

    /// Appends one record durably. A record that fails partway (a full disk)
    /// is cut back off, so the next one starts on a record boundary; if even
    /// that fails, keyd stops, since every later record would be read askew.
    fn append(&mut self, kind: u8, key: &AccountKey, at_ms: u64) -> io::Result<()> {
        let mut record = [0u8; RECORD_BYTES];
        record[0] = kind;
        record[1..1 + KEY_BYTES].copy_from_slice(key);
        record[1 + KEY_BYTES..].copy_from_slice(&at_ms.to_le_bytes());
        let before = self.log.metadata()?.len();
        if let Err(error) = self
            .log
            .write_all(&record)
            .and_then(|()| self.log.sync_data())
        {
            if let Err(cut) = self.log.set_len(before).and_then(|()| self.log.sync_data()) {
                tracing::error!(%cut, "keyd: a torn attempt record could not be cut; stopping");
                std::process::abort();
            }
            return Err(error);
        }
        self.appended += 1;
        Ok(())
    }

    /// Compacts once the log outgrows what is live. A compaction that could
    /// not stage its files keeps the old ones, which still hold everything,
    /// and is tried again after another floor's worth of appends.
    fn compact_if_due(&mut self, now_ms: u64) -> io::Result<()> {
        if self.appended > COMPACTION_FLOOR.max(self.tally.held.saturating_mul(4)) {
            self.tally.prune_all(now_ms);
            if let Some(log) = compact(&self.path, &mut self.tally)? {
                self.log = log;
            }
            self.appended = 0;
        }
        Ok(())
    }
}

/// A domain-separated digest of the user id, so the log does not spell out account ids.
fn account_key(user_id: &str) -> AccountKey {
    let mut context = digest::Context::new(&digest::SHA256);
    context.update(b"merkur-keyd-budget\0");
    context.update(user_id.as_bytes());
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&context.finish().as_ref()[..KEY_BYTES]);
    key
}

/// Drops what no window still counts: a handed-back attempt after a minute,
/// any attempt after a day. A clock that stepped back keeps everything.
/// Returns how many it dropped.
fn prune(attempts: &mut VecDeque<Attempt>, now_ms: u64) -> usize {
    let before = attempts.len();
    attempts.retain(|attempt| {
        let age = now_ms.saturating_sub(attempt.at_ms);
        age < if attempt.refunded { MINUTE_MS } else { DAY_MS }
    });
    before - attempts.len()
}

/// How long until the minute window has room, if it has none now. Only the
/// exact tier counts here: nothing folded is under three minutes old.
fn minute_wait(attempts: &[Attempt], now_ms: u64) -> Option<u64> {
    let in_minute = attempts
        .iter()
        .filter(|attempt| now_ms.saturating_sub(attempt.at_ms) < MINUTE_MS);
    (in_minute.clone().count() >= MINUTE_LIMIT)
        .then(|| in_minute.map(|attempt| attempt.at_ms).min())
        .flatten()
        .map(|oldest| (oldest + MINUTE_MS).saturating_sub(now_ms))
}

/// How long until the day count, exact attempts plus the sketch's estimate,
/// falls below the limit, if it is at the limit now. Each exact attempt and
/// each folded slice stops counting at its own expiry; the first expiry at
/// which the count is under the limit is the answer.
fn day_wait(
    attempts: &[Attempt],
    folded: &[(u64, [u32; SKETCH_ROWS])],
    now_ms: u64,
) -> Option<u64> {
    let count_at = |at_ms: u64| {
        let exact = attempts
            .iter()
            .filter(|attempt| !attempt.refunded && attempt.at_ms + DAY_MS > at_ms)
            .count();
        let estimate = (0..SKETCH_ROWS)
            .map(|row| {
                folded
                    .iter()
                    .filter(|(expires_ms, _)| *expires_ms > at_ms)
                    .map(|(_, counts)| counts[row] as usize)
                    .sum::<usize>()
            })
            .min()
            .unwrap_or(0);
        exact + estimate
    };
    if count_at(now_ms) < DAY_LIMIT {
        return None;
    }
    let mut expiries: Vec<u64> = attempts
        .iter()
        .filter(|attempt| !attempt.refunded)
        .map(|attempt| attempt.at_ms + DAY_MS)
        .chain(folded.iter().map(|(expires_ms, _)| *expires_ms))
        .filter(|expires_ms| *expires_ms > now_ms)
        .collect();
    expiries.sort_unstable();
    expiries
        .into_iter()
        .find(|at_ms| count_at(*at_ms) < DAY_LIMIT)
        .map(|at_ms| at_ms - now_ms)
}

fn parse_record(record: &[u8; RECORD_BYTES]) -> io::Result<(u8, AccountKey, u64)> {
    let kind = record[0];
    if kind != SPEND && kind != REFUND {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "attempt log holds an unknown record",
        ));
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&record[1..1 + KEY_BYTES]);
    let mut at = [0u8; 8];
    at.copy_from_slice(&record[1 + KEY_BYTES..]);
    Ok((kind, key, u64::from_le_bytes(at)))
}

fn salt_path(log: &Path) -> PathBuf {
    log.with_extension("sketch-salt")
}

fn slot_path(log: &Path, slot: usize) -> PathBuf {
    log.with_extension(format!("sketch-{slot}"))
}

/// Writes `parts` beside `path`, fsyncs, renames over it and fsyncs the
/// directory. `false` when staging failed (a full disk), with `path`
/// untouched. A failure from the rename on stops keyd, since a half-installed
/// file is not a state it can reason about.
fn replace_durably(path: &Path, parts: &[&[u8]]) -> bool {
    let mut staged = path.as_os_str().to_owned();
    staged.push(".new");
    let staged = PathBuf::from(staged);
    let written = File::create(&staged).and_then(|mut file| {
        for part in parts {
            file.write_all(part)?;
        }
        file.sync_all()
    });
    if let Err(error) = written {
        tracing::warn!(%error, path = %path.display(), "keyd: attempt state compaction deferred");
        if let Err(error) = fs::remove_file(&staged) {
            tracing::debug!(%error, "keyd: no staged attempt state to remove");
        }
        return false;
    }
    let installed = fs::rename(&staged, path).and_then(|()| match path.parent() {
        Some(directory) => File::open(directory)?.sync_all(),
        None => Ok(()),
    });
    if let Err(error) = installed {
        tracing::error!(%error, path = %path.display(), "keyd: attempt state install failed; stopping");
        std::process::abort();
    }
    true
}

/// Saves the sketch's changed slices, then rewrites the log holding the exact
/// tier oldest spend first, so its replay rebuilds the same order, and
/// returns the new log open for appending. The sketch goes first: a crash
/// before the log is rewritten replays folds the saved sketch already holds,
/// which counts them twice, never zero times. `None` when staging failed: the
/// old log, which still holds every record, stays open.
fn compact(path: &Path, tally: &mut Tally) -> io::Result<Option<File>> {
    if let Some(sketch) = &mut tally.sketch
        && !sketch.save(path)
    {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(tally.held * RECORD_BYTES);
    for (_, key) in &tally.recency {
        let Some(entry) = tally.entries.get(key) else {
            continue;
        };
        for attempt in &entry.attempts {
            for kind in [SPEND, REFUND] {
                if kind == REFUND && !attempt.refunded {
                    continue;
                }
                bytes.push(kind);
                bytes.extend_from_slice(key);
                bytes.extend_from_slice(&attempt.at_ms.to_le_bytes());
            }
        }
    }
    if !replace_durably(path, &[&bytes]) {
        return Ok(None);
    }
    OpenOptions::new().append(true).open(path).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("merkur-keyd-budget-{name}-{}", std::process::id()));
            if dir.exists() {
                fs::remove_dir_all(&dir).unwrap();
            }
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn log(&self) -> PathBuf {
            self.0.join("budget.log")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).expect("remove the test's scratch directory");
        }
    }

    const T0: u64 = 1_800_000_000_000;
    /// A tier of four names and a narrow sketch, so a test reaches both edges.
    const SMALL: Bounds = Bounds {
        accounts: 4,
        sketch_width: 64,
    };

    #[test]
    fn the_eleventh_attempt_in_a_minute_waits_for_the_oldest() {
        let scratch = Scratch::new("minute");
        let mut budget = Budget::open(&scratch.log(), T0).unwrap();
        for i in 0..MINUTE_LIMIT as u64 {
            assert_eq!(budget.spend("user", T0 + i).unwrap(), Admission::Admitted);
            budget.refund("user", T0 + i).unwrap();
        }
        assert_eq!(
            budget.spend("user", T0 + 100).unwrap(),
            Admission::Exhausted {
                retry_after_ms: MINUTE_MS - 100
            }
        );
        assert_eq!(
            budget.spend("other", T0 + 100).unwrap(),
            Admission::Admitted
        );
        assert_eq!(
            budget.spend("user", T0 + MINUTE_MS).unwrap(),
            Admission::Admitted
        );
    }

    #[test]
    fn twenty_failures_hold_the_account_for_a_day_and_a_success_hands_one_back() {
        let scratch = Scratch::new("day");
        let mut budget = Budget::open(&scratch.log(), T0).unwrap();
        for i in 0..DAY_LIMIT as u64 {
            let at = T0 + i * MINUTE_MS;
            assert_eq!(budget.spend("user", at).unwrap(), Admission::Admitted);
        }
        let later = T0 + DAY_LIMIT as u64 * MINUTE_MS;
        assert_eq!(
            budget.spend("user", later).unwrap(),
            Admission::Exhausted {
                retry_after_ms: T0 + DAY_MS - later
            }
        );
        budget.refund("user", later).unwrap();
        assert_eq!(budget.spend("user", later).unwrap(), Admission::Admitted);
    }

    #[test]
    fn a_restart_replays_the_count() {
        let scratch = Scratch::new("replay");
        {
            let mut budget = Budget::open(&scratch.log(), T0).unwrap();
            for i in 0..DAY_LIMIT as u64 {
                budget.spend("user", T0 + i * MINUTE_MS).unwrap();
            }
            budget
                .refund("user", T0 + DAY_LIMIT as u64 * MINUTE_MS)
                .unwrap();
        }
        let later = T0 + DAY_LIMIT as u64 * MINUTE_MS + 1;
        let mut budget = Budget::open(&scratch.log(), later).unwrap();
        assert_eq!(budget.spend("user", later).unwrap(), Admission::Admitted);
        assert!(matches!(
            budget.spend("user", later + 1).unwrap(),
            Admission::Exhausted { .. }
        ));
        drop(budget);
        let budget = Budget::open(&scratch.log(), T0 + DAY_MS + DAY_MS).unwrap();
        assert!(
            budget.tally.entries.is_empty(),
            "a day later nothing is held"
        );
    }

    #[test]
    fn a_torn_final_record_is_dropped_and_other_damage_refuses_to_start() {
        let scratch = Scratch::new("torn");
        {
            let mut budget = Budget::open(&scratch.log(), T0).unwrap();
            budget.spend("user", T0).unwrap();
        }
        OpenOptions::new()
            .append(true)
            .open(scratch.log())
            .unwrap()
            .write_all(&[SPEND, 1, 2])
            .unwrap();
        let budget = Budget::open(&scratch.log(), T0 + 1).unwrap();
        assert_eq!(budget.tally.entries.len(), 1);
        drop(budget);
        let mut bytes = fs::read(scratch.log()).unwrap();
        bytes[0] = 9;
        fs::write(scratch.log(), bytes).unwrap();
        assert!(Budget::open(&scratch.log(), T0 + 2).is_err());
    }

    #[test]
    fn a_refund_without_a_held_attempt_writes_nothing() {
        let scratch = Scratch::new("refund");
        let mut budget = Budget::open(&scratch.log(), T0).unwrap();
        budget.refund("user", T0).unwrap();
        assert_eq!(fs::metadata(scratch.log()).unwrap().len(), 0);
    }

    /// `names` made-up names, one failed attempt each, a minute apart: slow
    /// enough that a four-name tier's oldest is always past `FOLD_AFTER_MS`.
    fn spray(budget: &mut Budget, prefix: &str, names: u64, from: u64) -> u64 {
        for i in 0..names {
            assert_eq!(
                budget
                    .spend(&format!("{prefix}-{i}"), from + i * MINUTE_MS)
                    .unwrap(),
                Admission::Admitted,
                "a full tier folds; it never refuses a new name"
            );
        }
        from + names * MINUTE_MS
    }

    #[test]
    fn a_spray_past_the_bound_never_refuses_a_new_name() {
        let scratch = Scratch::new("spray");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        let later = spray(&mut budget, "made-up", 500, T0);
        assert!(budget.tally.entries.len() <= SMALL.accounts);
        assert!(
            budget.tally.sketch.is_some(),
            "the overflow went to the sketch"
        );
        assert_eq!(budget.spend("real", later).unwrap(), Admission::Admitted);
    }

    #[test]
    fn an_evicted_account_keeps_its_count() {
        let scratch = Scratch::new("evicted");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        for i in 0..DAY_LIMIT as u64 {
            assert_eq!(
                budget.spend("victim", T0 + i * MINUTE_MS).unwrap(),
                Admission::Admitted
            );
        }
        // A spray pushes the spent account out of the exact tier.
        let later = spray(&mut budget, "made-up", 50, T0 + DAY_MS / 2);
        assert!(!budget.tally.entries.contains_key(&account_key("victim")));
        assert!(
            matches!(
                budget.spend("victim", later + FOLD_AFTER_MS).unwrap(),
                Admission::Exhausted { .. }
            ),
            "folding an account never hands its spent attempts back"
        );
        // The folded attempts stop counting a slice after their day.
        let after = (T0 / SLICE_MS + 1) * SLICE_MS + DAY_MS + (DAY_LIMIT as u64) * MINUTE_MS;
        assert_eq!(budget.spend("victim", after).unwrap(), Admission::Admitted);
    }

    #[test]
    fn a_registered_and_a_made_up_name_are_counted_alike() {
        // The budget sees only names: there is no notion of a registered account here at all,
        // so the two can only behave alike. This pins that a full tier treats both as names.
        let scratch = Scratch::new("alike");
        // Wide enough that the spray's folds land on neither name's counters.
        let bounds = Bounds {
            accounts: 4,
            sketch_width: 1 << 16,
        };
        let mut budget = Budget::open_bounded(&scratch.log(), T0, bounds).unwrap();
        let later = spray(&mut budget, "made-up", 20, T0);
        let answers: Vec<Vec<Admission>> = ["registered", "never-registered"]
            .iter()
            .enumerate()
            .map(|(n, name)| {
                let base = later + n as u64 * (DAY_LIMIT as u64 + 1) * MINUTE_MS;
                (0..=DAY_LIMIT as u64)
                    .map(|i| budget.spend(name, base + i * MINUTE_MS).unwrap())
                    .collect()
            })
            .collect();
        assert_eq!(answers[0], answers[1]);
        assert!(matches!(
            answers[0].last(),
            Some(Admission::Exhausted { .. })
        ));
    }

    #[test]
    fn the_sketch_never_undercounts() {
        let mut sketch = Sketch::new(8).unwrap();
        let keys: Vec<AccountKey> = (0..64).map(|i| account_key(&format!("name-{i}"))).collect();
        for (i, key) in keys.iter().enumerate() {
            for _ in 0..=i % 5 {
                sketch.add(key, T0);
            }
        }
        for (i, key) in keys.iter().enumerate() {
            let estimate = sketch
                .contributions(key, T0)
                .iter()
                .map(|(_, counts)| *counts.iter().min().unwrap())
                .sum::<u32>();
            assert!(estimate as usize > i % 5, "a collision only adds");
        }
    }

    #[test]
    fn a_restart_after_folds_keeps_the_counts() {
        let scratch = Scratch::new("fold-restart");
        let later;
        {
            let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
            for i in 0..DAY_LIMIT as u64 {
                budget.spend("victim", T0 + i * MINUTE_MS).unwrap();
            }
            later = spray(&mut budget, "made-up", 50, T0 + DAY_MS / 2);
        }
        // Replay folds the victim out again, onto no saved sketch.
        let mut budget = Budget::open_bounded(&scratch.log(), later, SMALL).unwrap();
        assert!(matches!(
            budget.spend("victim", later + FOLD_AFTER_MS).unwrap(),
            Admission::Exhausted { .. }
        ));
        drop(budget);
        // Reopened once more, from the sketch the compaction saved.
        assert!(salt_path(&scratch.log()).exists());
        let mut budget = Budget::open_bounded(&scratch.log(), later, SMALL).unwrap();
        assert!(matches!(
            budget.spend("victim", later + FOLD_AFTER_MS).unwrap(),
            Admission::Exhausted { .. }
        ));
    }

    #[test]
    fn a_crash_between_the_sketch_and_the_log_overcounts_only() {
        let scratch = Scratch::new("fold-crash");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        for i in 0..(DAY_LIMIT / 2) as u64 {
            budget.spend("victim", T0 + i * MINUTE_MS).unwrap();
        }
        let later = spray(&mut budget, "made-up", 20, T0 + DAY_MS / 2);
        let log_before = fs::read(scratch.log()).unwrap();
        // The sketch is saved, then the process dies before the log is rewritten.
        assert!(budget.tally.sketch.as_mut().unwrap().save(&scratch.log()));
        drop(budget);
        fs::write(scratch.log(), log_before).unwrap();
        let mut budget = Budget::open_bounded(&scratch.log(), later, SMALL).unwrap();
        // The victim's ten folded attempts now count twice: twenty, spent.
        assert!(matches!(
            budget.spend("victim", later + FOLD_AFTER_MS).unwrap(),
            Admission::Exhausted { .. }
        ));
    }

    #[test]
    fn a_tier_full_of_names_under_three_minutes_old_refuses_every_new_name_alike() {
        let scratch = Scratch::new("fresh");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        for i in 0..SMALL.accounts as u64 {
            budget.spend(&format!("name-{i}"), T0 + i).unwrap();
        }
        assert_eq!(
            budget.spend("new", T0 + 10).unwrap(),
            Admission::Exhausted {
                retry_after_ms: FOLD_AFTER_MS
            }
        );
        assert_eq!(
            budget.spend("new", T0 + FOLD_AFTER_MS + 10).unwrap(),
            Admission::Admitted
        );
    }

    #[test]
    fn a_slot_reused_for_a_new_slice_forgets_the_old_one() {
        let mut sketch = Sketch::new(8).unwrap();
        let key = account_key("name");
        sketch.add(&key, T0);
        let reused = T0 + SLICES as u64 * SLICE_MS;
        sketch.add(&key, reused);
        let live = sketch.contributions(&key, reused);
        assert_eq!(live.len(), 1, "the slot holds only the newer slice");
        assert_eq!(live[0].1, [1; SKETCH_ROWS]);
        // An attempt older than the slice the slot now holds no longer counts.
        sketch.add(&key, T0);
        assert_eq!(sketch.contributions(&key, reused)[0].1, [1; SKETCH_ROWS]);
    }

    #[test]
    fn the_held_count_follows_every_change() {
        let scratch = Scratch::new("held");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        let later = spray(&mut budget, "made-up", 12, T0);
        budget.spend("user", later).unwrap();
        budget.refund("user", later).unwrap();
        budget.spend("user", later + 2 * MINUTE_MS).unwrap();
        budget.tally.prune_all(later + 2 * MINUTE_MS);
        let walked: usize = budget
            .tally
            .entries
            .values()
            .map(|entry| entry.attempts.len())
            .sum();
        assert_eq!(budget.tally.held, walked);
    }

    #[test]
    fn a_finish_at_the_end_of_a_login_still_finds_its_attempt() {
        let scratch = Scratch::new("refund-edge");
        let mut budget = Budget::open_bounded(&scratch.log(), T0, SMALL).unwrap();
        // The login's spend is the tier's oldest; the rest are a little newer.
        budget.spend("user", T0).unwrap();
        for i in 1..SMALL.accounts as u64 {
            budget.spend(&format!("name-{i}"), T0 + i).unwrap();
        }
        // A new name at the end of the login's lifetime cannot fold it away.
        let end = T0 + crate::ops::LOGIN_LIFETIME_MS;
        assert!(matches!(
            budget.spend("new", end).unwrap(),
            Admission::Exhausted { .. }
        ));
        budget.refund("user", end).unwrap();
        assert!(
            budget
                .tally
                .entries
                .get(&account_key("user"))
                .is_some_and(|entry| entry.attempts.iter().all(|attempt| attempt.refunded)),
            "the verified finish handed its attempt back"
        );
    }
}
