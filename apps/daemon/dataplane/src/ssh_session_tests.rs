use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, Msg};
use russh::keys::PublicKeyOrCertificate;
use russh::{Channel, ChannelMsg};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::serve_on;

/// A client that takes any host key: the flow, not the key, authenticates the machine.
struct Client;

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

async fn connected() -> client::Handle<Client> {
    let (server, client_end) = tokio::io::duplex(1 << 20);
    tokio::spawn(serve_on(server, "/bin/sh".into()));
    let mut session =
        client::connect_stream(Arc::new(client::Config::default()), client_end, Client)
            .await
            .expect("the client connects");
    assert!(
        session.authenticate_none("anyone").await.unwrap().success(),
        "the none method is accepted"
    );
    session
}

/// A channel's output, errors and exit status, to its close.
async fn finish(mut channel: Channel<Msg>) -> (Vec<u8>, Vec<u8>, Option<u32>) {
    let (mut stdout, mut stderr, mut status) = (Vec::new(), Vec::new(), None);
    tokio::time::timeout(Duration::from_secs(20), async {
        while let Some(message) = channel.wait().await {
            if let ChannelMsg::Data { data } = &message {
                stdout.extend_from_slice(data);
            } else if let ChannelMsg::ExtendedData { data, ext: 1 } = &message {
                stderr.extend_from_slice(data);
            } else if let ChannelMsg::ExitStatus { exit_status } = message {
                status = Some(exit_status);
            }
        }
    })
    .await
    .expect("the channel closes");
    (stdout, stderr, status)
}

#[tokio::test]
async fn a_command_reports_its_output_errors_and_status() {
    let session = connected().await;
    let channel = session.channel_open_session().await.unwrap();
    channel
        .exec(true, "printf out; printf err >&2; exit 3")
        .await
        .unwrap();
    channel.eof().await.unwrap();
    let (stdout, stderr, status) = finish(channel).await;
    assert_eq!(
        (stdout.as_slice(), stderr.as_slice()),
        (&b"out"[..], &b"err"[..])
    );
    assert_eq!(status, Some(3));
}

#[tokio::test]
async fn a_command_reads_its_input_to_the_end() {
    let session = connected().await;
    let channel = session.channel_open_session().await.unwrap();
    channel.exec(true, "cat").await.unwrap();
    let input: Vec<u8> = (0..1u32 << 20)
        .map(|index| index.to_le_bytes()[1])
        .collect();
    let (reading, writing) = channel.split();
    let sent = input.clone();
    let sending = tokio::spawn(async move {
        writing.data(&sent[..]).await.unwrap();
        writing.eof().await.unwrap();
        writing
    });
    let mut reading = reading;
    let mut stdout = Vec::new();
    let mut status = None;
    tokio::time::timeout(Duration::from_secs(20), async {
        while let Some(message) = reading.wait().await {
            if let ChannelMsg::Data { data } = &message {
                stdout.extend_from_slice(data);
            } else if let ChannelMsg::ExitStatus { exit_status } = message {
                status = Some(exit_status);
            }
        }
    })
    .await
    .expect("the channel closes");
    drop(sending.await.unwrap());
    assert!(stdout == input, "{} of {} bytes", stdout.len(), input.len());
    assert_eq!(status, Some(0));
}

#[tokio::test]
async fn a_command_in_a_terminal_takes_its_size() {
    let session = connected().await;
    let channel = session.channel_open_session().await.unwrap();
    channel
        .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[])
        .await
        .unwrap();
    channel
        .exec(true, "stty size; printf '%s\\n' \"$TERM\"")
        .await
        .unwrap();
    let (stdout, _, status) = finish(channel).await;
    let screen = String::from_utf8_lossy(&stdout);
    assert!(screen.contains("40 120"), "{screen:?}");
    assert!(screen.contains("xterm-256color"), "{screen:?}");
    assert_eq!(status, Some(0));
}

#[tokio::test]
async fn a_local_forward_reaches_the_loopback_and_nothing_else() {
    let echo = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = echo.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut stream, _) = echo.accept().await.unwrap();
        let (mut read, mut write) = stream.split();
        let _echoed = tokio::io::copy(&mut read, &mut write).await;
    });
    let session = connected().await;
    let channel = session
        .channel_open_direct_tcpip("127.0.0.1", port.into(), "127.0.0.1", 0)
        .await
        .unwrap();
    let mut stream = channel.into_stream();
    stream.write_all(b"through ssh").await.unwrap();
    let mut echoed = [0; 11];
    stream.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"through ssh");
    assert!(
        session
            .channel_open_direct_tcpip("10.0.0.1", 22, "127.0.0.1", 0)
            .await
            .is_err(),
        "a forward off the machine is refused"
    );
}

#[tokio::test]
async fn input_still_reaches_a_command_that_closed_its_output() {
    let session = connected().await;
    let channel = session.channel_open_session().await.unwrap();
    channel
        .exec(
            true,
            "exec 1>&- 2>&-; read line; test \"$line\" = go && exit 7; exit 1",
        )
        .await
        .unwrap();
    let (mut reading, writing) = channel.split();
    // The command's output ends before its input arrives.
    let mut status = None;
    let sending = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        writing.data(&b"go\n"[..]).await.unwrap();
        writing.eof().await.unwrap();
    };
    let receiving = async {
        while let Some(message) = reading.wait().await {
            if let ChannelMsg::ExitStatus { exit_status } = message {
                status = Some(exit_status);
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        tokio::join!(sending, receiving)
    })
    .await
    .expect("the channel closes");
    assert_eq!(
        status,
        Some(7),
        "the command took its input and exited as it chose"
    );
}
