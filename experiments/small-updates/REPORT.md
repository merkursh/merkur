# Small display updates: three ideas against today's Merkur and Mosh 1.4.0

**On light updates the final design sends fewer bytes than Mosh on 16 of 20 recordings at 0% loss, with a median of 0.71 of Mosh's bytes. It does not on the password prompt (1.20 times Mosh) and the idle prompt (2.1 times), each at both sizes.** That counts everything Merkur sends down: display, control, input acknowledgements, and heartbeats (computed, not replayed). Today's Merkur beats Mosh on 2 of 20, median 1.49.

Counting only display and control bytes, as the earlier study did, the final design is smaller on all 20, median 0.30 at 0% loss and 0.53 at 3%.

- **Size.** Display and control bytes over the 20 light recordings fall from 663,389 to 201,524, 70% less. A typed echo falls from 66 bytes to 19 or 20, of which 16 are the authentication tag.
- **Latency.** Not worse at any loss rate. **Correctness.** Every one of 2,820 replays ended with equal grids, and no frame was refused.
- **IP level.** The win is smaller: with 48 bytes per Merkur datagram the final design is a median 0.92 of Mosh at 0% loss, and 1.46 at 3%, because Merkur sends a second copy of each small datagram once it has seen loss. From here, fewer packets matter more than fewer bytes.
- **Recommendation: ship ideas 1 and 3 with the row walk. Drop idea 2.** Before shipping, decide whether to pad (see "What packet lengths reveal") and wire the browser side, which this experiment did not build.

Base: main `7013969`. Nothing was changed on main.

## Things to know first

1. **One step was blocked.** The automatic permission check stopped a scripted edit of `packages/merkur-e2e`, because it would have skipped the plan gate on that crate. I did not retry it. The short counter is built as framing outside the crate instead, so the crate, its nonces, its tag and its replay window are unchanged. Whether it should move inside is your decision.
2. **The browser side is not wired.** The receiving half runs in the replay's viewer, which drives the real `term-wasm` terminal. The client's own receive path, the web workers and the TypeScript mirrors are not changed; `merkur-client` gained one helper that asks whether a sequence was applied, and `term-wasm` a native-only hook that damages a cell for the test.
3. **The earlier comparison missed two costs.** Every key also costs a 30-byte input acknowledgement datagram and a 33-byte reliable twin, more than the echo itself after this work. Heartbeats cost about 50 bytes a second.

## Against Mosh, everything Merkur sends, 0% loss, 74 ms

Heartbeats are computed from source constants: a browser ping every 2 s is answered by 42 + 45 bytes, and the daemon's own ping adds 34 every 6 s. The fourth column is a calculation, not a build: it drops the 30-byte acknowledgement datagram, because in all 2,550 cases a display frame sent in the same turn already carried that input number.

| light recording | today | final | final without the redundant ACK datagram | Mosh | today/Mosh | final/Mosh | without/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash typing 120x40 | 57,607 | 27,359 | 20,609 | 38,218 | **1.51** | 0.72 | 0.54 |
| bash typing 200x60 | 57,538 | 27,332 | 20,582 | 38,167 | **1.51** | 0.72 | 0.54 |
| cyrillic 120x40 | 33,254 | 18,626 | 13,976 | 26,142 | **1.27** | 0.71 | 0.53 |
| cyrillic 200x60 | 33,197 | 18,600 | 13,950 | 26,154 | **1.27** | 0.71 | 0.53 |
| fast typist 120x40 | 75,597 | 42,903 | 31,683 | 52,346 | **1.44** | 0.82 | 0.61 |
| fast typist 200x60 | 74,337 | 43,010 | 31,790 | 52,353 | **1.42** | 0.82 | 0.61 |
| idle prompt 120x40 | 4,777 | 3,320 | 3,320 | 1,571 | **3.04** | **2.11** | **2.11** |
| idle prompt 200x60 | 4,777 | 3,320 | 3,320 | 1,550 | **3.08** | **2.14** | **2.14** |
| nvim insert 120x40 | 79,573 | 32,082 | 25,182 | 53,759 | **1.48** | 0.60 | 0.47 |
| nvim insert 200x60 | 89,774 | 32,083 | 25,183 | 54,040 | **1.66** | 0.59 | 0.47 |
| password 120x40 | 7,887 | 5,146 | 3,736 | 4,305 | **1.83** | **1.20** | 0.87 |
| password 200x60 | 7,882 | 5,174 | 3,764 | 4,307 | **1.83** | **1.20** | 0.87 |
| spinner 120x40 | 24,511 | 8,486 | 8,486 | 30,728 | 0.80 | 0.28 | 0.28 |
| spinner 200x60 | 24,511 | 8,489 | 8,489 | 30,749 | 0.80 | 0.28 | 0.28 |
| status clock 120x40 | 28,617 | 10,313 | 10,313 | 17,777 | **1.61** | 0.58 | 0.58 |
| status clock 200x60 | 33,915 | 9,635 | 9,635 | 17,817 | **1.90** | 0.54 | 0.54 |
| tui input 120x40 | 55,263 | 23,505 | 20,685 | 51,019 | **1.08** | 0.46 | 0.41 |
| tui input 200x60 | 64,979 | 26,215 | 23,395 | 51,084 | **1.27** | 0.51 | 0.46 |
| vim motions 120x40 | 46,517 | 24,542 | 20,042 | 33,918 | **1.37** | 0.72 | 0.59 |
| vim motions 200x60 | 54,796 | 27,304 | 22,804 | 33,806 | **1.62** | 0.81 | 0.67 |

Smaller than Mosh: today 2 of 20 (median 1.49), final 16 of 20 (median 0.71), final without the redundant ACK datagram 18 of 20 (median 0.54)

## Against Mosh, replayed bytes only

Bold marks recordings where Merkur sends more. The heavy recordings only show that nothing regresses. They are not a fair comparison: the replay grants the viewer unlimited demand, so Merkur sends every screen of a flood, while production sends about one per presented frame and Mosh skips screens.

### 0% loss

