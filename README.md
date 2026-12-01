# Mini Soccer Star — 3D Ball Editor & Shop Slot Adder

Convert normal 3D soccer-ball models into Mini Soccer Star–ready ball packs,
and add them to the shop as **new slots** — existing balls are never
overwritten, renumbered, or duplicated.

Ships with the three starter balls from the owner's Drive library:

| Ball | Source model |
|---|---|
| Trionda Mexico | `Adidas Trionda Club Mexico.glb` (1.7 MB, 3 636 verts) |
| Fussballliebe Euro 2024 Winter | `Adidas Fussballliebe Euro 2024 Winter.glb` (2 289 verts) |
| Fussballliebe UEFA Super Cup 24 | `Adidas Fussballliebe UEFA Super Cup 24.glb` (2 924 verts) |

All three are single-mesh balls with `baseColor` / `normal` / `roughness`
textures and a real-world diameter of ≈ 0.224 m — ideal conversion input.

## Quick start (web editor)

```bash
npm install
npm run dev        # http://localhost:5173
```

1. **Load a ball** — click one of the three library balls, or drop any `.glb`.
   It is previewed in 3D, centred, and normalised to diameter 1.0.
   Edit spin, shine (roughness), tint, wireframe.
2. **Price it** — name, price, currency (coins/gems), rarity, unlock level.
3. **➕ Add as NEW shop slot** — appended with the next free ID
   (`max existing id + 1`). Try adding the same ball twice: it refuses.
4. **Export** — a ball pack `.zip`, the merged `shop_slots.json`, or
   everything at once. Import your real shop JSON first (left panel) to
   append to *your* shop instead of the 2-slot sample.
5. **🔍 Inspect base APK** — drop your Mini Soccer Star `.apk`/`.xapk` and
   the editor lists its ball/shop/catalog files and Unity bundles, so you
   know exactly which bundle the new balls belong in.

## Quick start (offline CLI — same pipeline, no browser)

```bash
# 1. Convert a normal 3D ball into a game-ready pack (pure stdlib Python)
python3 tools/convert_ball.py "Adidas Trionda Club Mexico.glb" --name "Trionda Mexico" -o converted
python3 tools/convert_ball.py "Adidas Fussballliebe Euro 2024 Winter.glb" -o converted
python3 tools/convert_ball.py "Adidas Fussballliebe UEFA Super Cup 24.glb" -o converted

# 2. Append them as NEW shop slots (existing ids untouched, dupes skipped)
python3 tools/add_shop_slots.py your-shop.json converted/trionda-mexico \
    converted/fussballliebe-euro-2024-winter converted/fussballliebe-uefa-super-cup-24

# 3. Find where balls/shop live inside your base APK — .apk, .apkm, .apks and .xapk all work
python3 tools/inspect_apk.py com.touch2goal.soccer_1.90_apkmirror.com.apkm

# 4. (Optional) stage the packs inside a copy of the APK/bundle, unsigned
python3 tools/stage_into_apk.py com.touch2goal.soccer_1.90_apkmirror.com.apkm converted/trionda-mexico --shop your-shop.json
```

### About `.apkm` files

An `.apkm` (APKMirror) / `.apks` / `.xapk` is not a different game format —
it's a **zip containing `base.apk` plus config splits** (`config.arm64_v8a.apk`,
density/language splits) and an `info.json`. Both APK tools here open the
bundle and work on the `base.apk` inside it, and `stage_into_apk.py` rebuilds
a bundle with the packs staged in. Two install rules for bundles:

* **Every** APK inside (base + all splits) must be zipaligned and signed
  with the **same** keystore, or Android refuses the install.
* Install the result with SAI or APKMirror Installer, not the stock installer.

**Getting a >100 MB .apkm to this project:** chat/Drive transfers here cap
at 100 MB per file, and the v1.90 bundle is ~145 MB. Either split it
(7-Zip → zip with 90 MB volumes, upload all parts), or — much smaller —
unzip the `.apkm`, unzip `base.apk`, and upload just its `assets/aa/`
folder first. That catalog names the exact ball bundle, and that single
bundle file is what is actually needed next.

## What a converted ball pack contains

```
trionda-mexico/
├── ball.obj          mesh, centred on origin, diameter 1.0 (or 0.2236 m)
├── ball.mtl
├── textures/
│   ├── baseColor.png · normal.png · roughness.png   (extracted from the .glb)
├── icon.png          shop icon rendered from the 3D preview (web export)
└── ball.json         mesh stats + the shop-slot fields for this ball
```

The OBJ + PNG set is exactly what Unity — and AssetStudio / UABEA when
working with the game's bundles — imports for a ball mesh and material.

## Putting balls in the game (read this — it is the honest last step)

The owner's base game is `com.touch2goal.soccer` **v1.90 as an
APKMirror `.apkm` bundle (~145 MB)** — it sits in Drive, larger than the
100 MB per-file transfer limit into this workspace (see "About `.apkm`
files" above for how to get it across). Mini Soccer Star is a
closed-source Unity game (`com.touch2goal.soccer`).
No tool can truthfully promise 1-click playable balls without seeing that
APK, because only the game knows its own bundle names and shop-data
location. So this project does everything up to that wall, and makes the
wall as small as possible:

1. Run `tools/inspect_apk.py your.apk` (or 🔍 in the web editor). It tells
   you the engine, the Addressables catalog, and every ball/shop/bundle
   filename inside *your* copy.
2. Open the ball bundle it names in **AssetStudio / UABEA**, import each
   pack's `ball.obj` + textures as a **new** ball prefab (don't replace an
   existing one — that's what keeps this a *new slot*, not a reskin).
3. Append the slots with `tools/add_shop_slots.py` against the shop config
   the inspector found, register the new balls in the Addressables catalog
   if one was found, rebuild, then zipalign + sign with your own keystore.
   Personal use on your own game copy only.

Drop the real APK into this repo and the inspector output will pin down
step 2/3 to exact file paths — ask and it can be tightened further.

## Layout

```
index.html, src/     Web editor (Three.js + JSZip, Vite)
public/models/       Your .glb balls (gitignored — see its README)
tools/
  convert_ball.py    .glb → ball pack (OBJ/MTL/PNG/ball.json)
  add_shop_slots.py  append new slots to a shop JSON, next free IDs
  inspect_apk.py     find balls/shop/bundles inside a base APK
  stage_into_apk.py  stage packs into an unsigned APK copy
examples/            sample 2-slot shop to try the adder against
```

Branded replica balls (Adidas/UEFA/FIFA designs) are for personal modding
of your own game copy — don't redistribute them.
