# How few bytes the content of a screen can take

**Screen for screen it takes 0.13 to 0.50 times Mosh's bytes on all 30 recordings, parity left out, and at most 0.59 times with parity (the old coder: up to 0.79 and 1.03). The compressed payload falls by 30% on the measuring set and 42% held out (geometric means), every byte down by 23% and 29%. No screen of any recording takes the browser more than 4.0 ms, decoding and learning together, and an animation that changes every colour of a 200x60 screen 60 times a second is shown as completely as before. It is not free: text takes 3 to 7 times the old coder's time. On a path faster than 2 to 4 Mbit/s that time is more than the bytes save: about 0.5 ms per btop update and 1.2 ms per full text screen, both ends together. A program that sets out to defeat the bounds can make it take 35 ms per screen, where the old coder took 2.**

All of this is a replay in a simulator, a benchmark of the codec alone, and the app's terminal worker in Chromium fed what the simulator's daemon sent; none of it is a live session. "Before" is the coder this one replaces, at `d70987d1`. "All mixed" is this coder at `ed8fd9e5`, when every colour was told by mixed decisions. The bytes are those of the coder that keeps what may have been typed apart ("What a length tells"); the times are of `f8ea03ca`, before that, and what it changed is said under them. 60 Hz, 74 ms, no loss and 1 ms turns unless it says otherwise.

## The ceiling, before building

The coder before gave each field a context of its own and copied runs of items from acknowledged rows. Where its payload went, in bytes: btop 120x40 colour 1,944, glyph 1,402, copies 500, row heads 343, tags 267, run lengths 187; git log 200x60 copies 6,681 of 11,214; gradient colour 138,327 of 146,017.

What the text alone could cost was asked of a large language model's probabilities, for the same characters in the same order, against a mixing coder in floating point (held-out frames, a sample; bytes for everything with the mixing coder / its text only / the text with the language model): lynx 399 / 261 / 141, calcurse 1,123 / 842 / 451, tools 1,747 / 1,271 / 783, visidata 1,582 / 1,242 / 590, nano 526 / 344 / 343, micro 324 / 200 / 125, top 744 / 580 / 384. So where there is much text a third to a half of it is still redundant to something that knows language. That model has 135 million parameters, which no browser module or frame time has room for.

The mixing coder in floating point, unlimited in tables, took 0.53 of the old payload held out and 0.48 measuring. That was the target. Learning only from acknowledged datagrams, a round trip late, is in every figure.

## The coder

One rANS stream of binary decisions. Each decision is priced by mixing the logits of up to four contexts' counts with trained weights. Contexts hold what the session taught and, until then, what training left. Before an item is spelled, one decision asks whether it is exactly what the best of five predictors expects: the kept row matched so far, the row being replaced, the row above, and what followed the last one or two items before. An unchanged or scrolled cell is mostly that one decision, and there is no search for copies.

Cells that each bring a new colour are told differently: how many they are, then each channel's difference from the best of six guesses (left, above, their gradient and average, the cell before, and that corrected by its left neighbour's change), four bits by one lookup in an adaptive table and the rest plain. A mixed decision takes some 40 ns and such a colour took 50 of them. Two bounds hold for everything else: after 2,048 items nothing predicted, or where such items keep coming, cells are told that way whatever they hold; and a datagram teaches with at most 512 items and 32 cells of each streak. Which form is used follows from what was coded, never from a clock, and both ends reach the same answer.

Both ends teach the model with the same acknowledged datagrams, so nothing about it crosses the wire but how far that went and what was left out. A frame never needs a datagram that was not acknowledged. The daemon, the browser and the learner take the same walk. `docs/display-invariants.md` describes it in full.

It replaces the old coder, its histories, its epochs and their declarations.

## What each part is worth, held out

Payload against the old coder, all in floating point: everything 0.528; without what the session taught 0.80; without looking anything up in the rows the browser acknowledged 0.756, without both 1.08; without the predictor that follows a matched row 0.761; without adapting inside a frame 0.623. Size of what training left: 200,000 slots 0.532, 50,000 0.555, 12,000 0.590, none 0.622. So the gain is the session's: without it the same coder is no better than the old one.

## Tried, and lost

