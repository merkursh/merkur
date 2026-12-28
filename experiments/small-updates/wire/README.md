# What the wire carries, beside Mosh 1.4.0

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

- **Leaving out the key's reliable copy** saves about 360 packets up in the typing run, and delays the 95th
  percentile by 36 ms and the 99th by 20 ms at 3% loss. Leaving it out only until the path has lost
  something still costs 7 ms (± 4) at the 99th percentile at 0.5% loss. This is a trade, not a win.
- **Dropping every periodic reliable ACK**, loss or not, costs 22 ms (± 8) at the 99th percentile at 10%.
- **A longer acknowledgement delay between daemon and edge** costs 7 to 9 ms at the 99th percentile at 3%.
- **One ACK per batch** has nothing to win. 9 of 988 datagram packets were followed by another
  within 1 ms.

## Where Mosh still wins, and why

- **Up, everywhere.** A key costs Mosh 1.6 packets and Merkur about 4: the key, its copy, and an ACK
  for each display datagram. A QUIC DATAGRAM must itself be acknowledged, which Mosh's need not.
- **Idle.** Three connections each way are kept alive every 4 s, and each end asks the other whether
  it is there. Of the packets down, 31 of 123 are a `signaling_ping` that nothing reads.
- **Floods and pagers.** Mosh shows 6 screens where Merkur shows 33. Per screen Merkur sends less of
  the gradient and more of the text ones.
- **After 15 s of silence.** The daemon closes its own healthy tunnel to the edge when the browser
  has been quiet that long, so the first key waits for a new one and a new key agreement. Past 30 s
  the browser's QUIC connection has expired too, and only a new handshake brings it back.

## Running it

`tools/sim/README.md` says how to build the simulator's tests. `census` and `echo` in
`tools/sim/tests/census.rs` are ignored tests that read their arguments from the environment:

    CENSUS=typing.mzpty RTT=74 LOSS=3 SEED=1 census --ignored --exact census --nocapture
    RTT=74 LOSS=3 SEED=1 OUTAGE=20 KEYS=150 census --ignored --exact echo --nocapture

`census.patch` adds what only the measurement needs: the frames inside each packet, and `BROWSER=1`,
a client without QUIC's ACK-frequency extension and with Chromium's first window. Every number above
used it. `scoreboard.py` sets a census beside `../results/mosh.jsonl`; `echo-pairs.sh` and
`strikes.sh` compare environments over the same seeds; `../harness/mosh-echo.py` is Mosh's side.
`chromium/plan.py` turns a `CENSUS_TRACE` into what `chromium/replay.js PROBE PLAN` replays, where
PROBE is the server built there and `ACKD` its acknowledgement delay in ms.

Not measured: a whole session in a real browser, because the edge and its tests bind an IPv6 socket
and the machine has none (`Address family not supported by protocol (os error 97)`); and Safari and
Firefox, whose probe timeouts were not looked at.
