# How few bytes the content of a screen can take

**Screen for screen it now takes 0.12 to 0.52 times Mosh's bytes on all 30 recordings, parity left out, and at most 0.58 times with parity (before: up to 0.79 and 1.03). The compressed payload falls by 30% on the measuring set and 42% held out (geometric means), every byte down by 24% and 28%. It is not free: the codec takes about 3 to 10 times the time on text and 26 to 29 times on a screen with a new colour in every cell. On a path faster than about 2 to 4 Mbit/s for text, and 0.6 for such colours, that time is more than the bytes save, about 0.5 ms per btop update, 1.6 ms per full text screen and 32 ms per colour screen.**

All of this is a replay in a simulator and a benchmark of the codec alone, not a live session. "Before" is the parent of the commit that adds this file. 60 Hz, 74 ms, no loss and 1 ms turns unless it says otherwise.

## The ceiling, before building

The coder before gave each field a context of its own and copied runs of items from acknowledged rows. Where its payload went, in bytes: btop 120x40 colour 1,944, glyph 1,402, copies 500, row heads 343, tags 267, run lengths 187; git log 200x60 copies 6,681 of 11,214; gradient colour 138,327 of 146,017.

What the text alone could cost was asked of a large language model's probabilities, for the same characters in the same order, against a mixing coder in floating point (held-out frames, a sample; bytes for everything with the mixing coder / its text only / the text with the language model): lynx 399 / 261 / 141, calcurse 1,123 / 842 / 451, tools 1,747 / 1,271 / 783, visidata 1,582 / 1,242 / 590, nano 526 / 344 / 343, micro 324 / 200 / 125, top 744 / 580 / 384. So where there is much text a third to a half of it is still redundant to something that knows language. That model has 135 million parameters, which no browser module or frame time has room for.

The mixing coder in floating point, unlimited in tables, took 0.53 of the old payload held out and 0.48 measuring. That was the target. Learning only from acknowledged datagrams, a round trip late, is in every figure.

## The coder

One rANS stream of binary decisions. Each decision is priced by mixing the logits of up to four contexts' counts with trained weights. Contexts hold what the session taught and, until then, what training left. Before an item is spelled, one decision asks whether it is exactly what the best of five predictors expects: the kept row matched so far, the row being replaced, the row above, and what followed the last one or two items before. An unchanged or scrolled cell is mostly that one decision, and there is no search for copies.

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

## Bytes per screen, against Mosh 1.4.0

The same screens, 300 ms apart, so neither side skips one (`harness/apart.py`), median of three Mosh runs. All 30 recordings are smaller than Mosh, before and after; the closest is the flood at 200x60. The btop recordings are new ones of the machine this ran on, so their rows do not compare with older tables. Keys are not replayed here.

