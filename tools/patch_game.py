#!/usr/bin/env python3
"""
patch_game.py — Add NEW balls to the REAL Mini Soccer Star v1.90 game data.

Reverse-engineered from the owner's own assets (see FINDINGS in README):
  * Shop list   : TextAsset "balls" (XML) in assets/bin/Data/data.unity3d
                  <Ball><id>103</id><coins>600</coins><ballName>EuroCupBall</ballName></Ball>
                  ids in use: 0-5 and 100-109  ->  new balls get 110, 111, ...
  * Ball models : AssetBundle assets/Android/MyAssetBundles/abresources
                  prefab  Assets/ABResources/balls/<ballName>.prefab
                  (GameObject + Transform + MeshFilter + MeshRenderer,
                   donor template: Prefab_Soccer_Ball_A_White_Simple)
                  icon    Assets/ABResources/icons/balls/<id>.png
                  (Texture2D + Sprite, 128x128)

For every converted pack (tools/convert_ball.py output) this script:
  1. clones the donor ball prefab's 8 objects inside abresources and gives
     the clones YOUR mesh (repacked vertex/index data, scaled to the game
     ball radius 0.12534), YOUR baseColor texture as _MainTex and YOUR
     normal texture as _BumpMap (new Material, new Texture2Ds);
  2. renders a 128x128 shop icon from your mesh+texture, clones the donor
     icon's Texture2D + Sprite for it;
  3. registers both in the bundle's AssetBundle container + preload table
     under the exact paths the game loads by name;
  4. appends <Ball> entries with the next free ids to the "balls" XML in
     data.unity3d (existing entries are never touched);
  5. appends the new asset paths to abresources.manifest.

Inputs are never modified. Output goes to --out (default patched_assets/),
mirroring the in-APK paths, ready for tools/stage_patched_assets.py or a
manual drop into the extracted base.apk.

Requires:  pip install --break-system-packages UnityPy Pillow
Usage:
    python3 tools/convert_ball.py "ball.glb" --name "Trionda Mexico" -o converted
    python3 tools/patch_game.py --assets work/assets/assets \
        converted/trionda-mexico converted/fussballliebe-euro-2024-winter \
        converted/fussballliebe-uefa-super-cup-24
"""
import argparse, hashlib, io, json, math, os, re, shutil, struct, sys
import xml.etree.ElementTree as ET

GAME_BALL_RADIUS = 0.12534          # Prefab_Soccer_Ball_A_* mesh extent, donor scale 1
DONOR_BALL = "Prefab_Soccer_Ball_A_White_Simple"
DONOR_ICON_ID = "103"


def die(msg):
    raise SystemExit("✗ " + msg)


try:
    import UnityPy
    from UnityPy.files.ObjectReader import ObjectReader
    from PIL import Image
except ImportError as e:
    die(f"missing dependency ({e.name}). Run: pip install --break-system-packages UnityPy Pillow")


# --------------------------------------------------------------------------- #
# small helpers
# --------------------------------------------------------------------------- #
def prefab_name(slug, meta):
    if meta.get("prefabName"):
        return meta["prefabName"]
    name = "".join(w.capitalize() for w in re.split(r"[^a-zA-Z0-9]+", slug) if w)
    return name if name.endswith("Ball") else name + "Ball"


def new_pid(assets_file, seed):
    """Deterministic unused int64 path id from a seed string."""
    h = int.from_bytes(hashlib.sha256(seed.encode()).digest()[:8], "little", signed=True)
    while h == 0 or h in assets_file.objects:
        h += 1
    return h


def clone_object(donor, pid):
    c = ObjectReader.__new__(ObjectReader)
    for a in ("assets_file", "reader", "type_id", "serialized_type", "class_id",
              "type", "byte_start", "byte_size", "is_destroyed", "is_stripped"):
        setattr(c, a, getattr(donor, a))
    c.path_id = pid
    c.data = None
    c._read_until = None
    donor.assets_file.objects[pid] = c
    return c


def replace_ppids(node, mapping):
    """Replace every m_PathID in a typetree that appears in mapping."""
    if isinstance(node, dict):
        if "m_PathID" in node and node.get("m_FileID", 0) == 0 and node["m_PathID"] in mapping:
            node["m_PathID"] = mapping[node["m_PathID"]]
        for v in node.values():
            replace_ppids(v, mapping)
    elif isinstance(node, (list, tuple)):
        for v in node:
            replace_ppids(v, mapping)