- **A Huffman-shaped tree** for characters, to take fewer decisions: no faster, because it looks up more lines, and 1% more bytes.
- **Training offline on frames of another run** gave tables 0.5 to 0.7% better held out than the committed trainer's. The committed trainer's are used, because it writes them again exactly.
- **Five training passes** (+0.5% payload held out), and training at three round trips (+1.6 to 2%).
- **Choosing raw or compressed by length for a possible echo.** It let one character decide: 7 bytes on one line. Now one cell always goes raw and more always go compressed.
- **Coding all of an echo's row flat.** Fast typing went from 4.1 to 11.0 KB of payload. One bit now says that the cells the cursor had passed before are as they were.
- **That bit for every cell the cursor had ever passed.** A key typed over an erased one was then an oracle: at 48 columns and 74 ms the datagram took 24 bytes when it was the same key again and 65 when it was another. A security review found it. The bit now stops at the lowest column the cursor has been back to, which with the three items below costs 0.1% of all bytes measuring and 0.2% held out.
- **A stream that ends where its last decisions let it.** The same row was a byte longer or shorter by what it held. Zeros now level it.
- **Pricing what follows the cursor against the row an erased key was in.** The frame that erased it came out 15 ways for 26 letters. Nothing the cursor had passed is looked up there now, and it comes out one way.
- **Always compressing more than one cell of a possible echo.** For a program that draws its own cursor it gave three lengths where there had been one. Up to three cells of one row away from the cursor now go raw.
- **Every colour by mixed decisions** (`ed8fd9e5`). A gradient took 0.12 of Mosh's bytes instead of 0.13, and 26 ms to decode, so the browser showed 87 of 300 frames of it.
- **Guesses laid out by channel, one shift for every rate, refilling the coder without a branch.** None made the tables faster.

## Bytes per screen, against Mosh 1.4.0

The same screens, 300 ms apart, so neither side skips one (`harness/apart.py`), median of three Mosh runs. All 30 recordings are smaller than Mosh, before and after; the closest is the flood, 0.50. The btop recordings are new ones of the machine this ran on, so their rows do not compare with older tables. Keys are not replayed here.

| recording | Mosh | before | after | before/Mosh | after/Mosh | after, with FEC/Mosh |
|---|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 85 | 31 | 29 | 0.36 | 0.34 | 0.34 |
| bash-typing-200x60 | 84 | 31 | 29 | 0.36 | 0.34 | 0.34 |
| cyrillic-120x40 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| cyrillic-200x60 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| fast-typist-120x40 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| fast-typist-200x60 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| heavy-bat-120x40 | 932 | 451 | 234 | 0.48 | 0.25 | 0.25 |
| heavy-bat-200x60 | 1,269 | 602 | 334 | 0.47 | 0.26 | 0.28 |
| heavy-btop-120x40 | 416 | 273 | 133 | 0.66 | 0.32 | 0.34 |
| heavy-btop-200x60 | 466 | 290 | 149 | 0.62 | 0.32 | 0.39 |
| heavy-flood-120x40 | 1,320 | 937 | 655 | 0.71 | 0.50 | 0.56 |
| heavy-flood-200x60 | 1,872 | 1,483 | 938 | 0.79 | 0.50 | 0.59 |
| heavy-gitlog-120x40 | 370 | 229 | 114 | 0.62 | 0.31 | 0.31 |
| heavy-gitlog-200x60 | 458 | 353 | 143 | 0.77 | 0.31 | 0.31 |
| heavy-gradient-120x40 | 9,566 | 4,911 | 1,291 | 0.51 | 0.13 | 0.20 |
| heavy-gradient-200x60 | 16,294 | 11,247 | 2,898 | 0.69 | 0.18 | 0.21 |
| idle-prompt-120x40 | 111 | 50 | 44 | 0.45 | 0.40 | 0.40 |
| idle-prompt-200x60 | 111 | 50 | 44 | 0.45 | 0.40 | 0.40 |
| nvim-insert-120x40 | 137 | 70 | 56 | 0.51 | 0.41 | 0.41 |
| nvim-insert-200x60 | 125 | 60 | 54 | 0.48 | 0.43 | 0.43 |
| password-120x40 | 81 | 27 | 27 | 0.34 | 0.33 | 0.33 |
| password-200x60 | 80 | 26 | 26 | 0.33 | 0.32 | 0.32 |
| spinner-120x40 | 95 | 26 | 26 | 0.27 | 0.27 | 0.27 |
| spinner-200x60 | 96 | 26 | 26 | 0.27 | 0.27 | 0.27 |
| status-clock-120x40 | 100 | 22 | 21 | 0.22 | 0.21 | 0.21 |
| status-clock-200x60 | 102 | 23 | 23 | 0.23 | 0.23 | 0.26 |
| tui-input-120x40 | 80 | 31 | 29 | 0.38 | 0.36 | 0.36 |
| tui-input-200x60 | 79 | 31 | 29 | 0.39 | 0.37 | 0.37 |
| vim-motions-120x40 | 140 | 48 | 36 | 0.34 | 0.26 | 0.26 |
| vim-motions-200x60 | 157 | 53 | 40 | 0.34 | 0.25 | 0.25 |

