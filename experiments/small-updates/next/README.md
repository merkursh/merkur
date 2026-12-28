# What comes after pacing: notes and tools

When should each state leave the daemon, and what should protect it, so that no update is later than sending everything at once, with or without loss, for the fewest bytes? What came of it ships (`docs/display-invariants.md`, "Delivery is bounded by presentation").

`arms.patch` adds switchable arms to **test builds only** (`git apply experiments/small-updates/next/arms.patch`). `EXP` picks one:

| word | what it does |
|---|---|
| (empty) | the source as it ships |
| `hold=MS` | how long input waits for its echo to state it, which was 1 ms in these runs |
| `noecho` | no spare for the state that answers input |
| `within=F` | that spare leaves within this share of the re-send deadline, instead of half; 1 leaves it a period |
| `gain=F` | output's spare only where it leaves F periods before the re-send deadline |
| `margin` | the re-send deadline is at least 1 ms past the round trip |
| `counted` | a flush that only repeats rows counts as a state |
| `old` | no spare past the opening |
| `keyed`, `first` | no opening count: a run a key started leaves as produced for a period; every run does |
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

`prior` in the results is `hold=0,noecho,floor=4,counted`, the branch at `fe584a28`; `old` is `old,hold=0,counted`, the branch at `d70987d`; `all` is `unpaced,hold=0,counted`; `four` is `floor=4`. All but `now` carry the fix for typed spaces below.

The browser's part of `aim` is modelled: it reports how early the newest datagram was for its frame, and the daemon learns of it one way later. No clock is shared and no one-way delay is needed.

Other switches: `SMALL_MEASURED=1` gives the daemon the link's true round trip. `SMALL_SHOWN=1` judges an update by the frame that shows it, not by its arrival; any arm that changes when things are sent needs it. `SMALL_OUTAGE=MS` silences the link that long in every half second and `SMALL_JITTER=MS` delays datagrams by up to that much. `MZ_DUMP=FILE` writes every datagram's rows, uncompressed, with its compressed size: `f64` ms, `u32` row count, `u32` compressed payload (0 when it went raw), `u32` length, then the rows in the codec's row layout, all little-endian around the row bytes. `display::credit_loop::small_updates_burst_tail` measures when a burst's last screen shows (`SMALL_OUT`, `TAIL_HZ`, `TAIL_TURN`, `TAIL_BURST`).

## The answer

Four rules, no change of the wire:

1. **One state per frame after a short opening.** The opening is what the browser's grants allow, at least two states; then a state leaves once per presentation period.
2. **One spare for a state nothing follows.** A state past the opening that left with neither parity nor a copy goes again a period later, unless acknowledged or replaced.
3. **One datagram answers a key, not two.** The echo says that the input arrived. A frame or ACK that only says so waits one timer step (1 ms) for it.
4. **The echo gets the datagram that saved.** It has one spare too, a period later and at the latest halfway to its re-send deadline.

A spare is a repair: it takes no place in the opening and spends no grant.

**Delay.** Payload replays, 74 ms, 60 Hz, 3% loss, eight seeds, cutoff 0.85, ms until the screen shows an update (`results/next/replays.txt`; `d70987d` is the branch before any spare):

| recording | p99 / max `d70987d` | now | everything at once |
|---|--:|--:|--:|
| flood 120x40 | 94 / 144 | 75 / 93 | 96 / 112 |
| flood 200x60 | 76 / 93 | 74 / 78 | 93 / 95 |
| bat 120x40 | 71 / 100 | 71 / 100 | 80 / 96 |
| bat 200x60 | 93 / 135 | 76 / 85 | 78 / 79 |

Typing, prompts and the git log, 3% loss, 24 seeds, paired (`results/next/typing-loss.txt`): on 10, 20, 30, 74 and 200 ms at 60 Hz and 10 and 74 ms at 120 Hz no mean, p95, p99 or maximum is later than before beyond its error. The slowest echo of a typing run is sooner on average, on 74 ms by 9 to 33 ms and on 200 by 21 to 83. With silences of 10 ms instead of loss nothing is later either. Without loss no recording's delay is later than before on 1, 10, 74 or 200 ms, nor any of `heldout/` on 10 and 20. Beside bat, everything at once is still sooner on 10 ms, as it was before the spares: bash at 120x40 has a slowest update of 24 ms against 29, vim at 200x60 24 against 32 (p99 24 against 29), and a flood's mean and tail are up to 3 ms sooner. An opening of four closes that for bash and vim, at the price below.

