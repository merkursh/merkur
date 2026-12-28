**On light updates the final design sends fewer encrypted bytes than Mosh on 18 of 20 recordings at 0% loss, with a median of 0.39 times Mosh's bytes (today: 2.04). It does not on the idle prompt, at either size (1.54 and 1.52). At 3% loss it is smaller on 18 of 20, median 0.74; the idle prompt loses again.**

Counted as whole IP packets, at +48 bytes per datagram, it is smaller on 16 of 20 at 0% loss, median 0.80. **At 3% loss it is not smaller on any of the 20** (median 1.40), because each small datagram then has a parity datagram beside it, and FEC was not to be touched. Without loss, latency was the same as today's in every run. With loss, the median and the 95th percentile were the same in every run, and the slowest updates differed in a few, more often for the better. Every run ended with the right screen. All of this is a replay in a simulator, not a live session.

**Recommendation: ship the final design as one cutover, after CI's live transport tests, a run in a real browser and a human review of the record layer pass on it.** Section 10 says what is still missing.

Base: `7013969` (main at the time; it contains `a769f5920`). There were two phases. Phase 1 compared the ideas as switchable arms, up to commit `932fab8`. Phase 2 removed the switch and the old paths, took what phase 1 had left over, and fixed what six reviews found. The branch tip holds phase 2 only, with nothing to select.

The arms: **1** codes the header against an acknowledged one and shortens the record counter. **3** replaces the row checks with one screen check. **2** in `1+2+3` is the form of idea 2 that survived. **phase 1** is the best of phase 1. **final** is the branch.

## 1. Downstream bytes

74 ms round trip, 0% loss, all encrypted bytes from the server: display, FEC, checks, input ACKs and heartbeats. Mosh is the median of three runs.

| recording | Mosh | today | 1 | 3 | 1+3 | 1+2+3 | phase 1 | final | today/Mosh | final/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 55,511 | 113,127 | 89,516 | 90,343 | 66,215 | 63,296 | 38,562 | 19,014 | 2.04 | 0.34 |
| cyrillic-120x40 | 42,452 | 71,458 | 53,854 | 68,339 | 50,497 | 48,122 | 28,960 | 13,211 | 1.68 | 0.31 |
| fast-typist-120x40 | 62,193 | 114,920 | 83,262 | 109,050 | 77,201 | 74,846 | 42,149 | 23,350 | 1.85 | 0.38 |
| idle-prompt-120x40 | 2,026 | 6,642 | 6,239 | 4,554 | 4,110 | 4,087 | 3,330 | 3,117 | 3.28 | 1.54 |
| nvim-insert-120x40 | 48,421 | 87,925 | 68,208 | 71,902 | 51,841 | 48,391 | 34,160 | 22,002 | 1.82 | 0.45 |
| password-120x40 | 9,408 | 19,505 | 15,259 | 18,669 | 14,304 | 13,962 | 8,037 | 3,514 | 2.07 | 0.37 |
| spinner-120x40 | 36,862 | 29,673 | 16,785 | 27,793 | 14,865 | 9,969 | 10,840 | 10,842 | 0.80 | 0.29 |
| status-clock-120x40 | 12,484 | 30,995 | 26,338 | 13,122 | 8,465 | 7,221 | 6,949 | 7,032 | 2.48 | 0.56 |
| tui-input-120x40 | 38,759 | 58,729 | 45,116 | 52,943 | 39,033 | 37,647 | 25,486 | 15,900 | 1.52 | 0.41 |
| vim-motions-120x40 | 19,962 | 44,459 | 36,859 | 33,900 | 26,003 | 25,223 | 17,842 | 12,425 | 2.23 | 0.62 |
| bash-typing-200x60 | 55,063 | 114,022 | 90,705 | 89,355 | 65,595 | 62,688 | 38,066 | 18,121 | 2.07 | 0.33 |
| cyrillic-200x60 | 42,166 | 72,424 | 54,825 | 69,393 | 51,284 | 48,873 | 29,588 | 13,299 | 1.72 | 0.32 |
| fast-typist-200x60 | 60,790 | 110,509 | 80,433 | 104,896 | 74,565 | 72,209 | 41,010 | 22,019 | 1.82 | 0.36 |
| idle-prompt-200x60 | 2,050 | 6,642 | 6,237 | 4,560 | 4,112 | 4,089 | 3,334 | 3,117 | 3.24 | 1.52 |
| nvim-insert-200x60 | 47,129 | 95,952 | 76,480 | 71,050 | 51,120 | 47,760 | 33,501 | 22,143 | 2.04 | 0.47 |
| password-200x60 | 9,423 | 19,741 | 15,496 | 19,072 | 14,657 | 14,303 | 8,320 | 3,506 | 2.09 | 0.37 |
| spinner-200x60 | 36,922 | 29,673 | 16,786 | 27,799 | 14,869 | 9,973 | 10,844 | 10,844 | 0.80 | 0.29 |
| status-clock-200x60 | 12,534 | 40,300 | 35,307 | 14,030 | 9,037 | 7,399 | 7,265 | 7,321 | 3.22 | 0.58 |
| tui-input-200x60 | 38,459 | 57,676 | 44,141 | 52,124 | 38,107 | 36,766 | 24,842 | 15,845 | 1.50 | 0.41 |
| vim-motions-200x60 | 20,838 | 51,017 | 43,143 | 34,101 | 25,834 | 25,106 | 17,667 | 12,475 | 2.45 | 0.60 |
| heavy-bat-120x40 | 3,673 | 1,258,971 | 1,256,745 | 1,258,138 | 1,255,912 | 1,255,912 | 1,255,680 | 1,255,679 | 342.76 | 341.87 |
| heavy-btop-120x40 | 8,133 | 27,331 | 25,793 | 18,378 | 16,477 | 16,191 | 15,917 | 15,914 | 3.36 | 1.96 |
| heavy-flood-120x40 | 5,882 | 10,044,723 | 10,042,608 | 10,043,890 | 10,041,775 | 10,041,775 | 10,040,262 | 10,040,271 | 1,707.71 | 1,706.95 |
| heavy-gitlog-120x40 | 21,163 | 35,759 | 30,350 | 34,125 | 28,558 | 28,522 | 23,843 | 20,917 | 1.69 | 0.99 |
| heavy-gradient-120x40 | 554,232 | 223,855 | 217,715 | 223,022 | 216,882 | 216,882 | 216,638 | 216,601 | 0.40 | 0.39 |
| heavy-bat-200x60 | 5,239 | 1,593,147 | 1,590,789 | 1,591,914 | 1,589,556 | 1,589,556 | 1,589,160 | 1,589,159 | 304.09 | 303.33 |
| heavy-btop-200x60 | 8,616 | 32,672 | 31,042 | 19,319 | 17,327 | 17,075 | 16,861 | 16,855 | 3.79 | 1.96 |
| heavy-flood-200x60 | 8,404 | 23,756,863 | 23,754,963 | 23,755,630 | 23,753,730 | 23,753,730 | 23,746,497 | 23,746,497 | 2,826.85 | 2,825.62 |
| heavy-gitlog-200x60 | 25,052 | 47,930 | 41,910 | 46,119 | 40,016 | 39,910 | 36,233 | 33,815 | 1.91 | 1.35 |
| heavy-gradient-200x60 | 1,336,690 | 537,977 | 526,851 | 536,744 | 525,618 | 525,618 | 525,383 | 525,235 | 0.40 | 0.39 |

**The `bat` and flood rows, here and under loss, are not what a session sends.** The replay behind this table let the browser take every state the daemon could make, about one per write. A real browser asks for one state per frame it shows. Merkur does not send scrollback either: it stays in the daemon.

The same final build, with a browser that grants through the client's own controller (`SMALL_HZ`), and a daemon that reads what was written during a turn at once (`SMALL_TURN_MS`), 0% loss, one run:

| recording | Mosh | 60 Hz, a turn per write | 60 Hz, 1 ms turns | 120 Hz, 1 ms turns | 60 Hz, 20 ms turns | 60 Hz, 37 ms turns | 60 Hz, 1 ms/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|
| heavy-bat-120x40 | 3,673 | 454,470 | 34,509 | 20,489 | 5,488 | 4,414 | 9.40 |
| heavy-btop-120x40 | 8,133 | 16,512 | 16,512 | 16,412 | 15,691 | 15,225 | 2.03 |
| heavy-flood-120x40 | 5,882 | 3,607,998 | 82,410 | 39,683 | 12,845 | 9,311 | 14.01 |
| heavy-gitlog-120x40 | 21,163 | 21,052 | 17,937 | 17,969 | 18,029 | 18,070 | 0.85 |
| heavy-gradient-120x40 | 554,232 | 216,682 | 216,682 | 216,684 | 216,661 | 216,698 | 0.39 |
| heavy-bat-200x60 | 5,239 | 568,540 | 50,344 | 31,677 | 7,936 | 7,686 | 9.61 |
| heavy-btop-200x60 | 8,616 | 17,356 | 17,272 | 17,296 | 16,795 | 16,309 | 2.00 |
| heavy-flood-200x60 | 8,404 | 8,146,856 | 195,866 | 89,537 | 27,208 | 20,526 | 23.31 |
| heavy-gitlog-200x60 | 25,052 | 34,003 | 27,400 | 27,436 | 25,289 | 25,358 | 1.09 |
| heavy-gradient-200x60 | 1,336,690 | 525,338 | 525,338 | 525,346 | 525,300 | 525,273 | 0.39 |

What is left of the gap is mostly the run's free window: until the browser has acknowledged one of its datagrams, a new run was sent as produced. `BURSTS.md` measures how long a daemon turn is, and a rule that sends a run no faster than the browser shows it. Of the light recordings, bash-typing, vim-motions and the spinner at 120x40 were run again at 60 Hz: 19,420, 13,082 and 10,963 bytes, 1 to 5% above the table.

**Screen for screen.** `harness/apart.py` cuts a recording into the screens a 60 Hz display would show and writes them 300 ms apart, so both send every one. Bytes per screen, without heartbeats and checks, which follow the clock:

| recording | screens | Mosh sent | Mosh | Merkur | with FEC | Merkur/Mosh | with FEC |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 60 | 60 | 85 | 40 | 40 | 0.47 | 0.47 |
| nvim-insert-120x40 | 60 | 60 | 141 | 124 | 137 | 0.88 | 0.97 |
| spinner-120x40 | 60 | 60 | 97 | 37 | 37 | 0.38 | 0.38 |
| vim-motions-120x40 | 60 | 60 | 138 | 95 | 110 | 0.69 | 0.80 |
| heavy-bat-120x40 | 9 | 9 | 930 | 725 | 784 | 0.78 | 0.84 |
| heavy-btop-120x40 | 21 | 21 | 385 | 509 | 665 | 1.32 | 1.73 |
| heavy-flood-120x40 | 13 | 13 | 1,316 | 1,224 | 1,307 | 0.93 | 0.99 |
| heavy-gitlog-120x40 | 45 | 45 | 369 | 311 | 325 | 0.84 | 0.88 |
| heavy-gradient-120x40 | 31 | 61 | 9,344 | 5,629 | 6,899 | 0.60 | 0.74 |
| heavy-bat-200x60 | 9 | 9 | 1,263 | 965 | 1,278 | 0.76 | 1.01 |
| heavy-btop-200x60 | 22 | 22 | 395 | 539 | 684 | 1.37 | 1.73 |
| heavy-flood-200x60 | 13 | 13 | 1,873 | 1,901 | 2,869 | 1.02 | 1.53 |
| heavy-gitlog-200x60 | 45 | 45 | 458 | 449 | 491 | 0.98 | 1.07 |
| heavy-gradient-200x60 | 32 | 62 | 21,560 | 12,994 | 16,418 | 0.60 | 0.76 |

Mosh reads the gradient's writes in two parts and sends both; its figure there is per screen it sent. The runs are in `results/paced.jsonl` and `results/apart/`.

With loss (Merkur: mean of five seeds; Mosh: median of three runs, which differ by up to 6.5% on light recordings, so 0.95 to 1.05 is a tie):

| recording | Mosh 3% | today 3% | final 3% | final/Mosh 3% | phase 1/Mosh 3% | final 1% | final 5% |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 56,558 | 154,901 | 36,534 | 0.65 | 0.98 | 34,789 | 36,804 |
| cyrillic-120x40 | 43,125 | 101,194 | 25,070 | 0.58 | 0.93 | 24,567 | 25,312 |
| fast-typist-120x40 | 62,228 | 169,620 | 45,873 | 0.74 | 1.02 | 44,133 | 46,143 |
| idle-prompt-120x40 | 2,049 | 6,642 | 3,117 | 1.52 | 1.63 | 3,117 | 3,184 |
| nvim-insert-120x40 | 48,729 | 125,729 | 38,798 | 0.80 | 1.01 | 38,040 | 39,027 |
| password-120x40 | 9,562 | 24,966 | 5,739 | 0.60 | 1.06 | 5,218 | 5,991 |
| spinner-120x40 | 37,005 | 54,704 | 19,819 | 0.54 | 0.54 | 19,280 | 20,074 |
| status-clock-120x40 | 13,285 | 38,877 | 10,038 | 0.76 | 0.74 | 9,440 | 10,145 |
| tui-input-120x40 | 39,614 | 86,746 | 29,629 | 0.75 | 0.98 | 28,970 | 29,932 |
| vim-motions-120x40 | 20,350 | 57,761 | 18,475 | 0.91 | 1.16 | 17,938 | 18,623 |
| bash-typing-200x60 | 55,782 | 154,161 | 34,705 | 0.62 | 0.97 | 33,129 | 34,941 |
| cyrillic-200x60 | 42,317 | 102,141 | 25,096 | 0.59 | 0.96 | 24,582 | 25,333 |
| fast-typist-200x60 | 61,093 | 162,482 | 43,233 | 0.71 | 1.00 | 41,485 | 43,493 |
| idle-prompt-200x60 | 2,051 | 6,642 | 3,117 | 1.52 | 1.63 | 3,117 | 3,184 |
| nvim-insert-200x60 | 47,332 | 132,197 | 37,950 | 0.80 | 1.01 | 37,446 | 38,376 |
| password-200x60 | 9,537 | 25,199 | 5,732 | 0.60 | 1.09 | 5,218 | 5,974 |
| spinner-200x60 | 36,986 | 54,704 | 19,821 | 0.54 | 0.54 | 19,282 | 20,075 |
| status-clock-200x60 | 13,364 | 49,301 | 10,744 | 0.80 | 0.80 | 10,180 | 10,979 |
| tui-input-200x60 | 40,112 | 85,481 | 29,523 | 0.74 | 0.96 | 28,878 | 29,811 |
| vim-motions-200x60 | 21,376 | 65,378 | 19,326 | 0.90 | 1.13 | 18,791 | 19,535 |
| heavy-bat-120x40 | 4,331 | 1,259,037 | 1,255,746 | 289.94 | 289.94 | 1,255,733 | 1,255,746 |
| heavy-btop-120x40 | 8,711 | 30,965 | 18,620 | 2.14 | 2.14 | 17,464 | 18,807 |
| heavy-flood-120x40 | 5,893 | 10,044,723 | 10,040,271 | 1,703.76 | 1,703.76 | 10,040,271 | 10,040,393 |
| heavy-gitlog-120x40 | 25,267 | 54,851 | 35,493 | 1.40 | 1.52 | 32,601 | 37,078 |
| heavy-gradient-120x40 | 823,549 | 253,422 | 244,300 | 0.30 | 0.30 | 220,663 | 245,817 |
| heavy-bat-200x60 | 4,885 | 1,593,214 | 1,589,225 | 325.33 | 325.33 | 1,589,199 | 1,589,225 |
| heavy-btop-200x60 | 9,051 | 34,992 | 18,615 | 2.06 | 2.06 | 16,935 | 19,449 |
| heavy-flood-200x60 | 8,318 | 23,756,890 | 23,746,511 | 2,854.83 | 2,854.83 | 23,746,511 | 23,746,511 |
| heavy-gitlog-200x60 | 29,717 | 77,738 | 58,256 | 1.96 | 2.05 | 54,404 | 60,494 |
| heavy-gradient-200x60 | 2,569,780 | 550,148 | 536,284 | 0.21 | 0.21 | 528,407 | 540,234 |