| recording | today | final | Mosh | final/Mosh | today + input ACKs | final + input ACKs | Mosh | final/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| heavy: bat 120x40 | 162,221 | 161,325 | 2,492 | 64.73 | 162,221 | 161,325 | 2,492 | **64.73** |
| heavy: bat 200x60 | 748,742 | 745,046 | 3,196 | 233.12 | 748,742 | 745,046 | 3,196 | **233.12** |
| heavy: btop 120x40 | 24,258 | 19,008 | 9,438 | 2.01 | 24,321 | 19,071 | 9,438 | **2.02** |
| heavy: btop 200x60 | 35,805 | 28,616 | 13,087 | 2.19 | 35,868 | 28,679 | 13,087 | **2.19** |
| heavy: flood 120x40 | 571,525 | 536,560 | 157,717 | 3.40 | 571,525 | 536,560 | 157,717 | **3.40** |
| heavy: flood 200x60 | 1,415,846 | 1,409,018 | 223,118 | 6.32 | 1,415,846 | 1,409,018 | 223,118 | **6.32** |
| heavy: gitlog less 120x40 | 44,207 | 32,329 | 34,820 | 0.93 | 48,491 | 36,613 | 34,820 | **1.05** |
| heavy: gitlog less 200x60 | 65,546 | 51,984 | 43,530 | 1.19 | 69,830 | 56,268 | 43,530 | **1.29** |
| heavy: gradient 120x40 | 111,765 | 79,551 | 442,533 | 0.18 | 111,765 | 79,551 | 442,533 | 0.18 |
| heavy: gradient 200x60 | 262,174 | 188,740 | 1,113,274 | 0.17 | 262,174 | 188,740 | 1,113,274 | 0.17 |
| bash typing 120x40 | 40,777 | 10,529 | 38,218 | 0.28 | 54,952 | 24,704 | 38,218 | 0.65 |
| bash typing 200x60 | 40,708 | 10,502 | 38,167 | 0.28 | 54,883 | 24,677 | 38,167 | 0.65 |
| cyrillic 120x40 | 21,676 | 7,048 | 26,142 | 0.27 | 31,441 | 16,813 | 26,142 | 0.64 |
| cyrillic 200x60 | 21,619 | 7,022 | 26,154 | 0.27 | 31,384 | 16,787 | 26,154 | 0.64 |
| fast typist 120x40 | 50,480 | 17,786 | 52,346 | 0.34 | 74,042 | 41,348 | 52,346 | 0.79 |
| fast typist 200x60 | 49,220 | 17,893 | 52,353 | 0.34 | 72,782 | 41,455 | 52,353 | 0.79 |
| idle prompt 120x40 | 1,827 | 370 | 1,571 | 0.24 | 1,827 | 370 | 1,571 | 0.24 |
| idle prompt 200x60 | 1,827 | 370 | 1,550 | 0.24 | 1,827 | 370 | 1,550 | 0.24 |
| nvim insert 120x40 | 62,618 | 15,127 | 53,759 | 0.28 | 77,108 | 29,617 | 53,759 | 0.55 |
| nvim insert 200x60 | 72,819 | 15,128 | 54,040 | 0.28 | 87,309 | 29,618 | 54,040 | 0.55 |
| password 120x40 | 4,274 | 1,533 | 4,305 | 0.36 | 7,235 | 4,494 | 4,305 | **1.04** |
| password 200x60 | 4,269 | 1,561 | 4,307 | 0.36 | 7,230 | 4,522 | 4,307 | **1.05** |
| spinner 120x40 | 23,273 | 7,248 | 30,728 | 0.24 | 23,273 | 7,248 | 30,728 | 0.24 |
| spinner 200x60 | 23,273 | 7,251 | 30,749 | 0.24 | 23,273 | 7,251 | 30,749 | 0.24 |
| status clock 120x40 | 27,142 | 8,838 | 17,777 | 0.50 | 27,142 | 8,838 | 17,777 | 0.50 |
| status clock 200x60 | 32,440 | 8,160 | 17,817 | 0.46 | 32,440 | 8,160 | 17,817 | 0.46 |
| tui input 120x40 | 48,251 | 16,493 | 51,019 | 0.32 | 54,173 | 22,415 | 51,019 | 0.44 |
| tui input 200x60 | 57,967 | 19,203 | 51,084 | 0.38 | 63,889 | 25,125 | 51,084 | 0.49 |
| vim motions 120x40 | 35,325 | 13,350 | 33,918 | 0.39 | 44,775 | 22,800 | 33,918 | 0.67 |
| vim motions 200x60 | 43,604 | 16,112 | 33,806 | 0.48 | 53,054 | 25,562 | 33,806 | 0.76 |

Light recordings: display and control smaller than Mosh in 20 of 20, median 0.30; with input ACKs 18 of 20, median 0.60.

### 3% loss

