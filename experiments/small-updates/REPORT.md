**On light updates the final design sends fewer encrypted bytes than Mosh on 18 of 20 recordings at 0% loss, with a median of 0.69 times Mosh's bytes (today: 2.04). It does not on the idle prompt, at either size (1.64 and 1.63). At 3% loss it is a tie: 10 of 20, median 0.99.**

Counted as whole IP packets the final design still loses to Mosh on most recordings, because it sends more packets: at +48 bytes per datagram it is smaller on 3 of 20, median 1.20. Latency was no worse than today's in any run, and every run ended with the right screen. All of this is a replay in a simulator, not a live session.

**Recommendation: ship part.** Section 10 says which parts and what must come first.

Base: `7013969` (main at the time; it contains `a769f5920`). Every arm is in the last code commit, `932fab8`, selected by `MERKUR_SMALL_ARM`. A shipped version would have no such switch.

The arms: **1** codes the header against an acknowledged one and shortens the record counter. **3** replaces the row checks with one screen check. **2** in `1+2+3` is the form of idea 2 that survived. **final** adds what was left to take after those three.

## 1. Downstream bytes

74 ms round trip, 0% loss, all encrypted bytes from the server: display, FEC, checks, input ACKs and heartbeats. Mosh is the median of three runs.

| recording | Mosh | today | 1 | 3 | 1+3 | 1+2+3 | final | today/Mosh | final/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 55,511 | 113,127 | 89,516 | 90,343 | 66,215 | 63,296 | 38,562 | 2.04 | 0.69 |
| cyrillic-120x40 | 42,452 | 71,458 | 53,854 | 68,339 | 50,497 | 48,122 | 28,960 | 1.68 | 0.68 |
| fast-typist-120x40 | 62,193 | 114,920 | 83,262 | 109,050 | 77,201 | 74,846 | 42,149 | 1.85 | 0.68 |
| idle-prompt-120x40 | 2,026 | 6,642 | 6,239 | 4,554 | 4,110 | 4,087 | 3,330 | 3.28 | 1.64 |
| nvim-insert-120x40 | 48,421 | 87,925 | 68,208 | 71,902 | 51,841 | 48,391 | 34,160 | 1.82 | 0.71 |
| password-120x40 | 9,408 | 19,505 | 15,259 | 18,669 | 14,304 | 13,962 | 8,037 | 2.07 | 0.85 |
| spinner-120x40 | 36,862 | 29,673 | 16,785 | 27,793 | 14,865 | 9,969 | 10,840 | 0.80 | 0.29 |
| status-clock-120x40 | 12,484 | 30,995 | 26,338 | 13,122 | 8,465 | 7,221 | 6,949 | 2.48 | 0.56 |
| tui-input-120x40 | 38,759 | 58,729 | 45,116 | 52,943 | 39,033 | 37,647 | 25,486 | 1.52 | 0.66 |
| vim-motions-120x40 | 19,962 | 44,459 | 36,859 | 33,900 | 26,003 | 25,223 | 17,842 | 2.23 | 0.89 |
| bash-typing-200x60 | 55,063 | 114,022 | 90,705 | 89,355 | 65,595 | 62,688 | 38,066 | 2.07 | 0.69 |
| cyrillic-200x60 | 42,166 | 72,424 | 54,825 | 69,393 | 51,284 | 48,873 | 29,588 | 1.72 | 0.70 |
| fast-typist-200x60 | 60,790 | 110,509 | 80,433 | 104,896 | 74,565 | 72,209 | 41,010 | 1.82 | 0.67 |
| idle-prompt-200x60 | 2,050 | 6,642 | 6,237 | 4,560 | 4,112 | 4,089 | 3,334 | 3.24 | 1.63 |
| nvim-insert-200x60 | 47,129 | 95,952 | 76,480 | 71,050 | 51,120 | 47,760 | 33,501 | 2.04 | 0.71 |
| password-200x60 | 9,423 | 19,741 | 15,496 | 19,072 | 14,657 | 14,303 | 8,320 | 2.09 | 0.88 |
| spinner-200x60 | 36,922 | 29,673 | 16,786 | 27,799 | 14,869 | 9,973 | 10,844 | 0.80 | 0.29 |
| status-clock-200x60 | 12,534 | 40,300 | 35,307 | 14,030 | 9,037 | 7,399 | 7,265 | 3.22 | 0.58 |
| tui-input-200x60 | 38,459 | 57,676 | 44,141 | 52,124 | 38,107 | 36,766 | 24,842 | 1.50 | 0.65 |
| vim-motions-200x60 | 20,838 | 51,017 | 43,143 | 34,101 | 25,834 | 25,106 | 17,667 | 2.45 | 0.85 |
| heavy-bat-120x40 | 3,673 | 1,258,971 | 1,256,745 | 1,258,138 | 1,255,912 | 1,255,912 | 1,255,680 | 342.76 | 341.87 |
| heavy-btop-120x40 | 8,133 | 27,331 | 25,793 | 18,378 | 16,477 | 16,191 | 15,917 | 3.36 | 1.96 |
| heavy-flood-120x40 | 5,882 | 10,044,723 | 10,042,608 | 10,043,890 | 10,041,775 | 10,041,775 | 10,040,262 | 1,707.71 | 1,706.95 |
| heavy-gitlog-120x40 | 21,163 | 35,759 | 30,350 | 34,125 | 28,558 | 28,522 | 23,843 | 1.69 | 1.13 |
| heavy-gradient-120x40 | 554,232 | 223,855 | 217,715 | 223,022 | 216,882 | 216,882 | 216,638 | 0.40 | 0.39 |
| heavy-bat-200x60 | 5,239 | 1,593,147 | 1,590,789 | 1,591,914 | 1,589,556 | 1,589,556 | 1,589,160 | 304.09 | 303.33 |
| heavy-btop-200x60 | 8,616 | 32,672 | 31,042 | 19,319 | 17,327 | 17,075 | 16,861 | 3.79 | 1.96 |
| heavy-flood-200x60 | 8,404 | 23,756,863 | 23,754,963 | 23,755,630 | 23,753,730 | 23,753,730 | 23,746,497 | 2,826.85 | 2,825.62 |
| heavy-gitlog-200x60 | 25,052 | 47,930 | 41,910 | 46,119 | 40,016 | 39,910 | 36,233 | 1.91 | 1.45 |
| heavy-gradient-200x60 | 1,336,690 | 537,977 | 526,851 | 536,744 | 525,618 | 525,618 | 525,383 | 0.40 | 0.39 |

