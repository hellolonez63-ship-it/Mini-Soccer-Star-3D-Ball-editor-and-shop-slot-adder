import { loadModel, imageBytes } from './lib/glb.js';
import { bake, encodePNG, PROJECTIONS, modelBounds } from './lib/bake.js';
import { decodePNG } from './lib/png.js';
import {
  detectContainer, scanAssets, guessBallTextures,
  patchInPlace, diffRanges, buildBallPack, padPNGToLength,
} from './lib/dls.js';
import { probeMesh } from './lib/probe.js';
import {
  scanTexturesInFile, guessBallTextures as guessBallTexturesStreaming,
  patchToBlob, verifyPatch, probeFile, readAt, PNG_SIGNATURE,
} from './lib/stream.js';
import { store, storageEstimate, formatBytes } from './lib/store.js';
import { BallViewer } from './app/viewer.js';

/* ------------------------------------------------------------------- state */
const state = {
  file: null,
  model: null,
  texture: null,        // decoded source texture {data,width,height}
  result: null,         // last bake
  png: null,            // last encoded PNG
  obb: null,            // Uint8Array
  obbName: '',
  assets: [],
  selected: null,
  projection: 'equirect',
  size: 1024,
  supersample: 2,
  opaque: true,
  fillHoles: 12,
};

const $ = (sel) => document.querySelector(sel);
const el = {
  dropzone: $('#dropzone'), fileInput: $('#fileInput'), browse: $('#browse'),
  dzLoaded: document.querySelector('.dz-loaded'), dzInner: document.querySelector('.dz-inner'),
  fileName: $('#fileName'), fileMeta: $('#fileMeta'), clearFile: $('#clearFile'),
  modelCard: $('#modelCard'), modelStats: $('#modelStats'), warnings: $('#warnings'),
  projection: $('#projection'), projectionHint: $('#projectionHint'),
  sizeChips: $('#sizeChips'), sizeHint: $('#sizeHint'),
  supersample: $('#supersample'), opaque: $('#opaque'), fillHoles: $('#fillHoles'),
  convert: $('#convert'), convertHint: $('#convertHint'),
  ballCanvas: $('#ballCanvas'), texCanvas: $('#texCanvas'),
  previewBadge: $('#previewBadge'), texBadge: $('#texBadge'),
  downloadPng: $('#downloadPng'), downloadPack: $('#downloadPack'),
  obbInput: $('#obbInput'), obbBrowse: $('#obbBrowse'), obbInfo: $('#obbInfo'),
  scanObb: $('#scanObb'), scanSummary: $('#scanSummary'), assetList: $('#assetList'),
  patchObb: $('#patchObb'), patchLog: $('#patchLog'),
  probeBrowse: $('#probeBrowse'), probeInput: $('#probeInput'),
  probeOut: $('#probeOut'), probeUsing: $('#probeUsing'),
  slotCanvas: $('#slotCanvas'), slotBadge: $('#slotBadge'), slotMeta: $('#slotMeta'),
  toast: $('#toast'), engineInfo: $('#engineInfo'),
};

/* ------------------------------------------------------------------ utils */
let toastTimer;
function toast(msg, isError = false) {
  el.toast.textContent = msg;
  el.toast.classList.toggle('error', isError);
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, isError ? 6000 : 3200);
}

