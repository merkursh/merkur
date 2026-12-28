# What comes after pacing: notes and tools

Work in progress. Nothing here ships. The goal is to send less than Mosh 1.4.0 and be no later than it on every recording, with and without loss, screen for screen and at each program's own pace, and to do it without making anything else worse.

`arms.patch` adds switchable arms to **test builds only** (`git apply experiments/small-updates/next/arms.patch`). `EXP` picks one:

| word | what it does |
|---|---|
| (empty) | the branch as it is |
| `unpaced` | no pacing, what `v0.114.2` does |
| `aim=0` | a held state leaves just in time for the browser's next animation frame. `aim=0.45` allows an arrival up to 0.45 of a frame later, which rests on an assumption about the compositor |
| `spares=N` | a row's new content goes again, up to N times, one, two and four aimed frames later, unless it was acknowledged or replaced |
| `gated` | spares only after the path has lost something |
| `nofec` | no parity and no back-to-back copies |
| `hybrid` | parity for a state of several datagrams, spares for one of a single datagram |
| `pair=MS` | a second aimed instant, MS before the frame's own |

The browser's part of `aim` is modelled: it reports how early the newest datagram was for its frame, and the daemon learns of it one way later. No clock is shared and no one-way delay is needed.

Other switches: `SMALL_MEASURED=1` gives the daemon the link's true round trip. `SMALL_SHOWN=1` judges an update by the frame that shows it, not by its arrival; any arm that changes when things are sent needs it. `SMALL_OUTAGE=MS` silences the link that long in every half second and `SMALL_JITTER=MS` delays datagrams by up to that much. `MZ_DUMP=FILE` writes every datagram's rows, uncompressed, with its compressed size: `f64` ms, `u32` row count, `u32` compressed payload (0 when it went raw), `u32` length, then the rows in the codec's row layout, all little-endian around the row bytes. `display::credit_loop::small_updates_burst_tail` measures when a burst's last screen shows (`SMALL_OUT`, `TAIL_HZ`, `TAIL_TURN`, `TAIL_BURST`).

## Measured so far

In the simulator at 74 ms and 60 Hz. `results/next/tails.txt` has the burst endings, `results/next/replays.jsonl` the recordings (`table.py` prints it; `link` is the outage in ms).

**A setting in the older tables was wrong.** The daemon there believed 20 ms on a 74 ms link, so it sent whole screens twice before the first acknowledgement could come. With the true round trip btop at 120x40 is 7,896 bytes where the table in `REPORT.md` section 12 has 14,414; Mosh sends 8,133. Use `SMALL_MEASURED=1`.

**Aiming helps without loss.** For a flood at 120x40 the mean delay falls from 55.1 to 47.5 ms and the 99th percentile from 74 to 60, for 3% more bytes. For bat the mean falls from 58.3 to 50.6 for 1% fewer. Of 288 burst endings without loss or jitter, on 10, 74 and 200 ms, it shows 2 a frame later than sending everything at once, and 47 sooner; pacing without it shows 51 later. With 6 ms of jitter it shows 9 of 96 later and pacing alone 6. The 99th percentile there is 70 against 79.

**Spares close most of the gap that loss leaves.** At 3% loss the slowest of 384 burst endings falls from 134 to 71 ms with one spare. On the recordings the slowest update falls from about 125 to between 66 and 86 ms with two and no parity.

**Spares cost bytes.** Always on, small updates take 1.6 to 2.7 times the bytes without loss. Gated, they cost nothing until the first loss, and that first loss is as slow as today. Copying a state of many datagrams is far worse than parity (gradient: 449 KB against 186).

**Where Mosh still sends less**, with the true round trip, 120x40, bytes down, Mosh then the branch: idle prompt 2,026 and 3,110; bat 3,673 and 6,942; flood 5,882 and 17,945 (it shows 6 screens of it, we show about three times as many). At 3% loss also btop, 8,711 and 9,276, and the git log, 25,267 and 26,269. Counted as IP packets with 48 bytes each, small updates under loss lose too, because each has a second datagram.

**A lead.** MZ predicts a character from the one before it and mixes nothing. Strong text models mix many longer contexts. How much that is worth here is not measured yet.
