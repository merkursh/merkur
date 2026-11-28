//! `merkur-tui ssh`: the command lines git, rsync and scp give `ssh`, run as an exec on a machine
//! (`GIT_SSH_COMMAND="merkur-tui ssh"`, `rsync -e "merkur-tui ssh"`, `scp -S merkur-ssh`). Only
//! the options those tools pass are taken; any other fails, naming it, rather than meaning
//! something else here.

/// What a command line `ssh` was given asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    /// A command, as an exec.
    Run(Line),
    /// `ssh -G`, which prints its configuration: git runs it to learn that the program takes
    /// OpenSSH's options. A tunnel has no configuration to print.
    Configuration,
}

/// A command line `ssh` was given, as an exec.
#[derive(Debug, PartialEq, Eq)]
pub struct Line {
    /// The host, without the user: a machine's id or name.
    pub machine: String,
    /// The command the machine's shell runs.
    pub command: String,
    /// Whether it runs in a terminal.
    pub terminal: bool,
}

/// Wire fact: where an OpenSSH `sftp-server` is installed on the machines Merkur runs on, in the
/// order a machine is searched: Debian and Ubuntu, macOS, then Arch and Fedora.
const SFTP_SERVERS: [&str; 3] = [
    "/usr/lib/openssh/sftp-server",
    "/usr/libexec/sftp-server",
    "/usr/lib/ssh/sftp-server",
];

/// Options whose values change nothing on a tunnel session: the port and user (a machine's
/// command runs as its daemon's user), and settings of connections and keys Merkur does not make.
const IGNORED_OPTIONS: [&str; 22] = [
    "BatchMode",
    "ClearAllForwardings",
    "Compression",
    "ConnectTimeout",
    "ControlMaster",
    "ControlPath",
    "ControlPersist",
    "ForwardAgent",
    "ForwardX11",
    "HostKeyAlias",
    "IdentitiesOnly",
    "IdentityFile",
    "LogLevel",
    "PermitLocalCommand",
    "Port",
    "PreferredAuthentications",
    "ServerAliveCountMax",
    "ServerAliveInterval",
    "StrictHostKeyChecking",
    "User",
    "UserKnownHostsFile",
    "UpdateHostKeys",
];

/// Reads `args` as `ssh` would, with `env` naming this process's environment for `SendEnv`.
pub fn parse(args: &[String], env: impl Fn(&str) -> Option<String>) -> Result<Asked, String> {
    let mut terminal = None;
    let mut configuration = false;
    let mut subsystem = false;
    let mut send = Vec::new();
    let mut args = args.iter();
    let host = loop {
        let Some(arg) = args.next() else {
            return Err("no host".to_owned());
        };
        if arg == "--" {
            break args.next().ok_or("no host after --")?.clone();
        }
        let Some(flags) = arg.strip_prefix('-').filter(|flags| !flags.is_empty()) else {
            break arg.clone();
        };
        let mut letters = flags.chars();
        while let Some(letter) = letters.next() {
            match letter {
                // Flags with a value take the rest of this argument, or the next one.
                'o' | 'p' | 'l' | 'e' | 'i' | 'F' | 'J' | 'b' | 'c' | 'm' => {
                    let rest: String = letters.by_ref().collect();
                    let value = if rest.is_empty() {
                        args.next()
                            .ok_or(format!("-{letter} without its value"))?
                            .clone()
                    } else {
                        rest
                    };
                    match letter {
                        'o' => option(&value, &mut terminal, &mut send)?,
                        'p' | 'l' => {}
                        'e' if value == "none" => {}
                        _ => return Err(format!("-{letter} {value} is not supported")),
                    }
                }
                'G' => configuration = true,
                't' => terminal = Some(true),
                'T' => terminal = Some(false),
                's' => subsystem = true,
                // No forwarding, no agent, quiet, and either address family: all as here.
                'x' | 'a' | 'q' | '4' | '6' | 'C' => {}
                other => return Err(format!("-{other} is not supported")),
            }
        }
    };
    let machine = host
        .rsplit_once('@')
        .map_or(host.as_str(), |(_, machine)| machine);
    if machine.is_empty() {
        return Err("no host".to_owned());
    }
    if configuration {
        return Ok(Asked::Configuration);
    }
    let words: Vec<&str> = args.map(String::as_str).collect();
    if words.is_empty() {
        return Err("a command; use `merkur connect` for a shell".to_owned());
    }
    let mut command = String::new();
    for name in send {
        if let Some(value) = env(&name) {
            command.push_str(&format!("{name}={} ", quote(&value)));
        }
    }
    if subsystem {
        match words.as_slice() {
            ["sftp"] => command.push_str(&sftp_server()),
            _ => {
                return Err(format!(
                    "the {} subsystem is not supported",
                    words.join(" ")
                ));
            }
        }
    } else {
        command.push_str(&words.join(" "));
    }
    Ok(Asked::Run(Line {
        machine: machine.to_owned(),
        command,
        terminal: terminal.unwrap_or(false),
    }))
}

