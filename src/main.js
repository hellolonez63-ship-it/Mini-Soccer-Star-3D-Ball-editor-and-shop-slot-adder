import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import JSZip from 'jszip';

/* ---------------- state ---------------- */
const CATALOG = [
  { slug: 'trionda-mexico', name: 'Trionda Mexico', url: '/models/trionda-mexico.glb' },
  { slug: 'fussballliebe-euro-2024-winter', name: 'Fussballliebe Euro 2024 Winter', url: '/models/fussballliebe-euro-2024-winter.glb' },
  { slug: 'fussballliebe-uefa-super-cup-24', name: 'Fussballliebe UEFA Super Cup 24', url: '/models/fussballliebe-uefa-super-cup-24.glb' },
];
const SAMPLE_SHOP = [
  { id: 1, slug: 'classic', name: 'Classic', price: 0, currency: 'coins', rarity: 'common' },
  { id: 2, slug: 'golden', name: 'Golden', price: 1200, currency: 'coins', rarity: 'legendary' },
];
let shop = structuredClone(SAMPLE_SHOP);   // base slots + appended ones; base entries are never mutated
let current = null;                          // {slug,name,group,textures:[{kind,blob}],stats,icon}
const addedSlugs = new Set();
const packs = new Map();                     // slug -> pack builder data (for export-all)

const $ = (s) => document.querySelector(s);
const log = (m) => { $('#log').textContent += m + '\n'; };
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ball';
const nextId = () => shop.reduce((m, s) => Math.max(m, Number.isInteger(s.id) ? s.id : 0), 0) + 1;

/* ---------------- three.js stage ---------------- */
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 100);
camera.position.set(0, 0.6, 2.4);
const controls = new OrbitControls(camera, renderer.domElement);
scene.add(new THREE.HemisphereLight(0xffffff, 0x1a3d24, 1.4));
const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(2, 3, 2); scene.add(key);
const rim = new THREE.DirectionalLight(0x7cfc6b, 0.8); rim.position.set(-2, 1, -2); scene.add(rim);
const pitch = new THREE.Mesh(new THREE.CircleGeometry(1.15, 48),
  new THREE.MeshStandardMaterial({ color: 0x14532d, roughness: 1 }));
pitch.rotation.x = -Math.PI / 2; pitch.position.y = -0.52; scene.add(pitch);
const ring = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.58, 48),
  new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 }));
ring.rotation.x = -Math.PI / 2; ring.position.y = -0.515; scene.add(ring);
$('#viewport').appendChild(renderer.domElement);
$('#emptyStage').remove();

function resize() {
  const v = $('#viewport'), w = v.clientWidth, h = v.clientHeight;
  renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe($('#viewport')); resize();

let holder = null;
function animate() {
  requestAnimationFrame(animate);
  if (holder && $('#autorotate').checked) holder.rotation.y += 0.008 * Number($('#spin').value);
  controls.update(); renderer.render(scene, camera);
}
animate();

/* ---------------- GLB parsing (textures + normalisation) ---------------- */
function parseGLB(buffer) {
  const dv = new DataView(buffer);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Not a .glb file');
  const jsonLen = dv.getUint32(12, true);
  const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)));
  const binOff = 20 + jsonLen + 8;
  return { gltf, bin: new Uint8Array(buffer, binOff) };
}
function classifyImage(name = '') {
  const n = name.toLowerCase();
  if (n.includes('_c_') || n.includes('basecolor') || n.includes('diffuse')) return 'baseColor';
  if (n.includes('_n_') || n.includes('normal')) return 'normal';
  if (n.includes('_s_') || n.includes('rough') || n.includes('metal')) return 'roughness';
  return slugify(name || 'texture');
}
function extractTextures(buffer) {
  const { gltf, bin } = parseGLB(buffer);
  return (gltf.images || []).filter(i => i.bufferView !== undefined).map((img) => {
    const bv = gltf.bufferViews[img.bufferView];
    const blob = new Blob([bin.slice(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength)],
      { type: img.mimeType || 'image/png' });
    return { kind: classifyImage(img.name), blob };
  });
}