`bat` and the flood are large in every arm because Merkur sends scrollback and Mosh skips it. This work does not change that.

With loss (Merkur: mean of five seeds; Mosh: median of three runs, which differ by up to 6.5% on light recordings, so 0.95 to 1.05 is a tie):

| recording | Mosh 3% | today 3% | final 3% | final/Mosh 3% | final 1% | final 5% |
|---|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 56,558 | 154,901 | 55,271 | 0.98 | 53,654 | 55,540 |
| cyrillic-120x40 | 43,125 | 101,194 | 40,224 | 0.93 | 39,753 | 40,447 |
| fast-typist-120x40 | 62,228 | 169,620 | 63,397 | 1.02 | 61,747 | 63,656 |
| idle-prompt-120x40 | 2,049 | 6,642 | 3,330 | 1.63 | 3,330 | 3,404 |
| nvim-insert-120x40 | 48,729 | 125,729 | 49,405 | 1.01 | 48,884 | 49,483 |
| password-120x40 | 9,562 | 24,966 | 10,144 | 1.06 | 9,650 | 10,383 |
| spinner-120x40 | 37,005 | 54,704 | 19,824 | 0.54 | 19,289 | 20,078 |
| status-clock-120x40 | 13,285 | 38,877 | 9,886 | 0.74 | 9,303 | 9,990 |
| tui-input-120x40 | 39,614 | 86,746 | 38,999 | 0.98 | 38,383 | 39,314 |
| vim-motions-120x40 | 20,350 | 57,761 | 23,598 | 1.16 | 22,922 | 23,772 |
| bash-typing-200x60 | 55,782 | 154,161 | 53,890 | 0.97 | 52,387 | 54,108 |
| cyrillic-200x60 | 42,317 | 102,141 | 40,823 | 0.96 | 40,339 | 41,039 |
| fast-typist-200x60 | 61,093 | 162,482 | 61,110 | 1.00 | 59,447 | 61,250 |
| idle-prompt-200x60 | 2,051 | 6,642 | 3,334 | 1.63 | 3,334 | 3,397 |
| nvim-insert-200x60 | 47,332 | 132,197 | 47,933 | 1.01 | 47,470 | 48,118 |
| password-200x60 | 9,537 | 25,199 | 10,422 | 1.09 | 9,934 | 10,652 |
| spinner-200x60 | 36,986 | 54,704 | 19,827 | 0.54 | 19,292 | 20,081 |
| status-clock-200x60 | 13,364 | 49,301 | 10,634 | 0.80 | 10,081 | 10,868 |
| tui-input-200x60 | 40,112 | 85,481 | 38,343 | 0.96 | 37,681 | 38,606 |
| vim-motions-200x60 | 21,376 | 65,378 | 24,190 | 1.13 | 23,697 | 24,398 |
| heavy-bat-120x40 | 4,331 | 1,259,037 | 1,255,747 | 289.94 | 1,255,734 | 1,255,747 |
| heavy-btop-120x40 | 8,711 | 30,965 | 18,627 | 2.14 | 17,469 | 18,815 |
| heavy-flood-120x40 | 5,893 | 10,044,723 | 10,040,262 | 1,703.76 | 10,040,262 | 10,040,380 |
| heavy-gitlog-120x40 | 25,267 | 54,851 | 38,290 | 1.52 | 35,415 | 39,858 |
| heavy-gradient-120x40 | 823,549 | 253,422 | 244,347 | 0.30 | 220,700 | 245,864 |
| heavy-bat-200x60 | 4,885 | 1,593,214 | 1,589,226 | 325.33 | 1,589,200 | 1,589,226 |
| heavy-btop-200x60 | 9,051 | 34,992 | 18,622 | 2.06 | 16,941 | 19,458 |
| heavy-flood-200x60 | 8,318 | 23,756,890 | 23,746,509 | 2,854.83 | 23,746,509 | 23,746,509 |
| heavy-gitlog-200x60 | 29,717 | 77,738 | 60,807 | 2.05 | 56,811 | 63,241 |
| heavy-gradient-200x60 | 2,569,780 | 550,148 | 536,442 | 0.21 | 528,560 | 540,393 |

