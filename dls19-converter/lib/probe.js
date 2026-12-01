/**
 * Mesh probe — answers the question "does this OBB even contain 3D geometry?"
 *
 * Texture assets are easy to find because they carry magic numbers (PNG, DDS...).
 * Raw vertex and index buffers carry no signature at all, so they have to be found
 * statistically.
 *
 * The reliable signal is an *index buffer*: a long run of 16-bit values that are all
 * smaller than the mesh's vertex count. For random or compressed bytes the odds of
 * 512 consecutive u16 values landing under 4096 are effectively zero (0.0625^512),
 * so a run like that is almost certainly a real triangle list. That makes index
 * buffers far more trustworthy to detect than vertex data, which is why the probe
 * leans on them and only then looks backwards for the matching vertices.
 */

const TWO_BYTE_RUN_MIN = 384;   // ~128 triangles; smaller meshes are not balls
const INDEX_LIMIT = 4096;       // generous vertex ceiling for a ball-ish mesh
const MAX_CANDIDATES = 400;

/**
 * Find runs of u16 that look like triangle-list indices.
 * @returns {Array<{offset:number, indices:number, vertexCount:number, triangles:number}>}
 */
export function findIndexBuffers(bytes, opts = {}) {
  const {
    minRun = TWO_BYTE_RUN_MIN,
    limit = INDEX_LIMIT,
    maxCandidates = MAX_CANDIDATES,
  } = opts;

  const results = [];
  const n = bytes.length - 1;

  // Aligned reads are overwhelmingly more likely than unaligned for a real buffer,
  // but we try both parities because the container may not 2-byte align sections.
  for (const parity of [0, 1]) {
    let i = parity;
    while (i < n) {
      // Cheap sequential probe: skip until we see a plausible small value.
      let start = -1;
      let j = i;
      while (j < n) {
        const v = bytes[j] | (bytes[j + 1] << 8);
        if (v < limit) { start = j; break; }
        j += 2;
      }
      if (start === -1) break;

      // Extend the run.
      let end = start;
      let maxValue = 0;
      while (end < n) {
        const v = bytes[end] | (bytes[end + 1] << 8);
        if (v >= limit) break;
        if (v > maxValue) maxValue = v;
        end += 2;
      }
      const rawEnd = end;

      // Containers pad between assets, and padding is a run of one repeated value
      // (usually zero) that is also "small". Left alone it merges with a genuine
      // index buffer into one absurdly long run, which then fails validation as
      // implausible. Trim the dominant value off both ends before judging.
      let tStart = start;
      let tEnd = end;
      const pairAt = (o) => bytes[o] | (bytes[o + 1] << 8);
      if (tEnd - tStart >= 4) {
        // Sample at most 4096 pairs so a huge padding region stays cheap.
        const step = Math.max(2, Math.floor((tEnd - tStart) / 8192) * 2 || 2);
        const counts = new Map();
        let sampled = 0;
        for (let k = tStart; k < tEnd; k += step) {
          const v = pairAt(k);
          counts.set(v, (counts.get(v) || 0) + 1);
          sampled++;
        }
        let dominant = 0;
        let dominantCount = 0;
        for (const [v, c] of counts) {
          if (c > dominantCount) { dominant = v; dominantCount = c; }
        }
        // Only trim when padding clearly dominates; a real buffer is spread out.
        if (sampled > 0 && dominantCount / sampled > 0.5) {
          while (tStart < tEnd && pairAt(tStart) === dominant) tStart += 2;
          while (tEnd > tStart && pairAt(tEnd - 2) === dominant) tEnd -= 2;
        }
      }

      start = tStart;
      end = tEnd;

      const count = (end - start) / 2;
      if (count >= minRun) {
        // Reject runs that are really one repeated value (padding, not geometry).
        let distinct = new Set();
        for (let k = start; k < end && distinct.size < 64; k += 2) {
          distinct.add(bytes[k] | (bytes[k + 1] << 8));
        }
        const looksLikeGeometry = distinct.size >= 16;

        if (looksLikeGeometry) {
          const vertexCount = maxValue + 1;
          // A plausible index buffer covers most of its vertex range.
          const coverage = distinct.size / Math.min(vertexCount, 64) >= 0.25;
          if (coverage) {
            results.push({
              offset: start,
              indices: count,
              vertexCount,
              triangles: Math.floor(count / 3),
              parity,
            });
          }
        }
      }
      // Advance past the *untrimmed* run; otherwise trailing padding is rescanned
      // one pair at a time and large zero-filled gaps go quadratic.
      i = Math.max(rawEnd, start + 2);
      if (results.length >= maxCandidates) return results;
    }
  }

  return results;
}

