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

## What is actually inside Mini Soccer Star v1.90 (found in your assets)

Reverse-engineered from the owner's own `assets.zip` — no guessing:

| Thing | Location | Format |
|---|---|---|
| Shop ball list | `bin/Data/data.unity3d` → TextAsset **`balls`** | XML: `<Ball><id>103</id><coins>600</coins><ballName>EuroCupBall</ballName></Ball>` |
| Ball models | `Android/MyAssetBundles/abresources` (Unity AssetBundle, 111 594 objects) | prefabs at `Assets/ABResources/balls/<ballName>.prefab` |
| Shop icons | same bundle | `Assets/ABResources/icons/balls/<id>.png` (Texture2D + Sprite, 128×128) |

Ball ids already used: **0–5 and 100–109** (16 balls). A ball prefab is just
GameObject + Transform + MeshFilter + MeshRenderer (template:
`Prefab_Soccer_Ball_A_White_Simple`, mesh radius 0.12534).

## Putting balls in the game — the automated patch

`tools/patch_game.py` clones that donor prefab inside the bundle, swaps in
your mesh (repacked to the game's vertex layout), your base/normal
textures, renders a 128×128 shop icon, registers prefab + icon in the
bundle container, and appends new `<Ball>` ids **110, 111, 112…** to the
shop XML. It has already been run on the three starter balls — result:
`patched_game_files_v190.zip` **in the owner's Google Drive**, verified by
`tools/verify_patch.py` (19 shop balls, all prefabs/meshes/textures/icons
resolve after reload).

```bash
pip install --break-system-packages UnityPy Pillow
python3 tools/patch_game.py --assets <extracted assets/> converted/<pack> [...]
python3 tools/verify_patch.py patched_assets
python3 tools/rebuild_apkm.py game.apkm --patched patched_assets -o game_with_new_balls.apkm
```

**Install:** sign `base.apk` **and every config split** in the rebuilt
bundle with the *same* keystore (`zipalign` + `apksigner` each), re-zip as
`.apkm` if needed, install with SAI / APKMirror Installer, uninstalling
the Play-signed copy first (different signature). Not yet device-tested —
the first install is the real-world test; keep your original `.apkm`.

## Layout

```
index.html, src/     Web editor (Three.js + JSZip, Vite)
public/models/       Your .glb balls (gitignored — see its README)
tools/
  convert_ball.py    .glb → ball pack (OBJ/MTL/PNG/ball.json)
  add_shop_slots.py  append new slots to a shop JSON, next free IDs
  patch_game.py      add new balls to the REAL game data (bundle + shop XML)
  verify_patch.py    reload patched files and prove the new balls resolve
  rebuild_apkm.py    put patched files back into an .apkm/.apk
  inspect_apk.py     find balls/shop/bundles inside a base APK
  stage_into_apk.py  stage packs into an unsigned APK copy
examples/            sample 2-slot shop to try the adder against
```

Branded replica balls (Adidas/UEFA/FIFA designs) are for personal modding
of your own game copy — don't redistribute them.

### Making balls free (or repricing them)

Prices are the `<coins>` field in the `balls` XML. As of the current
patched download (`patched_game_files_v190_ALL_FREE.zip` in Drive) **all
19 balls cost 0 coins**. To change that later:

```bash
python3 tools/set_ball_prices.py patched_assets/bin/Data/data.unity3d --coins 0 -o free_assets
python3 tools/set_ball_prices.py data.unity3d --set 110=0 --set 103=250   # per-ball
```