What loss adds is FEC, about a third of the final design's bytes at 3%. FEC grouping and parity were left alone, as asked.

**Comparison with your earlier measurement.** That one counted display datagrams and control digests. Counted that way, today is below Mosh on 10 of 20 (median 1.07) and the final design on 20 of 20 (median 0.31); at 3% loss, 0 (median 1.70) and 20 (median 0.59). The tables here also count about 150 bytes per key that it left out: an input ACK sent twice (63 bytes) and a heartbeat answer sent twice (87 bytes).

## 2. What each idea contributed

| arm | bytes against today, 0% loss | 3% loss | recordings below Mosh, 0% / 3% |
|---|--:|--:|--:|
| today | 0 | 0 | 2 / 0 |
| 1 | -23% | -32% | 2 / 2 |
| 3 | -17% | -12% | 2 / 0 |
| 1+3 | -40% | -44% | 5 / 3 |
| 1+2+3 | -44% | -49% | 7 / 4 |
| final | -63% | -62% | 18 / 10 |

Where the bytes go:

| bytes, 20 light recordings, 0% loss | today | 1 | 3 | 1+3 | 1+2+3 | final |
|---|--:|--:|--:|--:|--:|--:|
| display header | 259,703 | 22,158 | 259,703 | 22,158 | 17,741 | 17,630 |
| first byte and counter | 47,178 | 7,863 | 47,178 | 7,863 | 7,863 | 7,864 |
| tags | 125,808 | 125,808 | 125,808 | 125,808 | 125,808 | 125,824 |
| content | 81,560 | 88,020 | 81,560 | 89,366 | 53,999 | 61,072 |
| FEC | 3,332 | 3,332 | 3,332 | 3,332 | 3,332 | 4,278 |
| row or screen check records | 207,433 | 207,433 | 9,039 | 2,812 | 2,812 | 2,812 |
| input ACK pairs | 192,528 | 192,528 | 192,528 | 192,528 | 192,528 | 0 |
| pongs to keys | 224,025 | 224,025 | 224,025 | 224,025 | 224,025 | 182,825 |
| other heartbeats | 33,822 | 33,822 | 33,822 | 33,822 | 33,822 | 28,446 |
| total | 1,175,389 | 904,989 | 976,995 | 701,714 | 661,930 | 430,752 |

- **Idea 1** is the largest single gain. Headers fall from 33 bytes to about 2.2 on average, and the channel byte and counter from 6 bytes to 1.
- **Idea 3** nearly removes the check records, and decides the status line, vim and idle recordings.
- **Idea 2** adds 3% of today's bytes. It matters for the spinner, where it takes a third off `1+3`.
- **The rest** is mostly two duplicates: the input ACK pair is not sent when a display frame states the same thing, and the pong pair shrinks from 87 to 71 bytes. It also shows as slightly more content, because small frames are padded to hide which key was typed.

## 3. One typed echo, before and after

A lower-case letter typed in bash, 120x40, real datagrams:

