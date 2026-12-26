# Fewer screens in the first moments of a burst

**It works: heavy output (`bat`, a flood) at 60 Hz and 74 ms takes 4 to 6 times fewer bytes with 1 ms daemon turns, and 1.3 to 1.4 times fewer with 5 ms turns. The price is up to one frame on the last screen of some bursts, and a wait on a clock.** Without loss or a rate limit that last screen came at most 16.0 ms later on the viewer's grid, and 3.5 ms sooner on average. All of this is a replay in a simulator, not a live session.

## Why a burst cost so much

A new output run is free until the browser has acknowledged one of its datagrams, about a round trip. Free states left as produced, one per daemon turn, for a browser that shows one per frame. In flood-120x40 at 60 Hz, 74 ms and 1 ms turns, about 71 of 88 bursts of datagrams were such states, sent with no grant behind them.

## The rule

1. A run may send as many states at once as the browser's own grant window for the path, `ceil(RTT / period) + 1`.
2. After that a state leaves one presentation period after the newest. Grants that arrived together are spent the same way; the last banked one is spent at once.
3. Output held back when the free window closes is still owed one state, which needs no grant.
4. A key starts the opening again, with one more state for every further key written with it, so echoes leave as produced.

Header-only frames, repair and snapshots do not wait. An echo drawn in more reads than the opening has states (at least two) can wait for one period. No wire format changed.

**It needs a clock.** Rules driven by events alone were measured first. Waiting for a grant, or for the newest state's ACK, held a burst's last screen for up to about a round trip: +59 to +70 ms at 74 ms, +193 to +196 ms at 200 ms. Output going quiet is not an event either, because every daemon turn already drains the queued reads. The clock is the peer's measured presentation period, a deadline in the owner's existing flush schedule.

## Bytes and delay of every write

74 ms, no loss, before → after, milliseconds from a write to the viewer's grid:

| recording | Hz | turn | bytes | p50 | p95 | max |
|---|--:|--:|--:|--:|--:|--:|
| heavy-bat-120x40 | 60 | 1 | 47,272 → 8,288 | 37.0 → 45.6 | 63.6 → 53.0 | 69.6 → 54.0 |
| heavy-bat-200x60 | 60 | 1 | 67,982 → 17,275 | 37.0 → 45.3 | 52.3 → 53.0 | 69.3 → 54.0 |
| heavy-flood-120x40 | 60 | 1 | 81,901 → 19,998 | 41.3 → 45.9 | 76.3 → 53.6 | 86.3 → 59.9 |
| heavy-flood-200x60 | 60 | 1 | 192,064 → 42,807 | 41.4 → 45.4 | 76.1 → 53.4 | 86.1 → 59.8 |
| heavy-bat-120x40 | 60 | 5 | 14,185 → 9,942 | 37.0 → 40.4 | 62.1 → 67.8 | 67.1 → 72.8 |
| heavy-bat-200x60 | 60 | 5 | 19,885 → 14,360 | 37.0 → 42.8 | 62.8 → 52.8 | 67.8 → 52.8 |
| heavy-flood-120x40 | 60 | 5 | 24,976 → 18,799 | 38.9 → 44.0 | 72.3 → 52.6 | 82.3 → 55.9 |
| heavy-flood-200x60 | 60 | 5 | 56,742 → 40,797 | 40.4 → 44.1 | 72.1 → 52.4 | 82.1 → 55.8 |
| heavy-flood-200x60 | 120 | 1 | 207,800 → 74,654 | 39.0 → 41.0 | 83.8 → 45.1 | 93.8 → 49.0 |

- gitlog and gradient keep their frames and delays in all 192 runs, and their bytes in 180; the other 12, gitlog at 10 ms, differ by at most 66 bytes.
- At 200 ms the saving is larger (flood-200x60, 60 Hz, 1 ms turns: 461,031 → 56,796). At 10 ms with 5 ms turns there is little or none, and without loss one recording grows, by 1.0% (flood-200x60 at 120 Hz).
- `diverged`, `refused` and `unshown` are 0 in all 384 runs.

These runs tell the daemon the path's true round trip and period (`SMALL_MEASURED`). With the settings of `REPORT.md`, where it believes 60 Hz and 20 ms, the four recordings go from 34,509, 50,344, 82,410 and 195,866 bytes to 7,188, 8,669, 18,910 and 41,612.

**How long a turn is.** A real shell on a real PTY, through the daemon's reader thread, terminal and flush, with an in-memory carrier: `cat` of 960 KB, `seq 1 200000` and a `find` of 60,000 paths, at both sizes, twice. The median turn was 0.6 to 4.6 ms, the 95th percentile 1.3 to 7.4 ms, the longest 13.1 ms. This turn waits for the encoder, which the daemon's does not, so live turns can be shorter. The whole daemon with a server, an edge and a browser was not run.

## When the last screen of a burst arrives

Milliseconds after the last write, over cold and full grant banks, 1 and 5 ms turns and 8 phases against the display's frames (64 with loss). "Shown" is the display's own frame.

