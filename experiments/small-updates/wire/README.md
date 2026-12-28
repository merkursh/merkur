# What the wire carries, beside Mosh 1.4.0

## Everything together

The compressor (`../CODEC.md`), the delivery rules (`../next/`), this directory's change and the two
rules below, in one tree. Same path, client and recordings as the scoreboard further down; no loss,
120x40, mean of three seeds, IP bytes and packets (`results/combined.jsonl`).

| Recording | Down: Mosh | Merkur | | Up: Mosh | Merkur | | Screens: Mosh, Merkur |
| --- | --- | --- | --- | --- | --- | --- | --- |
| typing in bash | 73,347 (637) | 51,683 (594) | 0.70 | 55,498 (529) | 68,088 (791) | 1.23 | 330, 434 |
| typing in Cyrillic | 56,452 (500) | 38,975 (492) | 0.69 | 43,377 (415) | 51,573 (598) | 1.19 | 251, 312 |
| fast typist | 82,409 (722) | 54,052 (639) | 0.66 | 58,227 (550) | 86,261 (1,015) | 1.48 | 441, 534 |
| nvim insert | 59,285 (388) | 55,325 (396) | 0.93 | 32,312 (311) | 49,200 (494) | 1.52 | 198, 476 |
| vim motions | 24,610 (166) | 19,259 (198) | 0.78 | 19,604 (192) | 21,663 (245) | 1.11 | 94, 138 |
| input line of a TUI | 49,595 (387) | 40,187 (389) | 0.81 | 28,772 (280) | 40,248 (471) | 1.40 | 239, 314 |
| password | 12,656 (116) | 11,471 (143) | 0.91 | 11,866 (117) | 16,195 (190) | 1.36 | 39, 97 |
| spinner | 47,390 (376) | 38,267 (437) | 0.81 | 18,393 (188) | 37,067 (442) | 2.02 | 376, 418 |
| gradient | 567,392 (470) | 81,968 (87) | 0.14 | 2,758 (29) | 8,412 (77) | 3.05 | 54, 114 |
| git log | 23,655 (89) | 34,832 (102) | 1.47 | 10,306 (101) | 13,011 (129) | 1.26 | 45, 118 |
| status clock | 16,096 (129) | 23,849 (295) | 1.48 | 12,202 (128) | 15,248 (183) | 1.25 | 128, 147 |
| btop | 8,749 (22) | 14,283 (74) | 1.63 | 2,029 (21) | 7,680 (79) | 3.79 | 21, 55 |
| bat | 3,785 (4) | 8,109 (17) | 2.14 | 191 (2) | 2,682 (27) | 14.0 | 4, 20 |
| flood | 6,078 (7) | 26,353 (31) | 4.34 | 193 (2) | 4,491 (44) | 23.3 | 6, 39 |
| idle, 62 s | 2,782 (27) | 3,703 (42) | 1.33 | 2,714 (28) | 4,814 (61) | 1.77 | 4, 9 |

These are whole runs at each program's own pace, not screen for screen: where Merkur sends more down it
also shows more screens, except idle and the clock, where the difference is pings and their
acknowledgements. At 3% loss typing in bash is 0.94 of Mosh's bytes down and 2.12 up; editors are 0.97 to
1.22 down.

Key to screen, ms, 150 letters a run, predictions off (`results/combined-echo.jsonl`). Merkur is in the
simulator, 60 seeds; Mosh ran in real time, 24 seeds, so a millisecond or two of its delay is the machine's.

| Loss | | Mosh | Merkur before the first-loss rule | now |
| --- | --- | --- | --- | --- |
| 0.5% | p50 | 85.0 | 73.0 | 73.0 |
| 0.5% | p95 | 90.6 | 74.3 | 74.6 |
| 0.5% | p99 | 146.2 | 77.7 | 81.0 |
| 0.5% | max | 215.4 | 122.0 | 144.7 |
| 3% | p95 | 137.0 | 93.2 | 100.2 |
| 3% | p99 | 263.1 | 162.9 | 170.3 |
| 3% | max | 344.3 | 203.8 | 209.2 |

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
- **The daemon keeps its relay link through a silence while the relay answers.** First key shown after a cut
  of the browser's link, ms from its return, median of 24 seeds (worst), in `results/silence.jsonl`:

  | Cut | Nobody typed (`QUIET=1`): closed | kept | Typing went on: closed | kept |
  | --- | --- | --- | --- | --- |
  | 5 s | 84 (84) | 84 (84) | 84 (84) | 84 (84) |
  | 10 s | 2,246 (2,285) | 84 (84) | 182 (184) | 182 (184) |
  | 15 s | 2,504 (2,814) | 84 (84) | 694 (5,187) | 434 (567) |
  | 20 s | 2,569 (2,773) | 110 (111) | 550 (1,400) | 546 (1,267) |
  | 28 s | 4,918 (5,184) | 150 (185) | 2,567 (2,817) | 2,567 (2,817) |
  | 40 s | 4,142 (5,150) | 4,200 (5,100) | 1,700 (2,767) | 1,718 (2,384) |
  | 70 s | 2,384 (4,917) | 1,967 (5,117) | 1,684 (5,284) | 1,984 (5,284) |

  With typing through a cut of 20 s or more the browser's own connection has stopped sending, and a new one
  wins either way. At 40 and 70 s single seeds go both ways by seconds and the paired mean is within its
  noise (nobody typed: +164 ± 448 and -98 ± 616). An edge that restarts 17 s into the cut (`RELAY_DIES=17`),
  after the daemon chose to keep its link, costs what it did: paired, +6 ± 87, -735 ± 1,198 and
  +10 ± 404 at 20, 28 and 40 s. A session resumed this way keeps its keys; one rebuilt draws fresh ones.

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

First key shown after a cut of the browser's link in which typing goes on, ms from its return, before the
rules of "Everything together". Merkur over 24 seeds; Mosh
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
- **Floods and pagers, in total.** Mosh shows 6 screens of the flood where Merkur shows 39. Bytes down
  over screens shown, Mosh and Merkur: flood 1,013 and 676, `bat` 946 and 405, git log 526 and 295, btop 417
  and 258, typing in bash 222 and 119. Only the status clock costs more so, 126 and 162: alone on the
  path, a screen of it takes two packets down, the second for QUIC's acknowledgements, and Mosh's one.
- **After a long silence.** Past 30 s the browser's QUIC connection has expired, and only a new handshake
  brings it back; with typing through the cut the client gives it up sooner, from about 20 s.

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
