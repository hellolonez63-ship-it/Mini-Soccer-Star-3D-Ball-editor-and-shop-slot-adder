/**
 * DLS 19 OBB / asset helpers.
 *
 * Reality check, documented here because it drives every design choice below:
 *
 *  - The DLS 19 expansion file is `main.<ver>.com.firsttouchgames.dls3.obb`
 *    and is NOT a zip. It starts with the magic `\x00 K P X` ("KPX"). DLS 20 uses
 *    `\x01KPX`. It is a custom First Touch Games container.
 *  - No public, reliable index spec exists for KPX, so this module never rewrites
 *    the container's tables. It only:
 *      1. detects the container,
 *      2. carves assets out by their own signatures (PNG/JPEG/DDS/KTX),
 *      3. replaces an asset *in place* when the replacement is byte-for-byte the
 *         same length, which keeps every offset in the (unknown) index valid.
 *
 * That last property is what makes same-size patching safe without a format spec.
 */

import { crc32 } from './png.js';

const MAGIC = {
  kpx19: [0x00, 0x4b, 0x50, 0x58], // "\0KPX" — Dream League Soccer 2019
  kpx20: [0x01, 0x4b, 0x50, 0x58], // "\x01KPX" — Dream League Soccer 2020+
};

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DDS_SIG = [0x44, 0x44, 0x53, 0x20];                          // "DDS "
const KTX_SIG = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

const startsWith = (bytes, off, sig) => {
  for (let i = 0; i < sig.length; i++) if (bytes[off + i] !== sig[i]) return false;
  return true;
};

/** Identify what we were handed. */
export function detectContainer(bytes) {
  if (startsWith(bytes, 0, MAGIC.kpx19)) {
    return {
      format: 'kpx',
      game: 'Dream League Soccer 2019',
      versionByte: 0x00,
      note: 'KPX container (\u0000KPX). Offset-safe in-place patching only.',
    };
  }
  if (startsWith(bytes, 0, MAGIC.kpx20)) {
    return {
      format: 'kpx',
      game: 'Dream League Soccer 2020+',
      versionByte: 0x01,
      note: 'KPX container (\u0001KPX). Layout may differ from DLS 19 — verify before patching.',
    };
  }
  if (startsWith(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) {
    return { format: 'zip', game: null, note: 'Plain ZIP — not a DLS 19 OBB (it is probably the download wrapper).' };
  }
  return { format: 'unknown', game: null, note: 'No KPX magic — this does not look like a DLS 19 OBB.' };
}

/* --------------------------------------------------------------- carving */
function pngInfo(bytes, off) {
  // IHDR must be the first chunk: length (4) + "IHDR" (4) + width + height
  if (bytes.length < off + 24) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + off);
  const isIHDR = bytes[off + 12] === 0x49 && bytes[off + 13] === 0x48
    && bytes[off + 14] === 0x44 && bytes[off + 15] === 0x52;
  if (dv.getUint32(8) !== 13 || !isIHDR) return null;
  const width = dv.getUint32(16);
  const height = dv.getUint32(20);
  if (!width || !height || width > 16384 || height > 16384) return null;
  return { width, height };
}

function ddsInfo(bytes, off) {
  if (bytes.length < off + 20) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + off);
  return { width: dv.getUint32(off + 16), height: dv.getUint32(off + 12) };
}

/**
 * Carve texture candidates out of a container by scanning for signatures.
 * Works on any container because files are copied into these archives verbatim.
 *
 * @param {Uint8Array} bytes
 * @param {{minSize?:number, maxAssets?:number}} opts
 */