async function loadBall({ slug, name, url, file }) {
  log(`Loading ${name}…`);
  const buffer = file ? await file.arrayBuffer() : await (await fetch(url)).arrayBuffer();
  const textures = extractTextures(buffer);
  const model = (await new GLTFLoader().parseAsync(buffer, '')).scene;

  // normalise: centre on origin, diameter = 1 (export rescales if asked)
  const box = new THREE.Box3().setFromObject(model);
  const centre = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const srcDiameter = Math.max(size.x, size.y, size.z);
  const wrap = new THREE.Group();
  model.position.sub(centre);
  wrap.add(model); wrap.scale.setScalar(1 / srcDiameter);
  if (holder) scene.remove(holder);
  holder = wrap; scene.add(holder);

  let verts = 0, faces = 0;
  model.traverse(o => { if (o.isMesh) { verts += o.geometry.attributes.position.count; faces += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3; } });
  current = { slug, name, group: wrap, model, textures, buffer,
              stats: { verts, faces: Math.round(faces), srcDiameter } };
  packs.set(slug, current);
  $('#f_name').value = name;
  $('#ballStats').textContent =
    `${name} — ${verts.toLocaleString()} verts · ${Math.round(faces).toLocaleString()} faces · ` +
    `${textures.length} textures (${textures.map(t => t.kind).join(', ') || 'none'}) · source ⌀ ${srcDiameter.toFixed(3)} → normalised ⌀ 1.0`;
  $('#emptyStage')?.remove();
  renderLibrary(); updateNextIdHint();
  log(`✓ ${name} ready. Set its price/rarity, then “Add as NEW shop slot”.`);
}

function applyMaterialEdits() {
  if (!current) return;
  current.model.traverse(o => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    mats.forEach(m => {
      m.roughness = Number($('#rough').value);
      m.color?.set($('#tint').value);
      m.wireframe = $('#wire').checked;
      m.needsUpdate = true;
    });
  });
}
['rough', 'tint', 'wire'].forEach(id => $('#' + id).addEventListener('input', applyMaterialEdits));

function snapshotIcon() {
  renderer.render(scene, camera);
  return renderer.domElement.toDataURL('image/png');
}

/* ---------------- library + shop UI ---------------- */
function renderLibrary() {
  $('#ballList').innerHTML = '';
  CATALOG.forEach(b => {
    const el = document.createElement('button');
    el.className = 'ballcard' + (current?.slug === b.slug ? ' active' : '');
    el.innerHTML = `<span>${b.name}<small>${b.slug}.glb · from your Drive library</small></span>` +
      `<span class="tag ${addedSlugs.has(b.slug) ? 'added' : ''}">${addedSlugs.has(b.slug) ? 'IN SHOP ✓' : 'LOAD'}</span>`;
    el.onclick = () => loadBall(b).catch(e => log('✗ ' + e.message));
    $('#ballList').appendChild(el);
  });
}
function renderShop() {
  const icons = new Map([...packs.values()].map(p => [p.slug, p.icon]));
  $('#shopGrid').innerHTML = shop.map(s => `
    <div class="slot ${addedSlugs.has(s.slug) ? 'new' : ''}">
      ${icons.get(s.slug) ? `<img src="${icons.get(s.slug)}" alt="">` : ''}
      <span class="id">SLOT #${s.id}${addedSlugs.has(s.slug) ? ' · NEW' : ''}</span>
      <b>${s.name}</b><span class="price">${s.price} ${s.currency}</span> · ${s.rarity || ''}
    </div>`).join('') || '<p class="hint">Shop is empty — import a shop JSON.</p>';
  updateNextIdHint();
}
function updateNextIdHint() {
  $('#nextIdHint').textContent = current
    ? `“${current.name}” will be appended as slot #${nextId()} — existing slots keep their IDs.`
    : '';
}

