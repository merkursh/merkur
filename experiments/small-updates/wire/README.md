# What the wire carries, beside Mosh 1.4.0

## Everything together

The compressor (`../CODEC.md`), the delivery rules (`../next/`), this directory's change and the two
rules below, in one tree. Same path, client and recordings as the scoreboard further down; no loss,
120x40, mean of three seeds, IP bytes and packets (`results/combined.jsonl`).

| Recording | Down: Mosh | Merkur | | Up: Mosh | Merkur | | Screens: Mosh, Merkur |
| --- | --- | --- | --- | --- | --- | --- | --- |
| typing in bash | 73,347 (637) | 57,109 (649) | 0.78 | 55,498 (529) | 71,518 (853) | 1.29 | 330, 417 |
| typing in Cyrillic | 56,452 (500) | 43,180 (528) | 0.76 | 43,377 (415) | 54,520 (645) | 1.26 | 251, 296 |
| fast typist | 82,409 (722) | 57,933 (675) | 0.70 | 58,227 (550) | 87,744 (1,059) | 1.51 | 441, 521 |
| nvim insert | 59,285 (388) | 57,259 (426) | 0.97 | 32,312 (311) | 53,080 (547) | 1.64 | 198, 447 |
| vim motions | 24,610 (166) | 22,389 (225) | 0.91 | 19,604 (192) | 24,873 (283) | 1.27 | 94, 134 |
| input line of a TUI | 49,595 (387) | 42,764 (416) | 0.86 | 28,772 (280) | 43,137 (505) | 1.50 | 239, 291 |
| password | 12,656 (116) | 12,744 (153) | 1.01 | 11,866 (117) | 17,538 (208) | 1.48 | 39, 92 |
| spinner | 47,390 (376) | 40,369 (452) | 0.85 | 18,393 (188) | 40,065 (477) | 2.18 | 376, 398 |
| gradient | 567,392 (470) | 72,634 (83) | 0.13 | 2,758 (29) | 8,339 (75) | 3.02 | 54, 107 |
| git log | 23,655 (89) | 32,653 (115) | 1.38 | 10,306 (101) | 14,485 (151) | 1.41 | 45, 107 |
| status clock | 16,096 (129) | 27,555 (330) | 1.71 | 12,202 (128) | 20,131 (243) | 1.65 | 128, 139 |
| btop | 8,749 (22) | 15,289 (94) | 1.75 | 2,029 (21) | 9,391 (103) | 4.63 | 21, 50 |
| bat | 3,785 (4) | 7,788 (18) | 2.06 | 191 (2) | 2,796 (29) | 14.6 | 4, 20 |
| flood | 6,078 (7) | 27,884 (33) | 4.59 | 193 (2) | 4,282 (41) | 22.2 | 6, 38 |
| idle, 62 s | 2,782 (27) | 11,441 (117) | 4.11 | 2,714 (28) | 10,430 (136) | 3.84 | 4, 7 |

These are whole runs at each program's own pace, not screen for screen: where Merkur sends more down it
also shows more screens, except idle and the clock, where the difference is keepalives. At 3% loss
typing is 1.00 of Mosh's bytes down and 2.20 up.

Key to screen, ms, 150 letters a run, predictions off (`results/combined-echo.jsonl`). Merkur is in the
simulator, 60 seeds; Mosh ran in real time, 24 seeds, so a millisecond or two of its delay is the machine's.

| Loss | | Mosh | Merkur before the first-loss rule | now |
| --- | --- | --- | --- | --- |
| 0.5% | p50 | 85.0 | 73.0 | 73.0 |
| 0.5% | p95 | 90.6 | 74.3 | 74.4 |
| 0.5% | p99 | 146.2 | 77.7 | 81.7 |
| 0.5% | max | 215.4 | 122.0 | 145.7 |
| 3% | p95 | 137.0 | 93.2 | 94.5 |
| 3% | p99 | 263.1 | 162.9 | 177.0 |
| 3% | max | 344.3 | 203.8 | 212.0 |

- **A key's second datagrams start with the first loss.** Its copy on the reliable stream, and its echo's
  spare, are sent once the session has seen anything go missing, and from then on. In typing they and their
  acknowledgements were 26,540 of 83,677 bytes down and 89,040 of 161,605 up. The cost is the first lost
  key or echo, which waits its timer: paired, +4.0 ms (± 4.8) at p99 and +23.7 (± 14.1) on a run's slowest key at 0.5%, +14.1 (± 7.1)
  at p99 at 3%. The replays agree (eight seeds, 3%): the slowest screen of the typing run comes 48 ms later,
  of nvim 7 and of the git log 19, and nothing else moves. Without loss nothing changes. A burst's spare is
  not gated: there is one a burst, and without it the flood's p95 and maximum came 7 to 8 ms later at 3%.