/// One `-o Key=Value` (or `Key Value`).
fn option(value: &str, terminal: &mut Option<bool>, send: &mut Vec<String>) -> Result<(), String> {
    let (key, setting) = value
        .split_once(['=', ' '])
        .map(|(key, setting)| (key.trim(), setting.trim()))
        .ok_or(format!("-o {value} without a value"))?;
    let known = |name: &str| key.eq_ignore_ascii_case(name);
    if known("SendEnv") {
        for name in setting.split_whitespace() {
            if !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return Err(format!("SendEnv {name}: only plain names are sent"));
            }
            send.push(name.to_owned());
        }
        return Ok(());
    }
    if known("RequestTTY") {
        *terminal = match setting.to_ascii_lowercase().as_str() {
            "yes" | "force" => Some(true),
            "no" => Some(false),
            _ => return Err(format!("RequestTTY {setting} is not supported")),
        };
        return Ok(());
    }
    if known("RemoteCommand") && setting.eq_ignore_ascii_case("none") {
        return Ok(());
    }
    if IGNORED_OPTIONS.iter().any(|name| known(name)) {
        return Ok(());
    }
    Err(format!("-o {key} is not supported"))
}

/// The machine's `sftp-server`, the first of [`SFTP_SERVERS`] it has.
fn sftp_server() -> String {
    let candidates = SFTP_SERVERS.join(" ");
    format!(
        "for server in {candidates}; do [ -x \"$server\" ] && exec \"$server\"; done; \
         echo 'merkur: this machine has no sftp-server' >&2; exit 127"
    )
}

/// `value` as one POSIX shell word.
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// `merkur-tui ssh-proxy <host>`: OpenSSH's `ProxyCommand` for `Host *.merkur`. Its standard
/// input and output become an SSH connection to the server the machine `host` names starts for it,
/// through the agent's tunnel session.
pub async fn proxy(options: crate::agent::Options, host: String) -> std::io::Result<u8> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    use crate::agent::{Ask, Reply, Request};
    let directory = crate::account_store::prepare(&options.state_directory)?;
    let request = Request {
        link: options.link,
        ask: Ask::Ssh { host },
    };
    let (first, replies, mut write) = crate::agent::ask(&directory, &options, &request).await?;
    match first {
        Reply::Running => {}
        Reply::Error(error) | Reply::Ended(error) => {
            eprintln!("merkur: {error}");
            return Ok(255);
        }
        Reply::Stopped | Reply::Listening(_) | Reply::Ports(_) => {
            return Err(std::io::Error::other("the agent answered something else"));
        }
    }
    let mut read = replies.into_inner();
    let sending = async {
        let mut stdin = tokio::io::BufReader::with_capacity(PROXY_BUFFER, tokio::io::stdin());
        tokio::io::copy_buf(&mut stdin, &mut write).await?;
        write.shutdown().await
    };
    let receiving = async {
        let mut stdout = tokio::io::stdout();
        // What the agent already read past its reply, then the rest.
        let held = read.buffer().to_vec();
        stdout.write_all(&held).await?;
        read.consume(held.len());
        let mut read = tokio::io::BufReader::with_capacity(PROXY_BUFFER, read.into_inner());
        tokio::io::copy_buf(&mut read, &mut stdout).await?;
        stdout.flush().await
    };
    tokio::pin!(sending, receiving);
    tokio::select! {
        // The connection ended: OpenSSH reads its end.
        received = &mut receiving => received?,
        sent = &mut sending => {
            sent?;
            receiving.await?;
        }
    }
    Ok(0)
}