## Whole recordings

Every byte down at the recording's own pace. Here Mosh sends fewer screens of a flood than Merkur does, and nothing to keep an idle session alive: when states are sent is not this change's subject.

| recording | Mosh, all | before, all | after, all | after/before | before, display payload | after | after/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 55,511 | 18,962 | 18,793 | 0.99 | 3,548 | 3,280 | 0.34 |
| bash-typing-200x60 | 55,063 | 18,153 | 18,497 | 1.02 | 2,936 | 3,168 | 0.34 |
| cyrillic-120x40 | 42,452 | 13,284 | 13,628 | 1.03 | 1,831 | 2,084 | 0.32 |
| cyrillic-200x60 | 42,166 | 13,337 | 13,726 | 1.03 | 1,767 | 2,064 | 0.33 |
| fast-typist-120x40 | 62,193 | 23,000 | 22,264 | 0.97 | 4,106 | 3,216 | 0.36 |
| fast-typist-200x60 | 60,790 | 21,649 | 21,034 | 0.97 | 3,846 | 3,082 | 0.35 |
| heavy-bat-120x40 | 3,673 | 6,942 | 3,514 | 0.51 | 6,197 | 2,837 | 0.96 |
| heavy-bat-200x60 | 5,239 | 17,153 | 4,091 | 0.24 | 11,875 | 3,356 | 0.78 |
| heavy-btop-120x40 | 9,218 | 8,649 | 5,124 | 0.59 | 4,870 | 2,159 | 0.56 |
| heavy-btop-200x60 | 9,791 | 9,251 | 6,071 | 0.66 | 5,180 | 2,200 | 0.62 |
| heavy-flood-120x40 | 5,882 | 17,945 | 14,522 | 0.81 | 16,844 | 12,841 | 2.47 |
| heavy-flood-200x60 | 8,404 | 44,765 | 28,003 | 0.63 | 27,688 | 19,282 | 3.33 |
| heavy-gitlog-120x40 | 21,163 | 15,238 | 10,327 | 0.68 | 11,088 | 6,332 | 0.49 |
| heavy-gitlog-200x60 | 25,052 | 22,120 | 12,802 | 0.58 | 17,619 | 8,418 | 0.51 |
| heavy-gradient-120x40 | 554,232 | 186,491 | 60,944 | 0.33 | 145,352 | 37,278 | 0.11 |
| heavy-gradient-200x60 | 1,336,690 | 452,447 | 111,320 | 0.25 | 343,332 | 87,320 | 0.08 |
| idle-prompt-120x40 | 2,026 | 3,110 | 3,146 | 1.01 | 82 | 119 | 1.55 |
| idle-prompt-200x60 | 2,050 | 3,064 | 3,100 | 1.01 | 82 | 119 | 1.51 |
| nvim-insert-120x40 | 48,421 | 18,499 | 16,854 | 0.91 | 4,819 | 3,488 | 0.35 |
| nvim-insert-200x60 | 47,129 | 19,227 | 16,959 | 0.88 | 4,603 | 3,346 | 0.36 |
| password-120x40 | 9,408 | 3,614 | 3,716 | 1.03 | 311 | 399 | 0.39 |
| password-200x60 | 9,423 | 3,556 | 3,666 | 1.03 | 302 | 398 | 0.39 |
| spinner-120x40 | 36,862 | 10,633 | 10,644 | 1.00 | 2,394 | 2,287 | 0.29 |
| spinner-200x60 | 36,922 | 10,633 | 10,645 | 1.00 | 2,394 | 2,288 | 0.29 |
| status-clock-120x40 | 12,484 | 5,408 | 5,198 | 0.96 | 1,092 | 853 | 0.42 |
| status-clock-200x60 | 12,534 | 5,602 | 5,343 | 0.95 | 1,209 | 926 | 0.43 |
| tui-input-120x40 | 38,759 | 15,240 | 13,818 | 0.91 | 2,524 | 1,453 | 0.36 |
| tui-input-200x60 | 38,459 | 15,181 | 13,731 | 0.90 | 2,540 | 1,438 | 0.36 |
| vim-motions-120x40 | 19,962 | 8,674 | 7,461 | 0.86 | 2,202 | 1,360 | 0.37 |
| vim-motions-200x60 | 20,838 | 9,379 | 8,251 | 0.88 | 2,736 | 1,652 | 0.40 |