| recording | today | final | Mosh | final/Mosh | today + input ACKs | final + input ACKs | Mosh | final/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| heavy: bat 120x40 | 162,221 | 161,325 | 4,175 | 38.64 | 162,221 | 161,325 | 4,175 | **38.64** |
| heavy: bat 200x60 | 748,796 | 745,096 | 3,174 | 234.73 | 748,796 | 745,096 | 3,174 | **234.73** |
| heavy: btop 120x40 | 27,266 | 21,357 | 9,503 | 2.25 | 27,329 | 21,420 | 9,503 | **2.25** |
| heavy: btop 200x60 | 37,093 | 29,602 | 18,004 | 1.64 | 37,156 | 29,665 | 18,004 | **1.65** |
| heavy: flood 120x40 | 1,107,540 | 1,037,561 | 163,618 | 6.34 | 1,107,540 | 1,037,561 | 163,618 | **6.34** |
| heavy: flood 200x60 | 1,463,217 | 1,454,161 | 236,149 | 6.16 | 1,463,217 | 1,454,161 | 236,149 | **6.16** |
| heavy: gitlog less 120x40 | 75,288 | 55,901 | 38,363 | 1.46 | 79,572 | 60,185 | 38,363 | **1.57** |
| heavy: gitlog less 200x60 | 112,093 | 89,645 | 67,185 | 1.33 | 116,377 | 93,929 | 67,185 | **1.40** |
| heavy: gradient 120x40 | 196,719 | 131,634 | 677,225 | 0.19 | 196,719 | 131,634 | 677,225 | 0.19 |
| heavy: gradient 200x60 | 454,805 | 311,771 | 3,078,422 | 0.10 | 454,805 | 311,771 | 3,078,422 | 0.10 |
| bash typing 120x40 | 69,201 | 20,973 | 41,830 | 0.50 | 83,376 | 35,148 | 41,830 | 0.84 |
| bash typing 200x60 | 68,962 | 20,887 | 40,178 | 0.52 | 83,137 | 35,062 | 40,178 | 0.87 |
| cyrillic 120x40 | 40,631 | 13,745 | 26,459 | 0.52 | 50,396 | 23,510 | 26,459 | 0.89 |
| cyrillic 200x60 | 40,544 | 13,683 | 27,262 | 0.50 | 50,309 | 23,448 | 27,262 | 0.86 |
| fast typist 120x40 | 96,752 | 35,816 | 52,840 | 0.68 | 120,314 | 59,378 | 52,840 | **1.12** |
| fast typist 200x60 | 95,544 | 36,007 | 52,351 | 0.69 | 119,106 | 59,569 | 52,351 | **1.14** |
| idle prompt 120x40 | 1,843 | 391 | 1,570 | 0.25 | 1,843 | 391 | 1,570 | 0.25 |
| idle prompt 200x60 | 1,843 | 395 | 1,547 | 0.26 | 1,843 | 395 | 1,547 | 0.26 |
| nvim insert 120x40 | 103,210 | 30,248 | 54,853 | 0.55 | 117,700 | 44,738 | 54,853 | 0.82 |
| nvim insert 200x60 | 113,411 | 30,246 | 55,667 | 0.54 | 127,901 | 44,736 | 55,667 | 0.80 |
| password 120x40 | 6,511 | 2,393 | 4,750 | 0.50 | 9,472 | 5,354 | 4,750 | **1.13** |
| password 200x60 | 6,505 | 2,443 | 5,008 | 0.49 | 9,466 | 5,404 | 5,008 | **1.08** |
| spinner 120x40 | 44,237 | 13,977 | 31,353 | 0.45 | 44,237 | 13,977 | 31,353 | 0.45 |
| spinner 200x60 | 44,222 | 13,961 | 31,253 | 0.45 | 44,222 | 13,961 | 31,253 | 0.45 |
| status clock 120x40 | 38,528 | 15,043 | 19,467 | 0.77 | 38,528 | 15,043 | 19,467 | 0.77 |
| status clock 200x60 | 43,895 | 14,386 | 19,670 | 0.73 | 43,895 | 14,386 | 19,670 | 0.73 |
| tui input 120x40 | 79,014 | 33,717 | 52,199 | 0.65 | 84,936 | 39,639 | 52,199 | 0.76 |
| tui input 200x60 | 88,913 | 35,363 | 51,833 | 0.68 | 94,835 | 41,285 | 51,833 | 0.80 |
| vim motions 120x40 | 52,615 | 20,890 | 34,526 | 0.61 | 62,065 | 30,340 | 34,526 | 0.88 |
| vim motions 200x60 | 63,081 | 25,343 | 34,804 | 0.73 | 72,531 | 34,793 | 34,804 | 1.00 |

Light recordings: display and control smaller than Mosh in 20 of 20, median 0.53; with input ACKs 16 of 20, median 0.83.

## IP level

Mosh: payload + 28 per packet. Merkur: display, control and input acknowledgements + 38, 48 or 58 per display datagram. An input acknowledgement shares its packet with the display frame of the same turn, so it adds no packet here. Heartbeat packets are not in this table.

### 0% loss

| recording | packets today / final / Mosh | Mosh IP bytes | final/Mosh at +38 | at +48 | at +58 |
|---|--:|--:|--:|--:|--:|
| bash typing 120x40 | 470 / 473 / 450 | 50,827 | 0.84 | 0.93 | 1.03 |
| bash typing 200x60 | 469 / 472 / 450 | 50,776 | 0.84 | 0.93 | 1.03 |
| cyrillic 120x40 | 321 / 323 / 309 | 34,803 | 0.84 | 0.93 | 1.02 |
| cyrillic 200x60 | 320 / 322 / 309 | 34,797 | 0.83 | 0.93 | 1.02 |
| fast typist 120x40 | 756 / 756 / 610 | 69,417 | 1.01 | 1.12 | 1.23 |
| fast typist 200x60 | 756 / 756 / 608 | 69,386 | 1.01 | 1.12 | 1.23 |
| idle prompt 120x40 | 4 / 5 / 22 | 2,187 | 0.26 | 0.28 | 0.30 |
| idle prompt 200x60 | 4 / 5 / 22 | 2,166 | 0.26 | 0.28 | 0.30 |
| nvim insert 120x40 | 652 / 656 / 459 | 66,620 | 0.82 | 0.92 | 1.02 |
| nvim insert 200x60 | 652 / 656 / 460 | 66,930 | 0.81 | 0.91 | 1.01 |
| password 120x40 | 60 / 60 / 55 | 5,845 | 1.16 | 1.26 | 1.36 |
| password 200x60 | 60 / 61 / 55 | 5,847 | 1.17 | 1.27 | 1.38 |
| spinner 120x40 | 320 / 320 / 314 | 39,520 | 0.49 | 0.57 | 0.65 |
| spinner 200x60 | 320 / 320 / 314 | 39,541 | 0.49 | 0.57 | 0.65 |
| status clock 120x40 | 158 / 158 / 152 | 22,023 | 0.67 | 0.75 | 0.82 |
| status clock 200x60 | 154 / 154 / 151 | 22,045 | 0.64 | 0.71 | 0.78 |
| tui input 120x40 | 416 / 416 / 380 | 61,668 | 0.62 | 0.69 | 0.75 |
| tui input 200x60 | 424 / 424 / 381 | 61,743 | 0.67 | 0.74 | 0.81 |
| vim motions 120x40 | 291 / 293 / 294 | 42,150 | 0.81 | 0.87 | 0.94 |
| vim motions 200x60 | 305 / 305 / 295 | 42,066 | 0.88 | 0.96 | 1.03 |

Median +38: 0.82 (16 of 20 smaller), +48: 0.92 (16 of 20 smaller), +58: 1.01 (9 of 20 smaller)

### 3% loss