What loss adds is FEC, about 44% of the final design's bytes at 3%.

**Comparison with your earlier measurement.** That one counted display datagrams and control digests. Counted that way, today is below Mosh on 10 of 20 (median 1.07) and the final design on 20 of 20 (median 0.31); at 3% loss, 0 (median 1.70) and 20 (median 0.61).

**Why idle loses.** Of the idle recording's 3,117 bytes, 2,612 are heartbeats: the browser pings every 2 s and the daemon every 5 s, on a session where Mosh speaks every 3 s. The display part and its checks are 505 bytes. Fixing it means pinging less often, which is a decision about how fast a dead path is noticed, not about the wire. I left the periods alone.

## 2. What each idea contributed

| arm | bytes against today, 0% loss | 3% loss | recordings below Mosh, 0% / 3% |
|---|--:|--:|--:|
| today | 0 | 0 | 2 / 0 |
| 1 | -23% | -32% | 2 / 2 |
| 3 | -17% | -12% | 2 / 0 |
| 1+3 | -40% | -44% | 5 / 3 |
| 1+2+3 | -44% | -49% | 7 / 4 |
| phase 1 | -63% | -62% | 18 / 10 |
| final | -78% | -72% | 18 / 18 |

Where the bytes go:

| bytes, 20 light recordings, 0% loss | today | 1 | 3 | 1+3 | 1+2+3 | phase 1 | final |
|---|--:|--:|--:|--:|--:|--:|--:|
| display header | 259,703 | 22,158 | 259,703 | 22,158 | 17,741 | 17,630 | 20,406 |
| first byte and counter | 47,178 | 7,863 | 47,178 | 7,863 | 7,863 | 7,864 | 7,932 |
| tags | 125,808 | 125,808 | 125,808 | 125,808 | 125,808 | 125,824 | 126,912 |
| content | 81,560 | 88,020 | 81,560 | 89,366 | 53,999 | 61,072 | 61,810 |
| FEC | 3,332 | 3,332 | 3,332 | 3,332 | 3,332 | 4,278 | 4,098 |
| row or screen check records | 207,433 | 207,433 | 9,039 | 2,812 | 2,812 | 2,812 | 2,819 |
| input ACK pairs | 192,528 | 192,528 | 192,528 | 192,528 | 192,528 | 0 | 0 |
| pongs to keys | 224,025 | 224,025 | 224,025 | 224,025 | 224,025 | 182,825 | 0 |
| other heartbeats | 33,822 | 33,822 | 33,822 | 33,822 | 33,822 | 28,446 | 35,120 |
| total | 1,175,389 | 904,989 | 976,995 | 701,714 | 661,930 | 430,752 | 259,097 |

- **Idea 1** is the largest single gain. Headers fall from 33 bytes to about 2.6 on average, and the channel byte and counter from 6 bytes to 1.
- **Idea 3** nearly removes the check records, and decides the status line, vim and idle recordings.
- **Idea 2** adds 3% of today's bytes. It matters for the spinner, where it takes a third off `1+3`.
- **Phase 1's extra** was two duplicates: the input ACK is not sent when a display frame states the same thing, and pongs are shorter.
- **Phase 2** removes the ping and pong per key altogether. The frame that states an input is the proof that the path works, and it says how long the daemon held the input, so it is a round trip sample too.

What is left is half tags. The 16-byte tag was not to be shortened, so the only way further down is fewer datagrams.

## 3. One typed echo, before and after

A lower-case letter typed in bash, 120x40, real datagrams:

| down | today | phase 1 | final |
|---|--:|--:|--:|
| channel byte and record counter | 1 + 5 | 1 | 1 |
| display header | 32 | about 0.5 | about 1 |
| content | 11 | 2 to 3 | 2 |
| padding | 0 | the rest of 7 | the rest of 7 |
| tag | 16 | 16 | 16 |
| **the echo** | **65** | **24** | **24** |
| the frame that says the input arrived, no rows | 54 | 18 | 18 |
| input ACK, datagram and reliable copy | 63 | 0 | 0 |
| answer to the key's ping, datagram and reliable copy | 87 | 71 | 0 |
| **everything down for one key** | **269** | **113** | **42** |

| up | final |
|---|--:|
| the key, as a datagram | 24 |
| the key, reliable copy | 40 |
| two display acknowledgements | 19 to 21 each |

Of the 42 bytes down, 32 are tags and 2 are counters.

**How close the header is to its floor.** The empirical conditional entropy of the header fields, given the contexts the design uses, is 7.7 bits per datagram over the light recordings. The design spends 16.1. Phase 1 spent 10.1; the difference is the hold time and the statement of what the daemon opened, which are new and pay for the missing pongs and the smaller upstream. Upstream the floor is 3.8 bits per datagram and the design spends 5.4. The gap is mostly that the tables were trained on other recordings. Raw values are outside both figures; with them the header averages 2.6 bytes.

## 4. Packets, upstream and updates

Estimated IP bytes: Mosh payload + 28 per packet; Merkur + 48 per datagram, and at 38 and 58. A pong's two copies share a packet.

| recording | packets Mosh / today / final | Mosh +28 | today +48 | final +48 | final/Mosh at +38 | +48 | +58 |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 637 / 1,074 / 724 | 73,347 | 164,679 | 53,766 | 0.63 | 0.73 | 0.83 |
| cyrillic-120x40 | 500 / 817 / 542 | 56,452 | 110,674 | 39,227 | 0.60 | 0.69 | 0.79 |
| fast-typist-120x40 | 722 / 1,297 / 935 | 82,409 | 177,176 | 68,230 | 0.71 | 0.83 | 0.94 |
| idle-prompt-120x40 | 27 / 90 / 56 | 2,782 | 10,962 | 5,805 | 1.89 | 2.09 | 2.29 |
| nvim-insert-120x40 | 388 / 831 / 642 | 59,285 | 127,813 | 52,818 | 0.78 | 0.89 | 1.00 |
| password-120x40 | 116 / 212 / 136 | 12,656 | 29,681 | 10,042 | 0.69 | 0.79 | 0.90 |
| spinner-120x40 | 376 / 446 / 407 | 47,390 | 51,081 | 30,378 | 0.56 | 0.64 | 0.73 |
| status-clock-120x40 | 129 / 212 / 174 | 16,096 | 41,171 | 15,384 | 0.85 | 0.96 | 1.06 |
| tui-input-120x40 | 387 / 606 / 431 | 49,595 | 87,817 | 36,588 | 0.65 | 0.74 | 0.82 |
| vim-motions-120x40 | 166 / 357 / 262 | 24,610 | 61,595 | 25,001 | 0.91 | 1.02 | 1.12 |
| bash-typing-200x60 | 635 / 1,073 / 716 | 72,843 | 165,526 | 52,489 | 0.62 | 0.72 | 0.82 |
| cyrillic-200x60 | 498 / 829 / 545 | 56,110 | 112,216 | 39,459 | 0.61 | 0.70 | 0.80 |
| fast-typist-200x60 | 710 / 1,249 / 888 | 80,670 | 170,461 | 64,643 | 0.69 | 0.80 | 0.91 |
| idle-prompt-200x60 | 27 / 90 / 56 | 2,806 | 10,962 | 5,805 | 1.87 | 2.07 | 2.27 |
| nvim-insert-200x60 | 383 / 816 / 634 | 57,853 | 135,120 | 52,575 | 0.80 | 0.91 | 1.02 |
| password-200x60 | 116 / 215 / 136 | 12,671 | 30,061 | 10,034 | 0.68 | 0.79 | 0.90 |
| spinner-200x60 | 376 / 446 / 407 | 47,450 | 51,081 | 30,380 | 0.55 | 0.64 | 0.73 |
| status-clock-200x60 | 128 / 227 / 189 | 16,118 | 51,196 | 16,393 | 0.90 | 1.02 | 1.13 |
| tui-input-200x60 | 381 / 595 / 427 | 49,127 | 86,236 | 36,341 | 0.65 | 0.74 | 0.83 |
| vim-motions-200x60 | 167 / 361 / 267 | 25,514 | 68,345 | 25,291 | 0.89 | 0.99 | 1.10 |