Other paths, payload and every byte down against before, geometric means: 20 ms 0.73 and 0.79, 200 ms 0.70 and 0.79, 3% loss 0.68 and 0.77 (one seed). Held out at 74 ms: 0.58 and 0.71. Early in a session, every recording cut to its first seconds, 74 ms: 2 seconds 0.75 and 0.75 measuring, 0.76 and 0.80 held out; 5 seconds 0.75 and 0.77, 0.72 and 0.79. There the payload is larger than before in 8 of 30 and 3 of 20 recordings at 2 seconds. Upstream bytes are the same within 0.4% (geometric means).

Against `f8ea03ca`, which let cells told flat predict others: payload and every byte the same within 0.1% on the measuring set at every path (geometric means), payload 0.1% smaller held out. The largest rise is 1.0% of payload (bash at 200x60, 31 bytes).

`f8ea03ca` against `ed8fd9e5` on the measuring set, at 74 ms: payload +0.5% and every byte +1.0% (geometric means). The flood falls by 4 and 13% and btop at 200x60 by 9%; `bat` and the git log rise by 2 to 3%. The gradient's payload rises by 19% at 120x40 and 12% at 200x60. At 120x40 all its bytes rise from 37,368 to 60,944, most of it parity: 3,664 to 20,383 bytes, because frames that fitted one datagram now take two, and those are protected.

No run diverged, refused a frame, asked for a resync or left an update unshown, in 120 runs on the measuring set, 22 held out and 100 early ones. Mean and percentile delays are the same within 1 ms. The simulator does not count codec time in them.

## Time

Codec alone, one core at 2.6 GHz, WASM in Node 22 with SIMD, best of 5 to 7 rounds per frame, on the frames `ed8fd9e5` sent, the same rows for every coder. Microseconds, median / worst. The old coder ran from its trained model, without looking for copies in history, so its real encode time was higher and its size here is not the one of the tables above. "Learn" is the daemon taking in one acknowledged datagram before its next frame; the browser's is inside its decode.

| frame | n | encode, before | encode | learn | decode native, before | decode native | decode WASM, before | decode WASM, all mixed | decode WASM |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| a typed row | 744 | 3 / 8 | 4 / 312 | 3 / 105 | 3 / 9 | 8 / 380 | 4 / 10 | 13 / 908 | 13 / 483 |
| btop update, 120x40 | 13 | 51 / 189 | 175 / 1,017 | 3 / 55 | 46 / 152 | 177 / 1,037 | 57 / 188 | 228 / 1,380 | 226 / 1,224 |
| btop update, 200x60 | 16 | 42 / 84 | 184 / 402 | 3 / 276 | 35 / 73 | 186 / 605 | 43 / 86 | 253 / 956 | 234 / 778 |
| 58 rows or more of text, 200x60 | 65 | 136 / 281 | 462 / 1,393 | 166 / 422 | 72 / 207 | 480 / 1,810 | 89 / 239 | 845 / 4,032 | 647 / 2,226 |
| gradient 200x60, 19 rows of single colours | 125 | 805 / 912 | 611 / 757 | 231 / 287 | 774 / 878 | 855 / 1,001 | 924 / 1,028 | 25,769 / 28,829 | 1,050 / 1,178 |

The worst typed rows are those that first name a style or follow a large screen that is learnt then.

A screen can take several datagrams. All of one, decoded and learnt in WASM, median / worst in milliseconds, the slowest recordings: flood 200x60 2.4 / 4.0, gradient 200x60 1.2 / 2.8, flood 120x40 1.6 / 2.1, git log 200x60 0.6 / 1.9, gradient 120x40 0.6 / 1.5, btop 200x60 0.2 / 1.5. A quarter of a 60 Hz frame is 4.2. The daemon's encoding and learning in WASM takes as long within 5%, and natively about a quarter less.

Keeping what may have been typed apart, against `f8ea03ca` on the same machine in turns, 200x60, decode in WASM: a typed row has the same median (6.4 us, 6.8 before) but the typing recordings take up to 7% more in all, the flood, btop, `bat`, the gradient and the editors within 2%, scrolling logs +9% and learning them +19%, the spinner +9% and +33% (each a few microseconds a frame). The slowest screen of any recording is the same flood, 2.73 ms against 2.76; the machine took about a third less time for everything that day than in the figures above. Asking about the nearest typed row, against `3179629b`: typing +0.4%, the git log +5% at 120x40 and +11% at 200x60, the other recordings within 4%, the slowest screen the same.