| recording | Mosh | before | after | before/Mosh | after/Mosh | after, with FEC/Mosh |
|---|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 85 | 31 | 29 | 0.36 | 0.34 | 0.34 |
| bash-typing-200x60 | 84 | 31 | 29 | 0.36 | 0.34 | 0.34 |
| cyrillic-120x40 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| cyrillic-200x60 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| fast-typist-120x40 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| fast-typist-200x60 | 77 | 25 | 25 | 0.32 | 0.32 | 0.32 |
| heavy-bat-120x40 | 932 | 451 | 244 | 0.48 | 0.26 | 0.33 |
| heavy-bat-200x60 | 1,269 | 602 | 312 | 0.47 | 0.25 | 0.26 |
| heavy-btop-120x40 | 416 | 273 | 135 | 0.66 | 0.32 | 0.35 |
| heavy-btop-200x60 | 466 | 290 | 154 | 0.62 | 0.33 | 0.42 |
| heavy-flood-120x40 | 1,320 | 937 | 669 | 0.71 | 0.51 | 0.57 |
| heavy-flood-200x60 | 1,872 | 1,483 | 964 | 0.79 | 0.52 | 0.58 |
| heavy-gitlog-120x40 | 370 | 229 | 112 | 0.62 | 0.30 | 0.30 |
| heavy-gitlog-200x60 | 458 | 353 | 141 | 0.77 | 0.31 | 0.31 |
| heavy-gradient-120x40 | 9,566 | 4,911 | 1,108 | 0.51 | 0.12 | 0.16 |
| heavy-gradient-200x60 | 16,294 | 11,247 | 2,597 | 0.69 | 0.16 | 0.21 |
| idle-prompt-120x40 | 111 | 50 | 47 | 0.45 | 0.42 | 0.42 |
| idle-prompt-200x60 | 111 | 50 | 47 | 0.45 | 0.42 | 0.42 |
| nvim-insert-120x40 | 137 | 70 | 57 | 0.51 | 0.41 | 0.41 |
| nvim-insert-200x60 | 125 | 60 | 54 | 0.48 | 0.43 | 0.43 |
| password-120x40 | 81 | 27 | 27 | 0.34 | 0.33 | 0.33 |
| password-200x60 | 80 | 26 | 26 | 0.33 | 0.33 | 0.33 |
| spinner-120x40 | 95 | 26 | 26 | 0.27 | 0.27 | 0.27 |
| spinner-200x60 | 96 | 26 | 26 | 0.27 | 0.27 | 0.27 |
| status-clock-120x40 | 100 | 22 | 21 | 0.22 | 0.21 | 0.21 |
| status-clock-200x60 | 102 | 23 | 25 | 0.23 | 0.24 | 0.27 |
| tui-input-120x40 | 80 | 31 | 29 | 0.38 | 0.36 | 0.36 |
| tui-input-200x60 | 79 | 31 | 29 | 0.39 | 0.37 | 0.37 |
| vim-motions-120x40 | 140 | 48 | 36 | 0.34 | 0.26 | 0.26 |
| vim-motions-200x60 | 157 | 53 | 40 | 0.34 | 0.25 | 0.25 |

## Whole recordings

Every byte down at the recording's own pace. Here Mosh sends fewer screens of a flood than Merkur does, and nothing to keep an idle session alive: when states are sent is not this change's subject.

| recording | Mosh, all | before, all | after, all | after/before | before, display payload | after | after/Mosh |
|---|--:|--:|--:|--:|--:|--:|--:|
| bash-typing-120x40 | 55,511 | 18,962 | 18,791 | 0.99 | 3,548 | 3,278 | 0.34 |
| bash-typing-200x60 | 55,063 | 18,153 | 18,466 | 1.02 | 2,936 | 3,137 | 0.34 |
| cyrillic-120x40 | 42,452 | 13,284 | 13,630 | 1.03 | 1,831 | 2,086 | 0.32 |
| cyrillic-200x60 | 42,166 | 13,337 | 13,728 | 1.03 | 1,767 | 2,066 | 0.33 |
| fast-typist-120x40 | 62,193 | 23,000 | 22,270 | 0.97 | 4,106 | 3,222 | 0.36 |
| fast-typist-200x60 | 60,790 | 21,649 | 21,042 | 0.97 | 3,846 | 3,090 | 0.35 |
| heavy-bat-120x40 | 3,673 | 6,942 | 3,408 | 0.49 | 6,197 | 2,731 | 0.93 |
| heavy-bat-200x60 | 5,239 | 17,153 | 3,960 | 0.23 | 11,875 | 3,225 | 0.76 |
| heavy-btop-120x40 | 9,218 | 8,649 | 5,120 | 0.59 | 4,870 | 2,137 | 0.56 |
| heavy-btop-200x60 | 9,791 | 9,251 | 6,704 | 0.72 | 5,180 | 2,426 | 0.68 |
| heavy-flood-120x40 | 5,882 | 17,945 | 15,149 | 0.84 | 16,844 | 13,428 | 2.58 |
| heavy-flood-200x60 | 8,404 | 44,765 | 32,239 | 0.72 | 27,688 | 20,392 | 3.84 |
| heavy-gitlog-120x40 | 21,163 | 15,238 | 10,050 | 0.66 | 11,088 | 6,055 | 0.47 |
| heavy-gitlog-200x60 | 25,052 | 22,120 | 12,514 | 0.57 | 17,619 | 8,134 | 0.50 |
| heavy-gradient-120x40 | 554,232 | 186,491 | 37,368 | 0.20 | 145,352 | 31,227 | 0.07 |
| heavy-gradient-200x60 | 1,336,690 | 452,447 | 109,950 | 0.24 | 343,332 | 77,933 | 0.08 |
| idle-prompt-120x40 | 2,026 | 3,110 | 3,150 | 1.01 | 82 | 123 | 1.55 |
| idle-prompt-200x60 | 2,050 | 3,064 | 3,104 | 1.01 | 82 | 123 | 1.51 |
| nvim-insert-120x40 | 48,421 | 18,499 | 16,883 | 0.91 | 4,819 | 3,516 | 0.35 |
| nvim-insert-200x60 | 47,129 | 19,227 | 17,413 | 0.91 | 4,603 | 3,414 | 0.37 |
| password-120x40 | 9,408 | 3,614 | 3,723 | 1.03 | 311 | 406 | 0.40 |
| password-200x60 | 9,423 | 3,556 | 3,672 | 1.03 | 302 | 404 | 0.39 |
| spinner-120x40 | 36,862 | 10,633 | 10,645 | 1.00 | 2,394 | 2,288 | 0.29 |
| spinner-200x60 | 36,922 | 10,633 | 10,646 | 1.00 | 2,394 | 2,289 | 0.29 |
| status-clock-120x40 | 12,484 | 5,408 | 5,195 | 0.96 | 1,092 | 850 | 0.42 |
| status-clock-200x60 | 12,534 | 5,602 | 5,336 | 0.95 | 1,209 | 919 | 0.43 |
| tui-input-120x40 | 38,759 | 15,240 | 13,834 | 0.91 | 2,524 | 1,469 | 0.36 |
| tui-input-200x60 | 38,459 | 15,181 | 13,746 | 0.91 | 2,540 | 1,453 | 0.36 |
| vim-motions-120x40 | 19,962 | 8,674 | 7,457 | 0.86 | 2,202 | 1,356 | 0.37 |
| vim-motions-200x60 | 20,838 | 9,379 | 8,238 | 0.88 | 2,736 | 1,639 | 0.40 |


