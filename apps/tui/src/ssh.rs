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

#[cfg(test)]
mod tests;