function download(bytes, name) {
  const blob = new Blob([bytes], { type: name.endsWith('.zip') ? 'application/zip' : 'image/png' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function putCanvas(canvas, image) {
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  const id = new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
  ctx.putImageData(id, 0, 0);
}

// The 3D preview is a nice-to-have: if it (or WebGL2) fails on this browser,
// the converter and OBB tool must still work, so never let it kill the app.
let viewer;
try {
  viewer = new BallViewer(el.ballCanvas);
} catch (err) {
  viewer = { error: `3D preview unavailable: ${err.message}`, ready: false, setTexture() {} };
}

/* -------------------------------------------------------------------- tabs */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${tab.dataset.tab}`);
    });
  });
});

/* ---------------------------------------------------------- projection UI */
for (const [key, def] of Object.entries(PROJECTIONS)) {
  const opt = document.createElement('option');
  opt.value = key;
  opt.textContent = def.label;
  el.projection.appendChild(opt);
}

const PROJECTION_HINTS = {
  equirect:
    'Full 2:1 unwrap: every point of the ball gets its own texel. Best default; the game squashes it onto its sphere automatically.',
  squareSphere:
    'Same idea squeezed into a square image, for slots that only accept 1:1 textures. Slightly stretched near the poles.',
  uvAtlas:
    "Keeps the model's own UV layout untouched. Use this when you already have a game-ready 1024×1024 ball texture atlas and just want the flat image back.",
};

el.projection.addEventListener('change', () => {
  state.projection = el.projection.value;
  el.projectionHint.textContent = PROJECTION_HINTS[state.projection] || '';
  updateSizeHint();
  if (state.model) runConvert();
});
el.projectionHint.textContent = PROJECTION_HINTS.equirect;

function updateSizeHint() {
  const aspect = PROJECTIONS[state.projection]?.aspect ?? 0.5;
  const h = Math.round(state.size * aspect);
  el.sizeHint.textContent = `${state.size} × ${h} px`;
  el.texBadge.textContent = `${state.size} × ${h}`;
}
updateSizeHint();

el.sizeChips.addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  state.size = Number(btn.dataset.size);
  el.sizeChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
  updateSizeHint();
  if (state.model) runConvert();
});

el.supersample.addEventListener('change', () => { state.supersample = Number(el.supersample.value); });
el.opaque.addEventListener('change', () => { state.opaque = el.opaque.checked; });
el.fillHoles.addEventListener('change', () => { state.fillHoles = Number(el.fillHoles.value) || 0; });

/* --------------------------------------------------------------- load GLB */
el.browse.addEventListener('click', (e) => { e.stopPropagation(); el.fileInput.click(); });
el.dropzone.addEventListener('click', (e) => {
  if (e.target.closest('#clearFile')) return;
  el.fileInput.click();
});

['dragenter', 'dragover'].forEach((type) => {
  el.dropzone.addEventListener(type, (e) => {
    e.preventDefault();
    el.dropzone.classList.add('drag');
  });
});
['dragleave', 'drop'].forEach((type) => {
  el.dropzone.addEventListener(type, (e) => {
    e.preventDefault();
    if (type === 'dragleave' && el.dropzone.contains(e.relatedTarget)) return;
    el.dropzone.classList.remove('drag');
  });
});
el.dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) handleModelFile(file);
});
el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files?.[0];
  if (file) handleModelFile(file);
});

el.clearFile.addEventListener('click', (e) => {
  e.stopPropagation();
  state.file = null;
  state.model = null;
  state.result = null;
  state.png = null;
  el.fileInput.value = '';
  el.dzLoaded.hidden = true;
  el.dzInner.hidden = false;
  el.modelCard.hidden = true;
  el.convert.disabled = true;
  el.convertHint.textContent = 'Load a GLB first.';
  el.downloadPng.disabled = true;
  el.downloadPack.disabled = true;
  el.texBadge.textContent = '—';
  el.previewBadge.textContent = 'waiting';
  el.previewBadge.className = 'badge';
  const ctx = el.texCanvas.getContext('2d');
  ctx.clearRect(0, 0, el.texCanvas.width, el.texCanvas.height);
});

async function handleModelFile(file) {
  el.convertHint.textContent = 'Reading model…';
  el.convert.disabled = true;

  try {
    // A ball GLB is normally ~12 MB, but check the header before committing: a
    // 4.26 GB file would otherwise be copied whole and could kill a phone tab.
    const MAX_GLB = 256 * 1024 * 1024;
    if (file.size > MAX_GLB) {
      throw new Error(`That model is ${formatBytes(file.size)}. Anything over ${formatBytes(MAX_GLB)} `
        + 'is too large to load on a phone — decimate it in Blender first.');
    }
    const buffer = await file.arrayBuffer();
    const model = await loadModel(buffer);

    state.file = file;
    state.model = model;

    // Pick the first usable embedded texture as the source material.
    let texture = null;
    for (const mat of model.materials) {
      if (mat.textureIndex === null) continue;
      const tex = model.textures[mat.textureIndex];
      if (!tex || tex.imageIndex === null) continue;
      const bytes = imageBytes(model, tex.imageIndex);
      if (!bytes) continue;
      try {
        texture = decodePNG(bytes);
        texture.wrapS = tex.wrapS;
        texture.wrapT = tex.wrapT;
        break;
      } catch {
        // JPEG / KTX textures are not decoded; fall back to flat colour.
      }
    }
    state.texture = texture;

    el.dzInner.hidden = true;
    el.dzLoaded.hidden = false;
    el.fileName.textContent = file.name;
    el.fileMeta.textContent = `${formatBytes(file.size)} · ${model.triangleCount.toLocaleString()} triangles`;

    const { radius } = modelBounds(model.primitives);
    el.modelStats.innerHTML = [
      ['Triangles', model.triangleCount.toLocaleString()],
      ['Meshes', model.primitives.length],
      ['Materials', model.materials.length],
      ['Texture', texture ? `${texture.width}×${texture.height}` : 'none'],
      ['Radius', `${(radius * 100).toFixed(1)} cm`],
    ].map(([label, value]) => `<div class="stat"><b>${value}</b><span>${label}</span></div>`).join('');

    el.warnings.innerHTML = model.warnings
      .map((w) => `<div class="warn-item">${w}</div>`)
      .join('');

    if (!texture) {
      el.warnings.insertAdjacentHTML(
        'beforeend',
        '<div class="warn-item">No decodable PNG texture found. The result will use the material base colour, which is rarely useful for a ball.</div>',
      );
    }

    el.modelCard.hidden = false;
    el.convert.disabled = false;
    el.convertHint.textContent = 'Ready.';
    runConvert();
  } catch (err) {
    el.convertHint.textContent = 'Could not read that file.';
    toast(err.message, true);
  }
}

/* --------------------------------------------------------------- converting */
let convertTimer;
function runConvert() {
  clearTimeout(convertTimer);
  convertTimer = setTimeout(doConvert, 60);
}

function doConvert() {
  if (!state.model) return;
  const t0 = performance.now();

  const aspect = PROJECTIONS[state.projection]?.aspect ?? 0.5;
  const width = state.size;
  const height = Math.max(1, Math.round(state.size * aspect));

  const textures = new Map();
  if (state.texture) {
    // Map every material that shares the sole texture to it.
    for (const [i, mat] of state.model.materials.entries()) {
      if (mat.textureIndex !== null) textures.set(i, state.texture);
    }
  }

  try {
    const result = bake({
      primitives: state.model.primitives,
      materials: state.model.materials,
      textures,
      width,
      height,
      projection: state.projection,
      supersample: state.supersample,
      fillHoles: state.fillHoles,
      opaque: state.opaque,
    });

    state.result = result;
    putCanvas(el.texCanvas, result);
    viewer.setTexture(result);
    el.texBadge.textContent = `${result.width} × ${result.height}`;
    el.texBadge.className = 'badge ok';
    el.previewBadge.textContent = 'live';
    el.previewBadge.className = 'badge ok';

    el.downloadPng.disabled = false;
    el.downloadPack.disabled = false;

    const ms = Math.round(performance.now() - t0);
    const coverage = Math.round(result.coverage * 100);
    el.convertHint.textContent = `Baked in ${ms} ms · ${coverage}% surface coverage`
      + (coverage < 95 ? ' — some angles may be blank, try a different projection' : '');
  } catch (err) {
    toast(`Bake failed: ${err.message}`, true);
  }
}

/* ---------------------------------------------------------------- exporting */
el.downloadPng.addEventListener('click', () => {
  if (!state.result) return;
  const png = encodePNG(state.result.data, state.result.width, state.result.height);
  state.png = png;
  const base = (state.file?.name || 'ball').replace(/\.(glb|gltf)$/i, '');
  download(png, `${base}-${state.projection}-${state.size}.png`);
});

el.downloadPack.addEventListener('click', () => {
  if (!state.result) return;
  const png = encodePNG(state.result.data, state.result.width, state.result.height);
  state.png = png;
  const base = (state.file?.name || 'ball').replace(/\.(glb|gltf)$/i, '');
  const manifest = {
    tool: 'KJSMA GLB → DLS 19 converter',
    created: new Date().toISOString(),
    source: state.file?.name || null,
    projection: state.projection,
    width: state.result.width,
    height: state.result.height,
    coverage: Number(state.result.coverage.toFixed(4)),
    texture: `${base}.png`,
    install: 'Android/obb/com.firsttouchgames.dls3/',
    notes: 'DLS 19 renders its own ball mesh; only the texture is replaced.',
  };
  const readme = [
    'KJSMA ball pack',
    '',
    '1. Back up your original OBB.',
    '2. This pack contains the baked ball texture ',
    `   ${base}.png (${state.result.width}x${state.result.height}).`,
    '3. Patch it into the OBB with the OBB tool, or use it where a',
    '   custom ball texture slot is supported.',
    '',
    'DLS 19 keeps its own sphere geometry: shape and seams of the source',
    'model are not transferred, only the painted surface.',
  ].join('\n');

  const zip = buildBallPack([
    { name: `${base}.png`, data: png },
    { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    { name: 'README.txt', data: new TextEncoder().encode(readme) },
  ]);
  download(zip, `${base}-kjsma-ballpack.zip`);
});

/* --------------------------------------------------------------------- OBB */
el.obbBrowse.addEventListener('click', () => el.obbInput.click());

el.obbInput.addEventListener('change', async () => {
  const file = el.obbInput.files?.[0];
  if (!file) return;
  el.patchLog.textContent = '';
  el.scanObb.disabled = true;
  try {
    el.obbInfo.hidden = false;
    el.obbInfo.innerHTML = '<div class="kv"><span>Reading…</span><b></b></div>';

    // On Android a 300 MB arrayBuffer often kills the tab, so keep the File and read
    // it in chunks instead. Only the 4-byte header is materialised here.
    const bytes = await readAt(file, 0, 4);
    const info = detectContainer(bytes);

    state.obbFile = file;
    state.obb = null;            // deliberately not buffered
    state.obbName = file.name;
    state.assets = [];
    state.selected = null;

    const isKpx = info.format === 'kpx';
    el.obbInfo.innerHTML = [
      ['File', file.name],
      ['Size', formatBytes(file.size)],
      ['Container', info.format.toUpperCase()],
      ['Detected', info.game || 'unknown'],
      ['Magic', Array.from(head).map((b) => b.toString(16).padStart(2, '0')).join(' ')],
      ['Mode', isKpx ? 'offset-safe patching' : 'inspection only'],
    ].map(([k, v]) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`).join('')
      + `<div class="hint">${info.note}</div>`;

    if (isKpx) {
      el.scanObb.disabled = false;
      el.scanSummary.textContent = 'Ready to scan.';
    } else {
      el.scanSummary.textContent = info.note;
    }

    // Remember it so a reload does not force a re-pick (IndexedDB, not uploaded).
    // Not cached to IndexedDB: too large to re-read safely on a phone.
    store.putMeta('obbMeta', { name: file.name, size: file.size, container: info.format }).catch(() => {});
    refreshProbeUsing();
  } catch (err) {
    toast(`Could not read the OBB: ${err.message}`, true);
  }
});

