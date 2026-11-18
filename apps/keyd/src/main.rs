//! merkur-keyd: the keys the application server must use but must not hold.
//!
//! It holds the OPAQUE server setup, the ML-DSA-87 key that signs session
//! capabilities, and the web-push VAPID key, and performs a fixed set of
//! operations with them over a Unix socket (`wire`). The server, which parses
//! untrusted input, never sees a key byte; taken over, it can ask for an
//! operation, but cannot take a key away, and every password guess it asks
//! for spends the account's attempt budget (`budget`).
//!
//! It takes no arguments: its keys come from $CREDENTIALS_DIRECTORY, its attempt log lives in
//! $STATE_DIRECTORY, and it listens on $MERKUR_KEYD_SOCKET. Logs go to stderr; stdout carries
//! one line, `keyd: listening`, once it serves.

mod budget;
mod keys;
mod locked;
mod ops;
mod registry;
mod server;
mod wire;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let result = match arguments.as_slice() {
        [] => serve(),
        [command] if command == "import-records" => import_records(),
        _ => Err("usage: merkur-keyd [import-records]".to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            tracing::error!("keyd: {message}");
            ExitCode::FAILURE
        }
    }
}

fn serve() -> Result<(), String> {
    harden()?;
    let credentials = required_path("CREDENTIALS_DIRECTORY")?;
    let state = required_path("STATE_DIRECTORY")?;
    let socket = required_path("MERKUR_KEYD_SOCKET")?;
    let keys = keys::load(&credentials).map_err(|error| error.to_string())?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("the clock is before 1970: {error}"))?
        .as_millis();
    let budget = budget::Budget::open(
        &state.join("budget.log"),
        u64::try_from(now_ms).map_err(|error| format!("the clock is out of range: {error}"))?,
    )
    .map_err(|error| format!("attempt log: {error}"))?;
    let registry = registry::Registry::open(&state.join("registry.log"))
        .map_err(|error| format!("record registry: {error}"))?;
    let service = Arc::new(ops::Service::new(keys, budget, registry));
    server::serve(service, &socket).map_err(|error| format!("socket: {error}"))
}

/// Seeds the record registry from the accounts the database holds, once, when
/// a deployment first runs a keyd that keeps one. Reads `user_id<TAB>record`
/// lines (the record as unpadded base64url) from stdin. An operator runs it as
/// keyd's user while keyd is stopped, so the log has one writer; the socket
/// offers no such operation, so a server can never seed records of its own.
fn import_records() -> Result<(), String> {
    use base64::Engine;
    use std::io::BufRead;
    let state = required_path("STATE_DIRECTORY")?;
    let mut registry = registry::Registry::open(&state.join("registry.log"))
        .map_err(|error| format!("record registry: {error}"))?;
    let mut imported = 0usize;
    for (number, line) in std::io::stdin().lock().lines().enumerate() {
        let line = line.map_err(|error| format!("stdin: {error}"))?;
        let Some((user_id, record)) = line.split_once('\t') else {
            return Err(format!("line {}: expected user_id<TAB>record", number + 1));
        };
        let record = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(record)
            .map_err(|error| format!("line {}: the record is not base64url: {error}", number + 1))?;
        opaque_ke::ServerRegistration::<keys::Suite>::deserialize(&record).map_err(|error| {
            format!("line {}: not an OPAQUE registration record: {error}", number + 1)
        })?;
        if user_id.is_empty() || registry.current(user_id).is_some() {
            return Err(format!("line {}: empty or repeated user id", number + 1));
        }
        registry
            .install(user_id, &record)
            .map_err(|error| format!("record registry: {error}"))?;
        imported += 1;
    }
    tracing::info!(imported, "keyd: records imported");
    Ok(())
}

fn required_path(name: &str) -> Result<PathBuf, String> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| format!("{name} is not set"))
}

/// Before any key is read: no core file, and on Linux no ptrace or
/// /proc/<pid>/mem by the same user. The keys' own pages are locked where they
/// are stored (`locked`).
fn harden() -> Result<(), String> {
    let none = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: setrlimit reads one initialized rlimit for the duration of the call.
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 {
        return Err(format!(
            "core dumps could not be disabled: {}",
            std::io::Error::last_os_error()
        ));
    }
    #[cfg(target_os = "linux")]
    {
        // SAFETY: PR_SET_DUMPABLE takes one integer argument and touches no memory.
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
            return Err(format!(
                "the process could not be made undumpable: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}
