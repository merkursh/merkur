# merkur-image-codec

The codec for terminal image tiles: an encoder the image worker runs, and a decoder the
browser (as WASM) and the terminal client run. It is lossy, keeps transparency, and has no
dependencies and no `unsafe`.

## Objects

An object is one tile, 3 to 258 pixels on each side. Three bytes come first: width less 3,
height less 3, and the form of the body.

| Form | Body |
| --- | --- |
| 0 | Coded, every pixel opaque |
| 1 | Coded, with alpha |
| 2 | RGBA bytes as they are |

The encoder uses form 2 when coding would not make the tile smaller, so an object never
exceeds `MAX_OBJECT_BYTES`. There is one quality, one format and no settings: both ends
come from the same checkout. A decoder accepts an object only if it holds exactly the
symbols that were read, and answers any other bytes with `false`.

## How a tile is coded

A tile is padded to whole 16x16 blocks and coded in 32x32 superblocks. A superblock is one
32x32 transform or four blocks, each coded in one of these ways:

- Flat is the colour beside it.
- Pixels codes each pixel as one of the colours its surroundings suggest, or spelled out.
  Two hash tables remember which colour followed which surroundings, and a list holds the
  last colours used. This carries text, icons, pixel art and plots, and is exact or close to
  it.
- Transform is a prediction from the samples above and to the left (11 modes), plus the
  quantized cosine or sine transform of what is left, at 16x16 or 8x8. This carries photos,
  renders and gradients.
- Copy is an area already coded, plus the transform of the difference.

Colours in transformed blocks are luma and two chroma planes. Chroma is at half resolution,
or at full resolution for a block where that would show, and may be predicted from luma. The
quantizer follows how much error a superblock's detail hides. A superblock of one colour
skips all this: every visible pixel comes back as exactly that colour.

Alpha is coded before colour: per block clear, solid, value by value, or transformed when it
is soft. Clear and solid pixels come back within 1 of 255. The colour of a clear pixel is not
kept: the encoder replaces it with whatever makes the visible pixels cheapest, and the
decoder returns black.

Symbols are entropy coded with 32-bit rANS over 16-symbol tables that adapt after every
symbol. Every tile starts from `src/start.bin`, so tiles are independent of each other.

`examples/train.rs` fits that file to a set of tiles; run it after changing what the encoder
prefers or what a context means.

## Rules

- The decoder and the shared state are integer only: native and WASM builds must agree on
  every sample, because later blocks are predicted from earlier ones. Only encoder choices use
  floating point, and no decoder depends on them.
- The same tile gives the same object in the same build, whatever was encoded before it. A
  resumed transfer encodes its tile again and relies on this.
- `Encoder::new` and `Decoder::new` make every allocation. Neither allocates while working.
- `Encoder::wipe` clears every trace of a tile. The worker calls it before a context goes
  back to the pool.
- Prefer code that SIMD lanes can run without intrinsics: fixed-size rows of 16-bit samples
  and products that fit 32 bits.