# --------------------------------------------------------------------------- #
# OBJ (from convert_ball.py) + tangents + icon rendering
# --------------------------------------------------------------------------- #
def load_obj(path):
    pos, nrm, uv, idx = [], [], [], []
    for line in open(path):
        p = line.split()
        if not p:
            continue
        if p[0] == "v":
            pos.append(tuple(map(float, p[1:4])))
        elif p[0] == "vn":
            nrm.append(tuple(map(float, p[1:4])))
        elif p[0] == "vt":
            uv.append(tuple(map(float, p[1:3])))
        elif p[0] == "f":
            for tok in p[1:4]:
                idx.append(int(tok.split("/")[0]) - 1)
    if not uv:
        uv = [(0.0, 0.0)] * len(pos)
    if not nrm:
        nrm = [(0.0, 1.0, 0.0)] * len(pos)
    return pos, nrm, uv, idx


def compute_tangents(pos, nrm, uv, idx):
    tan = [[0.0, 0.0, 0.0] for _ in pos]
    for i in range(0, len(idx) - 2, 3):
        a, b, c = idx[i], idx[i + 1], idx[i + 2]
        e1 = [pos[b][k] - pos[a][k] for k in range(3)]
        e2 = [pos[c][k] - pos[a][k] for k in range(3)]
        d1 = (uv[b][0] - uv[a][0], uv[b][1] - uv[a][1])
        d2 = (uv[c][0] - uv[a][0], uv[c][1] - uv[a][1])
        det = d1[0] * d2[1] - d2[0] * d1[1]
        if abs(det) < 1e-12:
            continue
        t = [(e1[k] * d2[1] - e2[k] * d1[1]) / det for k in range(3)]
        for v in (a, b, c):
            for k in range(3):
                tan[v][k] += t[k]
    out = []
    for i, n in enumerate(nrm):
        t = tan[i]
        d = sum(t[k] * n[k] for k in range(3))
        t = [t[k] - n[k] * d for k in range(3)]
        L = math.sqrt(sum(x * x for x in t)) or 1.0
        out.append((t[0] / L, t[1] / L, t[2] / L, 1.0))
    return out


def render_icon(pos, nrm, uv, idx, texture_path, size=192):
    """Tiny software rasteriser: front view of the ball, simple diffuse light."""
    tex = Image.open(texture_path).convert("RGB")
    tw, th = tex.size
    tp = tex.load()
    img = Image.new("RGB", (size, size), (16, 60, 30))
    px = img.load()
    zbuf = [[-1e9] * size for _ in range(size)]
    scale = size * 0.52
    for i in range(0, len(idx) - 2, 3):
        a, b, c = idx[i], idx[i + 1], idx[i + 2]
        pts = []
        for v in (a, b, c):
            x, y, z = pos[v]
            pts.append((size / 2 + x * scale * 2, size / 2 - y * scale * 2, z, v))
        (x0, y0, z0, _), (x1, y1, z1, _), (x2, y2, z2, _) = pts
        den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(den) < 1e-9:
            continue
        for yy in range(max(0, int(min(y0, y1, y2))), min(size, int(max(y0, y1, y2)) + 1)):
            for xx in range(max(0, int(min(x0, x1, x2))), min(size, int(max(x0, x1, x2)) + 1)):
                w0 = ((y1 - y2) * (xx - x2) + (x2 - x1) * (yy - y2)) / den
                w1 = ((y2 - y0) * (xx - x2) + (x0 - x2) * (yy - y2)) / den
                w2 = 1 - w0 - w1
                if w0 < 0 or w1 < 0 or w2 < 0:
                    continue
                z = w0 * z0 + w1 * z1 + w2 * z2
                if z <= zbuf[yy][xx]:
                    continue
                zbuf[yy][xx] = z
                u = w0 * uv[a][0] + w1 * uv[b][0] + w2 * uv[c][0]
                v = w0 * uv[a][1] + w1 * uv[b][1] + w2 * uv[c][1]
                nx = w0 * nrm[a][0] + w1 * nrm[b][0] + w2 * nrm[c][0]
                ny = w0 * nrm[a][1] + w1 * nrm[b][1] + w2 * nrm[c][1]
                nz = w0 * nrm[a][2] + w1 * nrm[b][2] + w2 * nrm[c][2]
                shade = 0.72 + 0.38 * max(0.0, nx * -0.4 + ny * 0.5 + nz * 0.75)
                r, g, bl = tp[int(u * (tw - 1)) % tw, int((1 - v) * (th - 1)) % th]
                px[xx, yy] = (min(255, int(r * shade)), min(255, int(g * shade)), min(255, int(bl * shade)))
    return img.resize((128, 128), Image.LANCZOS)