/**
 * Validate an index run as a real closed surface.
 *
 * Noise passes the "values are small" test by luck at small vertex counts, but a
 * genuine ball mesh is a closed manifold: almost every edge is shared by exactly two
 * triangles. Random indices produce wildly unbalanced edges. This also catches the
 * tell-tale runaway "triangle count" that noise generates when its max value is small.
 */
export function validateMeshTopology(bytes, buf, { maxSamples = 20000 } = {}) {
  const { offset, indices, vertexCount } = buf;

  // A ball is ~1400 triangles over ~870 vertices, i.e. ~1.6 tris per vertex.
  // Anything far above that is statistically noise, not a surface.
  if (vertexCount > 1 && indices / vertexCount > 12) return false;

  const triCount = Math.floor(indices / 3);
  const step = Math.max(1, Math.floor(triCount / maxSamples));
  const edges = new Map();

  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const vi = (t, k) => view.getUint16(offset + (t * 3 + k) * 2, true);

  let checked = 0;
  for (let t = 0; t < triCount; t += step) {
    const a = vi(t, 0);
    const b = vi(t, 1);
    const c = vi(t, 2);
    // Degenerate triangles are a strong noise signal.
    if (a === b || b === c || a === c) return false;
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) return false;

    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      const key = x < y ? `${x},${y}` : `${y},${x}`;
      edges.set(key, (edges.get(key) || 0) + 1);
    }
    checked++;
  }

  if (!checked) return false;

  // In a closed manifold nearly every edge appears twice.
  let shared = 0;
  for (const count of edges.values()) if (count === 2) shared++;

  const ratio = shared / edges.size;
  return ratio > 0.6;
}

/** Interpret a float32 run and report whether it looks like vertex positions. */
export function probeFloatsBefore(bytes, indexOffset, vertexCount, minStride = 12, maxStride = 48) {
  const candidates = [];
  const tryRegion = (startByte, stride) => {
    const needed = vertexCount * stride;
    if (startByte < 0 || startByte + needed > bytes.length) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset + startByte, needed);

    let plausible = 0;
    let mini = Infinity;
    let maxi = -Infinity;
    const samples = Math.min(vertexCount, 64);
    for (let v = 0; v < samples; v++) {
      const base = v * stride;
      const x = view.getFloat32(base, true);
      const y = view.getFloat32(base + 4, true);
      const z = view.getFloat32(base + 8, true);
      const ok = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
        && Math.abs(x) < 1000 && Math.abs(y) < 1000 && Math.abs(z) < 1000
        && (Math.abs(x) + Math.abs(y) + Math.abs(z)) > 1e-6;
      if (ok) plausible++;
      if (Number.isFinite(x)) { mini = Math.min(mini, x); maxi = Math.max(maxi, x); }
    }
    const ratio = plausible / samples;
    if (ratio < 0.98) return null;
    // A ball sits in a small, roughly symmetric box; wildly wide data is a texture.
    const extent = maxi - mini;
    if (!(extent > 1e-5 && extent < 500)) return null;
    return { startByte, stride, ratio, extent };
  };

  for (let stride = minStride; stride <= maxStride; stride += 4) {
    // Vertex data conventionally precedes its index buffer.
    for (const pad of [0, 4, 8, 12, 16, 24, 32, 48, 64, 128]) {
      const start = indexOffset - vertexCount * stride - pad;
      const hit = tryRegion(start, stride);
      if (hit) candidates.push({ ...hit, pad });
    }
  }
  return candidates;
}