| final against Mosh, IP bytes | +38 | +48 | +58 |
|---|--:|--:|--:|
| 0% loss, smaller on | 18 of 20 | 16 of 20 | 13 of 20 |
| 0% loss, median | 0.69 | 0.80 | 0.91 |
| 3% loss, smaller on | 0 of 20 | 0 of 20 | 0 of 20 |
| 3% loss, median | 1.22 | 1.40 | 1.58 |

| recording | PTY writes | Mosh screens | Merkur frames, today / final | Mosh up | today up | final up | final/Mosh up |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 347 | 330 | 680 / 680 | 40,686 | 92,338 | 44,557 | 1.10 |
| cyrillic-120x40 | 254 | 251 | 507 / 507 | 31,757 | 71,174 | 34,641 | 1.09 |
| fast-typist-120x40 | 449 | 441 | 900 / 900 | 42,827 | 115,673 | 55,217 | 1.29 |
| idle-prompt-120x40 | 6 | 4 | 12 / 12 | 1,930 | 2,964 | 2,093 | 1.08 |
| nvim-insert-120x40 | 213 | 198 | 581 / 610 | 23,604 | 56,185 | 26,823 | 1.14 |
| password-120x40 | 41 | 39 | 121 / 121 | 8,590 | 19,024 | 9,678 | 1.13 |
| spinner-120x40 | 376 | 376 | 383 / 383 | 13,129 | 33,236 | 13,905 | 1.06 |
| status-clock-120x40 | 160 | 128 | 139 / 139 | 8,618 | 15,920 | 9,217 | 1.07 |
| tui-input-120x40 | 284 | 239 | 399 / 399 | 20,932 | 50,210 | 23,838 | 1.14 |
| vim-motions-120x40 | 120 | 94 | 231 / 237 | 14,228 | 28,905 | 14,057 | 0.99 |
| bash-typing-200x60 | 343 | 327 | 671 / 671 | 40,536 | 91,827 | 44,333 | 1.09 |
| cyrillic-200x60 | 254 | 251 | 507 / 507 | 32,867 | 71,838 | 35,049 | 1.07 |
| fast-typist-200x60 | 427 | 417 | 856 / 856 | 40,705 | 110,809 | 52,788 | 1.30 |
| idle-prompt-200x60 | 6 | 4 | 12 / 12 | 1,802 | 2,964 | 2,093 | 1.16 |
| nvim-insert-200x60 | 211 | 196 | 574 / 602 | 23,065 | 55,440 | 26,611 | 1.15 |
| password-200x60 | 41 | 39 | 121 / 121 | 8,323 | 19,089 | 9,602 | 1.15 |
| spinner-200x60 | 376 | 376 | 383 / 383 | 13,245 | 33,236 | 13,905 | 1.05 |
| status-clock-200x60 | 172 | 128 | 155 / 155 | 8,662 | 16,760 | 9,445 | 1.09 |
| tui-input-200x60 | 280 | 237 | 396 / 396 | 21,343 | 49,603 | 23,625 | 1.11 |
| vim-motions-200x60 | 126 | 94 | 235 / 241 | 15,319 | 29,851 | 14,657 | 0.96 |

**Upstream** fell to 48% of today's bytes, a median of 1.09 times Mosh's. Acknowledgements and typed input now use the same short form as the display. What is left is mostly the reliable copy of every key and one acknowledgement per datagram.

## 5. Latency and cost

Time from each PTY write to the viewer's grid showing it:

| ms, p50 / p95 / p99 / max, mean over recordings and seeds | light, today | light, final | heavy, today | heavy, final |
|---|--:|--:|--:|--:|
| 74 ms, 0% loss | 37.0 / 37.0 / 37.0 / 37.0 | 37.0 / 37.0 / 37.0 / 37.0 | 29.5 / 36.2 / 37.0 / 37.0 | 29.5 / 36.2 / 37.0 / 37.0 |
| 74 ms, 1% loss | 37.0 / 37.0 / 42.9 / 81.6 | 37.0 / 37.0 / 42.9 / 78.4 | 29.5 / 37.7 / 49.2 / 55.7 | 29.5 / 37.7 / 47.7 / 54.2 |
| 74 ms, 3% loss | 37.0 / 37.0 / 44.6 / 89.3 | 37.0 / 37.0 / 44.6 / 88.6 | 29.5 / 40.9 / 55.5 / 65.1 | 29.5 / 40.9 / 57.0 / 66.6 |
| 74 ms, 5% loss | 37.0 / 37.4 / 45.2 / 75.4 | 37.0 / 37.4 / 45.8 / 74.4 | 29.5 / 38.0 / 49.6 / 62.9 | 29.5 / 38.0 / 49.6 / 62.9 |

Same seed, final against today, all 510 pairs: p50 and p95 are identical in every one, and without loss so is everything else. Of the 450 pairs with loss, p99 is worse in 6 and better in 8, and the slowest update is worse in 8 and better in 16. Where worse, it is by one resend, 52 to 74 ms; most of these are on the scrolling git log. A typed space now rides in a row, which is lost and resent like a letter's. At 10 ms and 0% loss every update takes 5 ms in every arm. The noise: today's p99 moves between seeds by a standard deviation of 7 ms on light recordings (up to 36) and 13 ms on heavy ones (up to 36). The simulator does not model serialization or CPU time, so it cannot show a gain from smaller packets.

CPU to seal and to open one small frame, including the header coding, over the light recordings: about 0.2 µs each today; 0.77 to 1.14 µs to seal and 0.63 to 0.81 µs to open in the final design. The daemon's hot path allocates 15 to 20 times in a whole session, while its buffers grow, and not after that; opening allocates once.

## 6. Correctness

- **3,570 runs**, 510 of them of the final design: 30 recordings, 0% at 74 and 10 ms, and 1, 3 and 5% with five seeds. The final grid equalled the daemon's in every run, with no refused frame, no resync and no update left unshown. So there are no refusals under loss to explain.
- **Injected damage** (a viewer row changed behind the stream, 0, 3 and 10% loss, three seeds):

| recording | found, median / worst, today | final | rows never found, today | final |
|---|--:|--:|--:|--:|
| bash | 418–422 / 987–1,214 ms | 200–239 / 537–837 ms | 0 | 0 |
| nvim | 437–507 / 1,737 | 148–150 / 1,317–1,678 | 0 | 0 |
| status line | 437 / 16,537 | 300 / 16,537 | 0 | 0 |
| idle prompt | 337 / 637 | 250 / 487 | 67 of 72 | 0 of 105 |

  The repair lands about 75 ms later. The 16.5 s worst case is a row the program keeps rewriting, and it is the same in both. Damage in rows a quiet session never rewrites was never found before; now a quiet, acknowledged session is sent a check by the heartbeat tick.
- **Tests on this machine.** merkur-codec 105 passed, merkur-e2e 134, merkur-client 514, merkur-wire 86. Dataplane: 1,174 passed and 53 failed. The same 53 fail without any of these changes, because this machine has no IPv6 and no built helper. `packages/shared`, `packages/protocol` and the web transport tests pass (478).
- **Fuzzing, in a separate session**, on the parsers of this branch: 5.0 and 49.4 million runs of the two libFuzzer targets for the new record and header forms, 1.5 million of a stricter one, and 36 million datagrams through a real pair of ends with loss, reordering and duplicates, comparing bytes, counters and what both ends hold. No crash and no disagreement. Miri found no undefined behaviour in the header coder. It found one header the daemon cannot produce that came back changed, one arithmetic slip on a malformed input run, and a fuzz target that did not compile. All three are fixed.
- **The whole Bazel suite, in a separate session** with a fresh build: 808 of 823 tests passed at `d89e0b9`, and 4 targets could not be built because their downloads (Playwright, Redis) are blocked here. No failing test name is new against the base, apart from what is listed next, all since fixed. The remaining failures are the edge, traversal, QUIC and dataplane suites, which need IPv6, a native client test that hangs on the base too, and a terminal client test that fails about one run in ten on both. The simulator's 11 suites pass.
- That run found five benchmark tests whose native daemon could not read the new datagrams, four lint errors, and about 200 lint findings that only the macOS baseline counts. At the final code (`5d1d69a`), 549 of 555 tests pass over every package this branch touches and everything built on them. One of the six failures was this report's own wording, now fixed. The other five suites fail in the same tests on the base. On Linux, no lint count differs from the base any more, except two that went down. macOS itself was not run.
- **After the last code change** (`5d1d69a`) I fuzzed the header, wire and record parsers again, for up to a minute each, without a finding. Every recording but the scrolling git log produced the same bytes as before that change.
- **The randomized model test** drives the real sealing state, header references and checks through loss both ways, reordering, duplication, parity rebuilds, forged bytes, new generations, resyncs and rebinds, and compares both ends. I planted six faults to see whether the tests notice: a receiver history that is too short, a removed guard, a check that is never answered, a counter that runs 128 ahead instead of 96, no padding, and a wrong window for the reference. Each now fails a test. In phase 1 two of these got past everything.
- **Six reviews by separate agents** that had not written the code: security and correctness of phase 2, then of each round of fixes. None found a way to break secrecy or to make the two ends disagree. They did find length leaks (section 8), a direct path that could be given up too early, input samples that could sway the choice of path, and typed bytes left in a buffer. All are fixed. The fix for the last one follows its advice and has a test, but no further review. No person has reviewed any of this.

