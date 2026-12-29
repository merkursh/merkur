//! Fits what every tile starts from to a set of tiles and writes `src/start.bin`.
//!
//! ```sh
//! cargo run --release -p merkur-image-codec --example train -- out.bin tiles/*.rgba
//! ```
//!
//! Each input is one full tile, 258x258 pixels of straight-alpha RGBA. Weights are fitted
//! once; then every round encodes all tiles from the last round's probabilities and counts
//! what was coded. The result depends on
//! the tiles and the encoder alone, so the same inputs give the same file.

use merkur_image_codec::{MAX_SIDE, Observations, encoder_from, first_start};
use std::sync::atomic::{AtomicUsize, Ordering};

/// The counts settle after the third round.
const ROUNDS: usize = 4;

fn main() -> std::io::Result<()> {
    let mut arguments = std::env::args_os().skip(1);
    let Some(target) = arguments.next() else {
        return Err(std::io::Error::other(
            "usage: train <out.bin> <tile.rgba>...",
        ));
    };
    let tiles = arguments
        .map(std::fs::read)
        .collect::<Result<Vec<_>, _>>()?;
    let workers = std::thread::available_parallelism()?.get();
    let shaped: Vec<_> = tiles
        .iter()
        .map(|tile| ((MAX_SIDE, MAX_SIDE), &tile[..]))
        .collect();
    let mut start = first_start(&shaped);
    for round in 0..ROUNDS {
        let next = AtomicUsize::new(0);
        let (counts, bytes) = std::thread::scope(|scope| {
            let work = || {
                let mut encoder = encoder_from(&start);
                let mut counts = Observations::default();
                let mut bytes = 0;
                while let Some(tile) = tiles.get(next.fetch_add(1, Ordering::Relaxed)) {
                    bytes += counts.observe(&mut encoder, (MAX_SIDE, MAX_SIDE), tile);
                }
                (counts, bytes)
            };
            let workers: Vec<_> = (0..workers).map(|_| scope.spawn(work)).collect();
            let mut sum = (Observations::default(), 0);
            for worker in workers {
                let (counts, bytes) = worker.join().expect("a worker does not panic");
                sum.0.add(&counts);
                sum.1 += bytes;
            }
            sum
        });
        eprintln!("round {round}: {bytes} bytes from {} tiles", tiles.len());
        start = counts.improve(&start);
    }
    std::fs::write(target, start)
}
