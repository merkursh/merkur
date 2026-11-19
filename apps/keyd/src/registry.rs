//! Which OPAQUE record is each account's, which keyd keeps itself.
//!
//! A login that verifies hands its attempt back (`budget`), so the record a
//! login is verified against must be one the application server cannot pick: a
//! taken-over server could otherwise hand keyd a record of its own making for a
//! password it knows, and earn back every guess it spends. keyd therefore holds
//! the SHA-512 digest of each account's current record and refuses an exchange
//! against any other, and an account it holds no record for is unregistered
//! whatever the server says.
//!
//! Records change only through keyd: a registration installs one, a password
//! change replaces it after verifying the old password in the same operation,
//! and a reset replaces it on the server's word (the mailbox proof keyd cannot
//! check, and visible to the account's owner, whose password stops working).
//!
//! Entries are appended to a log and fsynced before the reply leaves, replayed
//! at start and compacted the way the attempt log is. A torn final entry is
//! dropped; any other damage refuses to start, since a registry read wrong
//! would let a forged record through or lock every account out.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use ring::digest;

pub const DIGEST_BYTES: usize = 64;
const KEY_BYTES: usize = 16;
const ENTRY_BYTES: usize = 1 + KEY_BYTES + DIGEST_BYTES;
const INSTALL: u8 = 1;
const FORGET: u8 = 2;
/// Resource bound on the log between compactions: entries beyond four times
/// what is live, with a floor so a quiet log is not rewritten often.
const COMPACTION_FLOOR: usize = 65_536;

type AccountKey = [u8; KEY_BYTES];
pub type RecordDigest = [u8; DIGEST_BYTES];

pub struct Registry {
    records: HashMap<AccountKey, RecordDigest>,
    path: PathBuf,
    log: File,
    appended: usize,
}