**What crosses the network.** IP bytes and packets between edge and browser, 74 ms, 120x40 (`results/next/packets.txt`, more recordings there). Before is `fe584a28`; for typing it sends what everything at once sends. Now is `c676f13`, whose opening held at least four states and whose re-send deadline was at least 1 ms past the round trip. It was not measured again since: at 74 ms the opening is the same, and the replay without that millisecond sends 0 to 4% more bytes on a 0.1 ms clock with up to 1 ms of jitter.

| recording, loss | down before | down now | down, all at once | up before | up now | up, all at once |
|---|--:|--:|--:|--:|--:|--:|
| bash, 0% | 81,961 (957) | 72,001 (785) | 81,961 (957) | 128,408 (1,449) | 119,836 (1,282) | 128,408 (1,449) |
| bash, 3% | 103,813 (1,001) | 95,088 (856) | 103,813 (1,001) | 148,918 (1,570) | 139,544 (1,466) | 148,918 (1,570) |
| nvim, 0% | 70,219 (612) | 60,739 (552) | 70,219 (612) | 108,807 (1,113) | 103,537 (1,037) | 108,807 (1,113) |
| vim, 0% | 33,324 (324) | 28,331 (273) | 33,324 (324) | 51,588 (548) | 47,564 (490) | 51,588 (548) |
| git log, 0% | 49,496 (164) | 44,326 (138) | 49,496 (164) | 27,121 (275) | 25,686 (250) | 27,121 (275) |
| bat, 0% | 11,683 (21) | 11,676 (21) | 103,844 (107) | 2,822 (29) | 2,843 (29) | 13,295 (83) |
| flood, 0% | 31,520 (38) | 31,479 (38) | 110,212 (109) | 4,416 (42) | 4,328 (41) | 12,138 (73) |

That simulator has the real QUIC, 1 ms of jitter and four seeds, and was built with the branch that packs the wire, so these are not this branch's absolute numbers. Its source is not here.

**What got worse.**
- Payload of typing without loss, where the replay's clock hides the double sends of the re-send deadline: an echo's spare carries a row where the frame it saves carried 26 bytes. 1 to 15% more on most recordings, 22 to 34% on nvim and the git log, from 10 ms up. On 1 ms the ACK comes before the spare and typing takes 4 to 35% less, the git log the same. With 3% loss typing takes 15 to 42% less, because copies are half as many.
- Bursts take up to 22% more payload than before the spares, for their spares.
- A key that draws nothing is confirmed up to 1 ms later, and the resend timer's sample may hold that millisecond.
- bat is still later than everything at once in the mean, by 6 to 10 ms on 74 and 200 ms, and on 200 ms at p99 by 12 to 24 ms.

## Why each number is what it is

**Two states at least in an opening, or four.** Two is the browser's own least window. Four is what a redraw takes: `redraws.py` counts owner turns per redraw, what a program writes less than a period apart. In `recordings/` all take at most 3, in `heldout/` 99.79% take at most 4 (the longest 7), in `training/` 99.93% (the longest 5). It matters only where the grants allow fewer, below three periods of round trip: at 60 Hz up to 33 ms, at 120 Hz up to 17. No loss, 60 Hz, 10 ms, bytes and p99 / max in ms (`results/next/replays.txt`):

| recording | two (ships) | four |
|---|--:|--:|
| bat 120x40 | 4,712, 28 / 28 | 8,007, 28 / 28 |
| bat 200x60 | 6,229, 28 / 28 | 7,603, 28 / 28 |
| flood 120x40 | 14,756, 29 / 31 | 16,774, 28 / 29 |
| flood 200x60 | 34,844, 29 / 31 | 39,117, 28 / 29 |
| vim 200x60 | 8,747, 29 / 32 | 8,979, 24 / 24 |
| visidata 120x40, held out | 9,251, 36 / 37 | 11,618, 23 / 24 |
| lynx 200x60, held out | 3,472, 25 / 25 | 3,465, 20 / 20 |
| micro 200x60, held out | 16,164, 24 / 24 | 23,121, 24 / 24 |

On 20 ms the slowest update of lynx, micro, nano and ranger is 6 to 16 ms sooner with four, on one or both sizes. On 30 ms four has one worse: visidata at 200x60, 34 against 49. With 3% loss vim at 200x60 is 5 to 9 ms sooner at p99. So four makes some redraws up to a frame sooner than they have ever been with pacing, for up to 70% more bytes on a burst. Two is no later than before on anything, for none of them. The branch ships two; four is one constant (`opening_states`). The rule without a number, leave everything as produced for a period (`first`), costs 1.4 to 2.7 times the bytes on bursts.

