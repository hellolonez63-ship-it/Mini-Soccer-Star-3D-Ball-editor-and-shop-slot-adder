/**
 * Tiny inflate (RFC 1950/1951) + PNG decoder.
 *
 * The bake pipeline only writes PNGs, but tests need to read them back to verify
 * pixels survived the round trip, and a reference-texture preview needs to read
 * user-supplied PNGs. Keeping this dependency-free keeps the tool a single
 * drop-in folder with no npm install.
 */

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

class BitReader {
  constructor(bytes, pos = 0) {
    this.bytes = bytes;
    this.pos = pos * 8;
  }
  bits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.bytes[this.pos >> 3];
      if (byte === undefined) throw new Error('Unexpected end of compressed data');
      v |= ((byte >> (this.pos & 7)) & 1) << i;
      this.pos++;
    }
    return v;
  }
  align() { this.pos = (this.pos + 7) & ~7; }
}

function buildHuffman(lengths) {
  const maxBits = Math.max(...lengths, 0);
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const map = new Map();
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (!len) continue;
    map.set(`${len}:${nextCode[len]++}`, i);
  }
  return { map, maxBits };
}

function decodeSymbol(br, huff) {
  let code = 0;
  for (let len = 1; len <= huff.maxBits; len++) {
    code = (code << 1) | br.bits(1);
    const found = huff.map.get(`${len}:${code}`);
    if (found !== undefined) return found;
  }
  throw new Error('Invalid Huffman code');
}

let FIXED_LIT = null;
let FIXED_DIST = null;
function fixedTables() {
  if (!FIXED_LIT) {
    const lit = new Array(288);
    for (let i = 0; i < 144; i++) lit[i] = 8;
    for (let i = 144; i < 256; i++) lit[i] = 9;
    for (let i = 256; i < 280; i++) lit[i] = 7;
    for (let i = 280; i < 288; i++) lit[i] = 8;
    FIXED_LIT = buildHuffman(lit);
    FIXED_DIST = buildHuffman(new Array(30).fill(5));
  }
  return { FIXED_LIT, FIXED_DIST };
}

const CODES_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

export function inflate(bytes, expectedSize = 0) {
  let out = new Uint8Array(expectedSize || Math.max(1024, bytes.length * 4));
  let outLen = 0;
  let zlib = true;

  // zlib header
  if ((bytes[0] & 0x0f) === 8 && ((bytes[0] << 8) | bytes[1]) % 31 === 0) {
    zlib = true;
  }

  const br = new BitReader(bytes, zlib ? 2 : 0);

  const ensure = (need) => {
    if (outLen + need <= out.length) return;
    let size = out.length;
    while (size < outLen + need) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  const inflateBlock = (litHuff, distHuff) => {
    for (;;) {
      const sym = decodeSymbol(br, litHuff);
      if (sym === 256) return;
      if (sym < 256) {
        ensure(1);
        out[outLen++] = sym;
        continue;
      }
      const li = sym - 257;
      if (li >= LEN_BASE.length) throw new Error('Bad length symbol');
      const len = LEN_BASE[li] + br.bits(LEN_EXTRA[li]);
      const di = decodeSymbol(br, distHuff);
      const dist = DIST_BASE[di] + br.bits(DIST_EXTRA[di]);
      ensure(len);
      for (let i = 0; i < len; i++) {
        out[outLen] = out[outLen - dist];
        outLen++;
      }
    }
  };

  for (;;) {
    const last = br.bits(1);
    const type = br.bits(2);
    if (type === 0) {
      br.align();
      const start = br.pos >> 3;
      const len = bytes[start] | (bytes[start + 1] << 8);
      ensure(len);
      out.set(bytes.subarray(start + 4, start + 4 + len), outLen);
      outLen += len;
      br.pos = (start + 4 + len) * 8;
    } else if (type === 1) {
      const { FIXED_LIT: lit, FIXED_DIST: dist } = fixedTables();
      inflateBlock(lit, dist);
    } else if (type === 2) {
      const hlit = br.bits(5) + 257;
      const hdist = br.bits(5) + 1;
      const hclen = br.bits(4) + 4;
      const codeLens = new Array(19).fill(0);
      for (let i = 0; i < hclen; i++) codeLens[CODES_ORDER[i]] = br.bits(3);
      const codeHuff = buildHuffman(codeLens);
      const lengths = [];
      while (lengths.length < hlit + hdist) {
        const sym = decodeSymbol(br, codeHuff);
        if (sym < 16) lengths.push(sym);
        else if (sym === 16) {
          const prev = lengths[lengths.length - 1];
          const rep = 3 + br.bits(2);
          for (let i = 0; i < rep; i++) lengths.push(prev);
        } else if (sym === 17) {
          const rep = 3 + br.bits(3);
          for (let i = 0; i < rep; i++) lengths.push(0);
        } else {
          const rep = 11 + br.bits(7);
          for (let i = 0; i < rep; i++) lengths.push(0);
        }
      }
      const litHuff = buildHuffman(lengths.slice(0, hlit));
      const distHuff = buildHuffman(lengths.slice(hlit));
      inflateBlock(litHuff, distHuff);
    } else {
      throw new Error('Invalid deflate block type');
    }
    if (last) break;
  }
  return out.subarray(0, outLen);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Decode an 8-bit PNG (grey/RGB/RGBA/palette) to RGBA. */
export function decodePNG(bytes) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('Not a PNG file');

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  let palette = null;
  let idat = [];

  while (off < bytes.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(off + 8);
      height = dv.getUint32(off + 12);
      bitDepth = bytes[off + 16];
      colourType = bytes[off + 17];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }

  if (bitDepth !== 8) throw new Error(`Only 8-bit PNGs are supported (got ${bitDepth}-bit)`);

  const joined = new Uint8Array(idat.reduce((s, c) => s + c.length, 0));
  let p = 0;
  for (const c of idat) { joined.set(c, p); p += c.length; }

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error(`Unsupported PNG colour type ${colourType}`);

  const raw = inflate(joined, height * (width * channels + 1));
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);

  // Unfilter
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      switch (filter) {
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: break;
      }
      out[x] = v & 0xff;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    if (colourType === 6) {
      rgba[i * 4] = pixels[s]; rgba[i * 4 + 1] = pixels[s + 1];
      rgba[i * 4 + 2] = pixels[s + 2]; rgba[i * 4 + 3] = pixels[s + 3];
    } else if (colourType === 2) {
      rgba[i * 4] = pixels[s]; rgba[i * 4 + 1] = pixels[s + 1];
      rgba[i * 4 + 2] = pixels[s + 2]; rgba[i * 4 + 3] = 255;
    } else if (colourType === 0) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = pixels[s]; rgba[i * 4 + 3] = 255;
    } else if (colourType === 4) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = pixels[s]; rgba[i * 4 + 3] = pixels[s + 1];
    } else if (colourType === 3) {
      const pi = pixels[s] * 3;
      rgba[i * 4] = palette[pi]; rgba[i * 4 + 1] = palette[pi + 1];
      rgba[i * 4 + 2] = palette[pi + 2]; rgba[i * 4 + 3] = 255;
    }
  }
  return { width, height, data: rgba };
}

export { crc32 };
