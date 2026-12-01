#!/usr/bin/env python3
"""
add_shop_slots.py — APPEND new ball shop slots to a shop config.

This is the "shop slot adder" half of the project.  It never overwrites,
renumbers, or deletes an existing slot:

  * every new ball gets id = (largest existing numeric id) + 1, +2, ...
  * a ball whose slug is already in the shop is skipped (not duplicated)
  * the original file is left untouched; a merged copy is written out

Recognised shop-file shapes (all common in Unity games):
    [ {...}, {...} ]                      a bare list of slots
    { "balls": [ ... ] }                  dict with a list under a known key
    { "shop": [...] } / { "items": [...] } / { "slots": [...] }

Usage:
    python3 tools/add_shop_slots.py shop.json converted/trionda-mexico converted/fussballliebe-...
    python3 tools/add_shop_slots.py shop.json converted/*/  --price 750 --rarity legendary
    python3 tools/add_shop_slots.py shop.json converted/trionda-mexico --dry-run
"""
import argparse, json, os, sys

LIST_KEYS = ("balls", "shop", "items", "slots", "products")


def load_shop(path):
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, list):
        return data, data, None
    if isinstance(data, dict):
        for k in LIST_KEYS:
            if isinstance(data.get(k), list):
                return data, data[k], k
    raise SystemExit(f"{path}: could not find a slot list — expected a JSON list "
                     f"or an object with one of {LIST_KEYS}")


def slot_key(slot):
    for k in ("slug", "id_name", "key", "name"):
        if isinstance(slot, dict) and slot.get(k):
            return str(slot[k]).lower()
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("shop", help="existing shop config JSON")
    ap.add_argument("packs", nargs="+", help="converted ball pack folder(s) containing ball.json")
    ap.add_argument("-o", "--out", help="merged output (default: <shop>.with-new-balls.json)")
    ap.add_argument("--price", type=int, help="override price for all new slots")
    ap.add_argument("--currency", choices=("coins", "gems"), help="override currency")
    ap.add_argument("--rarity", help="override rarity, e.g. common/rare/epic/legendary")
    ap.add_argument("--dry-run", action="store_true", help="show what would be added, write nothing")
    a = ap.parse_args()

    root, slots, key = load_shop(a.shop)
    existing_keys = {slot_key(s) for s in slots} - {None}
    int_ids = [s["id"] for s in slots if isinstance(s, dict) and isinstance(s.get("id"), int)]
    next_id = (max(int_ids) + 1) if int_ids else len(slots) + 1

    added = []
    for pack in a.packs:
        meta_path = os.path.join(pack, "ball.json")
        if not os.path.isfile(meta_path):
            print(f"  ! skipped {pack} (no ball.json — run convert_ball.py first)", file=sys.stderr)
            continue
        meta = json.load(open(meta_path))
        slug = meta["slug"]
        if slug.lower() in existing_keys:
            print(f"  = {slug}: already has a shop slot, skipped (never duplicated)")
            continue
        slot = dict(meta.get("shopSlot", {}))
        slot.update({"id": next_id, "slug": slug,
                     "model": f"{slug}/ball.obj", "icon": f"{slug}/icon.png"})
        if a.price is not None: slot["price"] = a.price
        if a.currency: slot["currency"] = a.currency
        if a.rarity: slot["rarity"] = a.rarity
        slots.append(slot)
        existing_keys.add(slug.lower())
        added.append(slot)
        print(f"  + NEW slot #{next_id}: {slot.get('name', slug)} "
              f"({slot.get('price')} {slot.get('currency')}, {slot.get('rarity')})")
        next_id += 1

    if not added:
        print("Nothing new to add.")
        return
    if a.dry_run:
        print(f"Dry run: {len(added)} slot(s) would be appended to {a.shop}. Nothing written.")
        return
    out = a.out or (os.path.splitext(a.shop)[0] + ".with-new-balls.json")
    with open(out, "w") as f:
        json.dump(root, f, indent=2)
    manifest = {"addedSlots": added, "baseShop": os.path.basename(a.shop),
                "totalSlotsAfter": len(slots)}
    with open(os.path.join(os.path.dirname(out) or ".", "added_slots_manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"✓ {len(added)} NEW slot(s) appended — {a.shop} untouched, merged file: {out}")
    print(f"  Shop now has {len(slots)} slots. See added_slots_manifest.json next to it.")


if __name__ == "__main__":
    main()
