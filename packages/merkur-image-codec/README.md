# merkur-image-codec

The codec for terminal image tiles: an encoder the image worker runs, and a decoder the
browser (as WASM) and the terminal client run. It is lossless, transparency included, and has
no dependencies and no `unsafe`.

Every pixel that shows comes back as it was. A pixel with an alpha of zero shows nothing and
comes back as four zeros.

## Objects

An object is one tile, 3 to 258 pixels on each side. Three bytes come first: width less 3,
height less 3, and the form of the body.

| Form | Body |
| --- | --- |
| 0 | Coded, every pixel opaque |
| 1 | Coded, with alpha |
| 2 | RGBA bytes as they are |

The encoder uses form 2 when coding would not make the tile smaller, so an object never
exceeds `MAX_OBJECT_BYTES`. There is one format and no settings: both ends come from the same
checkout. A decoder accepts an object only if it holds exactly what was read, and answers any
other bytes with `false`.

A coded body is the tile's plan, then its symbols from the front, then its raw bits, which are
read from the end.

## How a tile is coded

Both ends walk the pixels once, in reading order. Each pixel is one of these:

- Part of a run: where the pixels around it are one colour, one symbol says that the row goes
  on in it for as long as the row above does.
- A guess: one symbol names one of 14 colours. Two come from tables that remember which colour
  followed the same surroundings, four are the neighbours, and eight are the last colours
  used. This carries text, icons, pixel art and plots.
- Predicted: a weighted sum of six neighbours for each channel, and what it got wrong. The
  channels are green, red less green, blue less green, and alpha. Four sets of weights take
  turns by how the rows above change. How far off a guess is expected to be selects the
  probabilities, and how many low bits go out raw because they are noise. This carries photos,
  renders and gradients.

The plan holds what the encoder found out about the whole tile:

| Style | When | Effect |
| --- | --- | --- |
| Smooth | Neighbours are hardly ever equal | Every pixel is predicted |
| Mixed | Otherwise | All of the above |
| Few | An opaque tile has at most 768 colours | In place of a prediction: green, and whether the colour that last had it has it again |

It also holds least-squares weights where the tile has enough pixels to earn its own, and how
much of one channel's error to carry over to the next.

Symbols are entropy coded with 32-bit rANS over 16-symbol tables that adapt after every
symbol. Every tile starts from `src/start.bin`, which holds probabilities and weights, so tiles
are independent of each other.

`examples/train.rs` fits that file to a set of tiles; run it after changing what the encoder
prefers or what a context means.

## Rules

- The walk that both ends share is integer only: native and WASM builds must agree on every
  sum, because later pixels are predicted from earlier ones. Only the encoder's plan uses
  floating point, and the object carries the result.
- The same tile gives the same object in the same build, whatever was encoded before it. A
  resumed transfer encodes its tile again and relies on this.
- `Encoder::new` and `Decoder::new` make every allocation. Neither allocates while working.
- `Encoder::wipe` clears every trace of a tile. The worker calls it before a context goes
  back to the pool.
- Prefer code that SIMD lanes can run without intrinsics. What depends only on the rows above
  is worked out a whole row at a time.
- Measure speed with the settings that ship, without link-time optimization. `array::map` is
  then a call, and a loop that updates an array in place may stay scalar.
