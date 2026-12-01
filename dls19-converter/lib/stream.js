/**
 * Streaming OBB access, for phones.
 *
 * A DLS 19 OBB is ~250-300 MB. On desktop, `file.arrayBuffer()` is fine. On Android
 * Chrome that same call routinely kills the tab: a Uint8Array of that size plus the
 * copy the browser makes while reading it can exceed the renderer's budget.
 *
 * So anything that touches a whole OBB goes through here instead:
 *   - scanning reads fixed-size chunks and never materialises the file
 *   - writing returns a Blob assembled from slices of the original file, so peak
 *     memory is the replacement bytes rather than the whole archive
 *
 * Both paths only ever touch a bounded window at a time.
 */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DDS_SIG = [0x44, 0x44, 0x53, 0x20];
const JPEG_SIG = [0xff, 0xd8, 0xff];

export const DEFAULT_CHUNK = 4 * 1024 * 1024;

/** Big-endian PNG signature, re-exported so callers don't redeclare it. */
export const PNG_SIGNATURE = Uint8Array.from(PNG_SIG);

/** Read `length` bytes at `offset` from a File/Blob as a Uint8Array. */
export async function readAt(blob, offset, length) {
  const end = Math.min(blob.size, offset + length);
  if (end <= offset) return new Uint8Array(0);
  const slice = blob.slice(offset, end);
  // Prefer the streaming API when the environment has it (keeps peak memory low).
  if (typeof slice.stream === 'function' && typeof Response === 'function') {
    const res = new Response(slice.stream());
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }
  return new Uint8Array(await slice.arrayBuffer());
}

/** Find every offset of `sig` in the file, reading it in chunks. */
export async function findSignature(blob, sig, { chunkSize = DEFAULT_CHUNK, limit = 100000 } = {}) {
  const hits = [];
  const overlap = sig.length - 1;
  let pos = 0;

  while (pos < blob.size && hits.length < limit) {
    const chunk = await readAt(blob, pos, chunkSize + overlap);
    if (!chunk.length) break;

    const stop = Math.min(chunk.length, chunkSize + overlap);
    let i = 0;
    while (i <= stop - sig.length) {
      const hit = chunk.indexOf(sig[0], i);
      if (hit === -1 || hit > stop - sig.length) break;
      let k = 1;
      while (k < sig.length && chunk[hit + k] === sig[k]) k++;
      if (k === sig.length) {
        // Only report hits that start inside this chunk, so overlap is not counted twice.
        if (hit < chunkSize) {
          hits.push(pos + hit);
          if (hits.length >= limit) break;
        }
        i = hit + 1;
      } else {
        i = hit + 1;
      }
    }
    pos += chunkSize;
  }
  return hits;
}

/** Walk PNG chunks from a start offset to find the true end (IEND). */
async function pngExtent(blob, offset, { window = 32 * 1024 * 1024 } = {}) {
  const head = await readAt(blob, offset + 8, 26);
  if (head.length < 26) return null;
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const ihdrLen = dv.getUint32(0);
  const isIHDR = head[4] === 0x49 && head[5] === 0x48 && head[6] === 0x44 && head[7] === 0x52;
  if (ihdrLen !== 13 || !isIHDR) return null;
  const width = dv.getUint32(8);
  const height = dv.getUint32(12);
  if (!width || !height || width > 16384 || height > 16384) return null;

  // Walk chunks inside a bounded window.
  let p = offset + 8;
  const end = Math.min(blob.size, offset + window);
  while (p + 8 <= end) {
    const buf = await readAt(blob, p, 8);
    if (buf.length < 8) break;
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const len = v.getUint32(0);
    const type = String.fromCharCode(buf[4], buf[5], buf[6], buf[7]);
    p += 12 + len;
    if (type === 'IEND') return { size: p - offset, width, height };
    if (len > blob.size) break;
  }
  return null;
}

/**
 * Locate textures in a file without loading it.
 * Same signature-first strategy as the in-memory scan, but windowed.
 */