| part | today | final |
|---|--:|--:|
| channel byte and record counter | 1 + 5 | 1 |
| display header | 32 | about 0.5 |
| content | 11 | 2 to 3 |
| padding | 0 | the rest of 7 |
| tag | 16 | 16 |
| **the echo** | **65** | **24** |
| the frame that says the input arrived, no rows | 54 | 18 |
| input ACK, datagram and reliable copy | 63 | 0 |
| answer to the key's ping, datagram and reliable copy | 87 | 71 |
| **everything for one key** | **269** | **113** |

What is left is 71 bytes of heartbeat, 32 of tags on the two display datagrams, and 10 of everything else. The header and content are close to done; the heartbeat is not.

**How close the header is to its floor.** The empirical conditional entropy of the header fields, given the contexts the final design uses, is 5.1 bits per datagram over the light recordings. The final design spends 10.1. Today spends about 257. Per recording the floor and the spend are: bash 4.3 and 6.2, Cyrillic 2.8 and 4.5, password 4.0 and 6.6, fast typist 4.7 and 9.6, spinner 1.5 and 6.5, nvim 8.1 and 12.8, status 5.0 and 11.2, TUI 5.5 and 18.6, idle 9.3 and 23.0, vim 12.3 and 20.5. The gap is mostly that the tables were trained on other recordings. Raw bits of rare large values are outside both figures; with them the header averages 2.2 bytes.

## 4. Packets, upstream and updates

Estimated IP bytes: Mosh payload + 28 per packet; Merkur + 48 per datagram, and at 38 and 58. An ACK pair shares the frame's packet, and a pong's two copies share one.

| recording | packets Mosh / today / final | Mosh +28 | today +48 | final +48 | final/Mosh at +38 | +48 | +58 |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 637 / 1,074 / 1,004 | 73,347 | 164,679 | 86,754 | 1.05 | 1.18 | 1.32 |
| cyrillic-120x40 | 500 / 817 / 767 | 56,452 | 110,674 | 65,776 | 1.03 | 1.17 | 1.30 |
| fast-typist-120x40 | 722 / 1,297 / 1,209 | 82,409 | 177,176 | 100,181 | 1.07 | 1.22 | 1.36 |
| idle-prompt-120x40 | 27 / 90 / 59 | 2,782 | 10,962 | 6,162 | 2.00 | 2.21 | 2.43 |
| nvim-insert-120x40 | 388 / 831 / 793 | 59,285 | 127,813 | 72,224 | 1.08 | 1.22 | 1.35 |
| password-120x40 | 116 / 212 / 200 | 12,656 | 29,681 | 17,637 | 1.24 | 1.39 | 1.55 |
| spinner-120x40 | 376 / 446 / 407 | 47,390 | 51,081 | 30,376 | 0.56 | 0.64 | 0.73 |
| status-clock-120x40 | 129 / 212 / 174 | 16,096 | 41,171 | 15,301 | 0.84 | 0.95 | 1.06 |
| tui-input-120x40 | 387 / 606 / 567 | 49,595 | 87,817 | 52,702 | 0.95 | 1.06 | 1.18 |
| vim-motions-120x40 | 166 / 357 / 335 | 24,610 | 61,595 | 33,922 | 1.24 | 1.38 | 1.51 |
| bash-typing-200x60 | 635 / 1,073 / 1,001 | 72,843 | 165,526 | 86,114 | 1.04 | 1.18 | 1.32 |
| cyrillic-200x60 | 498 / 829 / 777 | 56,110 | 112,216 | 66,884 | 1.05 | 1.19 | 1.33 |
| fast-typist-200x60 | 710 / 1,249 / 1,164 | 80,670 | 170,461 | 96,882 | 1.06 | 1.20 | 1.35 |
| idle-prompt-200x60 | 27 / 90 / 59 | 2,806 | 10,962 | 6,166 | 1.99 | 2.20 | 2.41 |
| nvim-insert-200x60 | 383 / 816 / 776 | 57,853 | 135,120 | 70,749 | 1.09 | 1.22 | 1.36 |
| password-200x60 | 116 / 215 / 204 | 12,671 | 30,061 | 18,112 | 1.27 | 1.43 | 1.59 |
| spinner-200x60 | 376 / 446 / 407 | 47,450 | 51,081 | 30,380 | 0.55 | 0.64 | 0.73 |
| status-clock-200x60 | 128 / 227 / 189 | 16,118 | 51,196 | 16,337 | 0.90 | 1.01 | 1.13 |
| tui-input-200x60 | 381 / 595 / 555 | 49,127 | 86,236 | 51,482 | 0.93 | 1.05 | 1.16 |
| vim-motions-200x60 | 167 / 361 / 337 | 25,514 | 68,345 | 33,843 | 1.19 | 1.33 | 1.46 |

