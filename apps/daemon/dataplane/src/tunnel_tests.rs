use merkur_tunnel::daemon::Connector;
use merkur_wire::tunnel::exec::{Control, Exit, From, Parser, Stream, data_header, window};
use merkur_wire::tunnel::flow::{Exec, Target, Terminal};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::{TargetRead, TargetWrite, Targets};

fn targets() -> Targets {
    targets_of(64)
}

fn targets_of(terminals: usize) -> Targets {
    Targets {
        shell: "/bin/sh".into(),
        terminals: std::sync::Arc::new(tokio::sync::Semaphore::new(terminals)),
        ssh_sessions: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
    }
}

async fn exec(command: &str, terminal: Option<Terminal>) -> (TargetRead, TargetWrite) {
    let exec = Exec::new(command.as_bytes().to_vec(), terminal).unwrap();
    targets().connect(Target::Exec(exec)).await.unwrap()
}

/// The command's output, errors and exit, read to the direction's end.
async fn finish(read: TargetRead) -> (Vec<u8>, Vec<u8>, Exit) {
    finish_after(read, Vec::new()).await
}

/// [`finish`], after `bytes` of the direction were already read.
async fn finish_after(mut read: TargetRead, mut bytes: Vec<u8>) -> (Vec<u8>, Vec<u8>, Exit) {
    tokio::time::timeout(
        std::time::Duration::from_secs(20),
        read.read_to_end(&mut bytes),
    )
    .await
    .expect("the command's direction ends")
    .unwrap();
    let (mut stdout, mut stderr, mut exit) = (Vec::new(), Vec::new(), None);
    let mut parser = Parser::new(From::Daemon);
    let mut rest = bytes.as_slice();
    while !rest.is_empty() {
        if let Some((stream, left)) = parser.data() {
            let (taken, after) = rest.split_at(left.min(rest.len()));
            match stream {
                Stream::Stdout => stdout.extend_from_slice(taken),
                Stream::Stderr => stderr.extend_from_slice(taken),
                Stream::Stdin => panic!("input from the daemon"),
            }
            parser.took(taken.len());
            rest = after;
        } else {
            let (taken, control) = parser.header(rest).unwrap();
            if let Some(Control::Exit(ended)) = control {
                exit = Some(ended);
            }
            rest = rest.get(taken..).unwrap();
        }
    }
    assert!(parser.may_end(), "the direction ends after its EXIT");
    (stdout, stderr, exit.expect("an EXIT"))
}

async fn stdin(write: &mut TargetWrite, bytes: &[u8]) {
    for chunk in bytes.chunks(u16::MAX.into()) {
        write
            .write_all(&data_header(Stream::Stdin, chunk.len()))
            .await
            .unwrap();
        write.write_all(chunk).await.unwrap();
    }
}

#[tokio::test]
async fn an_exec_reports_its_output_errors_and_status_apart() {
    let (read, mut write) = exec("printf out; printf err >&2; exit 3", None).await;
    write.shutdown().await.unwrap();
    let (stdout, stderr, exit) = finish(read).await;
    assert_eq!(
        (stdout.as_slice(), stderr.as_slice()),
        (&b"out"[..], &b"err"[..])
    );
    assert_eq!(exit, Exit::Status(3));
}

#[tokio::test]
async fn an_exec_reads_its_input_to_the_end() {
    let (read, mut write) = exec("cat", None).await;
    let input: Vec<u8> = (0..1u32 << 20)
        .map(|index| index.to_le_bytes()[1])
        .collect();
    let sent = input.clone();
    let writing = tokio::spawn(async move {
        stdin(&mut write, &sent).await;
        write.shutdown().await.unwrap();
        write
    });
    let (stdout, stderr, exit) = finish(read).await;
    drop(writing.await.unwrap());
    assert!(stdout == input, "{} of {} bytes", stdout.len(), input.len());
    assert_eq!((stderr.len(), exit), (0, Exit::Status(0)));
}

#[tokio::test]
async fn an_exec_in_a_terminal_takes_its_size_and_follows_a_window() {
    let terminal = Terminal::new(120, 40, "xterm-256color".into()).unwrap();
    let (mut read, mut write) = exec(
        "stty size; printf '%s\\n' \"$TERM\"; read line; stty size",
        Some(terminal),
    )
    .await;
    // The size it started with shows before the window changes it.
    let mut shown = Vec::new();
    let mut chunk = [0; 4096];
    while !String::from_utf8_lossy(&shown).contains("xterm-256color") {
        let count = tokio::time::timeout(std::time::Duration::from_secs(20), read.read(&mut chunk))
            .await
            .expect("the terminal shows its size")
            .unwrap();
        assert_ne!(count, 0, "the command ended early: {shown:?}");
        shown.extend_from_slice(chunk.get(..count).unwrap());
    }
    write.write_all(&window(100, 30)).await.unwrap();
    stdin(&mut write, b"go\n").await;
    let (rest, stderr, exit) = finish_after(read, shown).await;
    let screen = String::from_utf8_lossy(&rest);
    assert!(screen.contains("40 120"), "{screen:?}");
    assert!(screen.contains("30 100"), "{screen:?}");
    assert_eq!((stderr.len(), exit), (0, Exit::Status(0)));
}

#[tokio::test]
async fn an_aborted_exec_ends_its_group_and_is_reaped_after() {
    // Neither sleep ends of itself within the wait below, so only the kill ends the group.
    let (read, write) = exec("sleep 600 & sleep 600", None).await;
    let group = match &write {
        TargetWrite::Exec(_, reaper) => reaper.group(),
        TargetWrite::Tcp(_) | TargetWrite::Ssh(..) => panic!("an exec's write half"),
    };
    targets().close((read, write), false);
    // Killed, then reaped: the group's id names no process once both are done. The orphaned
    // sleep is init's to reap, which a loaded machine takes seconds to do.
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while rustix::process::test_kill_process_group(group).is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the aborted command's group ends");
}

#[tokio::test]
async fn a_command_that_leaves_a_process_on_its_terminal_still_exits() {
    let terminal = Terminal::new(80, 24, "xterm".into()).unwrap();
    // The background process keeps the terminal open after the command exited.
    let (read, _write) = exec("sleep 30 & printf done", Some(terminal)).await;
    let (stdout, _, exit) = finish(read).await;
    assert!(
        String::from_utf8_lossy(&stdout).contains("done"),
        "{stdout:?}"
    );
    assert_eq!(exit, Exit::Status(0));
}

#[tokio::test]
async fn a_terminal_past_the_bound_is_refused_with_limit() {
    let targets = targets_of(1);
    let terminal = || Terminal::new(80, 24, "xterm".into()).unwrap();
    let open = |command: &str| {
        Target::Exec(Exec::new(command.as_bytes().to_vec(), Some(terminal())).unwrap())
    };
    let held = targets.connect(open("sleep 30")).await.unwrap();
    assert_eq!(
        targets.connect(open("true")).await.err(),
        Some(merkur_wire::tunnel::flow::ResetCode::Limit)
    );
    targets.close(held, false);
    assert!(
        targets.connect(open("true")).await.is_ok(),
        "a closed terminal frees its place"
    );
    let piped = Target::Exec(Exec::new(b"true".to_vec(), None).unwrap());
    assert!(
        targets.connect(piped).await.is_ok(),
        "the bound is terminals'"
    );
}
