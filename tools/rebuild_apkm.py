#!/usr/bin/env python3
"""
rebuild_apkm.py — Put patched game files back into your .apkm (or .apk).

Takes the ORIGINAL bundle (untouched), swaps these files inside its
base.apk for the patched versions from tools/patch_game.py:
    assets/bin/Data/data.unity3d
    assets/Android/MyAssetBundles/abresources
    assets/Android/MyAssetBundles/abresources.manifest
and writes a new UNSIGNED bundle. Config splits are copied unchanged.

    python3 tools/rebuild_apkm.py game.apkm --patched patched_assets -o game_with_new_balls.apkm

Then sign EVERY .apk inside the bundle (base + all config splits) with
the SAME keystore and install with SAI / APKMirror Installer:
    # unzip the .apkm, then for each .apk inside:
    zipalign -p 4 in.apk out.apk
    apksigner sign --ks my.keystore out.apk
    # re-zip the signed .apks as game_with_new_balls.apkm
Android refuses bundles whose splits carry different signatures.
Originals are never modified.
"""
import argparse, io, os, zipfile

REPLACEMENTS = {
    "bin/Data/data.unity3d": "assets/bin/Data/data.unity3d",
    "Android/MyAssetBundles/abresources": "assets/Android/MyAssetBundles/abresources",
    "Android/MyAssetBundles/abresources.manifest": "assets/Android/MyAssetBundles/abresources.manifest",
}
BUNDLE_SUFFIXES = (".apkm", ".apks", ".xapk")


def rebuild_base_apk(base_bytes, patched_dir):
    buf = io.BytesIO()
    swapped = set()
    with zipfile.ZipFile(io.BytesIO(base_bytes)) as zin, \
         zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
        names = set(zin.namelist())
        for rel, arc in REPLACEMENTS.items():
            src = os.path.join(patched_dir, rel)
            if os.path.isfile(src) and arc not in names:
                raise SystemExit(f"✗ base.apk has no {arc} — wrong game/bundle?")
        for item in zin.infolist():
            if item.filename.startswith("META-INF/"):
                continue  # stale signature
            rel = next((r for r, a in REPLACEMENTS.items() if a == item.filename), None)
            src = os.path.join(patched_dir, rel) if rel else None
            if src and os.path.isfile(src):
                zout.write(src, item.filename)
                swapped.add(item.filename)
                print(f"  ↻ {item.filename}  ({os.path.getsize(src)/1e6:.1f} MB patched)")
            else:
                zout.writestr(item, zin.read(item.filename))
    missing = set(REPLACEMENTS.values()) - swapped
    if missing:
        print(f"  ! not swapped (no patched file provided): {sorted(missing)}")
    return buf.getvalue()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apkm", help="original .apkm/.apks/.xapk (or plain .apk), left untouched")
    ap.add_argument("--patched", default="patched_assets", help="folder from patch_game.py")
    ap.add_argument("-o", "--out", default="game_with_new_balls.apkm")
    a = ap.parse_args()

    with zipfile.ZipFile(a.apkm) as zin:
        members = zin.namelist()
        nested = [m for m in members if m.lower().endswith(".apk")]
        if a.apkm.lower().endswith(BUNDLE_SUFFIXES) or nested:
            base = next((m for m in nested if os.path.basename(m).lower() == "base.apk"), None) \
                   or next((m for m in nested if not os.path.basename(m).lower().startswith("config.")), nested[0])
            print(f"Bundle: patching base APK inside it: {base}")
            new_base = rebuild_base_apk(zin.read(base), a.patched)
            with zipfile.ZipFile(a.out, "w", zipfile.ZIP_DEFLATED) as zout:
                for item in zin.infolist():
                    zout.writestr(item, new_base if item.filename == base else zin.read(item.filename))
        else:
            with open(a.out, "wb") as f:
                f.write(rebuild_base_apk(open(a.apkm, "rb").read(), a.patched))

    print(f"\n✓ Wrote {a.out} ({os.path.getsize(a.out)/1e6:.1f} MB) — UNSIGNED.")
    print("  Sign base + EVERY config split with the SAME keystore (zipalign +")
    print("  apksigner each), re-zip as .apkm if needed, install via SAI /")
    print("  APKMirror Installer. Your original file was not modified.")


if __name__ == "__main__":
    main()