**Cases that broke my own design**, all fixed, each covered by a test:
1. After a resume that repaired nothing, the daemon still believed rows were confirmed that the browser had forgotten.
2. A check that arrived during a local resize was dropped silently, and silence means agreement.
3. A whole datagram with its counter cut off opened as a short one. The first byte is now authenticated.
4. A check that could not be judged after reordering was taken as passed.
5. An older check could replace a newer one, and a late older frame could spoil a confirmed row.
6. A blocked reliable lane lost the browser's answer. It is now owed until there is room.
7. A daemon that stated every counter it opened paid more for that than the browser saved. It states one each time 32 more have passed.

## 7. The final design

**Short datagram.** `[0x80 | counter & 0x7f][ciphertext][tag 16]`, in place of `[channel][counter 5][ciphertext][tag 16]`. The daemon uses it for display datagrams, the browser for acknowledgements and input. The nonce is still the full counter, the tag is still 16 bytes, and the first byte is authenticated.
- *When it is correct:* a sender uses it only if `counter < (newest counter the other end is known to have opened + 1, or 0) + 96`. The receiver's newest is never below that, so the datagram is at most 96 past it.
- *Opening:* the receiver tries the counters that match the 7 bits, newest first, from 96 past its newest down to the end of the 1,024-slot replay window, skipping those already opened. A datagram in order, or fewer than 32 behind, opens at the first try, and the worst case is nine. Exactly the counters accepted today are accepted. Reordering between the edge and direct paths falls under the same window.
- *Cost:* a forged datagram can cost nine tag checks instead of one, and has nine times its chance of passing. For Poly1305 that is about 9 · 8⌈L/16⌉ / 2^106 for L bytes.

**Compact header.** Inside the seal: `rANS state | renormalization bytes | rest`. The symbols are the kind (no rows, compressed rows with one or two states, a short raw body, a long raw body, or the small-row form), the distance in counters to the reference, then every header field as its difference from the reference, then the hold time and the newest upstream counter opened. The state left after the header is the start state of the compressed rows, so a frame pays for one. The daemon picks compressed or plain by counting both in bits. The probability tables are fixed. They were trained on `training/` only, except the hold time's, which I set by hand because a replay has no real program to wait for.
- *Sequence:* the expected value is the reference's plus the counter distance, so the sequence costs almost nothing. This is how "send only one of the two" is met: the counter is sent and the sequence follows.
- *State:* the daemon keeps the last 128 headers and the newest acknowledged counter. The browser keeps the headers of the last 1,152 counters.
- *Reference rule:* only the newest datagram the browser acknowledged as received itself; not one rebuilt from parity, repaired reliably or sealed twice; at most 128 back.
- *Why it always resolves:* the replay window admits a datagram at most 1,023 behind the newest, so its reference is at most 1,151 behind, and is held.
- *Retirement:* by counter alone, so generations, resyncs and carrier swaps change nothing. A new Noise session drops everything on both ends.
- *Failure:* an unresolvable reference is dropped like a lost datagram. It is never acknowledged, so its rows are sent again. FEC rebuild and replay work on the whole frame, which is restored first.

**Small rows (what is left of idea 2).** For bodies up to 48 bytes and 6 runs: where the run stands (ending at the cursor, starting at it, where the last run away from it was, or elsewhere) and its style, each coded against the last runs in the acknowledged reference, then its characters as plain bits: 7 for ASCII, 7 for the script block last written, 21 otherwise. The daemon decodes its own output and uses the form only if the bytes are equal. Prediction, input history and the number of browsers play no part.

**Upstream.** Acknowledgements and input runs share one lane and one counter, so either can be told against the other.
- The daemon states the newest counter it opened in the display header, each time it has moved by 32. No two stated counters share a block of 32, so a datagram names its reference by blocks back, up to 128.
- An acknowledgement expects everything since the reference to have arrived, at the rate the reference saw, and names the exceptions. A run codes its base, count and lengths, and sends the typed bytes as they are.
- The daemon holds 1,152 of them, for the reason above. The reliable copies of both are unchanged.

**Input answered by the display.** A key arms the liveness deadline without a ping. The display frame or input ACK that states the key cancels it.
- The header says how long the daemon held the input, 0 to 14 ms or "longer". The browser subtracts that and has a round trip sample, unless the input was sent twice. The sample sets the retry time and the readout. It never enters the figures that choose between paths.
- When the answer is overdue, the resend also pings every path once, and the resent datagram goes out on the other live path too.
- Where a second answer could not arrive before the deadline, the run asks for a reliable one, and gets it once per input.

**Input ACK.** Not sent when a display frame admitted in the same turn states that input. If that frame is lost, a later frame or the browser's resend covers it.

**Screen check.** One 64-bit hash over the settled rows, plus the rows left out. It rides in a display datagram that is going out. Otherwise it is a record, type `0x45`: `[generation 4][seq 4][hash 8][bitmap of rows left out]`.
- The daemon remembers confirmed rows and checks again only when a settled row is not among them, at today's intervals. A quiet session is checked on the heartbeat tick.
- The browser keeps comparing the confirmed rows itself, every 5 frames or 500 ms.
- A mismatch is answered with type `0x46`: `[generation 4][(row 2, hash 8)…]`, or no rows when it could not judge. The daemon sends again the rows that differ, as today.
- A lost check is due again at once. A resume, a snapshot or a new session clears both ends.

**Heartbeat.** The ping token is the low 4 bytes of the same microsecond clock, and the reliable copy of the pong no longer carries the daemon's clock, which the browser never read from it. A pong delayed by over 71 minutes could be read as an answer to a newer ping.

**Padding.** A datagram whose rows go as symbols, and an input run, are padded to the length they would have with every plain bit set. They, and every frame that moves the cursor, are padded to at least 7 bytes, 24 with the seal.

**Typed spaces.** When the cursor moves along its row over blank cells and changes none, the daemon sends those cells anyway, as a new version of the row that the browser has yet to confirm (`restate_passed_cells` in `display/send.rs`, `OwedCells` in `connection.rs`). The row's hash stays the same, so checks and resumes are not affected.

### What changed, file by file
Every side is changed on the branch; there is no switch and no old path.
- Rust: merkur-codec (`link.rs`, `link_rows.rs`, `link_up.rs`, `link_model.rs`, `link_train.rs`, `check.rs`, `mz/`), merkur-e2e `lib.rs`, merkur-wire `protocol.rs`, merkur-client (`session.rs`, `session/direct.rs`, `session/path_selection.rs`, `liveness.rs`, `viewer/receive.rs`), merkur-client-native, term-wasm, e2e-wasm, `apps/tui`, and in the dataplane `connection.rs`, `lib.rs`, `transport.rs`, `planner.rs`, `perf_trace.rs`, `session/liveness.rs`, `session/resume.rs` and `display/`.
- TypeScript: `packages/shared/src/transport.ts`, `packages/protocol/src/index.ts`, `apps/web/src/transport/browser-client-session.ts`, `scripts/analyze-quic-netlog.ts`.
- Theory and gates: `tools/tamarin/merkur_record.spthy` and its README, `scripts/tamarin.ts`, `scripts/security-review.ts`, the fuzz targets in `tools/bolero/`, the simulator's client in `tools/sim/`, and the benchmarks' native daemon (`merkur-client/examples/browser_session_oracle.rs`, `scripts/perf/client-session-fixture.ts`).
- Docs and rules: `docs/session-wire-spec.md` §7.5, `docs/security.md`, `docs/transport.md`, `docs/display-invariants.md`, and the `display`, `protocol`, `client-core` and `crypto-bootstrap` rules.
- `merkur_codec::VERSION` was 39 for this design; section 11 makes it 40.

