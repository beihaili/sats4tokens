#!/usr/bin/env python3
"""Patch new-api's compiled console frontend for the EU relay; the `console` nginx serves the result.

new-api has no option for these, so three of the image's JS files are rewritten (templates: new-api
v1.0.0-rc.46, the image the EU relay runs since 2026-11-04; rc.46 shows money in € by itself through
quota_display_type=CUSTOM, but the custom amount is still typed in top-up units):
  - index.<h>.js   UI language = the visitor's own choice (localStorage) or English, never the browser's
                   (fallbackLng is en; upstream would show Chinese to every zh browser).
  - wallet chunk   the "Custom Amount" field is typed and shown in the display currency (€) instead of top-up
                   units (1 unit = €0.1333 at 7.5 units/€): € ÷ rate → whole units, the "Pay" box shows the exact
                   price. Minimum labels too. The rate is the wallet's own priceRatio prop (= Price).
  - hero chunk     home page animation: its made-up "cost $0.00093" line shows € instead of a hard-coded $.
The rc.22 API Keys patch (a "Base URL" copy button) is gone: rc.46 has its own "API Addresses" button.
Patched files get new names (...-eur<sha>.js): Cloudflare and browsers keep /static/js/* for 7 days, so the
original names can't carry new code. nginx swaps the index name in the HTML (sub_filter, console/patch.conf);
the patched index points its chunk map at the patched chunks.

Every replacement must match exactly once. If one doesn't (another new-api image), nothing is patched:
patch.conf is emptied (= the original frontend) and the script exits 1. Re-run after changing NEW_API_IMAGE.
Usage on the server: ./patch-console.py   (reads new-api on 127.0.0.1:8530, writes ./console/)
"""
import hashlib
import os
import re
import subprocess
import sys
import urllib.request

NEWAPI = "http://127.0.0.1:8530"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "console")
SYMBOL = "€"
EUR = "Math.round({}*C*100)/100"  # units → display money, in the wallet component (C = its exchange rate prop)

# (original, patched) — wallet component eC(): c = amount in units, o = set units, O/W = input text, J = minimum,
# C = priceRatio (display money per unit), n = React
WALLET = [
    # input text starts as € and follows c, unless what was typed already means c (so "5" isn't rewritten to "5.07")
    ('[O,W]=(0,n.useState)(c.toString());(0,n.useEffect)(()=>{W(e=>""===e&&0===c?e:c.toString())},[c]);',
     '[O,W]=(0,n.useState)(""+' + EUR.format("c") + ');(0,n.useEffect)(()=>{W(e=>""===e&&0===c||'
     'Math.round((Number.parseFloat(e)||0)/C)===c?e:""+' + EUR.format("c") + ')},[c,C]);'),
    # typed € → nearest whole unit
    ('void((s=Number.parseInt(a)||0)>=0&&o(s))',
     'void((s=Math.round((Number.parseFloat(a)||0)/C))>=0&&o(s))'),
    ('min:J,placeholder:Q("Minimum {{amount}}",{amount:J})',
     'min:' + EUR.format("J") + ',step:"any",placeholder:Q("Minimum {{amount}}",{amount:"' + SYMBOL + '"+'
     + EUR.format("J") + '})'),
    # pay-method buttons below the minimum
    ('r=n?Q("Minimum topup amount: {{amount}}",{amount:s}):void 0,i=n?`${Q("Minimum:")} ${s}`:void 0',
     'r=n?Q("Minimum topup amount: {{amount}}",{amount:"' + SYMBOL + '"+' + EUR.format("s") + '}):void 0,'
     'i=n?`${Q("Minimum:")} ' + SYMBOL + '${' + EUR.format("s") + '}`:void 0'),
]
# home page hero animation (decorative numbers): the hard-coded currency symbol
HERO = [('["$",(3e-5*d.tokens).toFixed(5)]', '["' + SYMBOL + '",(3e-5*d.tokens).toFixed(5)]')]
# async chunks to patch: (name, marker found in exactly one chunk, replacements)
CHUNKS = [("wallet", 'id:"topup-amount"', WALLET), ("hero", "(3e-5*d.tokens).toFixed(5)", HERO)]
INDEX = [('detection:{order:["localStorage","navigator"]', 'detection:{order:["localStorage"]')]


def get(path):
    with urllib.request.urlopen(NEWAPI + path, timeout=30) as r:
        return r.read().decode()


def replace_once(src, pairs, what):
    for old, new in pairs:
        n = src.count(old)
        if n != 1:
            raise SystemExit(f"{what}: expected 1 match, found {n}: {old[:70]}")
        src = src.replace(old, new)
    return src


def write(rel, data):
    path = os.path.join(OUT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        f.write(data)
    os.replace(path + ".tmp", path)


def tag(data):
    return "-eur" + hashlib.sha256(data.encode()).hexdigest()[:8]


def main():
    html = get("/")
    index_name = re.search(r'/static/js/(index\.[0-9a-f]+)\.js', html).group(1)
    index = get(f"/static/js/{index_name}.js")
    # chunk map in the webpack runtime: c.u=e=>"static/js/async/"+e+"."+({1127:"bee1faa10b",...})[e]+".js"
    js_map = re.search(r'"static/js/async/"\+e\+"\."\+\(\{([^}]*)\}\)', index).group(1)
    chunks = dict(re.findall(r'(\d+):"([0-9a-f]+)"', js_map))
    sources = {k: get(f"/static/js/async/{k}.{h}.js") for k, h in chunks.items()}

    patched, index_pairs = {}, list(INDEX)  # patched: file path → content
    for name, marker, pairs in CHUNKS:
        ids = [k for k, src in sources.items() if marker in src]
        if len(ids) != 1:
            raise SystemExit(f"{name} chunk: expected 1 with {marker}, found {len(ids)}")
        cid, old_hash = ids[0], chunks[ids[0]]
        src = replace_once(sources[cid], pairs, name)
        new_hash = old_hash + tag(src)
        patched[f"static/js/async/{cid}.{new_hash}.js"] = src
        index_pairs.append((f'{cid}:"{old_hash}"', f'{cid}:"{new_hash}"'))  # chunk map entry
        print(f"{name} chunk {cid} → {new_hash}")
    index = replace_once(index, index_pairs, "index")
    index_new = index_name + tag(index)

    # files first, then the HTML switch; old patched files stay (an open tab may still load them)
    for rel, data in patched.items():
        write(rel, data)
    write(f"static/js/{index_new}.js", index)
    write("patch.conf", f"# written by patch-console.py: HTML loads the patched index\n"
                        f"sub_filter '/static/js/{index_name}.js' '/static/js/{index_new}.js';\n")
    print(f"console patched: {index_name} → {index_new}")


if __name__ == "__main__":
    try:
        main()
    except BaseException as e:  # incl. SystemExit from a failed match: serve the original frontend
        write("patch.conf", "# patch-console.py failed: original frontend\n")
        print(f"console NOT patched (original frontend served): {e}", file=sys.stderr)
        sys.exit(1)
    # reload nginx if it runs (it re-reads patch.conf); before the first `up` there is nothing to reload
    subprocess.run(["docker", "exec", "cashu-demo-console", "nginx", "-s", "reload"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