The final design is smaller than Mosh on 6, 3 and 2 of 20 at +38, +48 and +58 (medians 1.06, 1.20, 1.34). Today it is 2, 0 and 0. Here **fewer packets would matter more than fewer bytes**: a typed key costs three packets down (input arrived, echo, pong) against Mosh's two or fewer. An 18-byte datagram costs 66 bytes on the wire. Joining the first two needs waiting for the echo, which the no-clock rule forbids.

| recording | PTY writes | Mosh screens | Merkur frames, today / final | Mosh up | today up | final up |
|---|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 347 | 330 | 680 / 680 | 40,686 | 92,338 | 91,094 |
| cyrillic-120x40 | 254 | 251 | 507 / 507 | 31,757 | 71,174 | 70,174 |
| fast-typist-120x40 | 449 | 441 | 900 / 900 | 42,827 | 115,673 | 114,481 |
| idle-prompt-120x40 | 6 | 4 | 12 / 12 | 1,930 | 2,964 | 2,824 |
| nvim-insert-120x40 | 213 | 198 | 581 / 582 | 23,604 | 56,185 | 55,389 |
| password-120x40 | 41 | 39 | 121 / 121 | 8,590 | 19,024 | 18,732 |
| spinner-120x40 | 376 | 376 | 383 / 383 | 13,129 | 33,236 | 33,168 |
| status-clock-120x40 | 160 | 128 | 139 / 139 | 8,618 | 15,920 | 15,832 |
| tui-input-120x40 | 284 | 239 | 399 / 399 | 20,932 | 50,210 | 49,586 |
| vim-motions-120x40 | 120 | 94 | 231 / 231 | 14,228 | 28,905 | 28,533 |
| bash-typing-200x60 | 343 | 327 | 671 / 671 | 40,536 | 91,827 | 90,559 |
| cyrillic-200x60 | 254 | 251 | 507 / 507 | 32,867 | 71,838 | 70,802 |
| fast-typist-200x60 | 427 | 417 | 856 / 856 | 40,705 | 110,809 | 109,613 |
| idle-prompt-200x60 | 6 | 4 | 12 / 12 | 1,802 | 2,964 | 2,824 |
| nvim-insert-200x60 | 211 | 196 | 574 / 574 | 23,065 | 55,440 | 54,680 |
| password-200x60 | 41 | 39 | 121 / 121 | 8,323 | 19,089 | 18,781 |
| spinner-200x60 | 376 | 376 | 383 / 383 | 13,245 | 33,236 | 33,168 |
| status-clock-200x60 | 172 | 128 | 155 / 155 | 8,662 | 16,760 | 16,672 |
| tui-input-200x60 | 280 | 237 | 396 / 396 | 21,343 | 49,603 | 49,007 |
| vim-motions-200x60 | 126 | 94 | 235 / 235 | 15,319 | 29,851 | 29,483 |

Upstream falls slightly, from the shorter pings, so nothing moved to the ACK. Merkur's upstream is still roughly twice Mosh's, which this work did not target.

## 5. Latency and cost

Time from each PTY write to the viewer's grid showing it:

| ms, p50 / p95 / p99 / max, mean over recordings and seeds | light, today | light, final | heavy, today | heavy, final |
|---|--:|--:|--:|--:|
| 74 ms, 0% loss | 37.0 / 37.0 / 37.0 / 37.0 | 37.0 / 37.0 / 37.0 / 37.0 | 29.5 / 36.2 / 37.0 / 37.0 | 29.5 / 36.2 / 37.0 / 37.0 |
| 74 ms, 1% loss | 37.0 / 37.0 / 42.9 / 81.6 | 37.0 / 37.0 / 42.9 / 81.6 | 29.5 / 37.7 / 49.2 / 55.7 | 29.5 / 37.7 / 47.7 / 54.2 |
| 74 ms, 3% loss | 37.0 / 37.0 / 44.6 / 89.3 | 37.0 / 37.0 / 44.6 / 89.3 | 29.5 / 40.9 / 55.5 / 65.1 | 29.5 / 40.9 / 55.5 / 65.1 |
| 74 ms, 5% loss | 37.0 / 37.4 / 45.2 / 75.4 | 37.0 / 37.4 / 45.2 / 75.4 | 29.5 / 38.0 / 49.6 / 62.9 | 29.5 / 38.0 / 49.6 / 62.9 |

