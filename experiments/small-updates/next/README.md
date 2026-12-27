# What comes after pacing: notes and tools

Notes and tools. What came of them ships: a state past its run's opening has one spare, and an opening is at least four states (`docs/display-invariants.md`, "Delivery is bounded by presentation"). The goal is to send less than Mosh 1.4.0 and be no later than it on every recording, with and without loss, screen for screen and at each program's own pace, and to do it without making anything else worse.

`arms.patch` adds switchable arms to **test builds only** (`git apply experiments/small-updates/next/arms.patch`). `EXP` picks one:

| word | what it does |
|---|---|
| (empty) | the source as it ships |
| `old` | without the spare and with an opening of at least two |
| `unpaced` | no pacing, what `v0.114.2` does |
| `aim=0` | a held state leaves just in time for the browser's next animation frame. `aim=0.45` allows an arrival up to 0.45 of a frame later, which rests on an assumption about the compositor |
| `spares=N` | a row's new content goes again, up to N times, one, two and four aimed frames later, unless it was acknowledged or replaced |
| `gated` | spares only after the path has lost something |
| `nofec` | no parity and no back-to-back copies |
| `hybrid` | parity for a state of several datagrams, spares for one of a single datagram |
| `past`, `bare`, `single` | with `spares`: only past a run's opening, only for a datagram with neither parity nor a copy, only for one without parity |
| `instead` | past the opening the spare takes the back-to-back copy's place |
| `ride=N`, `rideg=N` | rows not yet acknowledged go again with the next new state, never alone; `rideg` only after a loss |
| `lend`, `lend2`, `lend3` | states run ahead of the browser's grants by up to its window; until a grant answers the run; a period after they were due |
| `fold` | spares only for a state that replaced others |
| `floor=N`, `open=N` | at least N states in an opening, N more than the rule |
| `pair=MS` | a second aimed instant, MS before the frame's own |

The browser's part of `aim` is modelled: it reports how early the newest datagram was for its frame, and the daemon learns of it one way later. No clock is shared and no one-way delay is needed.

Other switches: `SMALL_MEASURED=1` gives the daemon the link's true round trip. `SMALL_SHOWN=1` judges an update by the frame that shows it, not by its arrival; any arm that changes when things are sent needs it. `SMALL_OUTAGE=MS` silences the link that long in every half second and `SMALL_JITTER=MS` delays datagrams by up to that much. `MZ_DUMP=FILE` writes every datagram's rows, uncompressed, with its compressed size: `f64` ms, `u32` row count, `u32` compressed payload (0 when it went raw), `u32` length, then the rows in the codec's row layout, all little-endian around the row bytes. `display::credit_loop::small_updates_burst_tail` measures when a burst's last screen shows (`SMALL_OUT`, `TAIL_HZ`, `TAIL_TURN`, `TAIL_BURST`).

## The answer: one spare past the opening

`results/next/spare-tails.txt` and `spare-replays.txt` compare the source as it ships with the branch before (`old`) and with sending everything at once (`unpaced`). In milliseconds until the screen shows an update, 74 ms, 60 Hz, 3% loss, eight seeds, cutoff 0.85:

| recording | p99 / max before | now | everything at once | bytes before | now | everything at once |
|---|--:|--:|--:|--:|--:|--:|
| flood 120x40 | 94 / 144 | 74 / 93 | 96 / 112 | 19,558 | 20,962 | 85,442 |
| flood 200x60 | 76 / 93 | 74 / 78 | 93 / 95 | 44,932 | 44,602 | 198,016 |
| bat 120x40 | 71 / 100 | 71 / 100 | 80 / 96 | 7,053 | 7,374 | 44,974 |
| bat 200x60 | 93 / 135 | 76 / 85 | 78 / 79 | 17,463 | 17,801 | 66,548 |

- **Typing.** Every typing, prompt, editor and status recording, at both sizes, with 0 and 3% loss, on 10, 74 and 200 ms at 60 Hz and 10 and 74 ms at 120 Hz: 400 runs, none later in its mean, p95, p99 or maximum than before or than everything at once. On 10 ms a vim redraw's p99 falls from 29 to 24 ms, which is the longer opening.
- **What it costs.** Without loss at 74 ms and 60 Hz, up to 11% more bytes on heavy output (flood 120x40) and none on typing. On 10 ms the longer opening costs more: bat 4,712 to 8,007 bytes, flood 14,756 to 16,774. Where the round trip is just over a period (10 ms at 120 Hz) nearly every spare leaves before its acknowledgement can come: flood 26,465 to 31,846.
- **What stays.** A lone update that is lost waits a round trip, as it does when everything is sent at once: no datagram follows it, and the daemon cannot know sooner. At 3% loss that is still the p99 of the burst endings (128 ms, the same as everything at once, 134 before). Closing it takes a second datagram for every update, 50 to 70% more bytes for typing.
- **Where it is still later than everything at once.** bat, in the mean by 6 to 9 ms on 74 and 200 ms; without loss its p99 is sooner on 74 ms (68 against 78 at 200x60) and 8 ms later on 200. With 3% loss at 200x60 its p95 is 11 ms later on 74 ms and its p99 18 ms on 200. Of the burst endings without loss on 200 ms, 3 of 96 are later at a cutoff of 0.85 and 46 at 0, all as before.
- **A trap.** A spare carries the screen as it is then. If it could earn a spare of its own, a peer waiting for a grant would be sent a state every period. `without_grants_sustained_output_stops_after_its_free_window` catches it.

