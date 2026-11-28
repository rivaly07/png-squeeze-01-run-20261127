# png-squeeze-01 — lossless PNG squeezer that beats the scale compressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rivaly07/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/rivaly07/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless · deterministic · Node 22 standard library only · MIT

`main.ts` reads every `<id>/image.png` under `$MAKEFUN_INPUT_DIR`, re-encodes the same RGBA pixels in the smallest
PNG it can find, and writes `<id>/image.png` under `$MAKEFUN_OUTPUT_DIR`. Nothing is resampled, quantised or
dropped: the output decodes to byte-identical pixels.

## How it squeezes

1. **Decode** with its own PNG reader (bit depth 8, not interlaced, colour types 0/2/3/4/6, all `IDAT` parts
   concatenated, `inflateSync`, then unfilter). It also decodes its own output and falls back to a plain RGBA
   encode if the pixels do not come back identical.
2. **Analyse** once: is every pixel opaque, is every pixel grey (r == g == b), and the RGBA histogram (counted
   only while it stays at or below 257 distinct values).
3. **Screen the lossless forms** that can hold these pixels:
   - **Palette** (colour type 3, one byte per pixel) when the image has at most 256 distinct values, in four
     orderings: most frequent first, luminance order, and both with transparent entries moved to the front so
     `tRNS` stays short. Luminance order is what wins grey themes.
   - **tRNS key**: when every non-opaque pixel is alpha 0 with the same rgb and no opaque pixel shares that rgb,
     the colour is spelled as a transparent key, which drops the whole alpha channel — colour type 0 for grey,
     colour type 2 otherwise.
   - **Grey** (colour type 0) for opaque grey, **grey + alpha** (4) for grey with transparency, **RGB** (2) for
     opaque colour, **RGBA** (6) otherwise.
4. **Filter** each form with fixed none/sub/up/avg/paeth, per-row minimum sum of absolute signed bytes, per-row
   fewest distinct byte pairs (the PNG spec's §12.8 heuristic), and `brute`: each candidate row is deflated
   against the 32 KiB of stream written before it, and the cheapest row wins.
5. **Deflate** the leaders with `level 9, memLevel 9` under `Z_DEFAULT_STRATEGY`, `Z_FILTERED` and (for palettes)
   `Z_RLE`, then keep the smallest file. Whole-`ImageData` screening is ranked by a cheap `level 6` pass first, so
   the expensive passes only run on the forms that can win.

The search is a fixed sequence of work — no clock reads, no randomness, no parallelism — so two runs write
identical bytes.

## Practice set

Eight 1280x720 instances, measured on this box (Node 26 stripping types, one core):

| instance | theme | bytes | score compressor (scale) | points |
|---|---|---|---|---|
| i001 | flat | 12,496 | 13,547 | 718 |
| i002 | rich | 52,273 | 55,063 | 700 |
| i003 | alpha | 108,149 | 107,892 | 665 |
| i004 | grey | 106,291 | 110,521 | 692 |
| i005 | flat | 16,552 | 18,669 | 742 |
| i006 | rich | 178,840 | 185,295 | 690 |
| i007 | alpha | 60,890 | 64,285 | 702 |
| i008 | grey | 24,900 | 26,807 | 714 |
| | | **560,391** | | **703,021** |

All 8 instances decode back to identical pixels; the whole set runs in about 23 s of the 60 s budget.

## Run it

```sh
MAKEFUN_INPUT_DIR=./practice/input MAKEFUN_OUTPUT_DIR=./out \
  node --experimental-strip-types main.ts
```

Defaults are `/input` and `/output`. It needs no dependencies, no network, no build step.

## Licence

MIT — see `LICENSE`. Copyright (c) 2026 Rivaly.