Same seed, final against today, 450 pairs at 1, 3 and 5% loss: the mean is identical in 447, and p99 and max in 449. Only three pairs differ at all, each for the better. At 10 ms and 0% loss every update takes 5 ms in every arm. The noise: today's p99 moves between seeds by a standard deviation of 7 ms on light recordings (up to 36) and 13 ms on heavy ones (up to 36). The simulator does not model serialization or CPU time, so it cannot show a gain from smaller packets.

CPU to seal and to open one small frame, including the header coding, over the light recordings: about 0.2 µs each today; 0.63 to 0.99 µs to seal and 0.57 to 0.79 µs to open in the final design. The hot path allocates only 7 to 13 times in a whole session, while its buffers grow, and not after that.

## 6. Correctness

- I made **3,060 runs**: 30 recordings, 6 arms, 0% at 74 and 10 ms, and 1, 3 and 5% with five seeds. The final grid equalled the daemon's in every run, with no refused frame, no resync and no update left unshown. So there are no refusals under loss to explain.
- **Injected damage** (a viewer row changed behind the stream, 0, 3 and 10% loss, three seeds). In each recording the final design finds it no later than today:

| recording | found, median / worst, today | final |
|---|--:|--:|
| bash | 418–422 / 987–1,214 ms | 191–228 / 537–887 ms |
| nvim | 437–507 / 1,737 | 137–150 / 1,317–1,678 |
| status line | 437 / 16,537 | 300 / 16,537 |
| idle prompt | 337 / 637 | 337 / 450 |

  The repair lands about 75 to 100 ms later. The 16.5 s worst case is a row the program keeps rewriting, and it is the same in both. In the idle recording 67 of 72 damaged rows are never found, in **either** arm. These look like rows the daemon has never sent, which no check covers; I inferred that and did not trace it. If right, it is an existing gap.
- **Tests on the final arm.** merkur-codec 95 passed, merkur-e2e 131, merkur-client 513, and the randomized model test passed. Dataplane: 1,174 passed and 55 failed. The same 55 fail without any of these changes, all with `Address family not supported by protocol`: this machine has no IPv6. Two of them pin how an input ACK shares a packet with the next frame, which is a path the final arm changes, so CI must run them.
- **The model test** drives the real sealing state, header references and checks through loss, reordering, duplication, parity rebuilds, forged bytes, new generations, resyncs and rebinds, and compares both ends. A deliberately short receiver history and a removed guard both make it fail. Two other planted faults got past it: answering a failed check with silence, which a unit test catches, and letting short counters run 128 ahead instead of 96, which nothing catches.

**Cases that broke my own design**, all fixed, each now covered by a test:
1. After a resume that repaired nothing, the daemon still believed rows were confirmed that the browser had forgotten.
2. A check that arrived during a local resize was dropped silently, and silence means agreement.
3. A whole datagram with its counter cut off opened as a short one. The first byte is now authenticated.
4. A check that could not be judged after reordering was taken as passed.
5. An older check could replace a newer one, and a late older frame could spoil a confirmed row.
6. A blocked reliable lane lost the browser's answer. It is now owed until there is room.

## 7. The final design

**Short datagram.** `[0x80 | counter & 0x7f][ciphertext][tag 16]`, in place of `[0x03][counter 5][ciphertext][tag 16]`. The nonce is still the full counter, the tag is still 16 bytes, and the first byte is authenticated.
- *When it is correct:* the daemon uses it only if `counter < (newest counter the browser acknowledged opening + 1, or 0) + 96`. The browser's newest is never below that, so the datagram is at most 96 past it.
- *Opening:* the browser tries the counters that match the 7 bits, newest first, from 96 past its newest down to the end of the 1,024-slot replay window, skipping those already opened. A datagram in order, or fewer than 32 behind, opens at the first try, and the worst case is nine. Exactly the counters accepted today are accepted. Reordering between the edge and direct paths falls under the same window.
- *Cost:* a forged datagram can cost nine tag checks instead of one, and its chance of passing is at most 9 × 2^-128.

