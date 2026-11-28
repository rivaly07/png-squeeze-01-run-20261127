// png-squeeze-01 — a lossless PNG squeezer for make.fun.
//
// Reads every `<id>/image.png` under MAKEFUN_INPUT_DIR, screens a set of lossless PNG encodings of the same pixels
// (palette orderings, grey, grey+alpha, RGB, RGBA, a tRNS key colour) against a set of row filters, keeps the
// smallest deflated stream, and writes `<id>/image.png` under MAKEFUN_OUTPUT_DIR.
//
// Node standard library only; deterministic; no network.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- image

type Image = { width: number; height: number; rgba: Uint8Array };

// ---------------------------------------------------------------- CRC-32 and chunks

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

/** A whole PNG file, bit depth 8, not interlaced. */
function pngFile(width: number, height: number, colourType: number, idat: Uint8Array, plte: Uint8Array | null, trns: Uint8Array | null): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- decoder

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Reads the PNGs this contest accepts: bit depth 8, not interlaced, colour type 0, 2, 3, 4 or 6. */
function decodePng(bytes: Uint8Array): Image {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== signature[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colourType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      depth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (depth !== 8) throw new Error('bit depth ' + depth);
  if (interlace !== 0) throw new Error('interlaced');
  if (CHANNELS[colourType] === undefined) throw new Error('colour type ' + colourType);

  const stream = idat.length === 1 ? idat[0] : Buffer.concat(idat.map((part) => Buffer.from(part.buffer, part.byteOffset, part.length)));
  const raw = inflateSync(stream, { maxOutputLength: 1 << 30 });

  const channels = CHANNELS[colourType];
  const stride = width * channels;
  const samples = new Uint8Array(stride * height);
  unfilter(raw, samples, stride, channels, height);

  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 3, o += 4) {
      rgba[o] = samples[i];
      rgba[o + 1] = samples[i + 1];
      rgba[o + 2] = samples[i + 2];
      rgba[o + 3] = 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length >= 2 ? (trns[0] << 8) | trns[1] : -1;
    for (let p = 0, o = 0; p < pixels; p++, o += 4) {
      const grey = samples[p];
      rgba[o] = grey;
      rgba[o + 1] = grey;
      rgba[o + 2] = grey;
      rgba[o + 3] = grey === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 2, o += 4) {
      rgba[o] = samples[i];
      rgba[o + 1] = samples[i];
      rgba[o + 2] = samples[i];
      rgba[o + 3] = samples[i + 1];
    }
  } else {
    const pal = palette ?? new Uint8Array(0);
    for (let p = 0, o = 0; p < pixels; p++, o += 4) {
      const n = samples[p];
      const base = n * 3;
      rgba[o] = pal[base] ?? 0;
      rgba[o + 1] = pal[base + 1] ?? 0;
      rgba[o + 2] = pal[base + 2] ?? 0;
      rgba[o + 3] = trns !== null && n < trns.length ? trns[n] : 255;
    }
  }
  return { width, height, rgba };
}

function unfilter(raw: Uint8Array, samples: Uint8Array, stride: number, bpp: number, height: number): void {
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = dst - stride;
    if (type === 0) {
      samples.set(raw.subarray(src, src + stride), dst);
      continue;
    }
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[dst + i - bpp] : 0;
      const b = y > 0 ? samples[prev + i] : 0;
      let pred = a;
      if (type === 2) pred = b;
      else if (type === 3) pred = (a + b) >> 1;
      else if (type === 4) {
        const c = y > 0 && i >= bpp ? samples[prev + i - bpp] : 0;
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      samples[dst + i] = (raw[src + i] + pred) & 0xff;
    }
  }
}

// ---------------------------------------------------------------- analysis

type Colour = { rgb: number; alpha: number; count: number };

type Analysis = {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when the image has more than 256 distinct RGBA values
  key: number | null; // the rgb of a single fully transparent value, when it makes a tRNS key possible
};