**A key as the signal for more.** The daemon knows which output follows an input, so only that could leave as produced (`keyed`). In the recordings bat and the flood have no key before them, and there it sends what two sends. In use an Enter starts them. With one added 3 ms before, 10 ms, 60 Hz, no loss, bytes and p99 in ms:

| | two | four | `keyed` |
|---|--:|--:|--:|
| bat 200x60 | 7,506, 28 | 8,829, 28 | 20,420, 28 |
| flood 120x40 | 14,824, 29 | 16,753, 28 | 28,643, 28 |

It also leaves redraws that begin more than a period after the key as late as two does. On `heldout/` at 20 ms the slowest update of lynx at 200x60 is 26 ms with four and 42 with two, three or `keyed`, and of ranger at 120x40 29 and 38. So the key is no signal for it: it costs the bytes and misses the redraws.

**A spare just before the ACK.** Where the re-send deadline is little more than a period away, output's spare saves little (`gain=F`: only if it leaves F periods sooner). 30 seeds at 3% loss. Leaving out one that would save a fifth of a period (20 ms at 60 Hz, 10 ms at 120 Hz) takes up to 14% off the bytes, and makes a flood 1.1 ms (±0.3) later in the mean and bat 0.1 (±0.1). Leaving out one that would save half a period (25 ms at 60 Hz) makes bat's p99 11 to 12 ms later. Both cost delay, so every one is sent.

**No margin on the re-send deadline.** On a path without jitter it falls on the millisecond of the ACK and sometimes wins, so one step of the timer more (`margin`) looked free. It is not: the second write of a key's redraw has no spare, and lost, it showed that much later, often in the next frame. The git log on 30 ms at 3% loss had its slowest update 7.6 ms later (±2.5, 200 seeds), and 1.1 (±1.7) without the margin. With the spares the margin saved almost nothing: 0 to 0.4% on bash and 0 to 4% on vim and the git log, on a 0.1 ms clock with up to 1 ms of jitter.