| recording | packets today / final / Mosh | Mosh IP bytes | final/Mosh at +38 | at +48 | at +58 |
|---|--:|--:|--:|--:|--:|
| bash typing 120x40 | 942 / 945 / 468 | 54,924 | 1.29 | 1.47 | 1.64 |
| bash typing 200x60 | 939 / 943 / 466 | 53,236 | 1.33 | 1.51 | 1.69 |
| cyrillic 120x40 | 635 / 637 / 313 | 35,223 | 1.35 | 1.54 | 1.72 |
| cyrillic 200x60 | 633 / 635 / 320 | 36,222 | 1.31 | 1.49 | 1.66 |
| fast typist 120x40 | 1514 / 1514 / 609 | 69,901 | 1.67 | 1.89 | 2.11 |
| fast typist 200x60 | 1514 / 1514 / 607 | 69,347 | 1.69 | 1.91 | 2.13 |
| idle prompt 120x40 | 4 / 5 / 22 | 2,186 | 0.27 | 0.30 | 0.32 |
| idle prompt 200x60 | 4 / 6 / 22 | 2,163 | 0.28 | 0.31 | 0.33 |
| nvim insert 120x40 | 1301 / 1307 / 470 | 68,022 | 1.39 | 1.58 | 1.77 |
| nvim insert 200x60 | 1301 / 1307 / 475 | 68,967 | 1.37 | 1.56 | 1.75 |
| password 120x40 | 99 / 99 / 59 | 6,412 | 1.42 | 1.58 | 1.73 |
| password 200x60 | 99 / 101 / 63 | 6,772 | 1.36 | 1.51 | 1.66 |
| spinner 120x40 | 633 / 633 / 319 | 40,276 | 0.94 | 1.10 | 1.26 |
| spinner 200x60 | 633 / 633 / 320 | 40,204 | 0.95 | 1.10 | 1.26 |
| status clock 120x40 | 295 / 295 / 163 | 24,031 | 1.09 | 1.22 | 1.34 |
| status clock 200x60 | 292 / 292 / 167 | 24,337 | 1.05 | 1.17 | 1.29 |
| tui input 120x40 | 830 / 830 / 386 | 63,016 | 1.13 | 1.26 | 1.39 |
| tui input 200x60 | 840 / 840 / 384 | 62,599 | 1.17 | 1.30 | 1.44 |
| vim motions 120x40 | 563 / 565 / 302 | 42,992 | 1.21 | 1.34 | 1.47 |
| vim motions 200x60 | 591 / 591 / 304 | 43,316 | 1.32 | 1.46 | 1.59 |

Median +38: 1.30 (4 of 20 smaller), +48: 1.46 (2 of 20 smaller), +58: 1.62 (2 of 20 smaller)

## What each idea contributed

Display and control bytes, 0% loss, 74 ms. "Final" is ideas 1 and 3 plus the row walk.

| recording | today | 1 | 3 | 1+3 | 1+2+3 | final | final + 2 |
|---|--:|--:|--:|--:|--:|--:|--:|
| heavy: bat 120x40 | 162,221 | 161,325 | 162,221 | 161,325 | 161,325 | 161,325 | 161,325 |
| heavy: bat 200x60 | 748,742 | 745,046 | 748,742 | 745,046 | 745,046 | 745,046 | 745,046 |
| heavy: btop 120x40 | 24,258 | 23,616 | 20,056 | 19,128 | 19,128 | 19,008 | 19,008 |
| heavy: btop 200x60 | 35,805 | 35,295 | 29,403 | 28,665 | 28,665 | 28,616 | 28,616 |
| heavy: flood 120x40 | 571,525 | 540,748 | 571,525 | 540,748 | 540,748 | 536,560 | 536,560 |
| heavy: flood 200x60 | 1,415,846 | 1,409,018 | 1,415,846 | 1,409,018 | 1,409,018 | 1,409,018 | 1,409,018 |
| heavy: gitlog less 120x40 | 44,207 | 36,042 | 42,908 | 34,111 | 34,088 | 32,329 | 32,328 |
| heavy: gitlog less 200x60 | 65,546 | 56,577 | 62,889 | 53,268 | 53,250 | 51,984 | 51,984 |
| heavy: gradient 120x40 | 111,765 | 79,664 | 111,765 | 79,664 | 79,664 | 79,551 | 79,553 |
| heavy: gradient 200x60 | 262,174 | 188,878 | 262,174 | 188,878 | 188,878 | 188,740 | 188,742 |
| bash typing 120x40 | 40,777 | 24,057 | 30,847 | 12,286 | 10,497 | 10,529 | 10,447 |
| bash typing 200x60 | 40,708 | 24,019 | 30,778 | 12,249 | 10,466 | 10,502 | 10,419 |
| cyrillic 120x40 | 21,676 | 10,286 | 20,802 | 8,473 | 7,042 | 7,048 | 6,955 |
| cyrillic 200x60 | 21,619 | 10,257 | 20,745 | 8,449 | 7,014 | 7,022 | 6,934 |
| fast typist 120x40 | 50,480 | 23,262 | 48,992 | 19,680 | 17,875 | 17,786 | 17,685 |
| fast typist 200x60 | 49,220 | 21,984 | 48,350 | 19,625 | 17,774 | 17,893 | 17,806 |
| idle prompt 120x40 | 1,827 | 1,811 | 403 | 370 | 370 | 370 | 370 |
| idle prompt 200x60 | 1,827 | 1,811 | 403 | 370 | 370 | 370 | 370 |
| nvim insert 120x40 | 62,618 | 39,389 | 43,651 | 18,546 | 17,230 | 15,127 | 15,053 |
| nvim insert 200x60 | 72,819 | 49,590 | 43,652 | 18,543 | 17,238 | 15,128 | 15,055 |
| password 120x40 | 4,274 | 2,252 | 3,673 | 1,538 | 1,538 | 1,533 | 1,533 |
| password 200x60 | 4,269 | 2,246 | 3,715 | 1,566 | 1,566 | 1,561 | 1,561 |
| spinner 120x40 | 23,273 | 11,884 | 23,211 | 10,745 | 10,745 | 7,248 | 7,248 |
| spinner 200x60 | 23,273 | 11,884 | 23,211 | 10,744 | 10,744 | 7,251 | 7,251 |
| status clock 120x40 | 27,142 | 21,758 | 15,982 | 9,445 | 9,445 | 8,838 | 8,838 |
| status clock 200x60 | 32,440 | 27,070 | 15,280 | 8,754 | 8,754 | 8,160 | 8,160 |
| tui input 120x40 | 48,251 | 32,917 | 34,237 | 17,300 | 16,460 | 16,493 | 16,460 |
| tui input 200x60 | 57,967 | 42,636 | 35,764 | 18,832 | 17,991 | 19,203 | 19,179 |
| vim motions 120x40 | 35,325 | 25,578 | 24,857 | 13,935 | 13,935 | 13,350 | 13,350 |
| vim motions 200x60 | 43,604 | 33,565 | 27,910 | 16,730 | 16,730 | 16,112 | 16,112 |
| **all light** | **663,389** | **418,256** | **496,463** | **228,180** | **213,784** | **201,524** | **200,786** |