el.scanObb.addEventListener('click', async () => {
  const file = state.obbFile;
  if (!file) return;
  el.scanSummary.textContent = 'Scanning for textures (streaming, not loading the whole file)…';
  el.assetList.innerHTML = '';

  try {
    const t0 = performance.now();
    const all = await scanTexturesInFile(file);
    const balls = guessBallTexturesStreaming(all);
    state.assets = balls;
    const ms = Math.round(performance.now() - t0);

    el.scanSummary.textContent = `${all.length} image assets found · ${balls.length} look like ball textures · ${ms} ms`;

    if (!balls.length) {
      el.assetList.innerHTML = '<div class="hint">No square or 2:1 textures found. '
        + 'Your build may store ball art compressed inside a PAK rather than as standalone PNGs.</div>';
      return;
    }

    for (const asset of balls.slice(0, 200)) {
      const btn = document.createElement('button');
      btn.className = 'asset';
      btn.innerHTML = `
        <span class="grow">
          <b>${asset.type.toUpperCase()} ${asset.width}×${asset.height}</b>
          <div class="dim">offset 0x${asset.offset.toString(16)} · ${formatBytes(asset.size)}</div>
        </span>`;
      btn.addEventListener('click', () => selectAsset(asset, btn));
      el.assetList.appendChild(btn);
    }
  } catch (err) {
    el.scanSummary.textContent = `Scan failed: ${err.message}`;
  }
});

