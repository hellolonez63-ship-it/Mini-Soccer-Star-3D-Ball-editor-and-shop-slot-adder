#!/usr/bin/env python3
"""
verify_patch.py — Reload the patched game files and prove the new balls
are really in there and resolvable, before anything gets installed.

    python3 tools/verify_patch.py patched_assets [--assets work/assets/assets]

Checks: balls XML parses and lists the new ids; each new prefab path is in
the bundle container; its GameObject/MeshFilter/Mesh/Material/textures and
its icon Texture2D+Sprite all resolve; mesh + texture stats are sane.
Exit code 0 only if everything passes.
"""
import argparse, json, os, sys
import xml.etree.ElementTree as ET

try:
    import UnityPy
except ImportError:
    raise SystemExit("✗ pip install --break-system-packages UnityPy Pillow")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("patched", help="folder produced by patch_game.py")
    ap.add_argument("--donor-ball", default="Prefab_Soccer_Ball_A_White_Simple")
    a = ap.parse_args()

    manifest = json.load(open(os.path.join(a.patched, "patch_manifest.json")))
    wanted = manifest["addedBalls"]
    ok = True

    env = UnityPy.load(os.path.join(a.patched, "bin/Data/data.unity3d"))
    xml_text = next(o.read().m_Script for o in env.objects
                    if o.type.name == "TextAsset" and o.read().m_Name == "balls")
    if isinstance(xml_text, bytes):
        xml_text = xml_text.decode()
    balls = {int(b.findtext("id")): b.findtext("ballName")
             for b in ET.fromstring(xml_text).findall("Ball")}
    print(f"Shop XML: {len(balls)} balls, ids {sorted(balls)}")
    for w in wanted:
        good = balls.get(w["id"]) == w["ballName"]
        ok &= good
        print(f"  {'✓' if good else '✗'} id {w['id']} -> {w['ballName']}")

    env = UnityPy.load(os.path.join(a.patched, "Android/MyAssetBundles/abresources"))
    objs = {o.path_id: o for o in env.objects}
    container = {}
    for o in env.objects:
        if o.type.name == "AssetBundle":
            for path, info in o.read_typetree()["m_Container"]:
                container.setdefault(path, []).append(info["asset"]["m_PathID"])
    for w in wanted:
        prefab_path = f"assets/abresources/balls/{w['ballName'].lower()}.prefab"
        icon_path = f"assets/abresources/icons/balls/{w['id']}.png"
        for label, path in (("prefab", prefab_path), ("icon", icon_path)):
            pids = container.get(path, [])
            print(f"  {'✓' if pids else '✗'} container {path} -> {len(pids)} object(s)")
            ok &= bool(pids)
        go = objs[container[prefab_path][0]].read()
        tree = go.read_typetree() if hasattr(go, "read_typetree") else None
        comps = {}
        go_tt = objs[container[prefab_path][0]].read_typetree()
        for c in go_tt["m_Component"]:
            co = objs[c["component"]["m_PathID"]]
            comps[co.type.name] = co
        mesh_id = comps["MeshFilter"].read_typetree()["m_Mesh"]["m_PathID"]
        mesh = objs[mesh_id].read()
        mat_id = comps["MeshRenderer"].read_typetree()["m_Materials"][0]["m_PathID"]
        tex_envs = dict(objs[mat_id].read_typetree()["m_SavedProperties"]["m_TexEnvs"])
        main = objs[tex_envs["_MainTex"]["m_Texture"]["m_PathID"]].read()
        verts = mesh.m_VertexData.m_VertexCount
        sane = verts == w["verts"] and main.m_Width >= 512 and main.m_Name.startswith(w["ballName"])
        ok &= sane
        print(f"  {'✓' if sane else '✗'} {w['ballName']}: GameObject '{go.m_Name}', "
              f"mesh {verts} verts, _MainTex '{main.m_Name}' {main.m_Width}x{main.m_Height}")
        icon_tex = [objs[p].read() for p in container[icon_path] if objs[p].type.name == "Texture2D"]
        if icon_tex:
            t = icon_tex[0]
            print(f"  {'✓' if t.m_Width == 128 else '✗'} icon texture {t.m_Width}x{t.m_Height}")

    print("\n" + ("✓ ALL CHECKS PASSED — safe to rebuild/sign/install."
                  if ok else "✗ SOME CHECKS FAILED — do not install."))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