| RTT | loss | Hz | burst | arrives, before → after | added, mean | added, worst | shown, worst | bytes |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 10 | 0% | 60 | 1 | 5.0 → 5.0 | +0.0 | +0.0 | +0.0 | 960 → 970 |
| 10 | 0% | 60 | 5 | 5.0 → 10.1 | +5.1 | +13.0 | +16.7 | 2,321 → 1,300 |
| 10 | 0% | 60 | 20 | 10.9 → 11.0 | +0.2 | +15.5 | +16.7 | 7,768 → 2,245 |
| 10 | 0% | 60 | 100 | 12.4 → 12.4 | +0.0 | +0.0 | +0.0 | 11,606 → 6,005 |
| 10 | 0% | 60 | 300 | 12.4 → 12.4 | +0.0 | +0.0 | +0.0 | 20,780 → 15,095 |
| 74 | 0% | 60 | 1 | 37.0 → 37.0 | +0.0 | +0.0 | +0.0 | 532 → 557 |
| 74 | 0% | 60 | 5 | 37.0 → 37.0 | +0.0 | +0.0 | +0.0 | 1,751 → 1,836 |
| 74 | 0% | 60 | 20 | 37.0 → 38.0 | +1.0 | +2.0 | +0.0 | 8,135 → 3,114 |
| 74 | 0% | 60 | 100 | 57.3 → 45.3 | -12.0 | +10.0 | +16.7 | 34,245 → 7,482 |
| 74 | 0% | 60 | 300 | 58.4 → 45.1 | -13.3 | +0.0 | +0.0 | 42,296 → 17,388 |
| 74 | 0% | 120 | 1 | 37.0 → 37.0 | +0.0 | +0.0 | +0.0 | 515 → 552 |
| 74 | 0% | 120 | 5 | 37.0 → 37.0 | +0.0 | +0.0 | +0.0 | 1,756 → 1,844 |
| 74 | 0% | 120 | 20 | 37.0 → 40.5 | +3.5 | +7.0 | +8.3 | 8,113 → 5,050 |
| 74 | 0% | 120 | 100 | 54.5 → 43.3 | -11.2 | +8.0 | +8.3 | 35,944 → 13,467 |
| 74 | 0% | 120 | 300 | 47.7 → 40.8 | -6.8 | +0.0 | +0.0 | 51,181 → 31,460 |
| 74 | 3% | 60 | 1 | 41.0 → 42.2 | +1.2 | +148.0 | +150.0 | 794 → 720 |
| 74 | 3% | 60 | 5 | 39.8 → 40.4 | +0.6 | +74.0 | +66.7 | 2,486 → 2,298 |
| 74 | 3% | 60 | 20 | 37.9 → 39.2 | +1.3 | +76.0 | +83.3 | 11,362 → 3,899 |
| 74 | 3% | 60 | 100 | 57.2 → 46.3 | -10.8 | +84.0 | +83.3 | 47,469 → 9,537 |
| 74 | 3% | 60 | 300 | 58.0 → 46.1 | -11.9 | +50.0 | +50.0 | 60,817 → 23,441 |
| 200 | 0% | 60 | 1 | 100.0 → 100.0 | +0.0 | +0.0 | +0.0 | 528 → 820 |
| 200 | 0% | 60 | 5 | 100.0 → 100.0 | +0.0 | +0.0 | +0.0 | 1,759 → 2,042 |
| 200 | 0% | 60 | 20 | 100.0 → 104.8 | +4.8 | +10.0 | +16.7 | 8,091 → 5,998 |
| 200 | 0% | 60 | 100 | 100.0 → 114.0 | +14.0 | +16.0 | +16.7 | 43,217 → 12,040 |
| 200 | 0% | 60 | 300 | 165.1 → 107.8 | -57.3 | +0.1 | +0.0 | 95,564 → 20,617 |
| 74, 2 Mbit/s | 0% | 60 | 20 | 57.0 → 41.1 | -15.9 | 0.0 | 0.0 | 8,442 → 3,117 |
| 74, 2 Mbit/s | 0% | 60 | 100 | 102.1 → 45.2 | -56.9 | 0.0 | 0.0 | 33,713 → 7,477 |
| 74, 2 Mbit/s | 0% | 60 | 300 | 47.9 → 48.2 | +0.2 | +7.9 | +16.7 | 41,432 → 17,375 |

The slow link is a plain queue without congestion control. Every last screen arrived in every case. Bursts of 1 ms were never later without loss.

## What got worse

- The middle of a flood: the median write is up to about 9 ms later, because screens the browser would not have shown are no longer sent.
- At 200 ms without loss, the 95th percentile of a flood's writes is up to 16 ms later.
- **With 3% loss some tails are later**, most likely because fewer states follow a lost one; that cause was not tested. In the heavy recordings (mean of three seeds) the worst are bat-200x60 at 200 ms, maximum 101 → 188, and flood-120x40 at 200 ms and 120 Hz, 95th percentile 108 → 170. In the burst runs single cases came up to 148 ms later and others up to 74 ms sooner; per row the mean moved by -11.9 to +4.1 ms.
- Two of 40 light runs changed: status-clock-200x60 with a turn per write (6,563 → 8,287 bytes, maximum 37 → 54) and vim-motions-200x60 with 1 ms turns (9,822 → 9,925, maximum 37 → 53). In the first, rows held at the first draw leave in one larger state. The other 38 are the same.

## Not verified

A real browser, a real network, congestion control on a slow link, a direct path and CI's live transport tests.

## Data

`results/bursts/` has one line per run, and `harness/bursts.py` prints the tables. "Before" is the same test build with the new rule off; it repeated the byte counts of `REPORT.md` exactly.

```sh
SMALL_MEASURED=1 SMALL_HZ=60 SMALL_TURN_MS=1 harness/replay.sh TEST_BINARY OUT.jsonl
SMALL_OUT=OUT.jsonl TEST_BINARY --ignored --exact display::credit_loop::small_updates_burst_tail
SMALL_COMMAND='seq 1 200000' TEST_BINARY --ignored --exact display::credit_loop::small_updates_pty_turns --nocapture
```
