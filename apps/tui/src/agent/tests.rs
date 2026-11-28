use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;

use super::hung_up;

#[tokio::test]
async fn a_command_that_closes_its_input_is_not_gone_and_one_that_exits_is() {
    let (agent, mut command) = UnixStream::pair().unwrap();
    let (_read, write) = agent.into_split();
    let mut gone = Box::pin(hung_up(&write).unwrap());
    command.shutdown().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut gone)
            .await
            .is_err(),
        "the end of its input is not the command gone"
    );
    drop(command);
    tokio::time::timeout(Duration::from_secs(5), gone)
        .await
        .expect("a closed connection is the command gone");
}

#[test]
fn a_machine_name_becomes_a_host_name() {
    assert_eq!(super::host_name("Work laptop"), "work-laptop");
    assert_eq!(
        super::host_name("  Ana's MacBook Pro (2)  "),
        "ana-s-macbook-pro-2"
    );
    assert_eq!(super::host_name("box-1.local"), "box-1-local");
}