const KNOWN_MAGICS = [
  { magic: [0x46, 0x4d, 0x44, 0x4c], label: 'FMDL (Konami PES model)' },
  { magic: [0x66, 0x6f, 0x78, 0x66], label: 'foxfpk (Konami PES container)' },
  { magic: [0x67, 0x6c, 0x54, 0x46], label: 'glTF' },
  { magic: [0x4d, 0x44, 0x4c, 0x35], label: 'MDL5 (Source engine)' },
  { magic: [0x42, 0x4d, 0x44, 0x30], label: 'BMD0 (Nintendo DS)' },
  { magic: [0x4b, 0x54, 0x58, 0x20], label: 'KTX texture' },
  { magic: [0x4f, 0x67, 0x67, 0x53], label: 'OggS audio' },
];

/** Scan for container/model magics that would prove the OBB holds real meshes. */
export function findMagics(bytes) {
  const hits = [];
  for (const { magic, label } of KNOWN_MAGICS) {
    let i = 0;
    let count = 0;
    let first = -1;
    while (i <= bytes.length - magic.length) {
      const hit = bytes.indexOf(magic[0], i);
      if (hit === -1) break;
      let k = 1;
      while (k < magic.length && bytes[hit + k] === magic[k]) k++;
      if (k === magic.length) {
        count++;
        if (first === -1) first = hit;
        i = hit + magic.length;
      } else {
        i = hit + 1;
      }
    }
    if (count) hits.push({ label, count, firstOffset: first });
  }
  return hits;
}

/**
 * Full probe: does this container look like it holds replaceable ball geometry?
 */
export function probeMesh(bytes, opts = {}) {
  const started = Date.now();
  const magics = findMagics(bytes);
  const indexBuffers = findIndexBuffers(bytes, opts);

  const meshes = [];
  for (const buf of indexBuffers.slice(0, 60)) {
    // Reject anything that is not a sane closed surface before doing the expensive
    // backward vertex search.
    if (!validateMeshTopology(bytes, buf)) continue;
    const vertexCandidates = probeFloatsBefore(bytes, buf.offset, buf.vertexCount);
    meshes.push({
      ...buf,
      vertexBuffer: vertexCandidates[0] || null,
      strideOptions: vertexCandidates.map((c) => c.stride),
    });
  }

  const withVertices = meshes.filter((m) => m.vertexBuffer).length;

  return {
    magics,
    indexBuffers: indexBuffers.length,
    meshes,
    meshesWithVertexData: withVertices,
    ms: Date.now() - started,
    verdict: verdictFor(indexBuffers.length, withVertices, magics),
  };
}

function verdictFor(indexCount, withVertices, magics) {
  if (magics.some((m) => m.label.startsWith('FMDL') || m.label.startsWith('foxfpk'))) {
    return {
      level: 'good',
      text: 'Contains FMDL/foxfpk geometry. A mesh-replacement path exists in principle.',
    };
  }
  if (withVertices > 0) {
    return {
      level: 'possible',
      text: `${withVertices} mesh-like region(s) with matching vertex data found. `
        + 'Geometry may be replaceable at identical size, but the record layout is unknown.',
    };
  }
  if (indexCount > 0) {
    return {
      level: 'weak',
      text: 'Index-buffer-like runs found but no matching vertex arrays near them. '
        + 'Likely false positives or a layout this probe cannot read.',
    };
  }
  return {
    level: 'none',
    text: 'No geometry detected. This OBB appears to hold textures and audio only, '
      + 'which means the game draws balls from code and only the texture is replaceable.',
  };
}