- **Idea 1 (header against acknowledged state, short counter): -37% alone.** The largest single gain.
- **Idea 3 (one screen check): -25% alone, and -45% on top of idea 1.** Riding inside a display datagram costs 228,180 bytes in total against 251,330 for a record of its own.
- **Idea 2 (echo described by the key): -6% on top of 1 and 3, but only -0.4% once rows share the header's stream.** Dropped.
- **Row walk (my addition): -12% on top of 1 and 3.** Small rows are coded in the same stream as the header, placed relative to the cursor, continuing the style and character context of the acknowledged frame. It covers spinners, clocks, backspace and cells in their left neighbour's style, which idea 2 cannot. It is slightly worse than 1+3 on one recording (`tui_input` at 200x60, +2%), because rows coded this way do not train MZ's session tables.

## One typed echo, byte by byte

Typical echo in `bash_typing` at 120x40.

| part | today | final |
|---|--:|--:|
| channel and record counter | 1 + 5 | 2 |
| authentication tag | 16 | 16 |
| display header | 33 | about 3.4 bits |
| row: position, style, character | 11 | about 5.7 bits |
| **datagram** | **66** | **19 or 20** (payload 1 byte in 77 of 171 echoes, 2 bytes in 72) |
| input acknowledgement, datagram + twin | 30 + 33 | 30 + 33 |

The tag is now 72% of this recording's display bytes, and it must stay.

**How close to the floor.** The header fields' empirical conditional entropy, given the acknowledged state, is 3.8 bits a frame. I spend 22.6 bits, but most of that is not prediction loss: the 64-bit screen check rides about one frame in ten, and `tui_input` carries a 64-bit closure digest on every synchronized update. On the spinner, header cost has a median of 1.5 bits. The floor is optimistic, since it is fitted to the same data it describes.

## Latency, loss and correctness

Milliseconds from a PTY write to the viewer's grid and cursor showing that state or a later one, over the 20 light recordings, 5 loss seeds per rate.

| loss | arm | bytes, all light | p50 | p95 | p99 | max | seed sd of p99 | diverged / refused / undelivered |
|--:|---|--:|--:|--:|--:|--:|--:|--:|
| 0% (10 ms RTT) | today | 645,144 | 5.0 | 5.0 | 5.0 | 5 | 0.0 | 0 / 0 / 0 |
| 0% (10 ms RTT) | 1 | 400,650 | 5.0 | 5.0 | 5.0 | 5 | 0.0 | 0 / 0 / 0 |
| 0% (10 ms RTT) | 1+3 | 210,780 | 5.0 | 5.0 | 5.0 | 5 | 0.0 | 0 / 0 / 0 |
| 0% (10 ms RTT) | 1+2+3 | 193,354 | 5.0 | 5.0 | 5.0 | 5 | 0.0 | 0 / 0 / 0 |
| 0% (10 ms RTT) | final | 182,141 | 5.0 | 5.0 | 5.0 | 5 | 0.0 | 0 / 0 / 0 |
| 0% | today | 663,389 | 37.0 | 37.0 | 37.0 | 37 | 0.0 | 0 / 0 / 0 |
| 0% | 1 | 418,256 | 37.0 | 37.0 | 37.0 | 37 | 0.0 | 0 / 0 / 0 |
| 0% | 1+3 | 228,180 | 37.0 | 37.0 | 37.0 | 37 | 0.0 | 0 / 0 / 0 |
| 0% | 1+2+3 | 213,784 | 37.0 | 37.0 | 37.0 | 37 | 0.0 | 0 / 0 / 0 |
| 0% | final | 201,524 | 37.0 | 37.0 | 37.0 | 37 | 0.0 | 0 / 0 / 0 |
| 1% | today | 1,085,051 | 37.0 | 39.3 | 39.5 | 112 | 3.5 | 0 / 0 / 0 |
| 1% | 1 | 607,695 | 37.0 | 39.3 | 39.5 | 112 | 3.5 | 0 / 0 / 0 |
| 1% | 1+3 | 423,226 | 37.0 | 38.5 | 38.7 | 112 | 2.4 | 0 / 0 / 0 |
| 1% | 1+2+3 | 395,644 | 37.0 | 38.5 | 38.7 | 112 | 2.4 | 0 / 0 / 0 |
| 1% | final | 373,648 | 37.0 | 38.5 | 38.7 | 112 | 2.4 | 0 / 0 / 0 |
| 3% | today | 1,099,464 | 37.0 | 37.8 | 38.0 | 185 | 2.2 | 0 / 0 / 0 |
| 3% | 1 | 614,021 | 37.0 | 37.8 | 38.0 | 185 | 2.2 | 0 / 0 / 0 |
| 3% | 1+3 | 429,700 | 37.0 | 37.8 | 38.0 | 185 | 2.2 | 0 / 0 / 0 |
| 3% | 1+2+3 | 401,742 | 37.0 | 37.8 | 38.0 | 185 | 2.2 | 0 / 0 / 0 |
| 3% | final | 379,908 | 37.0 | 37.8 | 38.0 | 185 | 2.2 | 0 / 0 / 0 |
| 5% | today | 1,114,210 | 37.0 | 39.3 | 52.3 | 185 | 22.0 | 0 / 0 / 0 |
| 5% | 1 | 620,743 | 37.0 | 39.3 | 52.3 | 185 | 22.0 | 0 / 0 / 0 |
| 5% | 1+3 | 436,428 | 37.0 | 37.8 | 47.8 | 185 | 14.1 | 0 / 0 / 0 |
| 5% | 1+2+3 | 407,955 | 37.0 | 37.8 | 47.8 | 185 | 14.1 | 0 / 0 / 0 |
| 5% | final | 385,408 | 37.0 | 37.8 | 47.8 | 185 | 14.1 | 0 / 0 / 0 |

The differences between arms are inside the seed noise. Upstream display acknowledgements go from 453,250 to 454,790 bytes (+0.3%), so nothing was moved upstream. The largest relative rise is the idle prompt, one more acknowledgement: 280 to 350 bytes a minute.

**CPU per small frame**, native, this machine: sealing 0.7 to 2.5 microseconds, expanding on the receiver 1.0 microsecond (new). Allocations per seal: 0.10 to 0.25. One more allocation happens in the prepare worker when a small frame's raw rows are kept beside its MZ form. WASM cost was not measured. Memory: each end keeps 256 states a session, each about 1.4 KB, so roughly 0.35 MB.

