#!/usr/bin/env python3
"""
convert_ball.py — Convert a normal 3D soccer-ball model (.glb) into the
Mini Soccer Star (MSS) ball-pack layout used by this project.

Why this layout?  We do not have the game's base APK in this repo, so we
cannot name its private Unity bundle paths yet (see tools/inspect_apk.py —
drop the APK in and it *finds* those paths).  What every Unity football
game needs for a playable ball is the same, so the converter produces
exactly that, in a neutral, lossless pack:

    <slug>/
        ball.obj            centred mesh, diameter = --diameter (default 1.0)
        ball.mtl            material pointing at the PNG textures below
        textures/
            baseColor.png   from the GLB image whose name contains _c_
            normal.png      from the GLB image whose name contains _n_
            roughness.png   from the GLB image whose name contains _s_
            <other>.png     any other embedded image, kept as-is
        ball.json           metadata + suggested shop-slot fields

Pure standard library — no pip installs.  Tested on real Sketchfab/FIFA-
style balls (ball951_* texture set, single mesh, Y-up, radius ~0.112 m).

Usage:
    python3 tools/convert_ball.py "Adidas Trionda Club Mexico.glb" -o out/
    python3 tools/convert_ball.py ball.glb --diameter 0.2236 --name "Trionda Mexico"
"""
import argparse, json, math, os, re, struct, sys

