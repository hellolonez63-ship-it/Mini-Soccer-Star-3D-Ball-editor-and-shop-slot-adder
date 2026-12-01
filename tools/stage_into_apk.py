#!/usr/bin/env python3
"""
stage_into_apk.py — Copy a base APK and stage converted ball packs inside
it under assets/mss_balls/, together with the merged shop_slots.json.

WHAT THIS DOES AND DOES NOT DO — read before use:
  ✓  Produces <out>.unsigned.apk containing:
         assets/mss_balls/<slug>/ball.obj, ball.mtl, textures/*.png, ball.json, icon.png
         assets/mss_balls/shop_slots.json        (slots APPENDED, ids continued)
     Your original APK is never modified.
  ✗  It does NOT make the stock game code load those files by itself. A
     closed-source Unity game only shows balls that its bundles/catalog
     know about. To make a staged ball playable you still do the bundle
     step in the README (import the .obj into the ball bundle with
     AssetStudio/UABEA and register the new slot), OR ship this folder
     alongside a loader you control. This script exists so the pack is
     packaged correctly and repeatably — not as 1-click game magic.
  ✗  The output is UNSIGNED. Re-sign before installing:
         zipalign -p 4 out.unsigned.apk out.aligned.apk
         apksigner sign --ks your.keystore out.aligned.apk

Usage:
    python3 tools/stage_into_apk.py base.apk converted/trionda-mexico [...]
      --shop shop.json -o MiniSoccerStar-with-balls.apk
"""
import argparse, json, os, shutil, sys, zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from add_shop_slots import load_shop, slot_key  # reuse the append logic rules


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk", help="base APK (left untouched)")
    ap.add_argument("packs", nargs="+", help="converted pack folder(s) from convert_ball.py")
    ap.add_argument("--shop", help="existing shop config JSON to append the new slots to")
    ap.add_argument("-o", "--out", default="MiniSoccerStar-with-balls.unsigned.apk")
    a = ap.parse_args()

    packs = []
    for p in a.packs:
        bj = os.path.join(p, "ball.json")
        if not os.path.isfile(bj):
            raise SystemExit(f"{p}: no ball.json — run tools/convert_ball.py first")
        packs.append((p, json.load(open(bj))))

    slots, added = [], []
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

    with zipfile.ZipFile(a.apk) as zin, zipfile.ZipFile(a.out, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename.startswith("META-INF/"):
                continue  # old signature would invalidate the new zip anyway
            zout.writestr(item, zin.read(item.filename))
        for pack, meta in packs:
            for root, _dirs, files in os.walk(pack):
                for fn in files:
                    full = os.path.join(root, fn)
                    arc = os.path.join("assets/mss_balls", meta["slug"], os.path.relpath(full, pack))
                    zout.write(full, arc.replace(os.sep, "/"))
                    print(f"  + {arc}")
        if a.shop:
            zout.writestr("assets/mss_balls/shop_slots.json", json.dumps(slots, indent=2))
            print("  + assets/mss_balls/shop_slots.json")

    print(f"\n✓ Wrote {a.out} ({os.path.getsize(a.out)/1e6:.1f} MB), "
          f"{len(added)} new slot(s) staged.")
    print("  UNSIGNED — zipalign + apksigner sign it before installing (see README).")
    print("  Still required for playability: bundle/catalog step in README.")


if __name__ == "__main__":
    main()