# --------------------------------------------------------------------------- #
# mesh repacking into the donor Mesh's vertex layout (pos/normal/tangent/uv)
# --------------------------------------------------------------------------- #
def pack_mesh(tree, pos, nrm, uv, idx, name):
    scale = (GAME_BALL_RADIUS * 2) / max(
        max(p[i] for p in pos) - min(p[i] for p in pos) for i in range(3))
    pos = [tuple(p[i] * scale for i in range(3)) for p in pos]
    tan = compute_tangents(pos, nrm, uv, idx)
    buf = io.BytesIO()
    for i in range(len(pos)):
        buf.write(struct.pack("<12f", *pos[i], *nrm[i], *tan[i], *uv[i]))
    tree["m_Name"] = name
    tree["m_VertexData"]["m_VertexCount"] = len(pos)
    tree["m_VertexData"]["m_DataSize"] = buf.getvalue()
    tree["m_IndexFormat"] = 0
    tree["m_IndexBuffer"] = struct.pack(f"<{len(idx)}H", *idx)
    ext = [max(abs(p[i]) for p in pos) for i in range(3)]
    aabb = {"m_Center": {"x": 0.0, "y": 0.0, "z": 0.0},
            "m_Extent": {"x": ext[0], "y": ext[1], "z": ext[2]}}
    tree["m_LocalAABB"] = aabb
    sub = dict(tree["m_SubMeshes"][0])
    sub.update({"firstByte": 0, "indexCount": len(idx), "topology": 0,
                "baseVertex": 0, "firstVertex": 0, "vertexCount": len(pos),
                "localAABB": aabb})
    tree["m_SubMeshes"] = [sub]
    return tree


# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--assets", required=True, help="extracted assets/ folder from base.apk")
    ap.add_argument("packs", nargs="+", help="converted pack folder(s) from convert_ball.py")
    ap.add_argument("--out", default="patched_assets", help="output folder (default patched_assets/)")
    ap.add_argument("--donor", default=DONOR_BALL, help=f"donor ball prefab (default {DONOR_BALL})")
    ap.add_argument("--coins", type=int, default=None,
                    help="price for the NEW balls (default: each pack's shopSlot price; use 0 for free). "
                         "Existing balls keep their prices — see tools/set_ball_prices.py")
    a = ap.parse_args()

    data_path = os.path.join(a.assets, "bin/Data/data.unity3d")
    bundle_path = os.path.join(a.assets, "Android/MyAssetBundles/abresources")
    manifest_path = bundle_path + ".manifest"
    for p in (data_path, bundle_path):
        if not os.path.isfile(p):
            die(f"not found: {p} — --assets must be the extracted assets/ folder")

    packs = []
    for p in a.packs:
        meta = json.load(open(os.path.join(p, "ball.json")))
        packs.append((p, meta))
    os.makedirs(a.out, exist_ok=True)

    # ---- 1. read the real shop XML, allocate the next free ids ------------- #
    print("Loading data.unity3d …")
    env_data = UnityPy.load(data_path)
    balls_asset = None
    for o in env_data.objects:
        if o.type.name == "TextAsset":
            d = o.read()
            if d.m_Name == "balls":
                balls_asset = d
                break
    if balls_asset is None:
        die('TextAsset "balls" not found in data.unity3d')
    xml_text = balls_asset.m_Script
    if isinstance(xml_text, bytes):
        xml_text = xml_text.decode("utf-8")
    root = ET.fromstring(xml_text)
    existing = [(int(b.findtext("id")), b.findtext("ballName")) for b in root.findall("Ball")]
    next_id = max(i for i, _ in existing) + 1
    print(f"  Shop has {len(existing)} balls (ids {sorted(i for i,_ in existing)}); new ids start at {next_id}")

    # ---- 2. open the bundle, locate the donor prefab ----------------------- #
    print("Loading abresources bundle (111k objects, be patient) …")
    env = UnityPy.load(bundle_path)
    objs = {o.path_id: o for o in env.objects}
    donor_go = None
    for o in env.objects:
        if o.type.name == "GameObject" and o.read_typetree().get("m_Name") == a.donor:
            donor_go = o
            break
    if donor_go is None:
        die(f"donor ball prefab {a.donor!r} not found in bundle")
    go_tree = donor_go.read_typetree()
    comp = {}            # type name -> ObjectReader of donor component
    for c in go_tree["m_Component"]:
        co = objs[c["component"]["m_PathID"]]
        comp[co.type.name] = co
    mf_tree = comp["MeshFilter"].read_typetree()
    mr_tree = comp["MeshRenderer"].read_typetree()
    donor_mesh = objs[mf_tree["m_Mesh"]["m_PathID"]]
    donor_mat = objs[mr_tree["m_Materials"][0]["m_PathID"]]
    mat_tree_donor = donor_mat.read_typetree()
    tex_envs = dict(mat_tree_donor["m_SavedProperties"]["m_TexEnvs"])
    donor_main = objs[tex_envs["_MainTex"]["m_Texture"]["m_PathID"]]
    donor_bump = objs[tex_envs["_BumpMap"]["m_Texture"]["m_PathID"]]

    bundle_obj = next(o for o in env.objects if o.type.name == "AssetBundle")
    bundle_tree = bundle_obj.read_typetree()
    asset_file = donor_go.assets_file

    # donor icon Texture2D + Sprite for icons/balls/103.png
    donor_icon_tex = donor_icon_sprite = None
    for path_pair in bundle_tree["m_Container"]:
        if path_pair[0] == f"assets/abresources/icons/balls/{DONOR_ICON_ID}.png":
            o = objs[path_pair[1]["asset"]["m_PathID"]]
            if o.type.name == "Texture2D":
                donor_icon_tex = o
            elif o.type.name == "Sprite":
                donor_icon_sprite = o
    if donor_icon_tex is None or donor_icon_sprite is None:
        die("donor icon 103.png (Texture2D+Sprite) not found in bundle container")

    added, manifest_lines = [], []
    for pack_dir, meta in packs:
        slug = meta["slug"]
        name = prefab_name(slug, meta)
        pos, nrm, uv, idx = load_obj(os.path.join(pack_dir, "ball.obj"))
        base_png = os.path.join(pack_dir, "textures/baseColor.png")
        norm_png = os.path.join(pack_dir, "textures/normal.png")
        if not os.path.isfile(base_png):
            die(f"{pack_dir}: textures/baseColor.png missing")

        ids = {role: new_pid(asset_file, f"{slug}:{role}") for role in
               ("go", "transform", "meshfilter", "meshrenderer", "material",
                "mesh", "maintex", "bumptex", "icontex", "iconsprite")}
        donor_of = {"go": donor_go, "transform": comp["Transform"],
                    "meshfilter": comp["MeshFilter"], "meshrenderer": comp["MeshRenderer"],
                    "material": donor_mat, "mesh": donor_mesh,
                    "maintex": donor_main, "bumptex": donor_bump,
                    "icontex": donor_icon_tex, "iconsprite": donor_icon_sprite}
        clones = {role: clone_object(donor_of[role], pid) for role, pid in ids.items()}
        old_of = {role: donor_of[role].path_id for role in ids}
        mapping = {old_of[r]: ids[r] for r in ids}

        # textures first (parsed-object API handles re-encoding)
        for role, png in (("maintex", base_png), ("bumptex", norm_png)):
            if role == "bumptex" and not os.path.isfile(png):
                continue
            t = clones[role].read()
            t.m_Name = f"{name}_{role}"
            t.set_image(Image.open(png).convert("RGBA"))
            t.save()
        icon_path = os.path.join(pack_dir, "icon.png")
        icon_img = (Image.open(icon_path).convert("RGBA") if os.path.isfile(icon_path)
                    else render_icon(pos, nrm, uv, idx, base_png))
        t = clones["icontex"].read()
        t.m_Name = str(next_id)
        t.set_image(icon_img)
        t.save()

        # typetree objects
        tree = clones["mesh"].read_typetree()
        clones["mesh"].save_typetree(pack_mesh(tree, pos, nrm, uv, idx, f"{name}Mesh"))

        tree = clones["material"].read_typetree()
        tree["m_Name"] = name
        replace_ppids(tree, {old_of["maintex"]: ids["maintex"], old_of["bumptex"]: ids["bumptex"]})
        clones["material"].save_typetree(tree)

        for role in ("transform", "meshfilter", "meshrenderer", "iconsprite"):
            tree = clones[role].read_typetree()
            replace_ppids(tree, mapping)
            if role == "transform":
                tree["m_LocalPosition"] = {"x": 0.0, "y": 0.0, "z": 0.0}
                tree["m_LocalScale"] = {"x": 1.0, "y": 1.0, "z": 1.0}
            if role == "iconsprite":
                tree["m_Name"] = str(next_id)
            clones[role].save_typetree(tree)

        tree = clones["go"].read_typetree()
        replace_ppids(tree, mapping)
        tree["m_Name"] = name
        clones["go"].save_typetree(tree)

        # container + preload registrations
        preload = bundle_tree["m_PreloadTable"]
        prefab_ppids = [ids[r] for r in ("go", "transform", "meshfilter", "meshrenderer",
                                         "material", "mesh", "maintex", "bumptex")]
        start = len(preload)
        preload += [{"m_FileID": 0, "m_PathID": p} for p in prefab_ppids]
        bundle_tree["m_Container"].append(
            [f"assets/abresources/balls/{name.lower()}.prefab",
             {"preloadIndex": start, "preloadSize": len(prefab_ppids),
              "asset": {"m_FileID": 0, "m_PathID": ids["go"]}}])
        start = len(preload)
        preload += [{"m_FileID": 0, "m_PathID": ids["icontex"]},
                    {"m_FileID": 0, "m_PathID": ids["iconsprite"]}]
        for pid in (ids["icontex"], ids["iconsprite"]):
            bundle_tree["m_Container"].append(
                [f"assets/abresources/icons/balls/{next_id}.png",
                 {"preloadIndex": start, "preloadSize": 2,
                  "asset": {"m_FileID": 0, "m_PathID": pid}}])

        ball_el = ET.SubElement(root, "Ball")
        ET.SubElement(ball_el, "id").text = str(next_id)
        ET.SubElement(ball_el, "coins").text = str(
            a.coins if a.coins is not None else meta.get("shopSlot", {}).get("price", 600))
        ET.SubElement(ball_el, "ballName").text = name
        added.append({"id": next_id, "ballName": name, "slug": slug,
                      "coins": int(ball_el.findtext("coins")),
                      "verts": len(pos), "faces": len(idx) // 3})
        manifest_lines += [f"- Assets/ABResources/balls/{name}.prefab",
                           f"- Assets/ABResources/icons/balls/{next_id}.png"]
        print(f"  + id {next_id}: {name} ({len(pos)} verts, {len(idx)//3} faces, "
              f"{ball_el.findtext('coins')} coins)")
        next_id += 1

    bundle_obj.save_typetree(bundle_tree)

    # ---- 3. write patched bundle + data ------------------------------------- #
    print("Saving patched abresources (LZMA/original packing) …")
    out_bundle_dir = os.path.join(a.out, "Android/MyAssetBundles")
    os.makedirs(out_bundle_dir, exist_ok=True)
    env.save(pack="original", out_path=out_bundle_dir)

    print("Saving patched data.unity3d …")
    balls_asset.m_Script = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
                            + ET.tostring(root, encoding="unicode"))
    balls_asset.save()
    out_data_dir = os.path.join(a.out, "bin/Data")
    os.makedirs(out_data_dir, exist_ok=True)
    env_data.save(pack="original", out_path=out_data_dir)

    if os.path.isfile(manifest_path):
        text = open(manifest_path).read()
        text = text.replace("Dependencies: []",
                            "\n".join(manifest_lines) + "\nDependencies: []", 1)
        open(os.path.join(out_bundle_dir, "abresources.manifest"), "w").write(text)

    json.dump({"addedBalls": added}, open(os.path.join(a.out, "patch_manifest.json"), "w"), indent=2)
    print(f"\n✓ Patched game data written to {a.out}/")
    print("  Next: put these files back into base.apk at the same paths")
    print("  (assets/bin/Data/data.unity3d, assets/Android/MyAssetBundles/*),")
    print("  re-sign the bundle, install. See README 'Putting balls in the game'.")
    print("  VERIFY before installing: python3 tools/verify_patch.py " + a.out)


if __name__ == "__main__":
    main()
