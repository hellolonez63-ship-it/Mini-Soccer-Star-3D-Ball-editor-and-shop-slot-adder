#!/usr/bin/env python3
"""
inspect_apk.py — Point this at your Mini Soccer Star base APK, or at an
.apkm / .apks / .xapk bundle, and it tells you where the balls and shop
data actually live inside it, so the converted ball packs land in the
right place instead of guessing.

.apkm (APKMirror), .apks and .xapk files are just a zip of APKs: a
base.apk plus config splits (arm64, density, language…).  This tool opens
the bundle AND every APK inside it.  Pure standard library.

Usage:
    python3 tools/inspect_apk.py com.touch2goal.soccer_1.90_apkmirror.com.apkm
    python3 tools/inspect_apk.py MiniSoccerStar.apk --json report.json
"""
import argparse, io, json, re, zipfile

BALL_RE = re.compile(r"ball|shop|store|item|catalog|addressable", re.I)
UNITY_MARKERS = ("assets/bin/Data/Managed", "lib/arm64-v8a/libil2cpp.so",
                 "lib/armeabi-v7a/libil2cpp.so", "assets/bin/Data/data.unity3d",
                 "assets/aa/catalog.json", "classes.dex")


def inspect_names(label, names):
    markers = [m for m in UNITY_MARKERS if any(n.startswith(m) or n == m for n in names)]
    engine = ("Unity (Il2Cpp)" if any("il2cpp" in m for m in markers)
              else "Unity (Mono)" if markers else "unknown — no Unity markers found")
    return {
        "apk": label, "fileCount": len(names), "engineGuess": engine,
        "unityMarkersFound": markers,
        "dexFiles": [n for n in names if re.fullmatch(r"classes\d*\.dex", n)],
        "ballShopAddressablesCandidates": sorted(n for n in names if BALL_RE.search(n)),
        "bundles": sorted(n for n in names if n.endswith((".bundle", ".unity3d", ".assets"))),
        "addressablesFolder": sorted(n for n in names if n.startswith("assets/aa/"))[:50],
    }


def inspect_zip(z, label):
    """inspect one APK zip; if it is a bundle of APKs, inspect each member."""
    names = z.namelist()
    nested = [n for n in names if n.lower().endswith(".apk")]
    if not nested:
        return [inspect_names(label, names)], None
    reports = []
    info = None
    for extra in ("info.json", "APKM_installer.json", "manifest.json"):
        if extra in names:
            try:
                info = json.loads(z.read(extra))
            except Exception:
                info = None
    for member in nested:
        try:
            inner = zipfile.ZipFile(io.BytesIO(z.read(member)))
            reports.append(inspect_names(member, inner.namelist()))
        except Exception as e:
            reports.append({"apk": member, "error": f"could not open nested APK: {e}"})
    return reports, info


def print_report(r):
    if "error" in r:
        print(f"\nAPK: {r['apk']}  —  {r['error']}")
        return
    print(f"\nAPK: {r['apk']}  ({r['fileCount']} files)\nEngine guess: {r['engineGuess']}")
    if r["dexFiles"]:
        print(f"Code: {', '.join(r['dexFiles'])}")
    interesting = r["ballShopAddressablesCandidates"]
    print(f"— Ball / shop / catalog candidates ({len(interesting)}) —")
    for n in interesting[:80]:
        print(f"  {n}")
    if len(interesting) > 80:
        print(f"  … and {len(interesting) - 80} more (see --json report)")
    print(f"— Unity bundles ({len(r['bundles'])}) —")
    for n in r["bundles"][:40]:
        print(f"  {n}")
    if r["addressablesFolder"]:
        print(f"— Addressables folder (assets/aa, {len(r['addressablesFolder'])} shown) —")
        for n in r["addressablesFolder"][:20]:
            print(f"  {n}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk", help="base .apk, or bundle .apkm / .apks / .xapk")
    ap.add_argument("--json", help="also write the full report to this JSON file")
    a = ap.parse_args()

    try:
        z = zipfile.ZipFile(a.apk)
    except Exception as e:
        raise SystemExit(f"Could not open {a.apk} as a zip/APK/APKM: {e}")

    reports, bundle_info = inspect_zip(z, a.apk)
    if len(reports) > 1 or bundle_info:
        print(f"Bundle: {a.apk} — {len(reports)} APK(s) inside"
              + (f" (bundle info: {json.dumps(bundle_info)[:200]})" if bundle_info else ""))
    for r in reports:
        print_report(r)

    flat = [c for r in reports for c in r.get("ballShopAddressablesCandidates", [])]
    if a.json:
        json.dump({"source": a.apk, "bundleInfo": bundle_info, "apks": reports},
                  open(a.json, "w"), indent=2)
    print("\nNext steps:")
    if any("catalog" in n.lower() for n in flat):
        print("  1. Addressables catalog found — new balls should be registered there,")
        print("     with their bundle + a new shop entry appended (add_shop_slots.py).")
    print("  2. Open the ball bundle above in AssetStudio/UABEA, import each pack's")
    print("     ball.obj + textures as a NEW ball prefab (do not replace an old one).")
    print("  3. Append the slots with add_shop_slots.py, rebuild/sign every APK in")
    print("     the bundle with the SAME key, then install (bundle: SAI / APKMirror")
    print("     Installer; see README: 'Putting balls in the game').")


if __name__ == "__main__":
    main()
