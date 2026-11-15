#!/usr/bin/env python3
"""CSP-hulpje voor goldfishstudy.app (zie nginx/goldfish-*-csp.conf).

  web-csp.py inject <app-index.html>
      Zet een <meta http-equiv="Content-Security-Policy"> met script-src en de
      sha256-hashes van alle inline scripts in de Flutter-index. Idempotent:
      een bestaande meta van dit script wordt vervangen. De nginx-header voor
      /app/ laat inline scripts door; deze meta beperkt dat tot deze build.

  web-csp.py check-site <site-dir> <goldfish-site-csp.conf>
      Controleert dat elk uitvoerbaar inline script in <site-dir>/*.html een
      hash heeft die in de site-CSP staat. Exit 1 met de ontbrekende hashes.

Inline = <script> zonder src. Scripts met een niet-JS-type (application/ld+json)
voert de browser niet uit; die tellen niet mee.
"""
import base64
import glob
import hashlib
import os
import re
import sys

SCRIPT_RE = re.compile(r"<script(?P<attrs>[^>]*)>(?P<body>.*?)</script>", re.S | re.I)
TYPE_RE = re.compile(r"""type\s*=\s*["']?([^"'\s>]+)""", re.I)
JS_TYPES = {"", "text/javascript", "application/javascript", "module"}
MARK = 'data-goldfish-csp'
META_RE = re.compile(r'\s*<meta http-equiv="Content-Security-Policy"[^>]*' + MARK + r'[^>]*>', re.I)


COMMENT_RE = re.compile(r"<!--.*?-->", re.S)


def inline_hashes(html):
    out = []
    # HTML-commentaar eerst weg: de Flutter-index noemt "<script>" in een
    # commentaar, en dat is voor de browser geen script.
    for m in SCRIPT_RE.finditer(COMMENT_RE.sub("", html)):
        attrs = m.group("attrs")
        if re.search(r"\bsrc\s*=", attrs, re.I):
            continue
        t = TYPE_RE.search(attrs)
        if (t.group(1).lower() if t else "") not in JS_TYPES:
            continue
        digest = hashlib.sha256(m.group("body").encode("utf-8")).digest()
        out.append("sha256-" + base64.b64encode(digest).decode())
    return out


def inject(path):
    html = open(path, encoding="utf-8").read()
    html = META_RE.sub("", html)
    hashes = sorted(set(inline_hashes(html)))
    policy = "script-src 'self' 'wasm-unsafe-eval' " + " ".join(f"'{h}'" for h in hashes) \
        + "; object-src 'none'; base-uri 'self'"
    meta = f'\n  <meta http-equiv="Content-Security-Policy" {MARK} content="{policy}">'
    # Zo vroeg mogelijk in <head>: een meta-CSP geldt alleen voor wat erna komt.
    m = re.search(r"<head[^>]*>", html, re.I)
    if not m:
        sys.exit(f"web-csp: geen <head> in {path}")
    html = html[: m.end()] + meta + html[m.end():]
    open(path, "w", encoding="utf-8").write(html)
    print(f"web-csp: {len(hashes)} inline script(s) gehasht in {path}")


def check_site(site_dir, conf):
    allowed = set(re.findall(r"'(sha256-[A-Za-z0-9+/=]+)'", open(conf, encoding="utf-8").read()))
    missing = {}
    for f in sorted(glob.glob(os.path.join(site_dir, "*.html"))):
        for h in inline_hashes(open(f, encoding="utf-8").read()):
            if h not in allowed:
                missing.setdefault(h, []).append(os.path.basename(f))
    if missing:
        print("web-csp: inline script(s) zonder hash in de site-CSP:", file=sys.stderr)
        for h, files in missing.items():
            print(f"  '{h}'  ({', '.join(files)})", file=sys.stderr)
        print(f"Zet de hash(es) in {conf} (of verplaats het script naar een .js-bestand).",
              file=sys.stderr)
        sys.exit(1)
    print(f"web-csp: alle inline scripts in {site_dir} staan in de site-CSP")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "inject":
        inject(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "check-site":
        check_site(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
