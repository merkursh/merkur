//! One lazy CPU worker per graphics owner. Buffers retain their reservations
//! through cancellation and completion queues; the UI never decodes or samples.
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::thread::{self, JoinHandle};

use merkur_image_codec::{Decoder, Header};

use super::*;

static COMPLETED: tokio::sync::Notify = tokio::sync::Notify::const_new();
pub(crate) async fn completed() {
    COMPLETED.notified().await;
}

/// A decoded tile.
pub(super) struct Source {
    pub pixels: Zeroizing<Vec<u8>>,
    pub width: u32,
    pub height: u32,
    pub _storage: Lease,
}
pub(super) enum Prepared {
    Tile {
        key: String,
        source: Source,
    },
    Raster {
        key: RasterKey,
        cancel: Arc<AtomicBool>,
        pixels: Zeroizing<Vec<u8>>,
        storage: Lease,
    },
    Cancelled,
}
pub(super) struct Result {
    pub generation: Arc<AtomicBool>,
    pub prepared: io::Result<Prepared>,
}
enum Job {
    Tile {
        generation: Arc<AtomicBool>,
        key: String,
        object: Object,
        storage: Lease,
    },
    Raster {
        generation: Arc<AtomicBool>,
        cancel: Arc<AtomicBool>,
        key: RasterKey,
        quad: Quad,
        source: Arc<Source>,
        storage: Lease,
    },
}
/// A verified tile as it was transferred. Its reservation ends with its bytes.
pub(super) struct Object {
    pub bytes: Zeroizing<Vec<u8>>,
    pub header: Header,
    pub _storage: Lease,
}
impl Job {
    fn run(self, decoder: &mut Decoder) -> Result {
        match self {
            Self::Tile {
                generation,
                key,
                object,
                storage,
            } => {
                let prepared = if generation.load(Ordering::Acquire) {
                    Ok(Prepared::Cancelled)
                } else {
                    decode(decoder, &object, storage).map(|source| Prepared::Tile { key, source })
                };
                Result {
                    generation,
                    prepared,
                }
            }
            Self::Raster {
                generation,
                cancel,
                key,
                quad,
                source,
                storage,
            } => {
                let cancelled =
                    || generation.load(Ordering::Acquire) || cancel.load(Ordering::Acquire);
                let prepared = if cancelled() {
                    Ok(Prepared::Cancelled)
                } else {
                    match rasterize(&source, &quad, key.rect, cancelled) {
                        Ok(pixels) => Ok(Prepared::Raster {
                            key,
                            cancel,
                            pixels,
                            storage,
                        }),
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                            Ok(Prepared::Cancelled)
                        }
                        Err(error) => Err(error),
                    }
                };
                Result {
                    generation,
                    prepared,
                }
            }
        }
    }
}

pub(super) struct Worker {
    jobs: Option<Sender<Job>>,
    results: Receiver<Result>,
    thread: Option<JoinHandle<()>>,
}
impl Worker {
    pub fn new() -> io::Result<Self> {
        let (jobs, incoming) = mpsc::channel::<Job>();
        let (finished, results) = mpsc::channel();
        let thread = thread::Builder::new()
            .name("merkur-graphics".into())
            .spawn(move || {
                // A panic still wakes the owner; a disconnected channel is an error.
                struct Wake;
                impl Drop for Wake {
                    fn drop(&mut self) {
                        COMPLETED.notify_one();
                    }
                }
                let _wake = Wake;
                let mut decoder = Decoder::new();
                while let Ok(job) = incoming.recv() {
                    if finished.send(job.run(&mut decoder)).is_err() {
                        break;
                    }
                    COMPLETED.notify_one();
                }
            })?;
        Ok(Self {
            jobs: Some(jobs),
            results,
            thread: Some(thread),
        })
    }
    pub fn tile(
        &self,
        generation: Arc<AtomicBool>,
        key: String,
        object: Object,
        storage: Lease,
    ) -> io::Result<()> {
        self.send(Job::Tile {
            generation,
            key,
            object,
            storage,
        })
    }
    pub fn raster(
        &self,
        cancellation: (Arc<AtomicBool>, Arc<AtomicBool>),
        key: RasterKey,
        quad: Quad,
        source: Arc<Source>,
        storage: Lease,
    ) -> io::Result<()> {
        let (generation, cancel) = cancellation;
        self.send(Job::Raster {
            generation,
            cancel,
            key,
            quad,
            source,
            storage,
        })
    }
    fn send(&self, job: Job) -> io::Result<()> {
        self.jobs
            .as_ref()
            .expect("live worker")
            .send(job)
            .map_err(|_| io::Error::other("graphics worker stopped"))
    }
    pub fn receive(&self) -> io::Result<Option<Result>> {
        match self.results.try_recv() {
            Ok(result) => Ok(Some(result)),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(io::Error::other("graphics worker stopped")),
        }
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.jobs.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "a tile's side is at most 258"
)]
fn decode(decoder: &mut Decoder, object: &Object, storage: Lease) -> io::Result<Source> {
    let (width, height) = (object.header.width(), object.header.height());
    let mut pixels = Zeroizing::new(vec![0; width * height * 4]);
    let sound = decoder.decode(&object.bytes, &mut pixels);
    decoder.wipe();
    if !sound {
        return Err(io::Error::other("verified graphics tile does not decode"));
    }
    Ok(Source {
        pixels,
        width: width as u32,
        height: height as u32,
        _storage: storage,
    })
}
