//! Counts what a recorded session really puts on the wire: every UDP datagram of every QUIC
//! connection between the client, the edge and the daemon, while the recording plays.
//!
//! `experiments/small-updates/wire/README.md` says how to run it.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use merkur_sim::client::{Client, Key};
use merkur_sim::shell::{Program, Terminal};
use merkur_sim::trace;
use merkur_sim::world::{Network, World};

/// The recording starts this long after the simulation, once the session has settled.
const START: Duration = Duration::from_secs(12);
/// What `mosh.py` waits after the last instant of a recording.
const AFTER: Duration = Duration::from_millis(1500);

type Chunks = Vec<(Duration, Vec<u8>)>;

fn load(path: &str, magic: &[u8]) -> ((u16, u16), Chunks) {
    let data = std::fs::read(path).unwrap_or_else(|error| panic!("{path}: {error}"));
    assert_eq!(&data[..6], magic, "{path}");
    let word = |at: usize| u16::from_le_bytes([data[at], data[at + 1]]);
    let (mut at, mut chunks) = (10, Vec::new());
    while at < data.len() {
        let us = u64::from_le_bytes(data[at..at + 8].try_into().unwrap());
        let len = u32::from_le_bytes(data[at + 8..at + 12].try_into().unwrap()) as usize;
        chunks.push((
            Duration::from_micros(us),
            data[at + 12..at + 12 + len].to_vec(),
        ));
        at += 12 + len;
    }
    ((word(6), word(8)), chunks)
}

/// A link of `delay` each way, give or take `JITTER` ms: with none, an acknowledgement and the
/// deadline that waits for it fall on the same millisecond, as they do on no real path.
fn network(delay: Duration) -> Network {
    let jitter = Duration::from_micros((number("JITTER", 1.0) * 1000.0) as u64);
    Network {
        min_latency: delay - jitter,
        max_latency: delay + jitter,
        loss: 0.0,
    }
}

/// The key a browser sends for what a terminal was typed.
fn key(bytes: &[u8]) -> Key {
    match bytes {
        b"\r" => Key::Enter,
        b"\x1b" => Key::Functional(0xE000),
        b"\t" => Key::Functional(0xE002),
        b"\x7f" => Key::Functional(0xE003),
        b"\x1b[D" => Key::Functional(0xE006),
        b"\x1b[C" => Key::Functional(0xE007),
        b"\x1b[A" => Key::Functional(0xE008),
        b"\x1b[B" => Key::Functional(0xE009),
        [control @ 1..=26] => Key::Control(char::from(control + 0x60)),
        _ => {
            let mut letters = std::str::from_utf8(bytes).expect("typed text").chars();
            let letter = letters.next().expect("a letter");
            assert_eq!(letters.next(), None, "one key: {bytes:?}");
            Key::Char(letter)
        }
    }
}

fn number(name: &str, default: f64) -> f64 {
    std::env::var(name).map_or(default, |value| value.parse().expect("a number"))
}