**Compact header.** Inside the seal: `rANS state | renormalization bytes | rest`. The symbols are the kind (no rows, compressed rows with one or two states, a short raw body, a long raw body, or idea 2's row form), the distance in counters to the reference, then every header field as its difference from the reference. The state left after the header is the start state of the compressed rows, so a frame pays for one. Compressed rows use one state below 1,024 bytes of rows and two above. The daemon picks compressed or plain by counting both in bits. The probability tables are fixed, and were trained on `training/` only.
- *Sequence:* the expected value is the reference's plus the counter distance, so the sequence costs almost nothing. This is how "send only one of the two" is met: the counter is sent and the sequence follows.
- *State:* the daemon keeps the last 128 headers and the newest acknowledged counter. The browser keeps the headers of the last 1,152 counters.
- *Reference rule:* only the newest datagram the browser acknowledged as received itself; not one rebuilt from parity, repaired reliably or sealed twice; at most 128 back.
- *Why it always resolves:* the replay window admits a datagram at most 1,023 behind the newest, so its reference is at most 1,151 behind, and is held.
- *Retirement:* by counter alone, so generations, resyncs and carrier swaps change nothing. A new Noise session drops everything on both ends.
- *Failure:* an unresolvable reference is dropped like a lost datagram. It is never acknowledged, so its rows are sent again. FEC rebuild and replay work on the whole frame, which is restored first.

**Small rows (what is left of idea 2).** For bodies up to 48 bytes and 6 runs: where the run stands (ending at the cursor, starting at it, where the last run away from it was, or elsewhere), its style and its characters, each coded against the last runs in the acknowledged reference. The daemon decodes its own output and uses the form only if the bytes are equal. Prediction, input history and the number of browsers play no part.

**Screen check.** One 64-bit hash over the settled rows, plus the rows left out. It rides in a display datagram that is going out. Otherwise it is a record, type `0x45`: `[generation 4][seq 4][hash 8][bitmap of rows left out]`.
- The daemon remembers confirmed rows and checks again only when a settled row is not among them, at today's intervals.
- The browser keeps comparing the confirmed rows itself, every 5 frames or 500 ms.
- A mismatch is answered with type `0x46`: `[generation 4][(row 2, hash 8)…]`, or no rows when it could not judge. The daemon sends again the rows that differ, as today.
- A lost check is due again at once. A resume, a snapshot or a new session clears both ends.

**Input ACK.** Not sent when a display frame admitted in the same turn, after the ACK was queued, states that input. The browser credits it only from a frame it received itself. If the frame is lost, a later frame or the browser's resend covers it, and a resend is answered with the pair, as today.

**Heartbeat.** The browser's ping token is the low 4 bytes of the same microsecond clock, and the reliable copy of the pong no longer carries the daemon's clock, which the browser never read from it. When a ping is sent and what a missing answer means do not change. A pong delayed by over 71 minutes could be read as an answer to a newer ping.

**Padding.** Compact frames with rows are at least 7 bytes, so at least 24 with the seal.

### What must change to ship it
- Remove `packages/merkur-codec/src/arm.rs`, the old digest path (`0x25`'s sender, `on_digest`, `compare_digest`) and the whole-ACK branches. Bump `merkur_codec::VERSION` (still 38 here) and the sentence in `.claude/rules/protocol.md`.
- Rust, already changed here: merkur-codec (`link*.rs`, `check.rs`, `mz/`), merkur-e2e `lib.rs`, merkur-wire `protocol.rs`, merkur-client (`session.rs`, `liveness.rs`, `viewer/receive.rs`), merkur-client-native, term-wasm, e2e-wasm, `apps/tui`, and in the dataplane `connection.rs`, `lib.rs`, `transport.rs`, `session/{liveness,resume}.rs` and `display/{send,recv,compressor,references,screen_check}.rs`.
- Rust, still to change: `perf_trace.rs` (`datagram_channel` reads the first byte as a channel), `planner.rs` (packet size prediction and send budgets still assume the whole form), the input ACK profiling that expects a pair per key, and the packet hold taken for an ACK, which would no longer have a purpose.
- TypeScript: `packages/shared/src/transport.ts`, `packages/protocol/src/index.ts` with its conformance test, `apps/web/src/transport/browser-client-session.ts` and `scripts/analyze-quic-netlog.ts` are done. Every other place that reads a datagram's first byte needs a check.
- Docs: `docs/display-invariants.md`, `docs/transport.md` (codec, channel table, liveness), `docs/security.md` (it says counters are "carried whole on the wire"), and `docs/session-wire-spec.md`.
- **Proofs.** The Tamarin theories say they do not model the record layer's nonces, counters and replay windows, so nothing they prove covers the short counter. It needs its own argument or model: that a receiver opens a datagram only under the counter it was sealed with, and that the two forms cannot be confused. I recorded "confirmed, not affected" entries for `merkur_session.spthy` and `merkur_rebind.spthy` with reasons. A reviewer must judge them; I claim no proof.

## 8. What an observer of lengths learns

- Unpadded, the final arm's lengths split printable characters into groups. That is 0.80 bits about a character if all are equally likely, and 0.97 for English text, against 0.08 and 0.63 today. Padding makes every visible ASCII and Cyrillic character 24 bytes. A space still stands out (21 against 24), as it does today (54 against 65). A wide character took 27.
- Padding costs bash 986 bytes (5.9% of its display bytes), the spinner 1,155 (12.8%), the password 114, the TUI nothing. It is included in every number above.
- Whether a key was echoed is visible today, as an extra datagram, and still is. Padding the row-less frames to match cost up to 19% and would not hide it, so I dropped that.
- New: the longer datagram that carries a check shows when a check was due. Today a separate record shows that, and how many rows it covered.

## 9. What failed or was dropped

- **An echo named by its key** (idea 2 as proposed) was dropped. Even if it removed every character symbol for free, it would save 168 bytes of bash's 16,560 display bytes (1.0%), 310 of Cyrillic's 11,495 (2.7%) and 226 of the fast typist's 21,033 (1.1%). It would need input history on both ends and a second form for other viewers. Style runs, backspace, spinners, counters and cursor moves are covered by the row form or the header.
- **A presence bitmap for the header** was rejected, because one bitmap byte is 8 bits before any value, and the whole header takes 4.5 to 6.6 on bash, Cyrillic, password and spinner recordings.
- **A check that only ever takes its own record** lost to one that rides in a datagram, 2,812 bytes of records in `1+3` against 9,039 in `3`, where riding is not possible.
- **Joining the "input arrived" frame with the echo** needs a clock.
- **Sending no ping per key, with the ACK as the proof,** was not done. It would lose the per-key round-trip sample of each path and change when a carrier is given up, which this replay cannot show to be safe.
- **Two of my own measurements were wrong and were redone.** One counted heartbeats at the wrong rate, and a later one missed the pongs per key in every arm. The tables come from the full rerun.

**A mismatch between docs and code.** `docs/transport.md` says a key's probe rides inside its `input_run`, and that the pong's reliable copy is left out when an input ACK follows. The client passes `None` for that probe (`packages/merkur-client/src/session.rs`) and sends a separate ping, so the daemon always answers twice. That answer is now 42% of the final design's bytes, the largest item left.

**Deviations and assumptions**
- *Recordings:* all requested programs, both sizes, with keys; Mosh received the keys through mosh-client, half a round trip early so that they arrive at their recorded times. The two btop recordings are measured but **not published**, because btop draws the machine it runs on.
- *Mosh:* loss was applied downstream only. The full-screen gradient at 200x60 ran 30 to 67 ms late in all its runs and at 120x40 15 to 24 ms late; I kept both rather than discard them. No light run was more than 8 ms late.
- *Merkur:* a relay path only, an ACK pair counted in the same packet as the frame it goes with, no loss of the browser's ACKs, no prediction, and display credit never short. The probe after a key is assumed to stay open for one round trip in every arm.
- *Training:* the MZ model was not retrained. The header and row tables were trained on `training/`, 18 separate recordings.
- *Arm 3 alone* does not clear its check state at a rebind; the replay has none.
- *The damage, CPU, entropy and length numbers* are from the build just before the pong change, which touches none of what they measure.
- *Branch:* `claude/small-updates-experiment` on origin already holds another run of this same experiment, with its own report and different code. I did not push over it or merge into it. This work is a git bundle instead. That run, on its own recordings, also found a typed echo falling to about 20 bytes.
- *Not run:* CI, a real browser, a live session, and the merkur-client-native tests, which do not compile here (`environment variable MERKUR_BROWSER_REGISTRATION_ORACLE not defined at compile time`).
- *Hooks:* I installed the repo's hooks and bypassed none. The security-review skill could not run (`fatal: ambiguous argument 'origin/HEAD...'`), so I wrote the reviews of my own changes myself. They are not independent.

**What this does not prove:** anything about a real browser, real networks, carrier handover, direct paths, prediction together with the new forms, or battery and CPU on a phone.

## 10. Recommendation: ship part

1. **Ship first: the screen check, the unsent input ACK and the shorter pong.** They change no cryptography. Subtracting them from arm 3 gives about 37% fewer bytes than today (a calculation, not a run), and that alone would not beat Mosh. The check needs the live transport tests; the ACK change needs them more, because it removes a reliable message.
2. **Ship second: the compact header, the small-row form and the short counter, together.** They give the result against Mosh, and they need an independent security review and the counter argument in section 7 first.
3. **Fix the mismatch between docs and code about the ping before more byte work.** It is worth more than anything left in the header or the content.
4. **Stop there on bytes.** After that the packet count decides, not the byte count.

`results/TABLES.md` has every table per recording, loss rate and arm. `results/` has one line per run.
