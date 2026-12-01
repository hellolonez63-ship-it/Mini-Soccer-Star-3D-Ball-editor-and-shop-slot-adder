#!/usr/bin/env python3
"""
stage_into_apk.py — Copy a base APK (or .apkm/.apks/.xapk bundle) and stage
converted ball packs inside its base.apk under assets/mss_balls/, together
with the merged shop_slots.json.

WHAT THIS DOES AND DOES NOT DO — read before use:
  ✓  For a plain .apk, produces <out>.unsigned.apk containing:
         assets/mss_balls/<slug>/ball.obj, ball.mtl, textures/*.png, ball.json, icon.png
         assets/mss_balls/shop_slots.json        (slots APPENDED, ids continued)
     For a bundle (.apkm/.apks/.xapk), the same files go into the base.apk
     *inside* the bundle; the config splits are copied across unchanged,
     and a new bundle is written.  Your original file is never modified.
  ✗  It does NOT make the stock game code load those files by itself. A
     closed-source Unity game only shows balls that its bundles/catalog
     know about. To make a staged ball playable you still do the bundle
     step in the README (import the .obj into the ball bundle with
     AssetStudio/UABEA and register the new slot), OR ship this folder
     alongside a loader you control.
  ✗  The output is UNSIGNED. For a plain APK:
         zipalign -p 4 out.unsigned.apk out.aligned.apk
         apksigner sign --ks your.keystore out.aligned.apk
     For a bundle, zipalign + sign EVERY .apk inside it (base + all config
     splits) with the SAME keystore, re-zip as .apkm, and install with
     SAI / APKMirror Installer. Android refuses bundles whose splits are
     signed with different keys.

Usage:
    python3 tools/stage_into_apk.py game.apkm converted/trionda-mexico [...]
      --shop shop.json -o MiniSoccerStar-with-balls.apkm
"""
import argparse, io, json, os, sys, zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from add_shop_slots import load_shop, slot_key  # reuse the append logic rules

BUNDLE_SUFFIXES = (".apkm", ".apks", ".xapk")


def build_staged_apk(zin, packs, slots):
    """Return bytes of a copy of APK zip `zin` with the packs staged inside."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename.startswith("META-INF/"):
                continue  # old signature would invalidate the new zip anyway
            zout.writestr(item, zin.read(item.filename))
        for pack, meta in packs:
            for root, _dirs, files in os.walk(pack):
                for fn in files:
                    full = os.path.join(root, fn)
                    arc = os.path.join("assets/mss_balls", meta["slug"],
                                       os.path.relpath(full, pack)).replace(os.sep, "/")
                    zout.write(full, arc)
                    print(f"  + {arc}")
        if slots is not None:
            zout.writestr("assets/mss_balls/shop_slots.json", json.dumps(slots, indent=2))
            print("  + assets/mss_balls/shop_slots.json")
    return buf.getvalue()


def pick_base_apk(members):
    """base.apk if present, else the largest non-config APK in the bundle."""
    apks = [m for m in members if m.lower().endswith(".apk")]
    for m in apks:
        if os.path.basename(m).lower() == "base.apk":
            return m
    non_config = [m for m in apks if not os.path.basename(m).lower().startswith("config.")]
    return (non_config or apks)[0] if apks else None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk", help="base .apk, or bundle .apkm / .apks / .xapk (left untouched)")
    ap.add_argument("packs", nargs="+", help="converted pack folder(s) from convert_ball.py")
    ap.add_argument("--shop", help="existing shop config JSON to append the new slots to")
    ap.add_argument("-o", "--out", help="output file (default derived from input name)")
    a = ap.parse_args()

    packs = []
    for p in a.packs:
        bj = os.path.join(p, "ball.json")
        if not os.path.isfile(bj):
            raise SystemExit(f"{p}: no ball.json — run tools/convert_ball.py first")
        packs.append((p, json.load(open(bj))))

    slots, added = None, []
    if a.shop:
        _root, slots, _key = load_shop(a.shop)
        keys = {slot_key(s) for s in slots} - {None}
        ids = [s["id"] for s in slots if isinstance(s, dict) and isinstance(s.get("id"), int)]
        nxt = (max(ids) + 1) if ids else len(slots) + 1
        for _p, meta in packs:
            if meta["slug"].lower() in keys:
                print(f"  = {meta['slug']}: slot already exists, skipped")
                continue
            slot = dict(meta.get("shopSlot", {}))
            slot.update({"id": nxt, "slug": meta["slug"],
                         "model": f"{meta['slug']}/ball.obj", "icon": f"{meta['slug']}/icon.png"})
            slots.append(slot); added.append(slot); nxt += 1
            print(f"  + NEW shop slot #{slot['id']}: {slot.get('name')}")

    is_bundle = a.apk.lower().endswith(BUNDLE_SUFFIXES)
    out = a.out or (os.path.splitext(a.apk)[0] + ".with-balls.unsigned" +
                    (os.path.splitext(a.apk)[1] if is_bundle else ".apk"))

    with zipfile.ZipFile(a.apk) as zin:
        members = zin.namelist()
        nested = [m for m in members if m.lower().endswith(".apk")]
        if is_bundle or nested:
            base = pick_base_apk(members)
            if not base:
                raise SystemExit(f"{a.apk}: bundle contains no .apk files")
            print(f"Bundle detected — staging into its base APK: {base}")
            staged = build_staged_apk(zipfile.ZipFile(io.BytesIO(zin.read(base))), packs, slots)
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
                for item in zin.infolist():
                    zout.writestr(item, staged if item.filename == base else zin.read(item.filename))
        else:
            with open(out, "wb") as f:
                f.write(build_staged_apk(zin, packs, slots))

    print(f"\n✓ Wrote {out} ({os.path.getsize(out)/1e6:.1f} MB), {len(added)} new slot(s) staged.")
    if is_bundle:
        print("  UNSIGNED BUNDLE — zipalign + apksigner sign EVERY .apk inside it")
        print("  (base + config splits) with the SAME keystore, then install the")
        print("  .apkm with SAI / APKMirror Installer. See README.")
    else:
        print("  UNSIGNED — zipalign + apksigner sign it before installing (see README).")
    print("  Still required for playability: bundle/catalog step in README.")


if __name__ == "__main__":
    main()