#[test]
#[ignore = "replays the recordings CENSUS names"]
fn census() {
    let paths = std::env::var("CENSUS").expect("CENSUS names recordings");
    let (rtt_ms, loss, seed) = (
        number("RTT", 74.0),
        number("LOSS", 0.0),
        number("SEED", 1.0) as u64,
    );
    for path in paths.split(',') {
        let (size, output) = load(path, b"MZPTY1");
        let (_, typed) = load(&path.replace(".mzpty", ".keys"), b"MZKEY1");
        let name = path.rsplit('/').next().unwrap().replace(".mzpty", "");
        // The relay path crosses two links each way.
        let link = Duration::from_micros((rtt_ms * 250.0) as u64);
        let last = output.last().map_or(Duration::ZERO, |chunk| chunk.0);
        let last = typed.last().map_or(last, |key| key.0.max(last));
        let end = START + last + AFTER;
        let chunks: Chunks = output
            .into_iter()
            .map(|(at, bytes)| (START + at, bytes))
            .collect();
        let (_, (frames, statuses, datagrams, hosts)) = merkur_sim::run(seed, move || {
            let terminal = Terminal {
                cols: size.0,
                rows: size.1,
                program: Program::Recording(Arc::new(chunks)),
            };
            let network = network(link);
            let mut world = World::hosting(terminal, seed, network, end + Duration::from_secs(5));
            let server = world.server();
            let shown = Arc::new(std::sync::Mutex::new((0, Vec::new())));
            let seen = Arc::clone(&shown);
            trace::record();
            world.client("browser", async move {
                server.edge_ready().await;
                let node = "00000000-0000-4000-8000-000000000001".to_string();
                let client =
                    Client::connect_sized(Arc::clone(&server), server.account(), true, node, size);
                tokio::time::sleep(START - turmoil::sim_elapsed().unwrap()).await;
                // The path loses `loss` per cent, over its two links.
                merkur_sim::faults::set_loss(1.0 - (1.0 - loss / 100.0).sqrt());
                let before = client.presented().frames;
                for (at, bytes) in typed {
                    let at = (START + at).saturating_sub(link * 2);
                    tokio::time::sleep(at.saturating_sub(turmoil::sim_elapsed().unwrap())).await;
                    client.press(key(&bytes));
                }
                tokio::time::sleep(end - turmoil::sim_elapsed().unwrap()).await;
                let presented = client.presented();
                *seen.lock().unwrap() = (presented.frames - before, presented.statuses);
                client.close().await;
                Ok(())
            });
            world.sim.run().expect("the simulation completes");
            let hosts = ["browser", "edge", "daemon"].map(|host| (world.sim.lookup(host), host));
            let (frames, statuses) = shown.lock().unwrap().clone();
            (frames, statuses, trace::recorded(), hosts)
        });
        let host = |address: std::net::IpAddr| {
            hosts
                .iter()
                .find(|(known, _)| *known == address)
                .map_or("?", |(_, name)| *name)
        };
        // Each direction of each link: packets, UDP bytes, and lost ones.
        let mut legs: BTreeMap<String, (u64, usize, u64)> = BTreeMap::new();
        let mut lines = String::new();
        for datagram in &datagrams {
            if datagram.at < START || datagram.at > end {
                continue;
            }
            let leg = format!(
                "{}>{}",
                host(datagram.source.ip()),
                host(datagram.destination.ip())
            );
            let entry = legs.entry(leg.clone()).or_default();
            entry.0 += 1;
            entry.1 += datagram.len;
            entry.2 += u64::from(datagram.lost);
            lines += &format!(
                "{:.3} {leg} {}-{} {}{}\n",
                (datagram.at - START).as_secs_f64() * 1000.0,
                datagram.source.port(),
                datagram.destination.port(),
                datagram.len,
                if datagram.lost { " LOST" } else { "" },
            );
        }
        if let Ok(directory) = std::env::var("CENSUS_TRACE") {
            std::fs::write(format!("{directory}/{name}-{loss}.trace"), lines).expect("a trace");
        }
        let legs: serde_json::Map<String, serde_json::Value> = legs
            .into_iter()
            .map(|(leg, (packets, udp, lost))| {
                (
                    leg,
                    serde_json::json!({ "packets": packets, "udp": udp, "lost": lost }),
                )
            })
            .collect();
        println!(
            "{}",
            serde_json::json!({ "name": name, "rtt": rtt_ms, "loss": loss, "seed": seed,
                "ms": (end - START).as_millis() as u64, "frames": frames,
                "statuses": statuses, "legs": legs })
        );
    }
}