/* ---------------- slot adding (the shop-slot adder) ---------------- */
$('#addSlotBtn').onclick = () => {
  if (!current) return log('✗ Load a ball first.');
  const name = $('#f_name').value.trim() || current.name;
  const slug = slugify(name);
  if (addedSlugs.has(slug) || shop.some(s => (s.slug || '').toLowerCase() === slug)) {
    return log(`✗ “${slug}” already has a shop slot — slots are never duplicated or overwritten.`);
  }
  current.icon = snapshotIcon();
  current.slot = {
    id: nextId(), slug, name,
    price: Number($('#f_price').value) || 0,
    currency: $('#f_currency').value, rarity: $('#f_rarity').value,
    unlockLevel: Number($('#f_unlock').value) || 1, isNew: true,
    model: `${slug}/ball.obj`, icon: `${slug}/icon.png`,
  };
  shop.push(current.slot); addedSlugs.add(slug);
  packs.set(slug, { ...current, slot: current.slot });
  renderLibrary(); renderShop();
  log(`✓ NEW shop slot #${current.slot.id}: ${name} (${current.slot.price} ${current.slot.currency}, ${current.slot.rarity})`);
};
$('#resetShopBtn').onclick = () => {
  shop = structuredClone(SAMPLE_SHOP); addedSlugs.clear(); renderShop(); log('Shop reset to the 2-slot sample. Import your real shop JSON to append to it.');
};
$('#shopInput').addEventListener('change', async (e) => {
  try {
    const data = JSON.parse(await e.target.files[0].text());
    const list = Array.isArray(data) ? data : data.balls || data.shop || data.items || data.slots;
    if (!Array.isArray(list)) throw new Error('No slot list found (expected a list, or balls/shop/items/slots)');
    shop = list; addedSlugs.clear();
    shop.forEach(s => { if (packs.has(s.slug)) addedSlugs.add(s.slug); });
    renderShop(); log(`✓ Imported shop with ${shop.length} existing slots. New balls will start at #${nextId()}.`);
  } catch (err) { log('✗ Shop import failed: ' + err.message); }
});

/* file drop / pick */
const dz = $('#dropZone');
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', async e => {
  e.preventDefault(); dz.classList.remove('over');
  const f = e.dataTransfer.files[0]; if (f) loadBall({ slug: slugify(f.name), name: f.name.replace(/\.glb$/i, ''), file: f }).catch(err => log('✗ ' + err.message));
});
$('#fileInput').addEventListener('change', async e => {
  const f = e.target.files[0]; if (f) loadBall({ slug: slugify(f.name), name: f.name.replace(/\.glb$/i, ''), file: f }).catch(err => log('✗ ' + err.message));
});

/* ---------------- export ---------------- */
async function resizedTexture(tex, size) {
  if (!tex) return null;
  const img = await createImageBitmap(tex.blob);
  if (Math.max(img.width, img.height) <= size) return tex.blob;
  const c = document.createElement('canvas');
  const k = size / Math.max(img.width, img.height);
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/png'));
}
async function buildPack(ball) {
  const zip = new JSZip();
  const slug = ball.slot?.slug || ball.slug;
  const diameter = Number($('#f_diameter').value);
  const texSize = Number($('#f_texsize').value);
  const clone = ball.group.clone(true);
  clone.rotation.set(0, 0, 0); clone.scale.multiplyScalar(diameter);
  const obj = new OBJExporter().parse(clone);
  zip.file('ball.obj', obj.replace(/mtllib.*\n/, 'mtllib ball.mtl\n'));
  const byKind = Object.fromEntries(ball.textures.map(t => [t.kind, t]));
  zip.file('ball.mtl',
    'newmtl BallMat\nKa 1 1 1\nKd 1 1 1\nKs 0.25 0.25 0.25\nNs 32\n' +
    (byKind.baseColor ? 'map_Kd textures/baseColor.png\n' : '') +
    (byKind.normal ? 'map_bump textures/normal.png\n' : '') +
    (byKind.roughness ? 'map_Ns textures/roughness.png\n' : ''));
  for (const t of ball.textures) zip.file(`textures/${t.kind}.png`, await resizedTexture(t, texSize));
  if (ball.icon) zip.file('icon.png', ball.icon.split(',')[1], { base64: true });
  zip.file('ball.json', JSON.stringify({
    slug, displayName: ball.slot?.name || ball.name, source: 'converted with Mini Soccer Star Ball Editor',
    mesh: { file: 'ball.obj', vertices: ball.stats.verts, faces: ball.stats.faces,
            sourceDiameter: +ball.stats.srcDiameter.toFixed(6), convertedDiameter: diameter, centred: true, upAxis: 'Y' },
    textures: Object.fromEntries(ball.textures.map(t => [t.kind, `textures/${t.kind}.png`])),
    shopSlot: ball.slot || { name: ball.name, price: 500, currency: 'coins', rarity: 'epic', unlockLevel: 1, isNew: true },
  }, null, 2));
  return zip;
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#exportPackBtn').onclick = async () => {
  if (!current) return log('✗ Load a ball first.');
  current.icon ||= snapshotIcon();
  download(await (await buildPack(current)).generateAsync({ type: 'blob' }), `${current.slot?.slug || current.slug}-ball-pack.zip`);
  log(`✓ Ball pack exported for ${current.name} (OBJ + ${current.textures.length} textures + ball.json${current.slot ? ' + slot #' + current.slot.id : ''}).`);
};
$('#exportShopBtn').onclick = () => {
  download(new Blob([JSON.stringify(shop, null, 2)], { type: 'application/json' }), 'shop_slots.json');
  log(`✓ shop_slots.json exported — ${shop.length} slots (${addedSlugs.size} of them new).`);
};
$('#exportAllBtn').onclick = async () => {
  const news = [...packs.values()].filter(p => p.slot);
  if (!news.length) return log('✗ Add at least one ball as a new shop slot first.');
  const root = new JSZip();
  for (const p of news) {
    const pack = await buildPack(p);
    for (const [path, file] of Object.entries(pack.files)) if (!file.dir) root.file(`${p.slot.slug}/${path}`, await file.async('blob'));
  }
  root.file('shop_slots.json', JSON.stringify(shop, null, 2));
  root.file('added_slots_manifest.json', JSON.stringify({ addedSlots: news.map(p => p.slot), totalSlotsAfter: shop.length }, null, 2));
  download(await root.generateAsync({ type: 'blob' }), 'mini-soccer-star-new-balls.zip');
  log(`✓ Exported ${news.length} new ball pack(s) + shop_slots.json. Next: README → “Putting balls in the game”.`);
};

