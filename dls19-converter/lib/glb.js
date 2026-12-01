/**
 * Dependency-free glTF 2.0 / GLB reader, trimmed to what a texture baker needs:
 * world-space triangles, their UVs, and material/colour info.
 *
 * Everything here is pure (no DOM), so it also runs under Node for tests.
 */

const COMPONENT = {
  5120: { Ctor: Int8Array, size: 1, norm: 0x7f },
  5121: { Ctor: Uint8Array, size: 1, norm: 0xff },
  5122: { Ctor: Int16Array, size: 2, norm: 0x7fff },
  5123: { Ctor: Uint16Array, size: 2, norm: 0xffff },
  5125: { Ctor: Uint32Array, size: 4, norm: 0xffffffff },
  5126: { Ctor: Float32Array, size: 4, norm: 0 },
};

const NUM_COMPONENTS = {
  SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4,
  MAT2: 4, MAT3: 9, MAT4: 16,
};

/* ------------------------------------------------------------------ math */
export const mat4 = {
  identity() {
    return new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  },
  /** out = a * b (column-major, glTF convention: apply b first) */
  multiply(a, b) {
    const o = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
        o[c * 4 + r] = s;
      }
    }
    return o;
  },
  fromTRS(t, q, s) {
    const [x, y, z, w] = q;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const [sx, sy, sz] = s;
    return new Float64Array([
      (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
      (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
      (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
      t[0], t[1], t[2], 1,
    ]);
  },
  transformPoint(m, x, y, z) {
    return [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
  },
};

/* -------------------------------------------------------------- decoding */
function decodeBase64(str) {
  if (typeof atob === 'function') {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  // Node
  const buf = Buffer.from(str, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

export function parseContainer(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const u32 = view.getUint32(0, true);

  if (u32 === 0x46546c67) {
    // 'glTF'
    const version = view.getUint32(4, true);
    const total = view.getUint32(8, true);
    let offset = 12;
    let json = null;
    let bin = null;
    while (offset + 8 <= Math.min(total, arrayBuffer.byteLength)) {
      const len = view.getUint32(offset, true);
      const type = view.getUint32(offset + 4, true);
      const start = offset + 8;
      if (type === 0x4e4f534a) {
        json = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, start, len)));
      } else if (type === 0x004e4942) {
        bin = arrayBuffer.slice(start, start + len);
      }
      offset = start + len;
    }
    if (!json) throw new Error('GLB has no JSON chunk — the file may be corrupt or not a GLB.');
    return { json, bin, version };
  }

  // .gltf (JSON) — detect by leading '{'
  const head = new Uint8Array(arrayBuffer.slice(0, 1))[0];
  if (head === 0x7b) {
    const json = JSON.parse(new TextDecoder().decode(arrayBuffer));
    return { json, bin: null, version: 2 };
  }
  throw new Error('Not a GLB or glTF file (no "glTF" magic and not JSON).');
}

/** Resolve all glTF buffers (GLB chunk, data URIs, or external files). */
export async function resolveBuffers(json, bin, { baseUrl = '', fetchFn = null } = {}) {
  const out = [];
  for (const buf of json.buffers || []) {
    if (buf.uri === undefined) {
      if (!bin) throw new Error('glTF references the GLB binary chunk, but the file has none.');
      out.push(bin);
      continue;
    }
    if (buf.uri.startsWith('data:')) {
      const comma = buf.uri.indexOf(',');
      const meta = buf.uri.slice(5, comma);
      const payload = buf.uri.slice(comma + 1);
      out.push(meta.includes('base64') ? decodeBase64(payload) : new TextEncoder().encode(decodeURIComponent(payload)).buffer);
      continue;
    }
    const fetcher = fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetcher) throw new Error(`External buffer "${buf.uri}" needs a fetch implementation.`);
    const res = await fetcher(baseUrl + buf.uri);
    if (!res.ok) throw new Error(`Could not load external buffer "${buf.uri}" (HTTP ${res.status}).`);
    out.push(await res.arrayBuffer());
  }
  return out;
}

/** Read an accessor into a flat, de-interleaved typed array. */
export function readAccessor(json, buffers, index) {
  const acc = json.accessors[index];
  const kind = COMPONENT[acc.componentType];
  if (!kind) throw new Error(`Unsupported accessor componentType ${acc.componentType}`);
  const itemSize = NUM_COMPONENTS[acc.type];
  const count = acc.count;
  if (acc.sparse) {
    // Sparse accessors are rare in ball models; fail loudly rather than silently wrong.
    throw new Error('Sparse accessors are not supported yet — re-export the model without them.');
  }

  if (acc.bufferView === undefined) {
    return { data: new kind.Ctor(count * itemSize), count, itemSize };
  }

  const bv = json.bufferViews[acc.bufferView];
  const buffer = buffers[bv.buffer];
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const stride = bv.byteStride || kind.size * itemSize;
  const data = new kind.Ctor(count * itemSize);

  if (stride === kind.size * itemSize) {
    // tightly packed — copy straight through
    const src = new kind.Ctor(buffer, baseOffset, count * itemSize);
    data.set(src);
  } else {
    for (let i = 0; i < count; i++) {
      const view = new DataView(buffer, baseOffset + i * stride, kind.size * itemSize);
      for (let c = 0; c < itemSize; c++) {
        const off = c * kind.size;
        let v;
        switch (acc.componentType) {
          case 5120: v = view.getInt8(off); break;
          case 5121: v = view.getUint8(off); break;
          case 5122: v = view.getInt16(off, true); break;
          case 5123: v = view.getUint16(off, true); break;
          case 5125: v = view.getUint32(off, true); break;
          default: v = view.getFloat32(off, true);
        }
        data[i * itemSize + c] = v;
      }
    }
  }

  if (acc.normalized && kind.norm) {
    for (let i = 0; i < data.length; i++) data[i] = Math.max(data[i] / kind.norm, -1);
  }
  return { data, count, itemSize };
}

/* ------------------------------------------------------------ primitives */
/**
 * Flatten the default scene into world-space triangles.
 * Returns primitives plus the material/texture/image tables the baker needs.
 */
const UNSUPPORTED_COMPRESSION = {
  KHR_draco_mesh_compression: 'Draco',
  EXT_meshopt_compression: 'Meshopt',
  KHR_mesh_quantization: 'quantised mesh',
};

export async function loadModel(arrayBuffer, options = {}) {
  const { json, bin } = parseContainer(arrayBuffer);
  const buffers = await resolveBuffers(json, bin, options);
  const warnings = [];

  for (const ext of json.extensionsRequired || []) {
    if (UNSUPPORTED_COMPRESSION[ext]) {
      throw new Error(
        `This model is ${UNSUPPORTED_COMPRESSION[ext]}-compressed (${ext}). `
        + 'Decompress it first — in Blender use File › Export › glTF 2.0 with '
        + '"Compression" unticked, and in most online viewers pick "uncompressed GLB".',
      );
    }
  }

  const scenes = json.scenes || [];
  const sceneIndex = json.scene !== undefined ? json.scene : 0;
  const roots = scenes[sceneIndex]?.nodes || [];
  const nodes = json.nodes || [];

  const primitives = [];
  let triangleCount = 0;
  let skipped = 0;

  const walk = (nodeIndex, parentMatrix) => {
    const node = nodes[nodeIndex];
    if (!node) return;
    let local = mat4.identity();
    if (node.matrix) local = new Float64Array(node.matrix);
    else if (node.translation || node.rotation || node.scale) {
      local = mat4.fromTRS(
        node.translation || [0, 0, 0],
        node.rotation || [0, 0, 0, 1],
        node.scale || [1, 1, 1],
      );
    }
    const world = mat4.multiply(parentMatrix, local);

    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      for (const prim of mesh.primitives) {
        if (prim.mode !== undefined && prim.mode !== 4) {
          skipped++;
          continue;
        }
        if (prim.attributes.POSITION === undefined) { skipped++; continue; }

        const pos = readAccessor(json, buffers, prim.attributes.POSITION);
        const uvAcc = prim.attributes.TEXCOORD_0;
        const uv = uvAcc !== undefined ? readAccessor(json, buffers, uvAcc) : null;
        const idx = prim.indices !== undefined
          ? readAccessor(json, buffers, prim.indices)
          : null;

        const vertCount = pos.count;
        const positions = new Float32Array(vertCount * 3);
        for (let i = 0; i < vertCount; i++) {
          const [x, y, z] = mat4.transformPoint(world, pos.data[i * 3], pos.data[i * 3 + 1], pos.data[i * 3 + 2]);
          positions[i * 3] = x;
          positions[i * 3 + 1] = y;
          positions[i * 3 + 2] = z;
        }

        const uvs = uv ? Float32Array.from(uv.data) : null;

        let indices;
        if (idx) {
          indices = Uint32Array.from(idx.data);
        } else {
          indices = new Uint32Array(vertCount);
          for (let i = 0; i < vertCount; i++) indices[i] = i;
        }

        triangleCount += Math.floor(indices.length / 3);
        primitives.push({
          name: `${mesh.name || `mesh${node.mesh}`}${node.name ? ` / ${node.name}` : ''}`,
          positions, uvs, indices,
          material: prim.material !== undefined ? prim.material : -1,
          hasUV: !!uvs,
        });
      }
    }

    for (const child of node.children || []) walk(child, world);
  };

  for (const root of roots) walk(root, mat4.identity());

  if (!primitives.length) throw new Error('No triangle geometry found in this model.');

  const materials = (json.materials || []).map((m) => {
    const pbr = m.pbrMetallicRoughness || {};
    const texRef = pbr.baseColorTexture;
    return {
      name: m.name || 'material',
      baseColorFactor: pbr.baseColorFactor || [1, 1, 1, 1],
      metallicFactor: pbr.metallicFactor ?? 1,
      roughnessFactor: pbr.roughnessFactor ?? 1,
      textureIndex: texRef ? texRef.index : null,
      texCoord: texRef?.texCoord || 0,
      transform: texRef?.extensions?.KHR_texture_transform || null,
    };
  });

  const textures = (json.textures || []).map((t) => ({
    imageIndex: t.source ?? null,
    wrapS: json.samplers?.[t.sampler]?.wrapS ?? 10497,
    wrapT: json.samplers?.[t.sampler]?.wrapT ?? 10497,
  }));

  const images = [];
  for (let i = 0; i < (json.images || []).length; i++) {
    const img = json.images[i];
    if (img.uri === undefined) {
      images.push({ mimeType: img.mimeType || 'image/png', bufferView: img.bufferView, index: i });
      continue;
    }
    if (img.uri.startsWith('data:')) {
      const comma = img.uri.indexOf(',');
      const mimeType = img.uri.slice(5, comma).split(';')[0];
      images.push({ mimeType, data: new Uint8Array(decodeBase64(img.uri.slice(comma + 1))), index: i });
    } else {
      images.push({ mimeType: img.mimeType || 'image/png', uri: img.uri, index: i });
    }
  }

  const hasTextures = materials.some((m) => m.textureIndex !== null);
  if (!hasTextures) warnings.push('Model has no base-colour texture — balls will be baked from material colour only.');
  if (primitives.some((p) => !p.hasUV)) warnings.push('Some geometry has no UVs, so its texture cannot be mapped.');
  if (skipped) warnings.push(`${skipped} non-triangle primitive(s) skipped.`);

  return { json, primitives, materials, textures, images, buffers, triangleCount, warnings };
}

/** Extract image bytes for an image table entry. */
export function imageBytes(model, imageIndex) {
  const img = model.images[imageIndex];
  if (!img) return null;
  if (img.data) return img.data;
  if (img.bufferView !== undefined) {
    const bv = model.json.bufferViews[img.bufferView];
    const buf = model.buffers[bv.buffer];
    return new Uint8Array(buf, bv.byteOffset || 0, bv.byteLength);
  }
  return null;
}