CT = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2),
      5125: ("I", 4), 5126: ("f", 4)}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def slugify(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s or "ball"


def parse_glb(path):
    data = open(path, "rb").read()
    if data[:4] != b"glTF":
        raise SystemExit(f"{path}: not a binary glTF (.glb) file")
    _magic, _ver, _len = struct.unpack_from("<III", data, 0)
    clen, _ctype = struct.unpack_from("<I4s", data, 12)
    gltf = json.loads(data[20:20 + clen])
    off = 20 + clen
    blen, _btype = struct.unpack_from("<I4s", data, off)
    bin_chunk = data[off + 8: off + 8 + blen]
    return gltf, bin_chunk


def read_accessor(gltf, bin_chunk, idx):
    acc = gltf["accessors"][idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    fmt, size = CT[acc["componentType"]]
    n = NCOMP[acc["type"]]
    count = acc["count"]
    start = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = bv.get("byteStride") or size * n
    out = []
    for i in range(count):
        vals = struct.unpack_from("<" + fmt * n, bin_chunk, start + i * stride)
        out.append(vals[0] if n == 1 else vals)
    return out


def classify_image(name: str) -> str:
    n = (name or "").lower()
    if "_c_" in n or "basecolor" in n or "diffuse" in n or "_col" in n:
        return "baseColor"
    if "_n_" in n or "normal" in n:
        return "normal"
    if "_s_" in n or "rough" in n or "metal" in n:
        return "roughness"
    return slugify(name or "texture")


def convert(src, out_root, diameter=1.0, display_name=None, flip_v=True):
    gltf, bin_chunk = parse_glb(src)
    if not gltf.get("meshes"):
        raise SystemExit(f"{src}: no meshes found")

    prim = gltf["meshes"][0]["primitives"][0]
    pos = read_accessor(gltf, bin_chunk, prim["attributes"]["POSITION"])
    nor = (read_accessor(gltf, bin_chunk, prim["attributes"]["NORMAL"])
           if "NORMAL" in prim["attributes"] else None)
    uv = (read_accessor(gltf, bin_chunk, prim["attributes"]["TEXCOORD_0"])
          if "TEXCOORD_0" in prim["attributes"] else None)
    idx = read_accessor(gltf, bin_chunk, prim["indices"]) if "indices" in prim else list(range(len(pos)))

    # --- normalise: centre on origin, scale to requested diameter ----------
    mins = [min(p[i] for p in pos) for i in range(3)]
    maxs = [max(p[i] for p in pos) for i in range(3)]
    centre = [(mins[i] + maxs[i]) / 2 for i in range(3)]
    size = [maxs[i] - mins[i] for i in range(3)]
    src_diameter = max(size)
    if src_diameter <= 0:
        raise SystemExit(f"{src}: degenerate mesh (zero size)")
    scale = diameter / src_diameter
    pos = [tuple((p[i] - centre[i]) * scale for i in range(3)) for p in pos]

    name = display_name or os.path.splitext(os.path.basename(src))[0]
    slug = slugify(name)
    out = os.path.join(out_root, slug)
    tex_dir = os.path.join(out, "textures")
    os.makedirs(tex_dir, exist_ok=True)

    # --- embedded textures ---------------------------------------------------
    textures = {}
    for img in gltf.get("images", []):
        if "bufferView" not in img:
            continue  # external URI textures: nothing embedded to extract
        bv = gltf["bufferViews"][img["bufferView"]]
        start = bv.get("byteOffset", 0)
        blob = bin_chunk[start:start + bv["byteLength"]]
        kind = classify_image(img.get("name", ""))
        fname = f"{kind}.png"
        n = 2
        while fname in textures.values():
            fname = f"{kind}_{n}.png"; n += 1
        with open(os.path.join(tex_dir, fname), "wb") as f:
            f.write(blob)
        textures[img.get("name", kind)] = fname

    base_tex = next((v for v in textures.values() if v.startswith("baseColor")), None)
    norm_tex = next((v for v in textures.values() if v.startswith("normal")), None)
    rough_tex = next((v for v in textures.values() if v.startswith("roughness")), None)

    # --- OBJ + MTL (the mesh format Unity / AssetStudio import directly) ----
    with open(os.path.join(out, "ball.mtl"), "w") as f:
        f.write("newmtl BallMat\nKa 1 1 1\nKd 1 1 1\nKs 0.25 0.25 0.25\nNs 32\n")
        if base_tex:  f.write(f"map_Kd textures/{base_tex}\n")
        if norm_tex:  f.write(f"map_bump textures/{norm_tex}\nbump textures/{norm_tex}\n")
        if rough_tex: f.write(f"map_Ns textures/{rough_tex}\n")

    with open(os.path.join(out, "ball.obj"), "w") as f:
        f.write(f"# Mini Soccer Star ball pack — converted from {os.path.basename(src)}\n")
        f.write("mtllib ball.mtl\no Ball\n")
        for p in pos:
            f.write(f"v {p[0]:.6f} {p[1]:.6f} {p[2]:.6f}\n")
        if nor:
            for v in nor:
                f.write(f"vn {v[0]:.6f} {v[1]:.6f} {v[2]:.6f}\n")
        if uv:
            for t in uv:
                v = (1.0 - t[1]) if flip_v else t[1]
                f.write(f"vt {t[0]:.6f} {v:.6f}\n")
        f.write("usemtl BallMat\ns 1\n")
        has_n, has_t = nor is not None, uv is not None
        for i in range(0, len(idx) - 2, 3):
            a, b, c = (idx[i] + 1, idx[i + 1] + 1, idx[i + 2] + 1)
            if has_n and has_t:
                f.write(f"f {a}/{a}/{a} {b}/{b}/{b} {c}/{c}/{c}\n")
            elif has_t:
                f.write(f"f {a}/{a} {b}/{b} {c}/{c}\n")
            elif has_n:
                f.write(f"f {a}//{a} {b}//{b} {c}//{c}\n")
            else:
                f.write(f"f {a} {b} {c}\n")

    faces = len(idx) // 3
    meta = {
        "slug": slug,
        "displayName": name,
        "sourceFile": os.path.basename(src),
        "mesh": {"file": "ball.obj", "vertices": len(pos), "faces": faces,
                 "sourceDiameter": round(src_diameter, 6),
                 "convertedDiameter": diameter, "centred": True, "upAxis": "Y"},
        "textures": {k: f"textures/{v}" for k, v in textures.items()},
        "shopSlot": {"name": name, "price": 500, "currency": "coins",
                     "rarity": "epic", "unlockLevel": 1, "isNew": True},
        "notes": "Import ball.obj + textures into the ball AssetBundle found by "
                 "tools/inspect_apk.py, then append shopSlot with tools/add_shop_slots.py.",
    }
    with open(os.path.join(out, "ball.json"), "w") as f:
        json.dump(meta, f, indent=2)
    return meta


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("glb", help="input .glb ball model")
    ap.add_argument("-o", "--out", default="converted", help="output folder (default: converted/)")
    ap.add_argument("--diameter", type=float, default=1.0,
                    help="target diameter in engine units, 1.0 = unit ball (use 0.2236 for metres)")
    ap.add_argument("--name", help="display name (default: file name)")
    ap.add_argument("--no-flip-v", action="store_true", help="keep glTF V coordinate (default flips V for OBJ/Unity)")
    a = ap.parse_args()
    m = convert(a.glb, a.out, a.diameter, a.name, flip_v=not a.no_flip_v)
    print(f"✓ {m['displayName']}  ->  {a.out}/{m['slug']}/  "
          f"({m['mesh']['vertices']} verts, {m['mesh']['faces']} faces, "
          f"{len(m['textures'])} textures, diameter {a.diameter})")


if __name__ == "__main__":
    main()