export async function scanTexturesInFile(blob, { chunkSize = DEFAULT_CHUNK, onProgress } = {}) {
  const assets = [];
  const seen = new Set();

  const pngHits = await findSignature(blob, PNG_SIG, { chunkSize });
  onProgress?.({ phase: 'png', found: pngHits.length, total: pngHits.length });
  for (const off of pngHits) {
    if (seen.has(off)) continue;
    seen.add(off);
    const info = await pngExtent(blob, off);
    // 64, not 256: smooth art compresses well and a legit small PNG must not be dropped.
    if (info && info.size > 64) assets.push({ type: 'png', offset: off, ...info });
  }

  const ddsHits = await findSignature(blob, DDS_SIG, { chunkSize });
  for (const off of ddsHits) {
    const head = await readAt(blob, off, 20);
    if (head.length < 20) continue;
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const height = dv.getUint32(12);
    const width = dv.getUint32(16);
    if (width > 0 && height > 0 && width <= 16384 && height <= 16384) {
      assets.push({ type: 'dds', offset: off, width, height, size: 0 });
    }
  }

  assets.sort((a, b) => a.offset - b.offset);
  return assets;
}

/** Square or 2:1 ball-texture candidates, largest first. */
export function guessBallTextures(assets) {
  return assets
    .filter((a) => (a.type === 'png' || a.type === 'dds') && a.width && a.height)
    .filter((a) => a.width === a.height || Math.abs(a.width / a.height - 2) < 0.02)
    .filter((a) => a.width >= 128)
    .sort((a, b) => b.width - a.width);
}

/**
 * Build the patched file as a Blob from slices.
 *
 * Peak memory is `replacement.length`, not `blob.size`, which is the whole point on a
 * phone. The returned Blob can be handed straight to a download link.
 */
export function patchToBlob(blob, offset, slotSize, replacement) {
  if (replacement.length !== slotSize) {
    throw new Error(
      `Size mismatch: slot is ${slotSize} bytes but the replacement is ${replacement.length}.`,
    );
  }
  if (offset < 0 || offset + slotSize > blob.size) {
    throw new Error('Patch range is outside the file.');
  }
  return new Blob([
    blob.slice(0, offset),
    replacement,
    blob.slice(offset + slotSize),
  ], { type: 'application/octet-stream' });
}

/** Verify a patch landed only inside its slot, without re-reading the whole file. */
export async function verifyPatch(original, patched, offset, slotSize) {
  const before = await readAt(original, offset, slotSize);
  const buf = await readAt(patched, offset, slotSize);
  let changed = 0;
  for (let i = 0; i < Math.min(before.length, buf.length); i++) {
    if (before[i] !== buf[i]) changed++;
  }
  return { changed, slotSize, sameTotalSize: original.size === patched.size };
}

/* -------------------------------------------------------------- mesh probe */

const TWO_BYTE_RUN_MIN = 384;
const INDEX_LIMIT = 4096;
// A ball index buffer is a few tens of KB. Anything past this is padding merged with
// a real buffer, or not geometry at all, so the streaming scan rejects it rather than
// holding a runaway candidate in memory.
const MAX_RUN_PAIRS = 512 * 1024;

/**
 * Streaming version of findIndexBuffers: tracks runs across chunk boundaries.
 * Chunks are read at even offsets so 16-bit parity stays consistent.
 */
export async function findIndexRunsInFile(blob, { chunkSize = DEFAULT_CHUNK, maxCandidates = 200 } = {}) {
  const size = chunkSize - (chunkSize % 2);
  const results = [];

  for (const parity of [0, 1]) {
    let runStart = -1;
    let runMax = 0;
    let runPairs = 0;
    let pos = 0;

    const flush = () => {
      if (runPairs >= TWO_BYTE_RUN_MIN && runPairs <= MAX_RUN_PAIRS && runMax > 15) {
        results.push({
          offset: runStart,
          // `indices` is a count of u16 values (matching lib/probe.js); `bytes` is the
          // byte span those values occupy. Mixing the two units breaks the DataView reads.
          indices: runPairs,
          bytes: runPairs * 2,
          vertexCount: runMax + 1,
          triangles: Math.floor(runPairs / 3),
          parity,
        });
      }
      runStart = -1;
      runMax = 0;
      runPairs = 0;
    };

    while (pos < blob.size && results.length < maxCandidates) {
      const chunk = await readAt(blob, pos, size);
      if (!chunk.length) break;
      const limit = chunk.length - 1;

      let i = parity === 0 ? 0 : 1;
      // If a run is continuing from the previous chunk, do not re-open it.
      while (i < limit) {
        const v = chunk[i] | (chunk[i + 1] << 8);
        if (v < INDEX_LIMIT) {
          if (runStart === -1) runStart = pos + i;
          if (v > runMax) runMax = v;
          runPairs++;
          if (runPairs > MAX_RUN_PAIRS) { flush(); }
        } else {
          flush();
        }
        i += 2;
      }
      pos += size;
    }
    flush();
  }

  return results;
}