/// Types a letter every 300 ms into the echoing editor, and times each to the screen that shows
/// it. `OUTAGE` cuts the client from the edge for that many seconds, ten seconds into the typing.
/// With `QUIET` nobody types from two seconds before the cut until its end. `RELAY_DIES` restarts
/// the edge that many seconds into the cut.
#[test]
#[ignore = "times echoes for the environment it is given"]
fn echo() {
    let (rtt_ms, loss, seed) = (
        number("RTT", 74.0),
        number("LOSS", 0.0),
        number("SEED", 1.0) as u64,
    );
    let (outage, keys) = (number("OUTAGE", 0.0), number("KEYS", 100.0) as usize);
    let quiet = outage > 0.0 && number("QUIET", 0.0) > 0.0;
    let relay_dies = number("RELAY_DIES", 0.0);
    let link = Duration::from_micros((rtt_ms * 250.0) as u64);
    let step = Duration::from_millis(300);
    let typed = keys as u32 * step;
    let cut = Duration::from_secs(10);
    let healed = cut + Duration::from_secs_f64(outage);
    let (_, (late, tail)) = merkur_sim::run(seed, move || {
        let terminal = Terminal {
            cols: 120,
            rows: 40,
            program: Program::Editor,
        };
        let network = network(link);
        let mut world = World::hosting(
            terminal,
            seed,
            network,
            START + typed + Duration::from_secs(150),
        );
        let server = world.server();
        let shown = Arc::new(std::sync::Mutex::new((Vec::new(), None)));
        let seen = Arc::clone(&shown);
        world.client("browser", async move {
            server.edge_ready().await;
            let node = "00000000-0000-4000-8000-000000000001".to_string();
            let client =
                Client::connect_sized(Arc::clone(&server), server.account(), true, node, (120, 40));
            tokio::time::sleep(START - turmoil::sim_elapsed().unwrap()).await;
            merkur_sim::faults::set_loss(1.0 - (1.0 - loss / 100.0).sqrt());
            let start = turmoil::sim_elapsed().unwrap();
            let (mut sent, mut late) = (0, Vec::new());
            let mut down = false;
            while late.len() < keys
                && turmoil::sim_elapsed().unwrap() - start < typed + Duration::from_secs(140)
            {
                let now = turmoil::sim_elapsed().unwrap() - start;
                if outage > 0.0 && !down && now >= cut && now < healed {
                    turmoil::partition("browser", "edge");
                    down = true;
                }
                if down && now >= healed {
                    turmoil::repair("browser", "edge");
                    down = false;
                }
                let away = now + Duration::from_secs(2) >= cut && now < healed;
                while sent < keys && now >= sent as u32 * step && !(quiet && away) {
                    client.press(Key::Char(char::from(b'a' + (sent % 26) as u8)));
                    sent += 1;
                }
                let letters = client
                    .presented()
                    .rows
                    .concat()
                    .chars()
                    .filter(char::is_ascii_lowercase)
                    .count();
                while late.len() < letters.min(sent) {
                    late.push((now, now - late.len() as u32 * step));
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            // From the cut's end to the first screen that shows everything typed before it.
            let before = (healed.as_millis() / step.as_millis()) as usize;
            let tail =
                (outage > 0.0).then(|| late.get(before).map(|key| key.0.saturating_sub(healed)));
            *seen.lock().unwrap() = (late.into_iter().map(|key| key.1).collect(), tail);
            merkur_sim::faults::set_loss(0.0);
            client.close().await;
            Ok(())
        });
        if relay_dies > 0.0 {
            world.run_bouncing("edge", START + cut + Duration::from_secs_f64(relay_dies))
        } else {
            world.sim.run()
        }
        .expect("the simulation completes");
        shown.lock().unwrap().clone()
    });
    let mut late: Vec<f64> = late
        .iter()
        .map(|late: &Duration| late.as_secs_f64() * 1e3)
        .collect();
    late.sort_by(f64::total_cmp);
    let at = |share: f64| late.get(((late.len() as f64 - 1.0) * share) as usize);
    println!(
        "{}",
        serde_json::json!({ "echo": "merkur", "rtt": rtt_ms, "loss": loss, "seed": seed, "outage": outage,
            "shown": late.len(), "p50": at(0.5), "p95": at(0.95), "p99": at(0.99), "max": at(1.0), "mean": late.iter().sum::<f64>() / late.len().max(1) as f64,
            "recovered_ms": tail.map(|tail| tail.map(|tail| tail.as_millis() as u64)) })
    );
}