**When it pays.** Mean extra time of both ends (native encode and learn, WASM decode) against the bytes saved:

| frame | extra time | bytes saved | pays below |
|---|--:|--:|--:|
| a typed row | 29 us | 11 | 2.9 Mbit/s |
| btop update, 120x40 | 0.45 ms | 250 | 4.4 Mbit/s |
| btop update, 200x60 | 0.48 ms | 191 | 3.2 Mbit/s |
| 58 rows or more of text, 200x60 | 1.23 ms | 321 | 2.1 Mbit/s |
| gradient 200x60 | 0.13 ms | 2,419 | 153 Mbit/s |

The round trip does not enter: both forms take the same number of them, and a saved datagram saves none. Above those rates what is bought is data, fewer datagrams to lose and less parity, not time.

## An animation, in the browser

Three animations of 200x60 at exactly 60 frames a second for 5 seconds: the gradient, a tunnel of rings whose hue turns, and coloured code that scrolls two lines a frame. The simulator's daemon sent each at 20 ms; what the browser would have opened was then written, at the instants it arrived, into the frame ring of the app's own terminal worker in Chromium 159 (headless, four cores, served by Vite unbundled). Shown is how often the worker committed a new presentation, of 300.

| animation | before | all mixed | now |
|---|--:|--:|--:|
| gradient | 300 and 293 | 86 and 84 | 300 and 298 |
| tunnel | 298 and 299 | 42 and 34 | 299 and 300 |
| scrolling code | 300 and 300 | 300 and 300 | 300 and 300 |

These are two runs. With every colour mixed the worker was still behind three seconds after the animation ended, when counting stopped. The work of one frame, all of decoding, applying and building what is drawn, is 5.5 to 5.7 ms of the gradient (before 5.5 to 6.3), 6.4 of the tunnel (5.8 to 6.3) and 3.4 to 4.4 of the code (1.4 to 1.7).

There is no graphics card there. Chromium's software one takes some 400 ms to draw 12,000 cells, 2.7 frames a second whatever the coder, so in the table its draw calls are skipped and the cells are 2x6 pixels. Everything else of the worker runs, uploads and submissions included. What a real card and a phone show was not measured, and the replay does not slow the daemon down as a slow browser would.

## The worst a program can do

Every one of 12,000 cells random, every frame, 200x60, one row per datagram, WASM, milliseconds per screen; encode and learn are the daemon's work, decode includes the browser's learning.

| content | bytes, before | bytes | encode, before | encode + learn | decode, before | decode |
|---|--:|--:|--:|--:|--:|--:|
| any character, true colours | 121,240 | 105,619 | 6.7 | 7.7 | 7.9 | 7.2 |
| ASCII, true colours | 101,584 | 84,345 | 5.2 | 7.6 | 5.5 | 7.5 |
| ASCII, attributes, no colours | 36,876 | 21,328 | 1.9 | 2.8 | 1.9 | 2.7 |
| blanks in true colours | 45,806 | 37,318 | 3.4 | 4.0 | 3.3 | 3.8 |
| ASCII and attributes, but 2 of 7 cells predictable | 33,158 | 13,433 | 1.9 | 34.4 | 1.8 | 34.6 |

The last is made to stay just under the bound: a predictable cell pays back three that were not, so the coder keeps mixing. It is the worst found, not a proven maximum. At 2 of 9 the decode is 8.8 ms, at 2 of 12 4.3. The bytes shrink as the time grows, so such a program costs its own screen its frame rate, at 29 frames a second, and the daemon one core.

Keeping typed cells apart adds 2 to 10% to these times. Damaged payloads: 872,000 of them, bits flipped, cut or random, and with typed rows and scrolls among them, gave no panic.

## Size and memory

- What training left: 77,219 -> 55,198 bytes of tables.
- The browser's terminal module, from the release build: 686,944 -> 798,137 bytes, gzipped 301,666 -> 354,316. (`ed8fd9e5`: 763,086 and 338,494; `f8ea03ca`: 788,923 and 350,216.)
- Memory of both ends of one session together, the most allocated at once: typing 1.0 -> 3.4 MB, btop 0.9 -> 3.5, gradient 1.9 -> 6.9, the random screens 0.9 to 1.0 -> 4.7 to 5.3. The random screens take no more than others because what is kept is bounded: at the browser 1 MiB of model, 2 MiB of steps to take back and 8 MiB of rows not yet judged.