async function selectAsset(asset, btn) {
  state.selected = asset;
  el.assetList.querySelectorAll('.asset').forEach((a) => a.classList.toggle('sel', a === btn));
  el.slotMeta.textContent = `offset 0x${asset.offset.toString(16)} · ${asset.size} bytes · slot size is fixed`;
  el.slotBadge.textContent = `${asset.width}×${asset.height}`;
  el.slotBadge.className = 'badge ok';
  el.patchObb.disabled = false;
  el.patchLog.textContent = '';

  const ctx = el.slotCanvas.getContext('2d');
  if (asset.type === 'png' && asset.size > 0) {
    try {
      const bytes = await readAt(state.obbFile, asset.offset, asset.size);
      const img = decodePNG(bytes);
      putCanvas(el.slotCanvas, img);
      return;
    } catch (err) {
      el.slotMeta.textContent += ` — preview failed: ${err.message}`;
    }
  }
  ctx.clearRect(0, 0, el.slotCanvas.width, el.slotCanvas.height);
}

/* ------------------------------------------------------------- mesh probe */
function renderProbe(r, label) {
  const level = r.verdict.level;
  const cls = level === 'good' ? 'ok' : level === 'possible' ? 'ok' : level === 'weak' ? 'warn' : 'bad';
  const rows = [
    ['File', label],
    ['Scan time', `${(r.ms / 1000).toFixed(2)} s`],
    ['Index-buffer runs', r.indexBuffers],
    ['Meshes with vertex data', r.meshesWithVertexData],
  ];

  el.probeOut.innerHTML = `
    <div class="verdict ${cls}">${r.verdict.text}</div>
    ${rows.map(([k, v]) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`).join('')}
    ${r.magics
      ? (r.magics.length
        ? `<div class="hint">Model magics found: ${r.magics.map((m) => `${m.label} &times;${m.count}`).join(', ')}</div>`
        : '<div class="hint">No known model or container magic found.</div>')
      : ''}
    ${r.meshes.length ? '<h3 style="margin-top:.9rem">Meshes</h3>' : ''}
    ${r.meshes.slice(0, 20).map((m) => `
      <div class="kv">
        <span>@0x${m.offset.toString(16)}</span>
        <b>${m.vertexCount} verts &middot; ${m.triangles} tris${(m.vertexBuffer?.stride ?? m.stride) ? ` &middot; stride ${m.vertexBuffer?.stride ?? m.stride}` : ' &middot; no vertex match'}</b>
      </div>`).join('')}
  `;
}

el.probeBrowse.addEventListener('click', () => el.probeInput.click());

// If an OBB is already loaded in the OBB tool, offer to probe that first.
function refreshProbeUsing() {
  if (state.obbFile) {
    el.probeUsing.innerHTML = `An OBB is already loaded (<b>${state.obbName}</b>, ${formatBytes(state.obbFile.size)}).
      <button class="link" id="probeLoaded">Probe that file</button>`;
    const btn = document.getElementById('probeLoaded');
    if (btn) btn.addEventListener('click', () => runProbe(state.obbFile, state.obbName));
  } else {
    el.probeUsing.textContent = '';
  }
}

async function runProbe(source, label) {
  el.probeOut.innerHTML = '<p class="hint">Scanning for index buffers and vertex arrays…</p>';
  await new Promise((r) => setTimeout(r, 40)); // let the browser paint first
  try {
    // Files are streamed in chunks; an already-decoded Uint8Array uses the in-memory path.
    const result = source instanceof Blob ? await probeFile(source) : probeMesh(source);
    renderProbe(result, label);
  } catch (err) {
    el.probeOut.innerHTML = `<div class="verdict bad">Probe failed: ${err.message}</div>`;
  }
}

el.probeInput.addEventListener('change', async () => {
  const file = el.probeInput.files?.[0];
  if (!file) return;
  try {
    await runProbe(file, file.name);
  } catch (err) {
    el.probeOut.innerHTML = `<div class="verdict bad">Could not read the file: ${err.message}</div>`;
  }
});

el.patchObb.addEventListener('click', async () => {
  const file = state.obbFile;
  if (!file) { toast('Load an OBB first.', true); return; }
  if (!state.selected) { toast('Pick a texture slot from the list first.', true); return; }
  if (!state.result) { toast('Convert a GLB first so there is a texture to write.', true); return; }

  const asset = state.selected;
  const slotSize = asset.size;
  const log = (msg) => { el.patchLog.textContent += `${msg}\n`; };
  el.patchLog.textContent = '';

  let png = encodePNG(state.result.data, state.result.width, state.result.height);
  log(`Baked texture: ${state.result.width}×${state.result.height}, ${png.length} bytes`);
  log(`Target slot:   0x${asset.offset.toString(16)}, ${slotSize} bytes`);

  if (png.length !== slotSize) {
    try {
      const { png: paddedPng, padded } = padPNGToLength(png, slotSize);
      png = paddedPng;
      log(`Padded with a tEXt chunk (+${padded} bytes) to match the slot exactly.`);
    } catch (err) {
      log(`FAILED: ${err.message}`);
      toast(err.message, true);
      return;
    }
  } else {
    log('Sizes already match.');
  }

  try {
    // Build the result from slices so a 300 MB OBB never sits in memory.
    const patched = patchToBlob(file, asset.offset, slotSize, png);
    const check = await verifyPatch(file, patched, asset.offset, slotSize);
    log(`Wrote ${check.changed} bytes, total size ${check.sameTotalSize ? 'unchanged' : 'CHANGED (bad)'}.`);
    log('Every other byte in the OBB is untouched.');
    if (!check.sameTotalSize) throw new Error('Total size changed — refusing to save.');

    const url = URL.createObjectURL(patched);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.obbName.replace(/\.obb$/i, '') + '-kjsma.obb';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    toast('Patched OBB downloaded. Keep a backup of the original.');
    log('Saved. Copy it over the original OBB path on your phone.');
  } catch (err) {
    log(`FAILED: ${err.message}`);
    toast(err.message, true);
  }
});

/* -------------------------------------------------------------- boot extras */
(async () => {
  const est = await storageEstimate();
  el.engineInfo.textContent = est
    ? `${formatBytes(est.usage)} of browser storage used`
    : 'WebGL2 + IndexedDB';

  // Offer the previous OBB back if one is cached.
  const meta = await store.getMeta('obbMeta').catch(() => null);
  if (meta?.name) {
    el.obbInfo.hidden = false;
    el.obbInfo.innerHTML = `<div class="kv"><span>Cached OBB</span><b>${meta.name}</b></div>
      <div class="hint">${formatBytes(meta.size)} stored locally from an earlier session. Re-select the file to use it.</div>`;
  }
})();

if (viewer.error) {
  el.previewBadge.textContent = 'no webgl2';
  el.previewBadge.className = 'badge bad';
  el.ballCanvas.insertAdjacentHTML('afterend', `<div class="warn-item">${viewer.error}</div>`);
}

// Expose for quick console poking.
window.KJSMA = { state, viewer };

// Boot completed: every button is wired by now. Tell the watchdog in
// index.html to stand down (it shows a diagnostic banner if we never get here).
window.__KJSMA_BOOTED = true;
const bootBox = document.getElementById('bootError');
if (bootBox) bootBox.hidden = true;
