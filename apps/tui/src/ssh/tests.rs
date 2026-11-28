use super::{Asked, Line, parse};

/// What `args` run, when they run something.
fn run(args: &[String], env: impl Fn(&str) -> Option<String>) -> Result<Line, String> {
    match parse(args, env)? {
        Asked::Run(line) => Ok(line),
        Asked::Configuration => Err("-G".to_owned()),
    }
}

fn args(line: &[&str]) -> Vec<String> {
    line.iter().map(|arg| (*arg).to_owned()).collect()
}

fn no_env(_: &str) -> Option<String> {
    None
}

#[test]
fn git_fetch_passes_its_protocol_through_send_env() {
    let line = run(
        &args(&[
            "-o",
            "SendEnv=GIT_PROTOCOL",
            "git@work-laptop",
            "git-upload-pack '/home/me/repo.git'",
        ]),
        |name| (name == "GIT_PROTOCOL").then(|| "version=2".to_owned()),
    )
    .unwrap();
    assert_eq!(
        line,
        Line {
            machine: "work-laptop".into(),
            command: "GIT_PROTOCOL='version=2' git-upload-pack '/home/me/repo.git'".into(),
            terminal: false,
        }
    );
}

#[test]
fn rsync_passes_its_server_words_joined() {
    let line = run(
        &args(&[
            "work-laptop",
            "rsync",
            "--server",
            "-vlogDtpre.iLsfxCIvu",
            ".",
            "/tmp/out",
        ]),
        no_env,
    )
    .unwrap();
    assert_eq!(
        line.command,
        "rsync --server -vlogDtpre.iLsfxCIvu . /tmp/out"
    );
    assert!(!line.terminal);
}

#[test]
fn scp_asks_for_the_sftp_subsystem() {
    let line = run(
        &args(&[
            "-x",
            "-oPermitLocalCommand=no",
            "-oClearAllForwardings=yes",
            "-oRemoteCommand=none",
            "-oRequestTTY=no",
            "-oControlMaster=no",
            "-oForwardAgent=no",
            "-l",
            "me",
            "-s",
            "--",
            "work-laptop",
            "sftp",
        ]),
        no_env,
    )
    .unwrap();
    assert_eq!(line.machine, "work-laptop");
    assert!(
        line.command.contains("/usr/libexec/sftp-server"),
        "{}",
        line.command
    );
    assert!(line.command.contains("exit 127"));
    assert!(!line.terminal);
}

#[test]
fn a_port_a_user_and_flag_clusters_change_nothing_here() {
    let line = run(
        &args(&["-p22", "-l", "me", "-xaq4", "-T", "box", "uname"]),
        no_env,
    )
    .unwrap();
    assert_eq!(
        (line.machine.as_str(), line.command.as_str()),
        ("box", "uname")
    );
    assert!(run(&args(&["-tt", "box", "top"]), no_env).unwrap().terminal);
}

#[test]
fn a_value_sent_with_a_quote_stays_one_word() {
    let line = run(&args(&["-o", "SendEnv LANG", "box", "locale"]), |_| {
        Some("it's".to_owned())
    })
    .unwrap();
    assert_eq!(line.command, r"LANG='it'\''s' locale");
}

#[test]
fn what_ssh_would_do_otherwise_is_refused_by_name() {
    for (line, said) in [
        (&["-L", "8080:localhost:80", "box", "true"][..], "-L"),
        (&["-o", "ProxyJump=bastion", "box", "true"], "ProxyJump"),
        (&["-e", "~", "box", "true"], "-e"),
        (&["-o", "SendEnv=LC_*", "box", "true"], "SendEnv"),
        (&["-o", "RequestTTY=auto", "box", "true"], "RequestTTY"),
        (&["-s", "box", "netconf"], "netconf"),
        (&["box"], "connect"),
        (&["-p"], "-p"),
        (&[], "host"),
    ] {
        let error = run(&args(line), no_env).unwrap_err();
        assert!(error.contains(said), "{line:?}: {error}");
    }
}

#[test]
fn git_learns_that_openssh_options_are_taken() {
    assert_eq!(
        parse(&args(&["-G", "work-laptop"]), no_env),
        Ok(Asked::Configuration)
    );
    assert!(matches!(
        parse(&args(&["work-laptop", "grep", "-G", "x"]), no_env),
        Ok(Asked::Run(_))
    ));
}