function analyse(image: Image): Analysis {
  const { rgba } = image;
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let p = 0, i = 0; p < pixels; p++, i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const k = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = counts.get(k);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(k, 1);
      } else counts.set(k, seen + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [k, count] of counts) colours.push({ rgb: (k >>> 8) & 0xffffff, alpha: k & 0xff, count });
  }
  let key: number | null = null;
  if (!opaque) {
    let transparentRgb = -1;
    let usable = true;
    for (let p = 0, i = 0; p < pixels && usable; p++, i += 4) {
      const a = rgba[i + 3];
      if (a === 255) continue;
      if (a !== 0) {
        usable = false;
        break;
      }
      const rgb = ((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) >>> 0;
      if (transparentRgb === -1) transparentRgb = rgb;
      else if (transparentRgb !== rgb) usable = false;
    }
    if (usable && transparentRgb !== -1) {
      for (let p = 0, i = 0; p < pixels; p++, i += 4) {
        if (rgba[i + 3] !== 255) continue;
        if ((((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) >>> 0) === transparentRgb) {
          usable = false;
          break;
        }
      }
      if (usable) key = transparentRgb;
    }
  }
  return { opaque, grey, colours, key };
}

// ---------------------------------------------------------------- forms

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  tag: string;
};

function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba.slice();
  const channels = CHANNELS[colourType];
  const out = new Uint8Array(pixels * channels);
  for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 4, o += channels) {
    if (colourType === 0) out[o] = rgba[i];
    else if (colourType === 4) {
      out[o] = rgba[i];
      out[o + 1] = rgba[i + 3];
    } else {
      out[o] = rgba[i];
      out[o + 1] = rgba[i + 1];
      out[o + 2] = rgba[i + 2];
    }
  }
  return out;
}

type PaletteOrder = 'count' | 'luma' | 'transparentCount' | 'transparentLuma';