export function scanAssets(bytes, opts = {}) {
  const { minSize = 256, maxAssets = 20000 } = opts;
  const found = [];

  // Build a byte histogram-free fast scan using indexOf on the first signature byte.
  const push = (type, offset, size, extra) => {
    found.push({ type, offset, size, ...extra });
  };

  // Native indexOf finds the first byte fast; the inner loop then confirms the
  // rest of the signature. Matters on 300 MB OBB files.
  const findFrom = (sig, start) => {
    const first = sig[0];
    const limit = bytes.length - sig.length;
    let i = start;
    while (i <= limit) {
      const hit = bytes.indexOf(first, i);
      if (hit === -1 || hit > limit) return -1;
      let k = 1;
      while (k < sig.length && bytes[hit + k] === sig[k]) k++;
      if (k === sig.length) return hit;
      i = hit + 1;
    }
    return -1;
  };

  // PNG
  let off = findFrom(PNG_SIG, 0);
  while (off !== -1 && found.length < maxAssets) {
    const info = pngInfo(bytes, off);
    // Walk chunks to find the real end (IEND).
    let p = off + 8;
    let end = -1;
    let guard = 0;
    while (p + 8 <= bytes.length && guard++ < 100000) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + p, 8);
      const len = dv.getUint32(0);
      const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
      p += 12 + len;
      if (type === 'IEND') { end = p; break; }
      if (len > bytes.length) break;
    }
    if (end === -1) end = off + 1; // truncated/corrupt; skip forward
    const size = end - off;
    if (size >= minSize && info) {
      push('png', off, size, { width: info.width, height: info.height });
    }
    off = findFrom(PNG_SIG, Math.max(off + 1, end));
  }

  // JPEG
  off = findFrom([0xff, 0xd8, 0xff], 0);
  while (off !== -1 && found.length < maxAssets) {
    let p = off + 2;
    let end = -1;
    while (p + 4 <= bytes.length) {
      if (bytes[p] !== 0xff) { p++; continue; }
      const marker = bytes[p + 1];
      const dv = new DataView(bytes.buffer, bytes.byteOffset + p + 2, 2);
      const len = dv.getUint16(0);
      p += 2 + len;
      if (marker === 0xd9) { end = p; break; }
      if (marker === 0xda) { // scan data: find EOI
        let q = p;
        while (q + 1 < bytes.length) {
          if (bytes[q] === 0xff && bytes[q + 1] === 0xd9) { end = q + 2; break; }
          q++;
        }
        break;
      }
    }
    if (end === -1) end = off + 1;
    const size = end - off;
    if (size >= minSize) push('jpeg', off, size, {});
    off = findFrom([0xff, 0xd8, 0xff], Math.max(off + 1, end));
  }

  // DDS (very common for mobile ball textures)
  off = findFrom(DDS_SIG, 0);
  while (off !== -1 && found.length < maxAssets) {
    const info = ddsInfo(bytes, off);
    if (info && info.width > 0 && info.height > 0) {
      // Compute size for uncompressed RGBA-ish DDS; compressed layouts vary, so
      // report what we can and let the caller decide.
      push('dds', off, 0, { width: info.width, height: info.height });
    }
    off = findFrom(DDS_SIG, off + 4);
  }

  // KTX
  off = findFrom(KTX_SIG, 0);
  while (off !== -1 && found.length < maxAssets) {
    push('ktx', off, 0, {});
    off = findFrom(KTX_SIG, off + 4);
  }

  found.sort((a, b) => a.offset - b.offset);
  return found;
}

/** Filter carved assets down to plausible square ball textures. */
export function guessBallTextures(assets) {
  return assets
    .filter((a) => (a.type === 'png' || a.type === 'dds') && a.width && a.height)
    .filter((a) => a.width === a.height || Math.abs(a.width / a.height - 2) < 0.02)
    .filter((a) => a.width >= 128)
    .sort((a, b) => b.width - a.width);
}

/* --------------------------------------------------------------- patching */
/**
 * Replace `newBytes` at `offset`, requiring identical length.
 * Returns a new Uint8Array (the input is not mutated) plus a diff summary.
 */
export function patchInPlace(bytes, offset, originalSize, newBytes, { mutate = false } = {}) {
  if (newBytes.length !== originalSize) {
    throw new Error(
      `Size mismatch: the slot holds ${originalSize} bytes but the replacement is ${newBytes.length}. `
      + 'Rewriting a slot at a different size would shift every later offset in the KPX index and '
      + 'corrupt the OBB. Use padPNGToLength() to reach the slot size, or re-encode smaller.',
    );
  }
  if (offset < 0 || offset + originalSize > bytes.length) {
    throw new Error('Patch range is outside the file.');
  }
  // mutate avoids duplicating a 300 MB OBB in memory on phones/tablets.
  const out = mutate ? bytes : new Uint8Array(bytes);
  out.set(newBytes, offset);
  return { bytes: out, offset, size: originalSize };
}