## The screen check under injected damage

One cell of the viewer's grid was overwritten every 1.7 s, at the same times and rows in every arm.

| loss | injected | today repaired | final repaired | repaired today, missed by final | median today / final | p95 today / final | later than today + one round trip |
|--:|--:|--:|--:|--:|--:|--:|--:|
| 0% | 366 | 193 | 362 | 0 | 602 / 452 ms | 20.2 / 1.1 s | 11 |
| 3% | 1,830 | 966 | 1,811 | 0 | 625 / 444 ms | 20.2 / 1.1 s | 57 |
| 10% | 1,830 | 967 | 1,812 | 0 | 602 / 452 ms | 20.2 / 1.1 s | 63 |

No false alarms in either arm. Injections neither arm repaired were too near the end of a recording to be checked. Today's digest never covers a row it has not sent since the last snapshot; the new check covers those too.

**The guarantee you asked for is not fully met.** Nothing today catches is missed, but about 6% of repairs come later than today plus one round trip. The rule is the same (10 flushes or 1 second), but a few extra check datagrams shift the clock, so the two arms check at different moments. The worst such delay was 2.1 s.

## The final design

**Record framing.** `1:1 | channel:3 | counter:12`, two bytes, in place of channel and 5-byte counter. The full counter is still the nonce. Let `H` be the highest counter the receiver opened and `B = max(0, H - 1023)`, the bottom of today's replay window. The receiver reads the short counter as the one value in `B..B+4096` with those low bits.

*Exact condition:* the sender uses the short form only when `c - A <= 3072`, where `A` is the highest counter it has proof the receiver opened (a display ACK of a datagram received, not rebuilt by FEC), or `c < 3072` with no proof yet. `H >= A` always, so `c < B + 4096`. Reordering between edge and direct does not matter, because only `H` enters. A datagram below `B` is refused, as today. Otherwise the 6-byte form is used.

**State, both ends.** For every display datagram of the Noise session, keyed by record counter: its header, 496 adaptive bit probabilities, and what its rows ended with (style, character context, position). The receiver stores a state when it opens and decodes a datagram. A datagram rebuilt by FEC has no counter and stores none.

**Compact payload**, one range coder, ended at the shortest byte string inside its final interval:

1. A marker that keeps the first byte at or above `0x30`, so full-form message types stay distinct. It is inside the sealed payload, so it is authenticated.
2. Distance back, in counters, to an acknowledged datagram, at most 128.
3. Header fields, each as its difference from that state: body kind, generation, `seq` (predicted from the counter), flags, input sequence, echo horizon, grid, cursor (column predicted from inputs answered), modes, scroll, demand, presentation, predecessor, row count, closure digest.
4. Optionally the check: one coverage bit per row, then 64 bits.
5. The body: nothing, the row walk, raw rows, or today's MZ payload unchanged.

The encoder tries the two newest acknowledged states and keeps the smaller result. Snapshots, reliable records and FEC members keep today's full form.

**Retirement.** The receiver keeps 256 counters, the sender names at most 128 back. So a state is missing only if the frame is more than 128 datagrams late, and then the frame is refused like a lost one. A new generation needs no rule, because counters do not restart. A new Noise session clears everything on both ends; the sender notices it because the counter it gets is not the one it coded for, and re-seals that frame in the full form.

**Check.** `XXH3-64` over the last-sent hashes of the settled rows. It rides the datagram on which today's digest clock runs out, or leaves on a header-only datagram or a control record if none can carry it. The viewer compares the moment that datagram applies, and again by itself on every applied frame and once a second while no newer rows arrive. So a confirmed screen costs nothing. On a mismatch the viewer sends its own row hashes, and the daemon disowns every row that differs from what it last sent.

### What must change to ship

- **Codec:** `packages/merkur-codec` (`small.rs`, `small_prior.rs`, codec version), and the arm switches must go.
- **Daemon:** `display/{small_peer,short_record,send,recv}.rs`, `connection.rs`, `transport.rs`, `session/liveness.rs` (remove the row digest, call the check from the tick), `session/resume.rs` and `session/rebind_flow.rs` (clear state with the keys), `lib.rs` (the mismatch report).
- **Client:** `packages/merkur-client` (`session.rs` restores records and passes the counter on; `viewer/receive.rs` expands, compares and reports, and drops the digest), `packages/term-wasm`, `packages/merkur-wire`, `packages/protocol`, `packages/shared` (`display-wire.ts`, `display-stream.ts`), `apps/web` workers and the frame ring, `apps/tui`, `tools/bolero`.
- **Docs and rules:** `docs/transport.md` (which says no header depends on another datagram and that counters travel whole), `docs/display-invariants.md`, `docs/session-wire-spec.md`, `docs/security.md`, `docs/performance.md`, `docs/observability.md`, and the `display`, `protocol`, `dataplane`, `client-core` and `crypto-bootstrap` rules.
- **Tamarin:** the theories model the handshake, rebind, box link, connector and secret channels. If the framing stays outside the record layer, I found nothing in their README that models the display datagram counter, so nothing there looks affected. If it moves inside, `merkur_session.spthy` and `merkur_rebind.spthy` need review and re-proving. No proof was run.

## What packet lengths reveal

Compact lengths depend on how predictable a character is, so they say more than today's.

| recording, 120x40 | today, bits per typed character | final | final padded to 8 bytes | cost of padding |
|---|--:|--:|--:|--:|
| bash typing | 0.00 | 0.02 | 0.00 | 2,949 of 10,499 bytes |
| fast typist | 0.08 | 0.05 | 0.02 | 3,998 of 17,756 bytes |
| nvim insert | 0.02 | 0.37 | 0.00 | 3,029 of 15,097 bytes |

At the password prompt no echo follows any key, before or after, so an observer still learns exactly what they learn today: that keys are not echoed. Mosh hides lengths too: as I recall its source, which I did not check here, it adds up to 16 random bytes to each packet. Padding is free to decode, because trailing zeros are already implied. **I recommend padding compact payloads to 8 bytes**; the padded design still sends less than half of Mosh's display bytes on these recordings.

## What failed or was dropped