impl Registry {
    /// Replays the log at `path`, then rewrites it holding only what is live.
    pub fn open(path: &Path) -> io::Result<Self> {
        let mut records = HashMap::new();
        match File::open(path) {
            Ok(mut file) => {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                for entry in bytes.as_chunks::<ENTRY_BYTES>().0 {
                    let (kind, key, record) = parse_entry(entry)?;
                    match kind {
                        INSTALL => {
                            records.insert(key, record);
                        }
                        FORGET => {
                            records.remove(&key);
                        }
                        _ => unreachable!("parse_entry admits only the two kinds"),
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let log = compact(path, &records)?;
        Ok(Self {
            records,
            path: path.to_path_buf(),
            log,
            appended: 0,
        })
    }

    /// The digest of `user_id`'s current record, if it is registered.
    pub fn current(&self, user_id: &str) -> Option<RecordDigest> {
        self.records.get(&account_key(user_id)).copied()
    }

    /// Makes `record` the account's current one, durably.
    pub fn install(&mut self, user_id: &str, record: &[u8]) -> io::Result<RecordDigest> {
        let key = account_key(user_id);
        let digest = record_digest(record);
        self.append(INSTALL, &key, &digest)?;
        self.records.insert(key, digest);
        self.compact_if_due()?;
        Ok(digest)
    }

    /// Unregisters the account, durably.
    pub fn forget(&mut self, user_id: &str) -> io::Result<()> {
        let key = account_key(user_id);
        if !self.records.contains_key(&key) {
            return Ok(());
        }
        self.append(FORGET, &key, &[0; DIGEST_BYTES])?;
        self.records.remove(&key);
        self.compact_if_due()
    }

    fn append(&mut self, kind: u8, key: &AccountKey, digest: &RecordDigest) -> io::Result<()> {
        let mut entry = [0u8; ENTRY_BYTES];
        entry[0] = kind;
        entry[1..1 + KEY_BYTES].copy_from_slice(key);
        entry[1 + KEY_BYTES..].copy_from_slice(digest);
        self.log.write_all(&entry)?;
        self.log.sync_data()?;
        self.appended += 1;
        Ok(())
    }

    /// Rewrites the log once it outgrows what is live. It runs after the write
    /// that grew it reached memory, so the compacted log holds that write.
    fn compact_if_due(&mut self) -> io::Result<()> {
        if self.appended > COMPACTION_FLOOR.max(self.records.len().saturating_mul(4)) {
            self.log = compact(&self.path, &self.records)?;
            self.appended = 0;
        }
        Ok(())
    }
}

/// SHA-512 of a serialized OPAQUE registration record.
pub fn record_digest(record: &[u8]) -> RecordDigest {
    let mut digest = [0u8; DIGEST_BYTES];
    digest.copy_from_slice(digest::digest(&digest::SHA512, record).as_ref());
    digest
}

/// A domain-separated digest of the user id, so the log does not spell out account ids.
fn account_key(user_id: &str) -> AccountKey {
    let mut context = digest::Context::new(&digest::SHA256);
    context.update(b"merkur-keyd-registry\0");
    context.update(user_id.as_bytes());
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&context.finish().as_ref()[..KEY_BYTES]);
    key
}

fn parse_entry(entry: &[u8; ENTRY_BYTES]) -> io::Result<(u8, AccountKey, RecordDigest)> {
    let kind = entry[0];
    if kind != INSTALL && kind != FORGET {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "record registry holds an unknown entry",
        ));
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&entry[1..1 + KEY_BYTES]);
    let mut digest = [0u8; DIGEST_BYTES];
    digest.copy_from_slice(&entry[1 + KEY_BYTES..]);
    Ok((kind, key, digest))
}

/// Rewrites the log holding only the live records and returns it open for
/// appending. Staging the rewrite can fail (a full disk) with the old log still
/// complete and in step with memory, so that keeps the old log and says so; a
/// failure from the rename on is returned, since the open log may then be the
/// unlinked one.
fn compact(path: &Path, records: &HashMap<AccountKey, RecordDigest>) -> io::Result<File> {
    let staged = path.with_extension("log.new");
    let mut bytes = Vec::with_capacity(records.len() * ENTRY_BYTES);
    for (key, digest) in records {
        bytes.push(INSTALL);
        bytes.extend_from_slice(key);
        bytes.extend_from_slice(digest);
    }
    let written = File::create(&staged).and_then(|mut file| {
        file.write_all(&bytes)?;
        file.sync_all()
    });
    if let Err(error) = written {
        tracing::warn!(%error, "keyd: record registry compaction deferred");
        if let Err(error) = fs::remove_file(&staged) {
            tracing::debug!(%error, "keyd: no staged registry to remove");
        }
        return OpenOptions::new().create(true).append(true).open(path);
    }
    fs::rename(&staged, path)?;
    if let Some(directory) = path.parent() {
        File::open(directory)?.sync_all()?;
    }
    OpenOptions::new().append(true).open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "merkur-keyd-registry-{name}-{}",
                std::process::id()
            ));
            if dir.exists() {
                fs::remove_dir_all(&dir).unwrap();
            }
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn log(&self) -> PathBuf {
            self.0.join("registry.log")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).expect("remove the test's scratch directory");
        }
    }

    #[test]
    fn installs_replacements_and_forgets_survive_a_restart() {
        let scratch = Scratch::new("replay");
        {
            let mut registry = Registry::open(&scratch.log()).unwrap();
            assert_eq!(registry.current("user"), None);
            registry.install("user", b"first").unwrap();
            registry.install("user", b"second").unwrap();
            registry.install("gone", b"record").unwrap();
            registry.forget("gone").unwrap();
        }
        let registry = Registry::open(&scratch.log()).unwrap();
        assert_eq!(registry.current("user"), Some(record_digest(b"second")));
        assert_eq!(registry.current("gone"), None);
        assert_eq!(registry.current("other"), None);
    }

    #[test]
    fn a_torn_final_entry_is_dropped_and_other_damage_refuses_to_start() {
        let scratch = Scratch::new("torn");
        {
            let mut registry = Registry::open(&scratch.log()).unwrap();
            registry.install("user", b"record").unwrap();
        }
        OpenOptions::new()
            .append(true)
            .open(scratch.log())
            .unwrap()
            .write_all(&[INSTALL, 1, 2])
            .unwrap();
        let registry = Registry::open(&scratch.log()).unwrap();
        assert_eq!(registry.current("user"), Some(record_digest(b"record")));
        drop(registry);
        let mut bytes = fs::read(scratch.log()).unwrap();
        bytes[0] = 9;
        fs::write(scratch.log(), bytes).unwrap();
        assert!(Registry::open(&scratch.log()).is_err());
    }

    #[test]
    fn forgetting_an_unregistered_account_writes_nothing() {
        let scratch = Scratch::new("forget");
        let mut registry = Registry::open(&scratch.log()).unwrap();
        registry.forget("user").unwrap();
        assert_eq!(fs::metadata(scratch.log()).unwrap().len(), 0);
    }
}