function pngChunk(type, payload) {
  const out = new Uint8Array(12 + payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, payload.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  v.setUint32(8 + payload.length, crc32(out.subarray(4, 8 + payload.length)));
  return out;
}

/**
 * Insert an ancillary chunk before IEND so the PNG is exactly `targetLength` bytes.
 *
 * Decoders ignore unknown ancillary chunks, so this lets a freshly baked texture
 * be dropped into a fixed-size OBB slot without moving a single offset. Only
 * works when the source PNG is smaller than the slot.
 */
export function padPNGToLength(png, targetLength) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (png[i] !== sig[i]) throw new Error('Not a PNG');

  if (png.length === targetLength) return { png: new Uint8Array(png), padded: 0 };
  if (png.length > targetLength) {
    throw new Error(
      `Texture is ${png.length} bytes but the slot is only ${targetLength}. `
      + 'Lower the output size or supersampling and try again.',
    );
  }

  // Locate IEND (last 12 bytes of a well-formed PNG).
  let iend = -1;
  let p = 8;
  while (p + 8 <= png.length) {
    const dv = new DataView(png.buffer, png.byteOffset + p, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(png[p + 4], png[p + 5], png[p + 6], png[p + 7]);
    if (type === 'IEND') { iend = p; break; }
    p += 12 + len;
  }
  if (iend === -1) throw new Error('PNG has no IEND chunk.');

  const overhead = 12; // chunk: length + type + crc
  const fillerLength = targetLength - png.length - overhead;
  if (fillerLength < 0) throw new Error('Slot too small for a padding chunk.');

  // tEXt payload is keyword \0 text; keep it printable so the file stays inspectable.
  const keyword = 'kjsma';
  const payload = new Uint8Array(fillerLength);
  const remark = new TextEncoder().encode(`${keyword}\0padded`);
  payload.set(remark.subarray(0, Math.min(remark.length, fillerLength)));
  const filler = pngChunk('tEXt', payload);

  const out = new Uint8Array(targetLength);
  out.set(png.subarray(0, iend), 0);
  out.set(filler, iend);
  out.set(png.subarray(iend), iend + filler.length);
  return { png: out, padded: filler.length };
}

/** Cheap integrity diff so the UI can prove only the intended range changed. */
export function diffRanges(a, b) {
  if (a.length !== b.length) return [{ start: 0, length: Math.max(a.length, b.length) }];
  const ranges = [];
  let start = -1;
  for (let i = 0; i < a.length; i++) {
    const same = a[i] === b[i];
    if (!same && start === -1) start = i;
    if (same && start !== -1) {
      ranges.push({ start, length: i - start });
      start = -1;
    }
  }
  if (start !== -1) ranges.push({ start, length: a.length - start });
  return ranges;
}

/* ------------------------------------------------------------------- zip */
function zipHeader(sig, extra = []) {
  return Uint8Array.from([...sig, ...extra]);
}

/**
 * Build a small "ball pack" zip (stored, no compression) containing the texture
 * plus a manifest and install notes. Kept dependency-free on purpose.
 */
export function buildBallPack(entries) {
  const enc = new TextEncoder();
  const local = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);

    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);          // version needed
    lv.setUint16(6, 0x0800, true);      // UTF-8 names
    lv.setUint16(8, 0, true);           // stored
    lv.setUint16(10, 0, true);          // time
    lv.setUint16(12, 0, true);          // date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    lh.set(name, 30);
    local.push(lh, data);

    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    central.push(ch);

    offset += lh.length + data.length;
  }

  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const chunk of local) { out.set(chunk, p); p += chunk.length; }
  for (const chunk of central) { out.set(chunk, p); p += chunk.length; }
  out.set(eocd, p);
  return out;
}

export { zipHeader };
