//! probe PORT PLAN: a WebTransport server with the edge's transport settings that sends what PLAN
//! says it did: `edge` rows [ms, connection, kind, bytes]. Prints the certificate hash first.
use std::time::Duration;
use wtransport::quinn;
use wtransport::{Endpoint, Identity, ServerConfig};

fn env(name: &str, default: u64) -> u64 { std::env::var(name).map_or(default, |v| v.parse().unwrap()) }

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let plan: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&args[2]).unwrap()).unwrap();
    let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
    println!("{}", serde_json::to_string(&identity.certificate_chain().as_slice()[0].hash().as_ref().to_vec()).unwrap());
    let mut t = wtransport::config::QuicTransportConfig::default();
    t.initial_rtt(Duration::from_millis(100))
        .datagram_send_buffer_size(64 * 1024)
        .datagram_receive_buffer_size(Some(64 * 1024))
        .keep_alive_interval(Some(Duration::from_secs(env("KEEP", 4))))
        .max_idle_timeout(Some(quinn::IdleTimeout::try_from(Duration::from_secs(30)).unwrap()));
    let mut a = quinn::AckFrequencyConfig::default();
    a.max_ack_delay(Some(Duration::from_millis(5)));
    let env = |n: &str, d: u64| std::env::var(n).map_or(d, |v| v.parse().unwrap());
    t.max_ack_delay(Duration::from_millis(env("ACKD", 100)));
    t.ack_frequency_config(Some(a));
    let mut config = ServerConfig::builder()
        .with_bind_address(format!("127.0.0.1:{}", args[1]).parse().unwrap())
        .with_custom_transport(identity, t).build();
    let _ = &mut config;
    let server = Endpoint::server(config).unwrap();
    loop {
        let incoming = server.accept().await;
        let plan = plan.clone();
        tokio::spawn(async move {
            let Ok(request) = incoming.await else { return };
            let index: u64 = request.path().trim_start_matches('/').parse().unwrap();
            let conn = std::sync::Arc::new(request.accept().await.unwrap());
            let c = conn.clone();
            let (go, mut gone) = tokio::sync::mpsc::unbounded_channel();
            tokio::spawn(async move {
                while let Ok(mut stream) = c.accept_uni().await {
                    let go = go.clone();
                    tokio::spawn(async move {
                        let mut buf = [0; 65536];
                        while let Ok(Some(_)) = stream.read(&mut buf).await { let _ = go.send(()); }
                    });
                }
            });
            let c = conn.clone();
            tokio::spawn(async move { while c.receive_datagram().await.is_ok() {} });
            let mut stream = conn.open_uni().await.unwrap().await.unwrap();
            stream.write_all(&[0]).await.unwrap();
            gone.recv().await;
            // The page's clock runs one link ahead of this one.
            let zero = tokio::time::Instant::now() - Duration::from_millis(19);
            let before = conn.quic_connection().stats();
            for row in plan["edge"].as_array().unwrap() {
                if row[1].as_u64().unwrap() != index { continue; }
                tokio::time::sleep_until(zero + Duration::from_secs_f64(row[0].as_f64().unwrap() / 1000.0)).await;
                let bytes = vec![7u8; row[3].as_u64().unwrap() as usize];
                if row[2] == "D" { let _ = conn.send_datagram(bytes); } else { let _ = stream.write_all(&bytes).await; }
            }
            tokio::time::sleep_until(zero + Duration::from_secs_f64(plan["end"].as_f64().unwrap() / 1000.0)).await;
            let after = conn.quic_connection().stats();
            eprintln!("connection {index}: acks in {} out {}, datagrams in {} out {}, udp in {} out {}",
                after.frame_rx.acks - before.frame_rx.acks, after.frame_tx.acks - before.frame_tx.acks,
                after.frame_rx.datagram - before.frame_rx.datagram, after.frame_tx.datagram - before.frame_tx.datagram,
                after.udp_rx.datagrams - before.udp_rx.datagrams, after.udp_tx.datagrams - before.udp_tx.datagrams);
            conn.closed().await;
        });
    }
}