**5 ms for the echo.** The replays answer a key at once, so they say little about this number: 1, 4 and 17 ms give nvim 439, 417 and 408 datagrams. Real programs on this machine while it was idle, from a key to the first output (`harness/echo_delay.py`, two runs, and vim and nvim again on two of this repository's files): bash, nano, node and Python take 0.3 to 0.7 ms in the median, vim 0.9 to 1.3 and nvim 1.1 to 1.3. vim is past 1 ms with 14 to 97% of its keys and nvim with 86 to 97%. Two of about 900 keys took longer than 5 ms, 11 and 25. While a compiler ran beside them both editors were faster, 6 to 14% past 1 ms: the processor was awake. A longer wait comes close to the 40 ms after which a browser sends its input again on a 27 ms path.

**Half the re-send deadline.** On 10 ms the deadline is 11 ms and a period is 17, so a spare a period later never left. Typing's slowest echo at 3% loss was then 2.5 to 3.2 ms later than before (40 seeds, two standard errors 1.6 to 1.8, at `c676f13`). With half it is level or sooner. A spare 1 ms after the echo is as good against single losses and worse against silences: on 74 ms it loses what the spare gained.

**The hold alone** saves the bytes without the spare, but at 3% loss the slowest echoes come 16 to 34 ms later on 74 ms: a lost echo had more datagrams beside it before.

## The lone lost update

An update that answers no key, is not past an opening and has nothing after it waits a round trip when lost, as it does when everything is sent at once. Could it ride in a datagram that leaves anyway? `riders.py` looks for one, heartbeats not counted. Of the last updates before a silence, 0 to 0.4% have one within a frame, 2 to 10% within two and 3 to 13% within three. Before the update would go again by itself: 1 to 10% on 30 ms, 7 to 18% on 74, 77 to 83% on 200. There is none in time, except on long paths. Riding (`ride=1`) at 3% loss made no maximum measurably sooner in 40 seeds and cost 4 to 11 points of typing's bytes. A spare for every such update would close it, for a second datagram each.

## What lost, and why

| idea | result |
|---|---|
| Aim at the browser's frame | Right only if the cutoff is known. Aimed at the start of a frame, a flood on 74 ms gains 4 to 5 ms in the mean if the browser stops there or at 0.4 of the frame, and loses 5 if it takes arrivals until 0.85, as Chromium 159 with a software GPU does (`results/next/frame-deadline-chromium.txt`). The same browser headless stops at 0.7: its messages take 4 to 5 ms to the compositor, not 1. bat gains 8 at 0 and loses 1 to 2 at 0.4 and 0.85. No browser interface known to us tells a worker its cutoff, so it would ship a guess. |
| Spares for every update | Closes the gap of burst endings (p99 at 3% loss 128 to 78 ms with `aim`), for a second datagram with each lone update, a spinner's and a clock's too. |
| A back-to-back copy of every echo | The bytes of a spare. On a 50 ms round trip it heals a single loss sooner (1% loss, slowest echo 50 ms against 67), but not one that takes both (5% loss, 101 ms against 69). |
| Spares only after a loss, in place of copies | 20% fewer bytes under loss, but the first loss is as slow and typing's p99 gets later at a cutoff of 0.4 (64 to 69 ms). |
| Unacknowledged rows ride with the next state | Heals the middle of a burst (flood on 200 ms, p99 164 to 135), not its last screen. On typing 4 to 11 points more bytes for nothing. The spare covers it. |
| The spare in place of the copy | Fewer bytes, but at 10% loss bat 200x60 goes from 85 to 268 ms at worst. |
| Two spares | Helps only from 10% loss or 30 ms silences, for 3 to 8% more bytes. |
| Spares beside parity | Up to 9% more bytes for 1 to 6 ms at p99; everything at once is later already. |
| Running ahead of grants | A few ms on 74 ms, worse on 10, nothing on 200: luck of the phase. |
| Spares by how many states one replaced | Burst endings that wait a round trip mostly replaced nothing: p99 147 against 78 with a spare for every update. |

Argued, not measured: one repair datagram over several recent states costs what a spare costs (17 bytes of counter and tag against about 5 of content) and heals only when the others arrived, so it wins nothing until states are large, where parity already works. Loss evidence from the other datagrams on the connection adds a few percent to the samples. Sending on the direct and relay path together doubles bytes for the same loss a spare covers, and was not tried.

## Corrections

**Two faults in the replay harness.** An empty write, which only wakes the loop, counted as program output, so some runs never started afresh. And with loss 0 only the first seed ran. Both are fixed, and every table in `results/next/` is from after. What was said before, against the rerun (74 ms, 60 Hz):

| said | rerun |
|---|---|
| aiming takes a flood's mean from 55.1 to 47.5 ms | 68.0 to 64.2 if the browser stops taking arrivals at the start of a frame, 67.7 to 62.9 at 0.4, 55.3 to 60.0 (later) at 0.85 |
| aiming takes bat's mean from 58.3 to 50.6 ms | 75.0 to 67.2 at 0, 58.7 to 60.6 at 0.4, 58.6 to 60.5 at 0.85 |
| spares take the slowest burst ending from 134 to 71 ms at 3% loss | that arm (`aims1`): p99 134 to 78, the slowest 159 to 87. What ships: p99 134 to 128, the slowest 159 both; at 1% loss p99 114 to 71, at 10% p95 118 to 69 |

**Two traps.** A spare that counted as a state used up the opening of a short path and started its period, so the rest of that key's redraw waited: nvim at 200x60 on 10 ms had updates at 35 ms instead of 24. An opening of four hid it. And a spare carries the screen as it is then. If it could earn a spare of its own, a peer waiting for a grant would be sent a state every period (`without_grants_sustained_output_stops_after_its_free_window`).

**A leak found and closed.** A key drawn in two rows, a line and an editor's ruler, made its spare wide enough to start a dictionary declaration, whose size followed the line's length. A flush that repeats a row now takes no part in one.

**An older leak closed.** A space typed over a blank cell that leaves its row as it was, in the last column for one, sends the row again. That forgot the browser had confirmed the row, so the frame named an earlier one to wait for, as a letter's does not. It moved the length of the next datagram by a byte in some lines, and so told a space from a letter.

**A cursor key counts as an echo.** It has the same spare, and both its frames are as long as a letter's; otherwise a watcher could count the two apart, or measure the spare.

**Seeds.** Arms that send different numbers of datagrams meet different losses under one seed. Eight seeds showed the git log 33 ms later at worst on 74 ms; 200 showed no difference. On 30 ms 24 seeds showed 11 ms, and 200 confirmed it: that was the margin.

**Not measured:** a real GPU, a 120 Hz screen, Gecko and an iPhone. `frame-deadline.mjs` needs Chromium's trace events; Gecko would need its profiler's compositor markers and an iPhone a Web Inspector or Instruments trace. The spares and the opening do not depend on the cutoff, only `aim` would.

**A setting in older tables was wrong.** The daemon there believed 20 ms on a 74 ms link. Use `SMALL_MEASURED=1`.