/** Tiny validator reused by the streaming probe. */
function topologyOk(view, offset, indices, vertexCount, maxSamples = 20000) {
  if (vertexCount > 1 && indices / vertexCount > 12) return false;
  const triCount = Math.floor(indices / 3);
  const step = Math.max(1, Math.floor(triCount / maxSamples));
  const edges = new Map();
  const vi = (t, k) => view.getUint16(offset + (t * 3 + k) * 2, true);

  let checked = 0;
  for (let t = 0; t < triCount; t += step) {
    const a = vi(t, 0), b = vi(t, 1), c = vi(t, 2);
    if (a === b || b === c || a === c) return false;
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) return false;
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      const key = x < y ? `${x},${y}` : `${y},${x}`;
      edges.set(key, (edges.get(key) || 0) + 1);
    }
    checked++;
  }
  if (!checked) return false;
  let shared = 0;
  for (const c of edges.values()) if (c === 2) shared++;
  return shared / edges.size > 0.6;
}

/** Streaming equivalent of probeMesh(). */
export async function probeFile(blob, { chunkSize = DEFAULT_CHUNK } = {}) {
  const started = Date.now();
  const runs = await findIndexRunsInFile(blob, { chunkSize });

  const meshes = [];
  for (const run of runs.slice(0, 40)) {
    const want = Math.min(run.bytes, 2 * 1024 * 1024);
    const window = await readAt(blob, run.offset, want);
    if (window.length < run.bytes) continue;
    const view = new DataView(window.buffer, window.byteOffset, window.byteLength);
    if (!topologyOk(view, 0, run.indices, run.vertexCount)) continue;

    // Look backwards for vertex data: read a generous slab before the indices.
    const probeBytes = Math.min(run.vertexCount * 48 + 512, 8 * 1024 * 1024);
    const backStart = Math.max(0, run.offset - probeBytes);
    const back = await readAt(blob, backStart, run.offset - backStart);
    let stride = null;
    if (back.length > run.vertexCount * 12) {
      const bv = new DataView(back.buffer, back.byteOffset, back.byteLength);
      for (let s = 12; s <= 48 && !stride; s += 4) {
        const need = run.vertexCount * s;
        if (back.length < need) continue;
        const start = back.length - need;
        let ok = 0;
        const samples = Math.min(run.vertexCount, 32);
        for (let v = 0; v < samples; v++) {
          const b = start + v * s;
          const x = bv.getFloat32(b, true);
          const y = bv.getFloat32(b + 4, true);
          const z = bv.getFloat32(b + 8, true);
          if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
            && Math.abs(x) < 1000 && Math.abs(y) < 1000 && Math.abs(z) < 1000
            && (Math.abs(x) + Math.abs(y) + Math.abs(z)) > 1e-6) ok++;
        }
        if (ok / samples >= 0.98) stride = s;
      }
    }
    meshes.push({ ...run, stride });
  }

  const withVertices = meshes.filter((m) => m.stride).length;
  return {
    indexBuffers: runs.length,
    meshes,
    meshesWithVertexData: withVertices,
    ms: Date.now() - started,
    verdict: withVertices > 0
      ? { level: 'possible', text: `${withVertices} mesh-like region(s) with matching vertex data found.` }
      : runs.length > 0
        ? { level: 'weak', text: 'Index-like runs found but no matching vertex arrays near them.' }
        : { level: 'none', text: 'No geometry detected — this OBB appears to hold textures and audio only.' },
  };
}
