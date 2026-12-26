**Leaving out heartbeats while a session is active: drop it. No rule that saves the browser's pings keeps detection as fast as it is, and the ping's round trip has no substitute. Nothing in the product changed.**

A ping does two jobs. One is to ask whether the path is alive, which other traffic can sometimes answer. The other is to time the empty path, which nothing else does.

## What was tried

`packages/merkur-client/src/session/tests/heartbeat_skip.rs` drives the shipped ladder (`Heartbeat`) and the shipped floor (`Selection`) with a recording's own keys or output at a 74 ms round trip without loss, and cuts the path both ways every 7 ms. The keys go on after the cut. A frame coded against what the browser acknowledged counts as proof of the round trip, as an input's answer does. The rules:

- Under *skip* there is no ping at a tick if something that left since the last tick was answered.
- Under *restart* the 2 s period starts again when what was answered had left.
- Under *input out* there is no ping at a tick while input is unanswered, since its deadline comes no later than the ping's.

"Noticed" is the time from the cut to the first lapsed deadline.

| session | rule | pings sent | noticed, mean | p95 | max | cuts noticed later than today | later by up to | fewest samples in the floor's 10 s |
|---|---|--:|--:|--:|--:|--:|--:|--:|
| typing (`bash-typing-120x40`) | today | 29 | 325 ms | 664 | 1,095 | | | 5 |
| | skip | 0 | 336 | 737 | 1,185 | 396 of 8,043 | 782 ms | 0 |
| | restart | 0 | 336 | 737 | 1,185 | 396 of 8,043 | 782 ms | 0 |
| | input out | 15 | 324 | 668 | 1,095 | 19 of 8,043 | 499 ms | 1 |
| output only (`spinner-120x40`) | today | 15 | 1,173 | 2,078 | 2,176 | | | 5 |
| | skip | 0 | 3,120 | 4,025 | 4,164 | 3,843 of 3,949 | 2,000 ms | 0 |
| | restart | 0 | 2,127 | 2,166 | 2,170 | 3,843 of 3,949 | 1,990 ms | 0 |
| | input out | 15 | 1,173 | 2,078 | 2,176 | 0 | | 5 |
| idle | all four | 20 | 1,165 | 2,074 | 2,176 | 0 | | 5 |

**Why detection cannot hold.** An answer proves the path at the instant the question left. A ping at the tick asks about the tick. If the path dies between the two, today's ping finds out one deadline after the tick, and a browser that sent nothing at the tick has nothing to miss. *Restart* keeps today's worst case (2,170 against 2,176 ms) but turns a wait of anywhere up to 2 s into nearly always the whole 2 s, so the mean rises by 954 ms.

**Why the floor cannot hold.** In the same runs the route slows from 74 to 150 ms part of the way through. Today the floor follows after 8.4 s (typing) and 9.9 s (output). Under *skip* and *restart* it never does while the session stays active, and under *input out* it takes 28.4 s.

## Who uses a ping, a pong or the tick

**The browser's ping (2 s, on each live carrier) and its pongs**

| consumer | what else could serve it |
|---|---|
| The ladder's deadline (`Heartbeat`) | Answered input, or a frame coded against an acknowledged header, but later than today, as above |
| The propagation floor (`path_selection.rs`): the choice between direct and relay, and the floors announced to the daemon | **Nothing.** An input's time can read low, because a host stamps it when its write settles, and a minimum keeps a low sample. A display acknowledgement includes the browser's own work and cadence. The window is defined as five ping rounds |
| The daemon's row re-send interval (`peer_row_resend_interval_ms`), which reads the announced floor on a single carrier too | **Nothing**, as above |
| The frame-grant window (`Demand`) and the snapshot wait (`snapshot_deadline_ms`), which read the 8 s minimum of pong times | **Nothing**, as above |
| `network_rtt_ms` in the keystroke rows | **Nothing**, as above |
| The death of an adopted direct path beside a live relay (`DirectProbe`) | **Nothing**: it compares answers to one ping sent on both |
| The animation clock (`Action::GraphicsClock`) | **Nothing** else carries the daemon's clock |
| The RTO, the RTT readout, the predictor's RTT, the link report's `steadySeq` | Input answered within 14 ms of arriving. Output alone gives no sample |
| The daemon's `record_inbound_activity` | Any display acknowledgement |

**The daemon's ping (first 2 s tick past 5 s, on each carrier) and its pong**

| consumer | what else could serve it |
|---|---|
| `last_ack_at_ms`, which the dead-path sweep and `is_live` read | A display acknowledgement already sets it |
| `rtt_ewma_ms`, the daemon's RTO | Display acknowledgements already feed it |
| `network_rtt_ewma_ms` and its jitter: the planner's quote while a carrier has no transport quote, and the re-send interval before the first announcement | **Nothing.** Acknowledgement times are kept out because they once fed back into the rate limiter |
| The `edge_rtt_us` and `webtransport_rtt_us` gauges, defined as heartbeat only | **Nothing**, as above |

**The ticks themselves.** The quiet-session screen check, the rebind windows, the exhausted-key check, the NAT keepalive and the statistics all ride the daemon's 2 s timer, not its ping. A hidden tab throttles the browser's timer as before under every rule.

## What it could have saved

The untouched build on the 20 light recordings at 60 Hz (`results/heartbeats-60hz.jsonl`; every run ended with 0 diverged, refused and unshown). Shares are of `down`:

| | 74 ms, 0% loss | 74 ms, 3% loss | 10 ms, 0% loss |
|---|--:|--:|--:|
| heartbeats, 18 active recordings | 6.9 to 25.4% | 4.0 to 17.6% | 7.9 to 27.7% |
| of which the daemon's own pings | 0.9 to 3.4% | 0.5 to 2.3% | 1.0 to 3.7% |

- *input out*, the least harmful rule, would leave out 14 of 29 pings in `bash-typing-120x40`: 994 of 19,420 bytes down (5.1%) and 462 of 44,600 up (1.0%). It would save nothing on output alone.
- The daemon's ping is the one whose liveness job is already done by acknowledgements. Leaving it out would save the second row at most, and would freeze the two figures above for as long as the session is active.

## Not verified

- There is no replay with the change, because no rule passed. The replay's own heartbeats are a timer in `small_updates.rs`; it does not run the ladder, so it could not have shown any of this.
- The daemon's detection was read from its code, not measured with the path cut.
- Detection was measured without loss, on one carrier, with an input answered as soon as it arrived. The overdue-input ping was left out, because it does not move the deadline.
- No browser and no live session took part.

Reproduce with `cargo test -p merkur-client --lib -- --ignored --exact session::tests::heartbeat_skip::heartbeat_skip_experiment --nocapture`; `results/heartbeat-skip.txt` is its output.