## What lost, and why

| idea | result |
|---|---|
| Aim at the browser's frame | Right only if the cutoff is known. Chromium 159 with a software GPU still shows what arrives 0.85 of the way into a frame (`results/next/frame-deadline-chromium.txt`; the older tables assume 0.4 or 0). Aimed for that, a flood on 74 ms gains 6 ms in the mean and 14 at p99, but bat is 3 ms later if the cutoff is 0.4. No browser interface known to us tells a worker its cutoff, so it would ship a guess. |
| Spares for every update | Closes the gap fully (typing max 128 to 56 ms at 3% loss) for 50 to 70% more bytes on typing. |
| Spares only after a loss, in place of copies | 20% fewer bytes under loss, but the first loss is as slow and typing's p99 gets later at a cutoff of 0.4 (64 to 69 ms). |
| Unacknowledged rows ride with the next state | Nearly free, heals the middle of a burst (flood on 200 ms, p99 164 to 135), not its last screen. On typing 5 to 12% more bytes for nothing. The spare covers it. |
| The spare in place of the copy | Fewer bytes, but at 10% loss bat 200x60 goes from 85 to 268 ms at worst. |
| Two spares | Helps only from 10% loss or 30 ms silences, for 3 to 8% more bytes. |
| Spares beside parity | Up to 9% more bytes for 1 to 6 ms at p99; everything at once is later already. |
| Running ahead of grants | A few ms on 74 ms, worse on 10, nothing on 200: luck of the phase. |
| Spares by how many states one replaced | Burst endings that wait a round trip mostly replaced nothing: p99 147 against 78 with a spare for every update. |

Argued, not measured: one repair datagram over several recent states costs what a spare costs (17 bytes of counter and tag against about 5 of content) and heals only when the others arrived, so it wins nothing until states are large, where parity already works. Loss evidence from the other datagrams on the connection adds a few percent to the samples. Sending on the direct and relay path together doubles bytes for the same loss a spare covers, and was not tried.

**Not measured:** a real GPU, a 120 Hz screen, Gecko and an iPhone. `frame-deadline.mjs` needs Chromium's trace events; Gecko would need its profiler's compositor markers and an iPhone a Web Inspector or Instruments trace.

**Two faults in the replay harness, found here.** An empty write, which only wakes the loop, counted as program output, so some runs never started afresh. And with loss 0 only the first seed ran, so tables for silences and jitter rest on one seed. Both are fixed. `results/next/replays.jsonl` and `tails.txt`, and the figures below, are from before.

## Measured before that

In the simulator at 74 ms and 60 Hz. `results/next/tails.txt` has the burst endings, `results/next/replays.jsonl` the recordings (`table.py` prints it; `link` is the outage in ms).

**A setting in the older tables was wrong.** The daemon there believed 20 ms on a 74 ms link, so it sent whole screens twice before the first acknowledgement could come. With the true round trip btop at 120x40 is 7,896 bytes where the table in `REPORT.md` section 12 has 14,414; Mosh sends 8,133. Use `SMALL_MEASURED=1`.

**Aiming helps without loss.** For a flood at 120x40 the mean delay falls from 55.1 to 47.5 ms and the 99th percentile from 74 to 60, for 3% more bytes. For bat the mean falls from 58.3 to 50.6 for 1% fewer. Of 288 burst endings without loss or jitter, on 10, 74 and 200 ms, it shows 2 a frame later than sending everything at once, and 47 sooner; pacing without it shows 51 later. With 6 ms of jitter it shows 9 of 96 later and pacing alone 6. The 99th percentile there is 70 against 79.

**Spares close most of the gap that loss leaves.** At 3% loss the slowest of 384 burst endings falls from 134 to 71 ms with one spare. On the recordings the slowest update falls from about 125 to between 66 and 86 ms with two and no parity.

**Spares cost bytes.** Always on, small updates take 1.6 to 2.7 times the bytes without loss. Gated, they cost nothing until the first loss, and that first loss is as slow as today. Copying a state of many datagrams is far worse than parity (gradient: 449 KB against 186).

**Where Mosh still sends less**, with the true round trip, 120x40, bytes down, Mosh then the branch: idle prompt 2,026 and 3,110; bat 3,673 and 6,942; flood 5,882 and 17,945 (it shows 6 screens of it, we show about three times as many). At 3% loss also btop, 8,711 and 9,276, and the git log, 25,267 and 26,269. Counted as IP packets with 48 bytes each, small updates under loss lose too, because each has a second datagram.

**A lead.** MZ predicts a character from the one before it and mixes nothing. Strong text models mix many longer contexts. How much that is worth here is not measured yet.