function paletteForm(rgba: Uint8Array, colours: Colour[], order: PaletteOrder): Form {
  const luma = (c: Colour) => 299 * ((c.rgb >>> 16) & 0xff) + 587 * ((c.rgb >>> 8) & 0xff) + 114 * (c.rgb & 0xff);
  const transparentFirst = order === 'transparentCount' || order === 'transparentLuma';
  const sorted = colours.slice();
  sorted.sort((x, y) => {
    if (transparentFirst) {
      const tx = x.alpha === 255 ? 1 : 0;
      const ty = y.alpha === 255 ? 1 : 0;
      if (tx !== ty) return tx - ty;
      if (tx === 0 && x.alpha !== y.alpha) return x.alpha - y.alpha;
    }
    if (order === 'count' || order === 'transparentCount') return y.count - x.count || x.rgb - y.rgb || x.alpha - y.alpha;
    return luma(x) - luma(y) || x.rgb - y.rgb || x.alpha - y.alpha;
  });
  const index = new Map<number, number>();
  for (let i = 0; i < sorted.length; i++) index.set(((sorted[i].rgb << 8) | sorted[i].alpha) >>> 0, i);
  const pixels = rgba.length >>> 2;
  const samples = new Uint8Array(pixels);
  for (let p = 0, i = 0; p < pixels; p++, i += 4) {
    const k = (((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) * 256 + rgba[i + 3]) >>> 0;
    samples[p] = index.get(k) as number;
  }
  const plte = new Uint8Array(sorted.length * 3);
  let transparentEntries = 0;
  for (let i = 0; i < sorted.length; i++) {
    plte[i * 3] = (sorted[i].rgb >>> 16) & 0xff;
    plte[i * 3 + 1] = (sorted[i].rgb >>> 8) & 0xff;
    plte[i * 3 + 2] = sorted[i].rgb & 0xff;
    if (sorted[i].alpha !== 255) transparentEntries = i + 1;
  }
  const trns = transparentEntries === 0 ? null : Uint8Array.from(sorted.slice(0, transparentEntries), (c) => c.alpha);
  return { colourType: 3, bpp: 1, samples, plte, trns, tag: 'palette/' + order };
}

/** Every lossless form worth trying for this image. */
function formsOf(image: Image, analysis: Analysis): Form[] {
  const forms: Form[] = [];
  if (analysis.colours !== null) {
    forms.push(paletteForm(image.rgba, analysis.colours, 'count'));
    forms.push(paletteForm(image.rgba, analysis.colours, 'luma'));
    if (!analysis.opaque) {
      forms.push(paletteForm(image.rgba, analysis.colours, 'transparentCount'));
      forms.push(paletteForm(image.rgba, analysis.colours, 'transparentLuma'));
    }
  }
  const key = analysis.key;
  const direct = key !== null || analysis.opaque;
  const colourType = analysis.grey ? (direct ? 0 : 4) : direct ? 2 : 6;
  let trns: Uint8Array | null = null;
  if (key !== null) {
    trns = colourType === 0
      ? Uint8Array.of((key >>> 8) & 0xff, key & 0xff)
      : Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({
    colourType,
    bpp: CHANNELS[colourType],
    samples: samplesOf(image.rgba, colourType),
    plte: null,
    trns,
    tag: 'colourType/' + colourType + (key === null ? '' : '/tRNS'),
  });
  return forms;
}

// ---------------------------------------------------------------- filtering

const NONE = 0;
const SUB = 1;
const UP = 2;
const AVG = 3;
const PAETH = 4;
const FILTERS = [NONE, SUB, UP, AVG, PAETH];

type Plan = number | 'minsum' | 'pairs' | 'brute';

const TRIALS = [0, 1, 2, 3, 4].map(() => new Uint8Array(0));
const HEADERS = [0, 1, 2, 3, 4].map(() => new Uint8Array(0));
let ZERO_ROW = new Uint8Array(0);

/** The filter levels `brute` estimates each candidate row with (its own deflate, against the 32 KiB before it). */
const BRUTE_LEVEL = 2;
const BRUTE_WINDOW = 32768;

/** Writes one filtered row into `out` at `off`. `prev` is the unfiltered row above (all zeros for row 0). */
function filterInto(type: number, row: Uint8Array, prev: Uint8Array, bpp: number, out: Uint8Array, off: number): void {
  const n = row.length;
  if (type === NONE) {
    out.set(row, off);
    return;
  }
  if (type === SUB) {
    for (let i = 0; i < n; i++) out[off + i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
    return;
  }
  if (type === UP) {
    for (let i = 0; i < n; i++) out[off + i] = (row[i] - prev[i]) & 0xff;
    return;
  }
  if (type === AVG) {
    for (let i = 0; i < n; i++) out[off + i] = (row[i] - (((i >= bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 0xff;
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    const pa = b > c ? b - c : c - b;
    const pb = a > c ? a - c : c - a;
    const pc = a + b - 2 * c;
    const pcAbs = pc < 0 ? -pc : pc;
    out[off + i] = (row[i] - (pa <= pb && pa <= pcAbs ? a : pb <= pcAbs ? b : c)) & 0xff;
  }
}

function minSumCost(bytes: Uint8Array, off: number, len: number): number {
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const v = bytes[off + i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

const PAIR_SEEN = new Int32Array(65536);
let pairMark = 0;
// (pairCost counts distinct byte pairs in a row, the PNG spec's §12.8 heuristic.)

function pairCost(bytes: Uint8Array, off: number, len: number): number {
  const mark = ++pairMark;
  let distinct = 0;
  let previous = bytes[off];
  for (let i = 1; i < len; i++) {
    const pair = (previous << 8) | bytes[off + i];
    previous = bytes[off + i];
    if (PAIR_SEEN[pair] !== mark) {
      PAIR_SEEN[pair] = mark;
      distinct++;
    }
  }
  return distinct;
}

/** The filtered stream: a filter byte and a filtered row per row of `samples`. */
function filterStream(samples: Uint8Array, width: number, height: number, bpp: number, plan: Plan): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  if (TRIALS[0].length !== stride) {
    for (let t = 0; t < 5; t++) {
      TRIALS[t] = new Uint8Array(stride);
      HEADERS[t] = new Uint8Array(stride + 1);
    }
    ZERO_ROW = new Uint8Array(stride);
  }
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? ZERO_ROW : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof plan === 'number') {
      out[at] = plan;
      filterInto(plan, row, prev, bpp, out, at + 1);
      continue;
    }
    for (let t = 0; t < 5; t++) filterInto(t, row, prev, bpp, TRIALS[t], 0);
    let bestType = 0;
    if (plan === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = minSumCost(TRIALS[t], 0, stride);
        if (cost < best) {
          best = cost;
          bestType = t;
        }
      }
    } else if (plan === 'pairs') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = pairCost(TRIALS[t], 0, stride);
        if (cost < best) {
          best = cost;
          bestType = t;
        }
      }
    } else {
      // Each candidate row and its filter byte, deflated after the 32 KiB of stream written before it.
      const dict = at === 0 ? undefined : out.subarray(Math.max(0, at - BRUTE_WINDOW), at);
      const options = dict === undefined
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: dict };
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        HEADERS[t][0] = t;
        HEADERS[t].set(TRIALS[t], 1);
        const cost = (deflateSync(HEADERS[t], options) as Buffer).length;
        if (cost < best) {
          best = cost;
          bestType = t;
        }
      }
    }
    out[at] = bestType;
    out.set(TRIALS[bestType], at + 1);
  }
  return out;
}

// ---------------------------------------------------------------- deflate

type DeflateOptions = { level: number; memLevel: number; strategy: number; windowBits?: number };

function deflate(bytes: Uint8Array, options: DeflateOptions): Buffer {
  return deflateSync(bytes, options as never) as Buffer;
}

type Candidate = { bytes: Buffer; tag: string };

function smaller(a: Candidate, b: Candidate): Candidate {
  if (a.bytes.length !== b.bytes.length) return a.bytes.length < b.bytes.length ? a : b;
  return a.tag <= b.tag ? a : b;
}

const SCREEN_PLANS: Plan[] = [NONE, SUB, PAETH, 'pairs', 'minsum'];

type Screened = {
  form: Form;
  plan: Plan;
  stream: Uint8Array;
  size: number; // deflate level 6 estimate, used only to rank
};

type Trial = { candidate: Candidate; stream: Uint8Array };

/** The best PNG this program can write for `image`: forms x filters x deflate settings, smallest kept. */
function squeeze(image: Image, verbose: boolean): Candidate {
  const analysis = analyse(image);
  const forms = formsOf(image, analysis);
  const width = image.width;
  const height = image.height;

  // Stage 1: rank every (form, plan) pair with a cheap deflate pass.
  const screened: Screened[] = [];
  for (const form of forms) {
    for (const plan of SCREEN_PLANS) {
      const stream = filterStream(form.samples, width, height, form.bpp, plan);
      const size = deflate(stream, { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }).length;
      screened.push({ form, plan, stream, size });
    }
  }
  screened.sort((a, b) => a.size - b.size);

  // Stage 2: `brute` (each row priced against the real stream before it) for the two most promising forms.
  const bruteForms: Form[] = [];
  for (const entry of screened) {
    if (bruteForms.length === 2) break;
    if (!bruteForms.includes(entry.form)) bruteForms.push(entry.form);
  }
  const trials: Screened[] = screened.slice(0, 3);
  for (const form of bruteForms) {
    const stream = filterStream(form.samples, width, height, form.bpp, 'brute');
    const size = deflate(stream, { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }).length;
    trials.push({ form, plan: 'brute', stream, size });
  }
  trials.sort((a, b) => a.size - b.size);

  // Stage 3: full-strength deflate on the leaders.
  let best: Candidate | null = null;
  for (const trial of trials.slice(0, 3)) {
    const strategies = trial.form.colourType === 3
      ? [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE]
      : [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED];
    for (let s = 0; s < strategies.length; s++) {
      const idat = deflate(trial.stream, { level: 9, memLevel: 9, strategy: strategies[s] });
      const candidate: Candidate = {
        bytes: pngFile(width, height, trial.form.colourType, idat, trial.form.plte, trial.form.trns),
        tag: `${trial.form.tag}/${trial.plan}/s${strategies[s]}`,
      };
      best = best === null ? candidate : smaller(best, candidate);
      if (verbose) console.log(`   trial ${candidate.tag} ${candidate.bytes.length}`);
    }
  }
  return best as Candidate;
}

/** Re-reads our own output; falls back to a plain RGBA encode if the pixels are not identical. */
function verified(image: Image, candidate: Candidate): Candidate {
  const back = decodePng(new Uint8Array(candidate.bytes));
  const samePixels = back.width === image.width && back.height === image.height && back.rgba.length === image.rgba.length;
  if (samePixels) {
    for (let i = 0; i < image.rgba.length; i++) {
      if (back.rgba[i] !== image.rgba[i]) return plainForm(image);
    }
    return candidate;
  }
  return plainForm(image);
}

function plainForm(image: Image): Candidate {
  const stream = filterStream(image.rgba, image.width, image.height, 4, NONE);
  const idat = deflate(stream, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return { bytes: pngFile(image.width, image.height, 6, idat, null, null), tag: 'colourType/6/0/fallback' };
}

// ---------------------------------------------------------------- run

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).filter((name) => !name.startsWith('.')).sort();
  for (const id of ids) {
    const image = decodePng(new Uint8Array(readFileSync(join(inputDir, id, 'image.png'))));
    const candidate = verified(image, squeeze(image, true));
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'image.png'), candidate.bytes);
    console.log(`${id} ${image.width}x${image.height} ${candidate.bytes.length} bytes ${candidate.tag}`);
  }
}

main();