- **A run's first state asks the browser for no grant.** Every frame of a spinner asked for one, and the
  answer took a datagram and a reliable record. Most output is one state a run and never needs it; the
  second state asks. The spinner's up fell from 99,904 to 40,065 bytes, and no recording's delay changed.
- **The input timer starts from the pings' round trip.** A session's first key was sent again after 40 ms,
  before its answer could come.

- **An idle session asks once and answers once.** The browser's ping is a datagram the daemon answers with
  one, and it echoes the last answer, so the daemon needs no ping of its own; `signaling_ping` is gone; the
  browser asks every 4 s, not 2, and the relay keeps links alive every 12 s, not 4. One idle minute in IP
  bytes, down and up: 11,464 and 10,466 before, 3,740 and 4,852 after (six seeds), against Mosh's 2,782 and
  2,714. At 3% loss, over 1,800 seeds: 12,672 and 11,880 before, 4,650 and 5,540 after; Mosh, three seeds,
  2,805 and 2,737. Of the 3,900 and 4,934 bytes of one run, 1,552 and 1,624 are the session's first five
  seconds. A cycle is three packets: ping, answer, and QUIC's acknowledgement of the answer.
  A dead path is noticed up to 2 s later when nobody types.
- **A late answer is asked for again inside its deadline.** With a ping that is one datagram, one loss
  started a spare connection: 58 of 120 idle minutes at 3% loss, against 5 before. Asked again on the stream
  when the answer is late, it is 46 of 1,800, against 85 before.
- **Keeping the daemon's relay link through a silence was tried and dropped.** Kept, the first key after a
  cut in which typing went on came no sooner at 20 s (546 ms against 549) or 28 s (2,567 both), because the
  browser's own connection had stopped sending and a new one won. It did when nobody typed during the cut
  (`QUIET=1`): 84, 110 and 150 ms at 15, 20 and 28 s, against 2,504, 2,568 and 4,942. Medians of 24 seeds.

Whole IPv4 packets, both directions, on a path of 74 ms, at each program's own pace. Merkur is the
real client core, edge and dataplane in the simulator (`tools/sim`), with a client that acknowledges
as a browser does. "Before" and "after" are this directory's change.

## Scoreboard, no loss, 120x40

Bytes, and packets in brackets.

| Recording | Down: Mosh | before | after | Up: Mosh | before | after |
| --- | --- | --- | --- | --- | --- | --- |
| typing in bash | 73,347 (637) | 117,425 (1,574) | 82,183 (958) | 55,498 (529) | 147,452 (1,611) | 128,227 (1,444) |
| nvim insert | 59,285 (388) | 94,449 (1,069) | 66,657 (614) | 32,312 (311) | 115,615 (1,170) | 107,599 (1,094) |
| vim motions | 24,610 (166) | 43,769 (531) | 38,541 (317) | 19,604 (192) | 60,516 (622) | 51,266 (549) |
| git log | 23,655 (89) | 60,385 (300) | 50,511 (163) | 10,306 (101) | 31,956 (326) | 25,360 (252) |
| bat | 3,785 (4) | 12,024 (33) | 12,414 (23) | 191 (2) | 2,890 (31) | 3,164 (32) |
| flood | 6,078 (7) | 32,285 (52) | 29,061 (33) | 193 (2) | 5,007 (52) | 4,080 (39) |
| gradient | 567,392 (470) | 283,158 (351) | 273,115 (295) | 2,758 (29) | 25,302 (225) | 23,173 (200) |
| spinner | 47,390 (376) | 67,755 (942) | 44,008 (509) | 18,393 (188) | 104,194 (1,085) | 101,363 (1,048) |
| idle, 62 s | 2,782 (27) | 14,773 (170) | 12,273 (125) | 2,714 (28) | 12,204 (154) | 11,740 (150) |

Mosh showed 330 screens of the typing and 6 of the flood; Merkur showed 718 and 33. At 3% loss
typing down is 74,674 against 138,794 before and 105,248 after. `results/` holds every run.

A real Chromium against the edge's transport settings, over loopback delayed to 37 ms and replaying
the application's own messages of the typing run (`chromium/`): down 93,542 bytes in 1,356 packets
at the default delay, and 70,492 (880) and 69,744 (865) at 100 ms, below Mosh's 73,347 (637) in
bytes. Up is the same within the noise of two runs, about 150,000. The replayed messages are those
from before the change, so the second change below is not in these numbers.