/* ---------------- base-APK inspector (browser) ---------------- */
$('#apkInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const zip = await JSZip.loadAsync(f);
    // .apkm/.apks/.xapk are bundles: a zip of APKs (base.apk + config splits)
    const nested = Object.keys(zip.files).filter(n => n.toLowerCase().endsWith('.apk'));
    let names = Object.keys(zip.files);
    let bundleNote = '';
    if (nested.length) {
      names = [];
      for (const member of nested) {
        const inner = await JSZip.loadAsync(await zip.file(member).async('uint8array'));
        Object.keys(inner.files).forEach(n => names.push(`${member} → ${n}`));
      }
      bundleNote = ` Bundle with ${nested.length} APKs: ${nested.join(', ')}.`;
    }
    const hits = names.filter(n => /ball|shop|store|item|catalog|addressable/i.test(n));
    const bundles = names.filter(n => /\.(bundle|unity3d|assets)$/i.test(n));
    const unity = names.some(n => n.includes('assets/bin/Data')) || names.some(n => /il2cpp/i.test(n));
    $('#apkStatus').textContent = `Base APK loaded: ${f.name} — ${names.length} files, ${unity ? 'Unity detected' : 'Unity markers not found'}`;
    $('#apkStatus').className = 'pill ' + (unity ? 'ok' : 'warn');
    $('#apkReport').innerHTML =
      `<p><b>${f.name}</b>: ${names.length} files · Engine: ${unity ? 'Unity' : 'unknown'}${bundleNote}<br>` +
      `Ball/shop/catalog candidates (${hits.length}):<br>${hits.slice(0, 25).map(h => '• ' + h).join('<br>') || 'none found by name — open the bundles below in AssetStudio'}<br>` +
      `Bundles (${bundles.length}):<br>${bundles.slice(0, 15).map(b => '• ' + b).join('<br>') || 'none'}</p>` +
      `<p>Next: import each pack's <code>ball.obj</code> + textures into the ball bundle as a <b>new</b> prefab, then append <code>shop_slots.json</code> — full steps in the README. Same report from the CLI: <code>tools/inspect_apk.py</code>.</p>`;
    log(`✓ Inspected ${f.name}: ${hits.length} ball/shop candidates, ${bundles.length} bundles.`);
  } catch (err) { log('✗ APK inspect failed: ' + err.message); }
});

renderLibrary(); renderShop();
log('Ready. Your 3 Drive balls are in the library (left). Load one, price it, add it as a NEW slot, export.');