- **Idea 2.** 0.4% in the final design, for an input history both ends must retire in step. My first version could also decode a late frame wrongly once that history had moved on. The model test caught it, and the arm measured here refuses such frames.
- **Header symbols on top of MZ's finished rANS state.** Possible at seal time, but a finished rANS state wastes about 14 bits on a message this short, against under a byte for the range coder. This is a calculation, not a measurement.
- **A one-byte prefix.** Five counter bits cannot be exact under reordering without trial decryption.
- **Deriving the counter from `seq`.** `seq` restarts every generation and parity has none, so it would put display state into the nonce.
- **Keeping an MZ frame when the row walk wins only narrowly.** Under 0.2% on the training set.
- **Trying four reference states.** 0.4% smaller than two, about 40% more seal time. One state is 1.9% larger than two.
- **Checks when no sent row had settled.** An early version sent twice as many as today's digest. The entropy estimate exposed it.

## How I tried to break it

- **Model test**, both ends through the real record layer, 504,000 frames per arm: up to 50% loss, delays past every window, duplicates, stalled acknowledgements, about 1,200 new generations and 300 new Noise sessions, acknowledgements that name another session's datagrams. Every frame that decoded equalled the one sent.
- **Damaged payloads:** 30,000 frames, three damaged copies of each compact one. This found a panic on a grid taller than 256 rows, now refused.
- **Injected divergence** found three faults in my own check, all fixed: comparing after the whole burst instead of at once, leaving out rows re-sent unchanged, and not repairing a row that changed while its report was in flight.

**Existing tests.** `merkur-codec` 88 passed, `merkur-client` 504 passed, `merkur-e2e` 128 passed (the crate is unchanged). The dataplane display tests, 411 of them:

- **Experiment off:** 410 pass. The one failure needs IPv6, which this machine does not have.
- **Final arm:** 396 pass. Besides the IPv6 one, 14 tests fail because their helpers open sealed bytes or read headers in today's form. With the short counter off, 12 of the 14 pass; the other two read a compact frame with the full-form reader. I did not adapt them, so they must change with the code.

## Deviations, assumptions and what this does not prove

- This is a replay, not a live session. No browser, no real QUIC, no edge, no WASM timing.
- **Commits.** All arms' code lands in the first code commit; each later one switches an idea on. Any arm can be run from the last commit with `MERKUR_SMALL_ARMS` (0 today, 1, 4, 5, 7, 13 final).
- **Reliable records and acknowledgements are never lost or delayed by loss in the replay.** This favours today's digest slightly.
- **Heavy recordings:** all arms at 0% and 3%; today and final at every rate.
- **Mosh:** 3 runs per cell, 2 for `tui_input` 200x60 at 3%. The keys were typed through `mosh-client`, so Mosh acknowledges them. Runs over 20 ms late were discarded, with two exceptions. The idle recording's only late write is its empty end mark. The 200x60 gradient was 22 to 63 ms late in every run, and is kept.
- **Not published:** the `btop` recordings, which show this machine's hardware and processes. Their results are in the tables.
- **Training.** Starting probabilities come from a separate set of light recordings (`training/`). The MZ model was not retrained.
- **Hooks.** This clone has no git hooks installed. I scanned every commit myself for credentials and machine details; the repository's own secret scanner did not run, and neither did `preflight`.

## Bytes by kind, 0% loss, 74 ms

"Content" for the final arm is only bodies that keep MZ or raw coding; rows coded with the header count as header.