Delay from key to screen, ms. Paired seeds, 200 each; plus or minus is two standard errors.

| Loss | | before | after | difference |
| --- | --- | --- | --- | --- |
| 3% | p95 | 96.9 | 98.1 | +1.2 ± 5.0 |
| 3% | p99 | 169.8 | 167.8 | -2.0 ± 4.1 |
| 10% | p95 | 198.7 | 199.3 | +0.6 ± 4.2 |
| 10% | p99 | 270.4 | 266.1 | -4.3 ± 8.2 |

Idle for a minute at 3% loss, a client dialled a spare carrier in 76 of 1,800 runs before and 74
after, so the later acknowledgements do not make a healthy path look dead more often.

First key shown after a cut of the browser's link, ms from its return. Merkur over 24 seeds; Mosh
at four phases of its retry clock, one run each (three seeds at 5 s).

| Cut | Merkur, median (worst) | Mosh, range |
| --- | --- | --- |
| 5 s | 84 (84) | 107 to 124 |
| 10 s, Mosh 12 s | 183 (200) | 187 to 336 |
| 20 s | 547 (1,694) | 85 to 336 |
| 28 s | 2,767 (3,417) | 86 to 235 |
| 45 s | 1,217 (2,617) | 201 to 365 |
| 70 s | 1,184 (4,500) | 116 to 266 |

## What changed

- **An acknowledgement to a browser waits for a packet to ride in.** QUIC answers every second
  packet at once, by count, and a keystroke's answers are two or three small packets. The edge sent
  about 900 packets of 60 bytes that held nothing else in the typing run. It now answers at once for
  two full packets' worth of *bytes*, which is TCP's rule, or for a gap, and otherwise within 100 ms.
  The cost: a lost stream packet with nothing after it is sent again 75 ms later than before.
- **The display ACK's reliable copy goes only while a display datagram is missing.** It went every
  400 ms whatever the path did.

Neither idea is new: the first is RFC 5681's, and state synchronization over QUIC datagrams is
shipped by [koh](https://docs.rs/crate/koh/0.9.0).

## Tried and dropped

- **Leaving out the key's reliable copy for good** saves about 360 packets up in the typing run, and delays
  the 95th percentile by 36 ms and the 99th by 20 ms at 3% loss.
- **Dropping every periodic reliable ACK**, loss or not, costs 22 ms (± 8) at the 99th percentile at 10%.
- **A longer acknowledgement delay between daemon and edge** costs 7 to 9 ms at the 99th percentile at 3%.
- **One ACK per batch** has nothing to win. 9 of 988 datagram packets were followed by another
  within 1 ms.

## Where Mosh still wins, and why

- **Up, everywhere.** A key costs Mosh 1.6 packets and Merkur about 2.5: the key, and an ACK
  for each display datagram. A QUIC DATAGRAM must itself be acknowledged, which Mosh's need not.
- **Idle.** An answer must itself be acknowledged, and two more connections are kept alive every 12 s.
- **Floods and pagers.** Mosh shows 6 screens where Merkur shows 33. Per screen Merkur sends less of
  the gradient and more of the text ones.
- **After 15 s of silence.** The daemon closes its own healthy tunnel to the edge when the browser
  has been quiet that long, so the first key waits for a new one and a new key agreement. Past 30 s
  the browser's QUIC connection has expired too, and only a new handshake brings it back.

## Running it

`tools/sim/README.md` says how to build the simulator's tests. `census` and `echo` in
`tools/sim/tests/census.rs` are ignored tests that read their arguments from the environment:

    CENSUS=typing.mzpty RTT=74 LOSS=3 SEED=1 census --ignored --exact census --nocapture
    RTT=74 LOSS=3 SEED=1 OUTAGE=20 KEYS=320 census --ignored --exact echo --nocapture

`census.patch` adds what only the measurement needs: the frames inside each packet, and `BROWSER=1`,
a client without QUIC's ACK-frequency extension and with Chromium's first window. Every number above
used it. `scoreboard.py` sets a census beside `../results/mosh.jsonl`; `echo-pairs.sh` and
`strikes.sh` compare environments over the same seeds; `../harness/mosh-echo.py` is Mosh's side.
`chromium/plan.py` turns a `CENSUS_TRACE` into what `chromium/replay.js PROBE PLAN` replays, where
PROBE is the server built there and `ACKD` its acknowledgement delay in ms.

Not measured: a whole session in a real browser, because the edge and its tests bind an IPv6 socket
and the machine has none (`Address family not supported by protocol (os error 97)`); and Safari and
Firefox, whose probe timeouts were not looked at.