/// The proxy's reads and writes: one SSH packet window's worth.
const PROXY_BUFFER: usize = 256 * 1024;

/// The marks around the block `merkur ssh --setup` writes in `~/.ssh/config`.
const SETUP_BEGIN: &str = "# merkur: begin";
const SETUP_END: &str = "# merkur: end";

/// The `~/.ssh/config` block for `Host *.merkur`: the proxy is `program`, and its options are
/// `options`, each one a word. Host keys are not checked: each connection's is made for it, and
/// the tunnel session, not the key, authenticates the machine.
///
/// The block ends with `Host *`, so the lines after it apply to every host again, as they did
/// before it was written.
pub fn stanza(program: &std::path::Path, options: &[String]) -> String {
    let mut proxy = proxy_word(&program.display().to_string());
    proxy.push_str(" ssh-proxy");
    for option in options {
        proxy.push(' ');
        proxy.push_str(&proxy_word(option));
    }
    format!(
        "{SETUP_BEGIN}\nHost *.merkur\n    ProxyCommand {proxy} %n\n    StrictHostKeyChecking no\n    UserKnownHostsFile /dev/null\n    LogLevel ERROR\nHost *\n{SETUP_END}\n"
    )
}

/// `word` as one word of a `ProxyCommand`, which OpenSSH hands a shell after expanding `%`.
fn proxy_word(word: &str) -> String {
    quote(&word.replace('%', "%%"))
}

/// `config` with its Merkur block replaced by `block`, first: in an OpenSSH configuration the
/// first value given for a host wins.
pub fn configured(config: &str, block: &str) -> String {
    let mut kept = String::new();
    let mut inside = false;
    for line in config.lines() {
        if line.trim() == SETUP_BEGIN {
            inside = true;
        } else if line.trim() == SETUP_END {
            inside = false;
        } else if !inside {
            kept.push_str(line);
            kept.push('\n');
        }
    }
    // The blank line that set an earlier block apart is set again, once.
    let kept = kept.trim_start_matches('\n');
    format!("{block}{}{kept}", if kept.is_empty() { "" } else { "\n" })
}

/// `merkur ssh --setup`: writes the Merkur block into `~/.ssh/config`, replacing an earlier one,
/// so `ssh <machine>.merkur` and every tool that runs `ssh` reach the machine.
pub fn setup(options: &[String]) -> std::io::Result<std::path::PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let home = std::env::var_os("HOME").ok_or_else(|| std::io::Error::other("no HOME"))?;
    let directory = std::path::PathBuf::from(home).join(".ssh");
    match std::fs::DirBuilder::new().mode(0o700).create(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    // A configuration kept elsewhere and linked here is written where it is kept.
    let path = match std::fs::canonicalize(directory.join("config")) {
        Ok(path) => path,
        // A link to nothing is refused rather than replaced by a file of its own.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let config = directory.join("config");
            if std::fs::symlink_metadata(&config).is_ok() {
                return Err(std::io::Error::other(format!(
                    "{} links to a file that does not exist",
                    config.display()
                )));
            }
            config
        }
        Err(error) => return Err(error),
    };
    let directory = path
        .parent()
        .ok_or_else(|| std::io::Error::other("a configuration with no directory"))?
        .to_path_buf();
    let config = match std::fs::read_to_string(&path) {
        Ok(config) => config,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    let block = stanza(&std::env::current_exe()?, options);
    let written = directory.join(format!(".config.merkur-{}", std::process::id()));
    // One left by an earlier run of this process id is this program's own.
    match std::fs::remove_file(&written) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&written)?;
        file.write_all(configured(&config, &block).as_bytes())?;
        file.sync_all()?;
    }
    std::fs::rename(&written, &path)?;
    Ok(path)
}

#[cfg(test)]
mod tests;