| recording | arm | datagrams | header | prefix+counter | tag | content | FEC | control | input ACKs | upstream ACKs |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| heavy: bat 120x40 | today | 224 | 7,403 | 1,344 | 3,584 | 149,260 | 600 | 30 | 0 | 14,910 |
| heavy: bat 120x40 | final | 224 | 7,403 | 448 | 3,584 | 149,260 | 600 | 30 | 0 | 14,910 |
| heavy: bat 200x60 | today | 924 | 30,736 | 5,544 | 14,784 | 482,132 | 215,516 | 30 | 0 | 31,640 |
| heavy: bat 200x60 | final | 924 | 30,736 | 1,848 | 14,784 | 482,132 | 215,516 | 30 | 0 | 31,640 |
| heavy: btop 120x40 | today | 44 | 1,765 | 264 | 704 | 12,700 | 4,076 | 4,749 | 63 | 1,890 |
| heavy: btop 120x40 | final | 46 | 1,454 | 92 | 736 | 12,526 | 4,076 | 124 | 63 | 2,030 |
| heavy: btop 200x60 | today | 54 | 2,175 | 324 | 864 | 18,383 | 7,110 | 6,949 | 63 | 1,960 |
| heavy: btop 200x60 | final | 54 | 1,993 | 108 | 864 | 18,276 | 7,110 | 265 | 63 | 1,960 |
| heavy: flood 120x40 | today | 1,075 | 35,245 | 6,450 | 17,200 | 509,378 | 3,222 | 30 | 0 | 38,150 |
| heavy: flood 120x40 | final | 1,075 | 17,125 | 2,150 | 17,200 | 496,833 | 3,222 | 30 | 0 | 38,150 |
| heavy: flood 200x60 | today | 1,707 | 56,010 | 10,242 | 27,312 | 855,527 | 466,725 | 30 | 0 | 40,460 |
| heavy: flood 200x60 | final | 1,707 | 56,010 | 3,414 | 27,312 | 855,527 | 466,725 | 30 | 0 | 40,460 |
| heavy: gitlog less 120x40 | today | 258 | 8,542 | 1,548 | 4,128 | 25,101 | 2,750 | 2,138 | 4,284 | 13,510 |
| heavy: gitlog less 120x40 | final | 256 | 2,217 | 512 | 4,096 | 23,676 | 1,798 | 30 | 4,284 | 13,650 |
| heavy: gitlog less 200x60 | today | 292 | 9,686 | 1,752 | 4,672 | 41,118 | 4,771 | 3,547 | 4,284 | 14,910 |
| heavy: gitlog less 200x60 | final | 292 | 2,875 | 584 | 4,672 | 39,658 | 4,119 | 76 | 4,284 | 14,980 |
| heavy: gradient 120x40 | today | 1,082 | 36,491 | 6,492 | 17,312 | 50,654 | 786 | 30 | 0 | 38,780 |
| heavy: gradient 120x40 | final | 1,082 | 13,099 | 2,164 | 17,312 | 46,160 | 786 | 30 | 0 | 38,780 |
| heavy: gradient 200x60 | today | 2,523 | 85,488 | 15,138 | 40,368 | 119,212 | 1,938 | 30 | 0 | 91,630 |
| heavy: gradient 200x60 | final | 2,523 | 32,260 | 5,046 | 40,368 | 109,098 | 1,938 | 30 | 0 | 91,630 |
| bash typing 120x40 | today | 470 | 15,531 | 2,820 | 7,520 | 2,606 | 0 | 12,300 | 14,175 | 32,900 |
| bash typing 120x40 | final | 473 | 1,447 | 946 | 7,568 | 538 | 0 | 30 | 14,175 | 33,110 |
| bash typing 200x60 | today | 469 | 15,497 | 2,814 | 7,504 | 2,593 | 0 | 12,300 | 14,175 | 32,830 |
| bash typing 200x60 | final | 472 | 1,439 | 944 | 7,552 | 537 | 0 | 30 | 14,175 | 33,040 |
| cyrillic 120x40 | today | 321 | 10,599 | 1,926 | 5,136 | 1,891 | 0 | 2,124 | 9,765 | 22,470 |
| cyrillic 120x40 | final | 323 | 1,001 | 646 | 5,168 | 203 | 0 | 30 | 9,765 | 22,610 |
| cyrillic 200x60 | today | 320 | 10,566 | 1,920 | 5,120 | 1,889 | 0 | 2,124 | 9,765 | 22,400 |
| cyrillic 200x60 | final | 322 | 994 | 644 | 5,152 | 202 | 0 | 30 | 9,765 | 22,540 |
| fast typist 120x40 | today | 756 | 25,168 | 4,536 | 12,096 | 4,575 | 0 | 4,105 | 23,562 | 52,850 |
| fast typist 120x40 | final | 756 | 2,286 | 1,512 | 12,096 | 1,862 | 0 | 30 | 23,562 | 52,850 |
| fast typist 200x60 | today | 756 | 25,168 | 4,536 | 12,096 | 4,689 | 0 | 2,731 | 23,562 | 52,920 |
| fast typist 200x60 | final | 756 | 2,159 | 1,512 | 12,096 | 2,096 | 0 | 30 | 23,562 | 52,920 |
| idle prompt 120x40 | today | 4 | 131 | 24 | 64 | 108 | 0 | 1,500 | 0 | 280 |
| idle prompt 120x40 | final | 5 | 142 | 10 | 80 | 108 | 0 | 30 | 0 | 350 |
| idle prompt 200x60 | today | 4 | 131 | 24 | 64 | 108 | 0 | 1,500 | 0 | 280 |
| idle prompt 200x60 | final | 5 | 142 | 10 | 80 | 108 | 0 | 30 | 0 | 350 |
| nvim insert 120x40 | today | 652 | 21,824 | 3,912 | 10,432 | 5,011 | 0 | 21,439 | 14,490 | 32,620 |
| nvim insert 120x40 | final | 656 | 2,944 | 1,312 | 10,496 | 345 | 0 | 30 | 14,490 | 32,900 |
| nvim insert 200x60 | today | 652 | 21,824 | 3,912 | 10,432 | 5,012 | 0 | 31,639 | 14,490 | 32,620 |
| nvim insert 200x60 | final | 656 | 2,945 | 1,312 | 10,496 | 345 | 0 | 30 | 14,490 | 32,900 |
| password 120x40 | today | 60 | 1,980 | 360 | 960 | 205 | 0 | 769 | 2,961 | 4,060 |
| password 120x40 | final | 60 | 260 | 120 | 960 | 163 | 0 | 30 | 2,961 | 4,060 |
| password 200x60 | today | 60 | 1,980 | 360 | 960 | 200 | 0 | 769 | 2,961 | 4,060 |
| password 200x60 | final | 61 | 274 | 122 | 976 | 159 | 0 | 30 | 2,961 | 4,060 |
| spinner 120x40 | today | 320 | 10,435 | 1,920 | 5,120 | 4,249 | 0 | 1,549 | 0 | 22,120 |
| spinner 120x40 | final | 320 | 1,266 | 640 | 5,120 | 192 | 0 | 30 | 0 | 22,120 |
| spinner 200x60 | today | 320 | 10,435 | 1,920 | 5,120 | 4,249 | 0 | 1,549 | 0 | 22,120 |
| spinner 200x60 | final | 320 | 1,269 | 640 | 5,120 | 192 | 0 | 30 | 0 | 22,120 |
| status clock 120x40 | today | 157 | 5,053 | 942 | 2,512 | 5,625 | 410 | 12,600 | 0 | 10,710 |
| status clock 120x40 | final | 157 | 3,411 | 314 | 2,512 | 2,161 | 410 | 30 | 0 | 10,710 |
| status clock 200x60 | today | 154 | 4,957 | 924 | 2,464 | 5,495 | 0 | 18,600 | 0 | 10,710 |
| status clock 200x60 | final | 154 | 3,362 | 308 | 2,464 | 1,996 | 0 | 30 | 0 | 10,710 |
| tui input 120x40 | today | 416 | 17,420 | 2,496 | 6,656 | 5,670 | 0 | 16,009 | 5,922 | 28,840 |
| tui input 120x40 | final | 416 | 5,078 | 832 | 6,656 | 3,897 | 0 | 30 | 5,922 | 28,840 |
| tui input 200x60 | today | 423 | 17,645 | 2,538 | 6,768 | 6,379 | 438 | 24,199 | 5,922 | 29,050 |
| tui input 200x60 | final | 423 | 8,000 | 846 | 6,768 | 3,121 | 438 | 30 | 5,922 | 29,050 |
| vim motions 120x40 | today | 289 | 9,531 | 1,734 | 4,624 | 6,325 | 1,083 | 12,028 | 9,450 | 19,530 |
| vim motions 120x40 | final | 291 | 2,444 | 582 | 4,656 | 4,555 | 1,083 | 30 | 9,450 | 19,670 |
| vim motions 200x60 | today | 302 | 9,971 | 1,812 | 4,832 | 8,345 | 1,484 | 17,160 | 9,450 | 19,880 |
| vim motions 200x60 | final | 302 | 2,748 | 604 | 4,832 | 6,414 | 1,484 | 30 | 9,450 | 19,880 |

## Reproduce

`harness/unpack.sh`, then `harness/build.sh OUT` from the repository root, then `harness/census.sh OUT ARMS RESULT.jsonl 74:0:1 light`. `harness/mosh_run.py` runs Mosh, and `harness/tables.py results` rebuilds the tables.