## What a length tells

These hold, without loss unless said, and compare every datagram's length and instant:

- `a_typed_space_sends_what_a_letter_sends` (one arm at 5% loss) and `a_long_typed_line_sends_what_letters_send`: a line with spaces and one with letters in the same places differ by at most 1 byte, in every rhythm, on both devices, in a shell and an editor. The tests allowed 5 before.
- `a_key_does_not_tell_whether_it_is_the_one_that_was_there`: a key typed over an erased one, or before others after the cursor moved back, is as long to the byte whether or not it is the same key. The old coder differed by 1 to 3 bytes there.
- `a_key_beside_a_drawn_cursor_does_not_tell_itself`: as long to the byte for every printable key, in a program that draws its own cursor, when each key comes after the one before was acknowledged.
- `an_erasure_is_coded_alike_whatever_it_erased`, in the codec: the payload that erases a key is the same bytes for every letter. `an_erasure_does_not_tell_what_it_erased` compares the datagrams of whole lines.

What still shows: in a program that draws its own cursor, a key that comes before the last one was acknowledged, or whose echo goes out with another changed row. Those rows are coded by what the session has shown. For the first, the lengths of the keys fell in 5 to 8 classes, up to 3 bytes apart (5 to 9 classes, up to 4 apart, with the old coder). Two keys that reach the screen as one state, the first moving the cursor back, are not covered either.

A security review found that cells told flat predicted later cells that were not. The payloads of all 95 printable keys were then compared, over histories and texts of several kinds. In the situations it had recorded, the echo after a key in the last column and an echo sent with the row below it changed, 18 cases varied at `f8ea03ca`. Now none does. `a_key_does_not_show_in_what_is_told_with_it_or_after_it` holds a shorter form of that. A wider audit:

| what the frame after the key shows | varied at `f8ea03ca` | at `3179629b` | now |
|---|--:|--:|--:|
| the echo alone | 0 | 0 | 0 |
| the echo of the next key, on a new row | 0 | 0 | 0 |
| the echo, and the row below changed | 4 | 0 | 0 |
| the screen scrolled by one row | 32 | 0 | 0 |
| the screen scrolled by three rows | 27 | 0 | 0 |
| an editor's line inserted above | 28 | 4 | 0 |
| the same, and a status row changed | 39 | 5 | 0 |

The last nine were a line inserted above typed text with only blank rows around it: nothing said which row the text came from. A row for which nothing is found is now asked about the nearest row that held typed cells. The same with two typed lines, which varied at `3179629b` too, does not now. Typed text that moves further than that, past another typed row, is not in the audit and can still show.

A frame that is no echo is coded by everything the session has shown, more closely than before, so its length says more about whether its text was seen before.

## What got worse

- Keeping typed cells apart: about a fifth more decode time on scrolling logs, 9,214 bytes more module (4,100 gzipped), and up to 1% more payload in single recordings.
- Processor time on text, and memory, above. Scrolling code takes the browser's worker 3.4 to 4.4 ms a frame instead of 1.4 to 1.7.
- The worst a program can do: 35 ms a screen at the browser instead of 8.
- Short sessions of plain typing send up to 3.1% more in all: password at 74 ms +2.9 and +3.1%, Cyrillic +2.6 and +2.9%, bash at 200x60 +1.9%, the idle prompt +1.2%, at most 389 bytes. The payload grew by 40 to 300 bytes there and the headers by up to 112; how much of it is the flat coding of possible echoes was not taken apart.
- Held out, lynx at 200x60 sends 3,665 bytes instead of 3,208, and micro at 120x40 12% more payload but fewer bytes in all.
- The gradient at 120x40 costs 0.20 of Mosh with parity where `ed8fd9e5` took 0.16.
- The header model was retrained too. It saves 0.7% held out and costs up to 2% on the measured typing recordings. The measuring set was not used to choose.

## Not verified

No live session, graphics card, phone or other browser engine has run this. `test:e2e:transport` was not run. The simulator gives codec time no place.

## Repeating it

Tables: `mz_train_model` on `training/` and six recordings of btop and htop that are not here, so the exact model cannot be made again from this repository alone. They were trained at `f8ea03ca` and not again for the change after it. The header's: `small_updates_train_link` on the same. Runs are in `results/codec/`.