Other paths, payload and every byte down against before, geometric means: 20 ms 0.73 and 0.78, 200 ms 0.71 and 0.80, 3% loss 0.68 and 0.76 (one seed). Held out at 74 ms: 0.58 and 0.72. Early in a session, every recording cut to its first seconds, 74 ms: 2 seconds 0.77 and 0.76 measuring, 0.78 and 0.82 held out; 5 seconds 0.75 and 0.77, 0.73 and 0.80. There the payload is larger than before in 12 of 30 and 4 of 20 recordings at 2 seconds. Upstream bytes are the same within 0.4% (geometric means).

No run diverged, refused a frame, asked for a resync or left an update unshown, in 120 runs on the measuring set. Mean and percentile delays are the same within 1 ms. The simulator does not count codec time in them.

## Time

Codec alone, one core at 2.6 GHz, WASM in Node 22 with SIMD, best of 5 to 7 rounds per frame, on the frames the daemon sent. Microseconds, median / worst. The old coder ran on the same rows from its trained model, without looking for copies in history, so its real encode time was higher and its size here is not the one of the tables above. "Learn" is the daemon taking in one acknowledged datagram before its next frame; the browser's is inside its decode.

| frame | n | encode, before | encode | learn | decode native, before | decode native | decode WASM, before | decode WASM |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| a typed row | 744 | 3 / 8 | 4 / 418 | 3 / 105 | 3 / 9 | 9 / 669 | 4 / 10 | 13 / 908 |
| btop update, 120x40 | 13 | 51 / 192 | 175 / 1,128 | 3 / 56 | 46 / 151 | 183 / 1,164 | 56 / 186 | 228 / 1,380 |
| btop update, 200x60 | 16 | 43 / 84 | 211 / 470 | 3 / 391 | 35 / 73 | 210 / 792 | 43 / 88 | 253 / 956 |
| 58 rows or more of text, 200x60 | 65 | 137 / 285 | 463 / 1,516 | 291 / 1,564 | 73 / 202 | 611 / 3,075 | 87 / 245 | 845 / 4,032 |
| gradient 200x60, 19 rows of single colours | 125 | 809 / 921 | 9,686 / 11,550 | 11,108 / 12,406 | 780 / 884 | 20,015 / 22,386 | 904 / 1,034 | 25,769 / 28,829 |

The worst typed rows are those that first name a style or follow a large screen that is learnt then.

