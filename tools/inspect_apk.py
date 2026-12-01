#!/usr/bin/env python3
"""
inspect_apk.py — Point this at your Mini Soccer Star base APK/XAPK and it
tells you where the balls and shop data actually live inside it, so the
converted ball packs land in the right place instead of guessing.

An APK is a zip, so this is pure standard library.  It reports:
  * package / engine markers (Unity Il2Cpp or Mono, Addressables catalog)
  * every file whose name mentions ball / shop / store / item
  * the Unity data bundles that will have to carry the new ball meshes
  * the likely shop-config candidates (json / bytes / bundle names)

Usage:
    python3 tools/inspect_apk.py MiniSoccerStar.apk
    python3 tools/inspect_apk.py MiniSoccerStar.apk --json report.json
"""
import argparse, json, re, sys, zipfile

BALL_RE = re.compile(r"ball|shop|store|item|catalog|addressable", re.I)
UNITY_MARKERS = ("assets/bin/Data/Managed", "lib/arm64-v8a/libil2cpp.so",
                 "assets/bin/Data/data.unity3d", "assets/aa/catalog.json",
                 "classes.dex")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk", help="base .apk / .xapk / .apks file")
    ap.add_argument("--json", help="also write the full report to this JSON file")
    a = ap.parse_args()

    try:
        z = zipfile.ZipFile(a.apk)
    except Exception as e:
        raise SystemExit(f"Could not open {a.apk} as a zip/APK: {e}")

    names = z.namelist()
    markers = [m for m in UNITY_MARKERS if any(n.startswith(m) or n == m for n in names)]
    engine = ("Unity (Il2Cpp)" if any("il2cpp" in m for m in markers)
              else "Unity (Mono)" if markers else "unknown — no Unity markers found")
    interesting = sorted(n for n in names if BALL_RE.search(n))
    bundles = sorted(n for n in names if n.endswith((".bundle", ".unity3d", ".assets")))
    dex = [n for n in names if re.fullmatch(r"classes\d*\.dex", n)]

    report = {"apk": a.apk, "fileCount": len(names), "engineGuess": engine,
              "unityMarkersFound": markers, "dexFiles": dex,
              "ballShopAddressablesCandidates": interesting, "bundles": bundles}
    if a.json:
        json.dump(report, open(a.json, "w"), indent=2)

    print(f"APK: {a.apk}  ({len(names)} files)\nEngine guess: {engine}")
    if dex: print(f"Code: {', '.join(dex)}")
    print(f"\n— Ball / shop / catalog candidates ({len(interesting)}) —")
    for n in interesting[:80]:
        print(f"  {n}")
    if len(interesting) > 80:
        print(f"  … and {len(interesting) - 80} more (see --json report)")
    print(f"\n— Unity bundles ({len(bundles)}) —")
    for n in bundles[:40]:
        print(f"  {n}")
    print("\nNext steps:")
    if any("catalog" in n.lower() for n in interesting):
        print("  1. Addressables catalog found — new balls should be registered there,")
        print("     with their bundle + a new shop entry appended (add_shop_slots.py).")
    print("  2. Open the ball bundle above in AssetStudio/UABEA, import each pack's")
    print("     ball.obj + textures as a NEW ball prefab (do not replace an old one).")
    print("  3. Append the slots with add_shop_slots.py, rebuild/sign the APK")
    print("     (see README: 'Putting balls in the game').")


if __name__ == "__main__":
    main()
