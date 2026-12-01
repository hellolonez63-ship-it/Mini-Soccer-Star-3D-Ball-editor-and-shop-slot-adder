#!/usr/bin/env python3
"""
set_ball_prices.py — Change ball prices in the real game data.

Prices live in the "balls" TextAsset (XML) inside data.unity3d:
    <Ball><id>103</id><coins>600</coins><ballName>EuroCupBall</ballName></Ball>

    # every ball free:
    python3 tools/set_ball_prices.py patched_assets/bin/Data/data.unity3d --coins 0 -o free_assets
    # only some balls:
    python3 tools/set_ball_prices.py data.unity3d --set 110=0 --set 111=250 -o free_assets

Input is never modified; the patched data.unity3d is written to <out>/.
Requires: pip install --break-system-packages UnityPy Pillow
"""
import argparse, os, sys
import xml.etree.ElementTree as ET

try:
    import UnityPy
except ImportError:
    raise SystemExit("✗ pip install --break-system-packages UnityPy Pillow")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("data", help="data.unity3d (e.g. patched_assets/bin/Data/data.unity3d)")
    ap.add_argument("--coins", type=int, help="set this price for ALL balls")
    ap.add_argument("--set", action="append", default=[], metavar="ID=COINS",
                    help="set a price for one ball id (repeatable, overrides --coins)")
    ap.add_argument("-o", "--out", default="free_assets", help="output folder")
    a = ap.parse_args()
    if a.coins is None and not a.set:
        raise SystemExit("✗ give --coins N and/or --set ID=COINS")
    overrides = {}
    for pair in a.set:
        k, _, v = pair.partition("=")
        overrides[int(k)] = int(v)

    env = UnityPy.load(a.data)
    asset = None
    for o in env.objects:
        if o.type.name == "TextAsset":
            d = o.read()
            if d.m_Name == "balls":
                asset = d
                break
    if asset is None:
        raise SystemExit('✗ TextAsset "balls" not found — wrong data.unity3d?')

    xml_text = asset.m_Script
    if isinstance(xml_text, bytes):
        xml_text = xml_text.decode("utf-8")
    root = ET.fromstring(xml_text)
    changed = 0
    for ball in root.findall("Ball"):
        bid = int(ball.findtext("id"))
        if bid in overrides:
            new = overrides[bid]
        elif a.coins is not None:
            new = a.coins
        else:
            continue
        old = ball.findtext("coins")
        if old != str(new):
            ball.find("coins").text = str(new)
            changed += 1
        print(f"  id {bid:>3}  {ball.findtext('ballName'):<40} {old} -> {new} coins")

    asset.m_Script = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
                      + ET.tostring(root, encoding="unicode"))
    asset.save()
    os.makedirs(a.out, exist_ok=True)
    env.save(pack="original", out_path=a.out)
    print(f"\n✓ {changed} price(s) changed -> {a.out}/data.unity3d (input untouched)")


if __name__ == "__main__":
    main()