**When it pays.** Mean extra time of both ends (native encode and learn, WASM decode) against the bytes saved:

| frame | extra time | bytes saved | pays below |
|---|--:|--:|--:|
| a typed row | 32 us | 11 | 2.6 Mbit/s |
| btop update, 120x40 | 0.50 ms | 256 | 4.1 Mbit/s |
| btop update, 200x60 | 0.54 ms | 186 | 2.7 Mbit/s |
| 58 rows or more of text, 200x60 | 1.61 ms | 329 | 1.6 Mbit/s |
| gradient 200x60 | 31.7 ms | 2,439 | 0.6 Mbit/s |

The round trip does not enter: both forms take the same number of them, and a saved datagram saves none. Above those rates what is bought is data, fewer datagrams to lose and less parity, not time. On an animation that changes most cells to new colours the browser's decode, 26 ms, is longer than a 60 Hz frame, so there it lowers the frame rate. A cell of a new colour takes some 50 decisions of 40 ns, and both ends take them again to learn.

## Size and memory

- What training left: 77,219 -> 54,716 bytes of tables.
- The browser's terminal module, from the release build: 686,944 -> 763,086 bytes, gzipped 301,666 -> 338,494. The tables shrank, so the 76 KB more, 37 KB gzipped, is code.
- Memory per session, as the ends count it: the daemon 1.1 to 4.4 MB, the browser 1.1 to 3.7 MB, the most in the gradient. The bound at the browser is 1 MiB of model, 2 MiB of steps to take back and 8 MiB of rows not yet judged.

## What a length tells

These hold, without loss unless said, and compare every datagram's length and instant:

- `a_typed_space_sends_what_a_letter_sends` (one arm at 5% loss) and `a_long_typed_line_sends_what_letters_send`: a line with spaces and one with letters in the same places differ by at most 1 byte, in every rhythm, on both devices, in a shell and an editor. The tests allowed 5 before.
- `a_key_does_not_tell_whether_it_is_the_one_that_was_there`: a key typed over an erased one, or before others after the cursor moved back, is as long to the byte whether or not it is the same key. The old coder differed by 1 to 3 bytes there.
- `a_key_beside_a_drawn_cursor_does_not_tell_itself`: as long to the byte for every printable key, in a program that draws its own cursor, when each key comes after the one before was acknowledged.

- `an_erasure_is_coded_alike_whatever_it_erased`, in the codec: the payload that erases a key is the same bytes for every letter. `an_erasure_does_not_tell_what_it_erased` compares the datagrams of whole lines.

What still shows: in a program that draws its own cursor, a key that comes before the last one was acknowledged, or whose echo goes out with another changed row. Those rows are coded by what the session has shown. For the first, the lengths of the keys fell in 5 to 8 classes, up to 3 bytes apart (5 to 9 classes, up to 4 apart, with the old coder). Two keys that reach the screen as one state, the first moving the cursor back, are not covered either. A frame that is no echo is coded by everything the session has shown, more closely than before, so its length says more about whether its text was seen before.

## What got worse

- Processor time, above, most of all on screens of many colours.
- Short sessions of plain typing send up to 3.3% more in all: password at 74 ms +3.0 and +3.3%, Cyrillic +2.6 and +2.9%, bash at 200x60 +1.7%, the idle prompt +1.3%, at most 391 bytes. The payload grew by 40 to 300 bytes there and the headers by up to 112; how much of it is the flat coding of possible echoes was not taken apart.
- status-clock at 200x60 takes 25 bytes per screen instead of 23.
- Held out, lynx at 200x60 sends 3,678 bytes instead of 3,208, and micro at 120x40 14% more payload but fewer bytes in all.
- The header model was retrained too. It saves 0.7% held out and costs up to 2% on the measured typing recordings. The measuring set was not used to choose.

## Not verified

No live session, real browser or phone has run this. `test:e2e:transport` was not run. The simulator gives codec time no place, so the gradient's lower frame rate is computed from the benchmark, not seen.

## Repeating it

Tables: `mz_train_model` on `training/` and six recordings of btop and htop that are not here, so the exact model cannot be made again from this repository alone. The header's: `small_updates_train_link` on the same. Runs are in `results/codec/`.