### Proofs
A new theory, `tools/tamarin/merkur_record.spthy`, models the datagrams of a session in both directions: whole and short forms, the replay guard they share, and the reference a datagram names. **Tamarin 1.12.0 verified all 14 lemmas** through the repository's own gate (`tamarin:prove`):
- a receiver opens exactly what its peer sealed, under that key, lane, counter and form;
- each counter opens once, and no key seals twice under one nonce;
- neither form opens as the other, and content is secret until that direction's key leaks;
- a reference always names a datagram the other end had opened, read against the same content.

The theory lets a short datagram open under any unopened counter, which is more than the code allows. That the 7 bits always find the right counter is arithmetic, so a Rust test checks it against the real functions for every case that can differ.

I also broke the model on purpose. Leaving out the first byte, leaving the lane out of the nonce, or taking statements from the network unauthenticated each breaks a lemma. With the replay guard removed from the short path, Tamarin finds a trace that opens one counter twice. Two mutants gave no verdict within 90 s each: a sender that reuses a counter, and an end that states a counter it never opened. Giving each form its own guard breaks nothing while the key is secret.

The session and rebind theories were not proved again. Their files changed, but no handshake message, key derivation, MAC or check they model did, and the record gives that reason (`tamarin:confirm`). That judgment is mine.

## 8. What an observer of lengths learns

- Phase 1's padding hid one plain typed character. The reviews showed that it did not hide several at once, a styled one, or one beside a screen check. Now characters go as plain bits and the datagram is padded to the worst case.
- **A typed space** was the hard one, and gave away where words end. It changes no cell, so it left as a frame without rows, today as well as in my design. Padding that frame to a fixed length hid it only when keys were far apart. Now it is sent as a letter is sent, whether or not the daemon can tell that it answers a key. My first rule asked that. The last review found two everyday orders where the answer is wrong: an echo slower than the next key, and an echo that overtakes the count of its own key. A test types the same line with letters and with spaces through the real send path, on four links, in eleven rhythms that include those two orders, and at the edge of the screen. With the first rule put back, 16 of its lines differ. Every datagram leaves at the same time, and wherever each key is acknowledged before the next it has the same length.
- One leak is left there. When keys come faster than acknowledgements, and for the first key of a new line, the row goes whole and compressed. Its length depends on its text, and in the test a space changed it by up to 5 bytes. On longer lines it was up to 16, because of the epoch declaration; section 11 removes that part. Any compressed row has the rest, today's included. Hiding it would mean padding every such row.
- In a real session every ASCII character, a space over a blank cell included, is 24 bytes. The first Cyrillic, accented or euro character after ASCII is 25 and a wide one 28. Measured with padding off and on, before spaces were sent as rows, padding adds 0 to 7% to all downstream bytes, 13% on the spinner, and up to 2% upstream. Sending spaces as rows adds nothing at the median, at most 3.8% without loss and 7.5% with it, on nvim at 200x60. Every number above includes both.
- An observer can still see a run of equal characters written at once, whether anything was echoed (as today, as an extra datagram), and the length of a compressed frame, which a frame uses when that is smaller.
- An input run's length says how many records it holds and how long they are, never what they say.
- New: the longer datagram that carries a check shows when a check was due. Today a separate record shows that, and how many rows it covered.

## 9. What failed or was dropped

- **An echo named by its key** (idea 2 as proposed) was dropped. In phase 1, removing every character symbol for free would have saved 168 bytes of bash's 16,560 display bytes (1.0%), 310 of Cyrillic's 11,495 (2.7%) and 226 of the fast typist's 21,033 (1.1%). It would need input history on both ends and a second form for other viewers.
- **Trained tables for characters** were dropped in phase 2. What they saved is what the length gave away.
- **A presence bitmap for the header** was rejected, because one bitmap byte is 8 bits before any value.
- **A check that only ever takes its own record** lost to one that rides in a datagram, 2,812 bytes of records in `1+3` against 9,039 in `3`, where riding is not possible.
- **Joining the "input arrived" frame with the echo** needs a clock, which the no-clock rule forbids.
- **Hiding a space by padding alone** failed. On the real send path 27 of 48 typed lines still differed in some datagram's length, by up to 13 bytes.
- **Padding frames that show nothing** to 24 bytes cost up to 19% in phase 1 and would not hide whether a key was echoed. They stay at 18 bytes.
- **Five of my own checks were wrong and were redone.** Heartbeats counted at the wrong rate, the pongs per key missing in every arm, and upstream input counted with short key records. That one is still in phase 1's and today's upstream figures, which are slightly too low. The test for equal lengths built rows the small form refuses, so it had only tested the raw form; it now asserts the form it tests. And I built crate by crate, which missed two files that no longer compiled (the browser session oracle and the simulator's client); a full Bazel run found them.

**Deviations and assumptions**
- *Recordings:* all requested programs, both sizes, with keys; Mosh received the keys through mosh-client, half a round trip early so that they arrive at their recorded times. The two btop recordings are measured but **not published**, because btop draws the machine it runs on.
- *Mosh:* loss was applied downstream only. The full-screen gradient at 200x60 ran 30 to 67 ms late in all its runs and at 120x40 15 to 24 ms late; I kept both rather than discard them. No light run was more than 8 ms late. Mosh was run once, in phase 1; both phases are compared with those runs.
- *Merkur:* a relay path only, no loss of what the browser sends, no prediction, and display credit never short.
- *Training:* sections 1 to 10 use the MZ model as it was; section 11 retrains it. The header and upstream tables were trained on `training/`, 18 separate recordings.
- *The earlier arms* are rebuilt from their commits; the branch tip has only the final design.
- *Branch:* `claude/small-updates-experiment` on origin holds another run of this same experiment, with its own report and different code. I did not push over it. This work is on `claude/small-updates-experiment-2`.
- *Hooks:* installed, none bypassed. The security-review skill could not run (`fatal: ambiguous argument 'origin/HEAD...'`), so the review notes on my commits are my own.

**What this does not prove:** anything about a real browser, real networks, carrier handover, direct paths, prediction together with the new forms, or battery and CPU on a phone. No live session has run on this design.

## 10. Recommendation: ship it, as one cutover, once these pass

1. **CI, above all the live transport tests** (`test:e2e:transport`). Only they exercise a real handshake, a rebind and a path change on the new record form.
2. **A session in Zen and on the iPhone.** The input answer replaces a reliable message, and only a real radio shows how the retry behaves.
3. **A human review of the record layer.** It should cover `open_short_into` and `short_datagram_holds` in `packages/merkur-e2e/src/lib.rs`, with §7.5 of the wire spec and the new theory beside them.
4. **Then stop on bytes.** Half of what is left is tags. Two things would still matter, and both are your decisions: the parity datagram per small update, which is what loses to Mosh on lossy links, and the heartbeat period, which is what loses on an idle prompt.

`results/TABLES.md` has every table per recording, loss rate and arm. `results/` has one line per run.

## 11. The MZ model, retrained on more kinds of programs

`CODEC.md` replaces the coder this section describes, and its table against Mosh.

**Keep it. Compressed display bytes fall 7.6% on programs the model never saw and 8.2% on the measuring set, and btop falls 15% at 120x40 and 11% at 200x60. The length of a typed line no longer moves with the epoch declaration: at most 5 bytes instead of 16, in a shell or in an editor with a ruler. One held-out recording, micro at 120x40, sends up to 3% more in all, with parity. Of 14 recordings, only btop at 200x60 still costs more than Mosh per screen, 1.11 times (before: 1.23). With FEC it is 1.43 times (before: 1.50), and the flood at 200x60 is 1.46.**

Every figure here is a measurement in the simulator, against commit `dccddd93`, unless it says *estimate*.

### Where btop's bytes went

At 200x60, 10,489 bytes of compressed rows: colours 4,107, glyphs 3,979, item tags 625, copies 534, run lengths 491, row heads 461, literal-or-copy choices 292. Cells sent again although unchanged are about 6%. So it was partly the prior and partly the contexts:

- Eight recent colours were too few for a gradient. Now fourteen.
- A run's length was coded alike for a border, a fill and a space. Now by the class of the character, blanks apart.
- A row's first column and its cell count were coded without knowing whether rows begin at column 0. Now by that.

### Training

What the shipped model was trained on is not in this repository, so it could not be repeated. The trainer moves the shipped model instead: each old table counts as 64 symbols, no context is dropped, and one recording counts for at most 30,000 symbols.

- *Training set:* 60 recordings, of which 54 are in `training/`. The other six are btop and htop. They show the machine they ran on, so they are not here, **and the exact model cannot be made again from this repository alone.** The model holds symbol frequencies, no text.
- *Order of work:* the committed model is what the committed trainer writes with the committed encoder and send path, from the shipped model and these 60 recordings.
- *Choosing:* contexts, weights and the cap were chosen on the held-out set: calcurse, lynx, micro, nano, ranger, rich, visidata and a tools session in `heldout/`, and top and glances, which are not here. The measuring set was not used to choose.

### The send path

Two changes beside the model, both in `apps/daemon/dataplane/src/display/`.

**The declaration no longer follows the text.** The daemon used to count acknowledged *compressed* frames. After 32 it declared an epoch, 14 bytes on every compressed frame until one was acknowledged. One character could decide whether a short row was compressed, so it moved the declaration by a datagram, and there the 14 bytes made another short row go out raw. Now the first flush after an input is taken for a typed echo, and so is each later one that changed only the cursor's row (and the row above, when it wrapped), until a wider one comes. It does not count, is not folded, and carries no declaration. Every other frame counts, compressed or raw. A frame small enough to have both forms never carries one.

`a_long_typed_line_sends_what_letters_send` types 60 lines of 60 and 100 random keys at 40 columns, each with a space and with three letters in one place, in the two rhythms where keys outrun acknowledgements, on the typing device and on one that watches, in a shell and in an editor that also writes the column on its last row. For every other text the program first prints 40 updates, so that a declaration is due as the typing starts. That is 480 lines:

| send path | model | lines over 5 bytes | largest difference |
|---|---|--:|--:|
| before | shipped | 33 of 480 | 16 |
| before | retrained | 26 of 480 | 13 |
| after | retrained | 0 of 480 | 3 |

With the new code, six more random sets without the 40 updates: at most 4. With 24, 32 or 40 updates before every line, and echoes 1 or 60 ms after their keys: at most 5, where the two rows before differ on 9 to 29 lines by 12 to 16. Those 5 bytes are the row's own text in a compressed row. Removing them would mean sending such rows raw or padded, and was not tried.

What was tried on the way, bytes against the first version of this section on the held-out set at 74 ms, and on the two long btop recordings:

- Leaving out every flush of the cursor's row, input or not: -1.0%, but btop +3.6% (+8.6% at 20 ms). btop writes its own one-row updates there, so its epoch came late.
- The same with a lower count, 6 to 24: worse held out at every step down.
- Counting, but never folding, frames small enough for both forms: +0.6%, and still 11 bytes apart on one line.
- Asking whether an input came first: -0.4%, btop -2.0%. But an editor's flush, with its ruler, was wider than an echo and still differed by 11 to 12 bytes.
- The last one, and always compressing a frame that may carry a declaration: 6 bytes on one line, but against the last one +0.3% held out, +0.4% measuring and +4.9% on the spinner.
- Asking whether an input came first, and leaving out the first flush after one whatever its width: 3 bytes, and against asking alone +0.03% held out and +0.02% measuring. Kept.

Not covered: what one key draws after its first wide flush, or when that flush was lost, was thrown away before it was sent, or held other output. Those frames count and may carry a declaration. No test measures this, and all length tests here run without loss.

**The planner's row prices carry over.** It keeps separate prices for frames with and without held rows, and with and without an epoch. The first acknowledged row, or the first epoch, started a set with no prices, so it assumed half of raw: 950 bytes for a 34-row nvim repaint that took 160. It cut the repaint into five datagrams to fit sizes that were not there. The old model had the same fault and happened to cut into two. An empty set now starts from the nearest one with observations.

One coarseness is left. All rows up to 512 bytes share one price, so a few tiny typed rows, which cost over half of raw, raise the price of a wide one. micro at 120x40 shows it: a 24-row repaint goes out in five datagrams.

### Bytes

60 Hz, no loss. "Compressed" is the display payload; "all" is every byte down.

| set | recordings | round trip | compressed | all | least gain |
|---|--:|--:|--:|--:|---|
| held-out | 20 | 74 ms | -7.6% | -4.2% | micro 200x60, -2.4% |
| held-out | 20 | 20 ms | -9.3% | -4.4% | micro 200x60, -2.6% |
| measuring | 30 | 74 ms | -8.2% | -3.9% | spinner 200x60, +0.2% (5 bytes) |
| measuring | 30 | 20 ms | -8.0% | -3.9% | spinner 200x60, -0.0% |
| two longer btop recordings, held out | 2 | 74 ms | -11.1% | -8.9% | 200x60, -10.1% |
| two longer btop recordings, held out | 2 | 20 ms | -15.6% | -10.9% | 200x60, -14.2% |

At 50 and 110 ms, held-out -8.4% and -7.0%, measuring -8.1% and -8.9%. At 3% loss, 74 ms and three seeds, -7.6% and -8.0%. Percentages are geometric means over recordings.

Screen for screen at 74 ms, payload bytes per screen, and against Mosh:

| recording | before | after | Merkur/Mosh | with FEC |
|---|--:|--:|--:|--:|
| btop 120x40 | 326 | 276 | 0.88 -> 0.74 | 1.00 -> 0.80 |
| btop 200x60 | 614 | 555 | 1.23 -> 1.11 | 1.50 -> 1.43 |
| bat 120x40 | 725 | 633 | 0.78 -> 0.68 | 0.84 -> 0.68 |
| bat 200x60 | 965 | 859 | 0.76 -> 0.68 | 1.01 -> 0.82 |
| flood 120x40 | 1,224 | 1,194 | 0.93 -> 0.91 | 0.99 -> 0.93 |
| flood 200x60 | 1,901 | 1,805 | 1.02 -> 0.96 | 1.53 -> 1.46 |
| git log 120x40 | 311 | 270 | 0.84 -> 0.73 | 0.88 -> 0.73 |
| git log 200x60 | 449 | 403 | 0.98 -> 0.88 | 1.07 -> 0.93 |
| gradient 120x40 | 5,629 | 5,404 | 0.60 -> 0.58 | 0.74 -> 0.71 |
| gradient 200x60 | 12,994 | 12,687 | 0.60 -> 0.59 | 0.76 -> 0.75 |
| bash typing 120x40 | 40 | 40 | 0.47 | 0.47 |
| spinner 120x40 | 37 | 37 | 0.38 | 0.38 |
| nvim insert 120x40 | 124 | 119 | 0.88 -> 0.84 | 0.97 -> 0.88 |
| vim motions 120x40 | 95 | 90 | 0.69 -> 0.65 | 0.80 -> 0.69 |

Mosh was not run on the held-out set.

### Correctness, latency and cost

- No run diverged, refused a frame or left an update unshown, in all 490 runs of each model.
- Without loss, mean, p50 and p95 latency are identical in every run. With 3% loss, 60 seeds each on five recordings, among them each whose p95 or p99 moved with three seeds, no mean differs beyond its noise (largest, btop 120x40: -0.27 +- 0.26 ms).
- Codec CPU, both models in one process on the same rows, one core, median of 61 paired rounds, mean over recordings. Without an epoch: encode -1.5%, decode -2.3%. With one: encode -1.5%, decode -3.2%. The worst recording encodes 2.2% slower, and the worst decodes 2.7% slower. Read encode as unchanged: runs differ by about 2%. To pay for the new contexts, a frame that goes out from the static model is no longer walked twice, and the decoder's colour list got cheaper. The daemon's planning time was not measured apart.
- Size: tables 76,076 -> 77,219 bytes. The browser's terminal module, from the release build: 686,871 -> 686,944 bytes, gzipped 300,665 -> 301,671.

### What got worse

- micro at 120x40, held out, sends 1.6 to 3.1% more in all at 50, 74 and 110 ms (at most 285 bytes of 9,243), and at 200x60 up to 1.3%. The compressed bytes are fewer. One repaint goes out in four more datagrams, and those earn one more parity datagram. The price of a repaint above is why, and it starts with the wider echo rule. At 20 ms both are smaller.
- The held-out tools session, with its screens far apart at a 20 ms round trip, sends 11 more bytes of 2,687. Raw frames count now, so it declares an epoch it is too short to use. At 74 ms and above it is smaller than before.
- The spinner at 200x60 sends 5 more bytes at 74 ms, of 2,504 compressed.

### Not done

The model and its contexts change the wire, so `merkur_codec::VERSION` is 40.

- **A palette in the epoch.** 94 to 96% of the 24-bit colours btop sends in full were sent in an earlier frame. *Estimate:* 2 to 4% off btop, at most 0.4% elsewhere. Not built.
- Not run: `test:e2e:transport`, and the full `bazel test //...`, whose browser and Redis tests need downloads this machine's network refuses. No live session, real browser or phone has run this.

Tests: `bazel test //:protocol //:rust_lint //packages/merkur-codec/... //packages/display-fixture/...` ran 481 targets, and 475 pass, the typed-space test and its longer version among them. The other six (the dataplane, two of the edge, traversal, the native client and the edge network control) fail on the unchanged code here as well; the logs show a missing IPv6 loopback. Test by test, the dataplane's 53 failures are the same 53. The web test that reads the regenerated grids passes.

Runs are in `results/model/replays.jsonl`, one line each. The recordings' made-up home is `/tmp/rec/<name>/home/demo`.

## 12. Both together

The burst rule of `BURSTS.md` and the model and send path of section 11, in one build. 60 Hz, 74 ms, 1 ms turns; the daemon believes 20 ms and 60 Hz, as in section 1. "Before" is commit `dccddd93`. 3% is the mean of three seeds. Bytes are every byte down, p99 is the slowest hundredth of the updates in milliseconds.

| recording | Mosh 0% | before 0% | after 0% | after/Mosh | p99 0% | before 3% | after 3% | p99 3% |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 55,511 | 19,419 | 19,136 | 0.34 | 37 → 37 | 36,981 | 36,477 | 37 → 37 |
| cyrillic-120x40 | 42,452 | 13,504 | 13,460 | 0.32 | 37 → 37 | 25,447 | 25,375 | 37 → 37 |
| fast-typist-120x40 | 62,193 | 23,494 | 23,132 | 0.37 | 37 → 37 | 46,147 | 45,300 | 37 → 37 |
| idle-prompt-120x40 | 2,026 | 3,308 | 3,284 | 1.62 | 37 → 37 | 3,308 | 3,284 | 37 → 37 |
| nvim-insert-120x40 | 48,421 | 22,291 | 20,571 | 0.42 | 37 → 37 | 39,124 | 37,116 | 37 → 37 |
| password-120x40 | 9,408 | 3,730 | 3,699 | 0.39 | 37 → 37 | 6,028 | 5,983 | 112 → 112 |
| spinner-120x40 | 36,862 | 10,963 | 10,964 | 0.30 | 37 → 37 | 20,060 | 20,056 | 37 → 37 |
| status-clock-120x40 | 12,484 | 7,084 | 6,033 | 0.48 | 37 → 37 | 10,218 | 8,966 | 62 → 62 |
| tui-input-120x40 | 38,759 | 15,978 | 15,714 | 0.41 | 37 → 37 | 29,875 | 29,369 | 37 → 37 |
| vim-motions-120x40 | 19,962 | 13,318 | 11,599 | 0.58 | 37 → 37 | 19,546 | 17,767 | 37 → 37 |
| heavy-bat-120x40 | 3,673 | 34,509 | 5,755 | 1.57 | 61 → 56 | 36,064 | 5,755 | 61 → 56 |
| heavy-btop-120x40 | 8,133 | 16,512 | 14,414 | 1.77 | 37 → 37 | 18,604 | 16,818 | 87 → 87 |
| heavy-flood-120x40 | 5,882 | 82,410 | 18,429 | 3.13 | 53 → 54 | 89,922 | 19,984 | 53 → 68 |
| heavy-gitlog-120x40 | 21,163 | 17,937 | 17,012 | 0.80 | 37 → 37 | 30,713 | 29,143 | 111 → 111 |
| heavy-gradient-120x40 | 554,232 | 216,682 | 208,046 | 0.38 | 37 → 37 | 244,011 | 232,415 | 62 → 62 |
| bash-typing-200x60 | 55,063 | 18,433 | 18,287 | 0.33 | 37 → 37 | 35,127 | 34,862 | 37 → 37 |
| cyrillic-200x60 | 42,166 | 13,502 | 13,467 | 0.32 | 37 → 37 | 25,408 | 25,358 | 37 → 37 |
| fast-typist-200x60 | 60,790 | 22,110 | 21,782 | 0.36 | 37 → 37 | 43,401 | 42,889 | 37 → 37 |
| idle-prompt-200x60 | 2,050 | 3,217 | 3,193 | 1.56 | 37 → 37 | 3,217 | 3,193 | 37 → 37 |
| nvim-insert-200x60 | 47,129 | 22,468 | 21,505 | 0.46 | 37 → 37 | 38,284 | 37,399 | 37 → 37 |
| password-200x60 | 9,423 | 3,759 | 3,733 | 0.40 | 37 → 37 | 6,065 | 6,026 | 112 → 112 |
| spinner-200x60 | 36,922 | 10,962 | 10,967 | 0.30 | 37 → 37 | 20,057 | 20,059 | 37 → 37 |
| status-clock-200x60 | 12,534 | 6,735 | 6,567 | 0.52 | 37 → 37 | 9,929 | 9,657 | 62 → 62 |
| tui-input-200x60 | 38,459 | 15,933 | 15,662 | 0.41 | 37 → 37 | 29,790 | 29,253 | 37 → 37 |
| vim-motions-200x60 | 20,838 | 12,853 | 12,327 | 0.59 | 37 → 53 | 19,683 | 18,898 | 37 → 53 |
| heavy-bat-200x60 | 5,239 | 50,344 | 8,561 | 1.63 | 61 → 56 | 52,611 | 8,561 | 61 → 60 |
| heavy-btop-200x60 | 8,616 | 17,272 | 15,747 | 1.83 | 37 → 37 | 19,424 | 18,060 | 87 → 87 |
| heavy-flood-200x60 | 8,404 | 195,866 | 39,798 | 4.74 | 53 → 53 | 196,013 | 39,804 | 53 → 76 |
| heavy-gitlog-200x60 | 25,052 | 27,400 | 25,039 | 1.00 | 37 → 37 | 46,257 | 42,860 | 86 → 86 |
| heavy-gradient-200x60 | 1,336,690 | 525,338 | 514,598 | 0.38 | 37 → 37 | 536,060 | 529,641 | 86 → 86 |

- No run diverged, refused a frame or left an update unshown.
- On light recordings the delay is the same, but for vim-motions at 200x60, where a few updates come 16 ms later.
- A flood's updates are 2 to 3 ms later on average without loss. With 3% loss they are 4 to 7 ms later, and the slowest come up to 23 ms later at the 99th percentile. Section "What got worse" of `BURSTS.md` has the worst cases.
- An independent reading of the two together found two ways a typed echo could still carry a declaration, and both are closed. A screen held for its period while a key came in counted as that key's answer; what a flush may answer is now read when its output is applied, not when it leaves. And a flush that was thrown away or refused counted as an answer; now only one a carrier took does. No recording's bytes or delays changed. Section 11 describes the rule before this; `docs/display-invariants.md` has the present one.
- The length tests of section 11 pass with the burst rule in place. Of the dataplane's unit tests the same 53 fail here before and after, for want of an IPv6 loopback.

The runs are in `results/both/`.
