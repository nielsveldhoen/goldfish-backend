#!/usr/bin/env python3
"""De statische server voor de testrun, met caching uit en een SPA-fallback.

Waarom niet gewoon `python3 -m http.server`: die stuurt alleen `Last-Modified`
en geen `Cache-Control`. Een browser mag een antwoord zonder cache-instructie
dan naar eigen inzicht hergebruiken, en `main.dart.js` heet elke build
hetzelfde. Dan zit je een nieuwe build te testen terwijl je de oude bekijkt —
en dat kost een halve middag voordat je het merkt.

Dit is een testrun: er is geen enkele reden om iets te bewaren. `no-store` zegt
dat ook, en dan is wat je ziet altijd wat er net gebouwd is.

Vier vormen:
  serve_web.py <poort> <app-build>              # app op /
  serve_web.py <poort> <app-build> <site-map>   # site op /, app op /app/
  serve_web.py <poort> <app-build> --geen-site  # app op /app/, de rest → /app/
  serve_web.py <poort> --alleen-site <site-map> <app-adres>  # site op /, /app/ → <app-adres>/app/

De derde is wat dev.sh gebruikt: de app staat net als op productie onder /app/,
maar de landingspagina hoort niet bij de testomgeving. Wie
goldfish.home.veldhoen.me opent, komt dus altijd meteen in de app. De site
zelf lokaal bekijken doe je met test-site-local.sh of de vierde vorm.

De vierde is de preview van de landingspagina (goldfish-site.home.veldhoen.me,
alleen voor Niels; scripts/goldfish-site.service). Hij serveert site/ rechtstreeks:
opslaan en verversen is genoeg. Er draait geen app achter; links naar de app
gaan naar <app-adres>, de testomgeving.

Bug/wens-knop (alleen de derde vorm, dus alleen de testrun van dev.sh): in index.html
komt het script van de todo-knop (~/projects/thuis, AFSPRAKEN §4), voor iedereen van
wie Caddy de Tailscale-login meestuurt (optie `identiteit` voor goldfish in apps.conf).
  - Niels (TODO_KNOP_LOGINS) krijgt het overlay van de agenda: de hele lijst
    Programmeren > Goldfish.
  - Ieder ander krijgt een formulier van hier (melden.html); hij mag niet in de agenda
    en ziet alleen zijn eigen meldingen (GET /_home/meldingen). POST /_home/melding geeft de melding door aan de agenda
    (/api/v1/meldingen) met het service-token van goldfish. Zonder leesbaar token
    (MELDING_TOKEN) is er voor hem geen knop.
De build zelf blijft onaangeroerd; productie (nginx) krijgt de knop dus nooit.

De tweede is de indeling van productie, met dezelfde regels als
nginx/goldfish-site.conf: SPA-fallback onder /app/, 301 van de oude app-paden,
`$uri.html` en een echte 404 voor de site. Zo gedraagt de testrun zich als
goldfishstudy.app en ga je niet ná de deploy pas verschillen ontdekken.
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from email.header import decode_header, make_header
from functools import partial
from io import BytesIO
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlencode, urlsplit


# Topniveau-routes van de app van vóór de verhuizing naar /app/ (zie
# nginx/goldfish-site.conf). Houd die twee gelijk.
OLD_APP_ROUTES = re.compile(
    r"^/(decks|exams|library|groups|contacts|deck|exam|group|review|login)(/|$|\?)")
# Opgeheven sitepagina's (ook in nginx/goldfish-site.conf).
SITE_REDIRECTS = {"/vs-anki": "/#anki", "/vs-anki.html": "/#anki"}
# Wat deploy-web.sh niet meeneemt, hoort hier ook niet zichtbaar te zijn.
SITE_HIDDEN = re.compile(
    r"(^|/)(README\.md|\.git|\.gitignore)(/|$)|\.docx$|/Screenshot_[^/]*$", re.I)


# Todo-knop: het script komt rechtstreeks uit ~/projects/thuis (geen kopie hier).
TODO_KNOP_JS = os.environ.get("TODO_KNOP_JS") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "..",
    "thuis", "homeapp", "homeapp", "static", "todo-knop.js")
TODO_KNOP_LOGINS = set(os.environ.get("TODO_KNOP_LOGINS", "nielsveldhoen@github").split(","))
TODO_KNOP_TAG = b'<script src="/_home/todo-knop.js" data-app="goldfish" defer></script>\n'
# Voor gasten: dezelfde knop, maar met ons eigen formulier erin.
MELD_KNOP_TAG = (b'<script src="/_home/todo-knop.js" data-app="goldfish" data-agenda="zelf" '
                 b'data-pad="/_home/melden" defer></script>\n')
MELDEN_HTML = Path(__file__).resolve().parent / "melden.html"
# Token maken (Niels): sudo ~/projects/thuis/service-token.py goldfish --gebruiker niels
MELDING_TOKEN = Path(os.environ.get("MELDING_TOKEN") or Path.home() / ".config" / "goldfish" / "service-token")
AGENDA_URL = os.environ.get("AGENDA_URL", "http://127.0.0.1:8802")
AGENDA_LOGIN = "nielsveldhoen@github"  # van wie de lijst is
MELDING_MAX_BYTES = 40_000
MELDING_PER_UUR = 30  # per login
_meldingen = {}       # login → tijdstippen van het laatste uur

# De Android-app (frontend/scripts/build-android.sh), alleen voor dezelfde
# logins als de todo-knop: /_android/goldfish.apk en /_android/goldfish.json.
ANDROID_DIR = os.environ.get("GOLDFISH_ANDROID_DIR") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "frontend", "android-dist")
ANDROID_FILES = {
    "/_android/goldfish.apk": ("goldfish.apk", "application/vnd.android.package-archive"),
    "/_android/goldfish.json": ("goldfish.json", "application/json"),
}


class NoCacheHandler(SimpleHTTPRequestHandler):
    app_dir = "."
    site_dir = None   # None: alleen de app, op /
    no_site = False   # True: app op /app/, al het andere stuurt door naar /app/
    app_url = None    # alleen-site: adres waar /app/ naartoe gaat

    def send_head(self):
        if self.no_site:
            return self._send_app_only()
        if self.site_dir is None:
            return self._send_app(self.path)

        path = self.path.split("?", 1)[0]
        if self.app_url:
            if path == "/app" or path.startswith("/app/"):
                return self._redirect(self.app_url + self.path, 302)
            if OLD_APP_ROUTES.match(self.path):
                return self._redirect(self.app_url + "/app" + self.path, 302)
        if path == "/app":
            return self._redirect("/app/")
        if path.startswith("/app/"):
            return self._send_app(self.path[len("/app"):])
        if OLD_APP_ROUTES.match(self.path):
            return self._redirect("/app" + self.path)
        if path in SITE_REDIRECTS:
            return self._redirect(SITE_REDIRECTS[path])
        return self._send_site(path)

    def _send_app_only(self):
        """App onder /app/; de site bestaat hier niet.

        Oude app-paden (/decks, /review, …) gaan naar hun plek onder /app/,
        al het andere (/, /veelgestelde-vragen, …) naar /app/. 302 en geen 301:
        een browser onthoudt een 301, en dan blijft hij doorsturen als je de
        site hier ooit wél wilt zien.
        """
        path = self.path.split("?", 1)[0]
        if path == "/_home/todo-knop.js":
            return self._send_todo_knop()
        if path == "/_home/meldingen":
            return self._send_eigen_meldingen()
        if path == "/_home/melden":
            if not self._melden_ok():
                return self._send_body(404, "text/plain; charset=utf-8", b"Not found")
            return self._send_body(200, "text/html; charset=utf-8", MELDEN_HTML.read_bytes())
        if path in ANDROID_FILES:
            return self._send_android(path)
        if path.startswith("/app/"):
            tag = TODO_KNOP_TAG if self._todo_knop_ok() else MELD_KNOP_TAG if self._melden_ok() else None
            if tag:
                index = self._send_index_met_knop(self.path[len("/app"):], tag)
                if index:
                    return index
            return self._send_app(self.path[len("/app"):])
        if OLD_APP_ROUTES.match(self.path):
            return self._redirect("/app" + self.path, 302)
        return self._redirect("/app/", 302)

    def _send_app(self, path):
        """Onbekend pad? Dan index.html, net als `try_files` op de server.

        De app schrijft zijn routes sinds `useCleanUrls()` in het pad en niet
        meer achter een `#`. Een herlaadactie op /decks vraagt dus een bestand
        op dat niet bestaat. Zonder deze regel geeft de testrun daar een 404
        terwijl het op productie gewoon werkt — precies het soort verschil dat
        je pas na de deploy ontdekt.
        """
        self.directory = self.app_dir
        self.path = path
        fs = self.translate_path(path)
        exists = os.path.exists(fs) and (
            not os.path.isdir(fs) or os.path.exists(os.path.join(fs, "index.html"))
        )
        if not exists:
            self.path = "/index.html"
        return super().send_head()

    def _todo_knop_ok(self):
        return (self.headers.get("Tailscale-User-Login") in TODO_KNOP_LOGINS
                and os.path.isfile(TODO_KNOP_JS))

    def _melden_ok(self):
        """Mag deze bezoeker iets melden: bekend bij Tailscale, en wij kunnen het kwijt."""
        return (bool(self.headers.get("Tailscale-User-Login"))
                and os.path.isfile(TODO_KNOP_JS) and os.access(MELDING_TOKEN, os.R_OK))

    def do_POST(self):
        status, data = self._melding()
        body = json.dumps(data, ensure_ascii=False).encode()
        self.close_connection = True  # een geweigerde body is misschien niet gelezen
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _melding(self):
        if not self.no_site or self.path != "/_home/melding" or not self._melden_ok():
            return 404, {"error": "Niet gevonden"}
        # Alleen vanaf onze eigen pagina: een andere site kan hier niets namens de bezoeker posten.
        origin = urlsplit(self.headers.get("Origin") or "").netloc
        if (not origin or origin != self.headers.get("Host")
                or (self.headers.get("Content-Type") or "").split(";")[0] != "application/json"):
            return 403, {"error": "Niet toegestaan"}
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            size = 0
        if not 0 < size <= MELDING_MAX_BYTES:
            return 413, {"error": "Je melding is te lang"}
        try:
            b = json.loads(self.rfile.read(size))
            label, title = b["label"], str(b["title"]).strip()
            if label not in ("bug", "wens") or not title:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            return 400, {"error": "Vul een korte omschrijving in"}
        login = self.headers["Tailscale-User-Login"]
        nu = time.monotonic()
        recent = [t for t in _meldingen.get(login, []) if nu - t < 3600]
        if len(recent) >= MELDING_PER_UUR:
            return 429, {"error": "Je hebt veel gemeld; probeer het over een uur weer"}
        # Tailscale codeert een naam met accenten als =?utf-8?q?…?=.
        naam = str(make_header(decode_header(self.headers.get("Tailscale-User-Name") or "")))
        try:
            self._agenda("POST", "/api/v1/meldingen", {
                "label": label, "title": title, "notes": str(b.get("notes") or ""), "melder": login,
                "van": f"{naam} ({login})" if naam and naam != login else login, "origin": b.get("origin")})
        except (OSError, ValueError) as e:
            self.log_error("melding doorgeven mislukt: %s", e)
            return 502, {"error": "Versturen lukt nu niet; probeer het later opnieuw"}
        _meldingen[login] = [*recent, nu]
        return 200, {"ok": True}

    def _agenda(self, method, path, body=None):
        """Aanroep van de agenda met ons service-token. URLError is een OSError."""
        req = urllib.request.Request(
            AGENDA_URL + path, method=method, data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json", "X-On-Behalf-Of": AGENDA_LOGIN,
                     "X-Service-Token": MELDING_TOKEN.read_text().strip(),
                     "Tailscale-Node-Name": self.headers.get("Tailscale-Node-Name") or "",
                     "User-Agent": self.headers.get("User-Agent") or ""})
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.load(r)

    def _send_eigen_meldingen(self):
        """Alleen die van de bezoeker zelf: de login komt van Caddy, niet uit het verzoek."""
        if not self._melden_ok():
            return self._send_body(404, "text/plain; charset=utf-8", b"Not found")
        try:
            status, data = 200, self._agenda("GET", "/api/v1/meldingen/eigen?" + urlencode(
                {"melder": self.headers["Tailscale-User-Login"]}))
        except (OSError, ValueError) as e:
            self.log_error("meldingen ophalen mislukt: %s", e)
            status, data = 502, {"error": "Je meldingen laden nu niet"}
        return self._send_body(status, "application/json; charset=utf-8",
                               json.dumps(data, ensure_ascii=False).encode())

    def _send_body(self, status, ctype, body):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        return BytesIO(body if self.command != "HEAD" else b"")

    def _send_todo_knop(self):
        if not (self._todo_knop_ok() or self._melden_ok()):
            return self._send_body(404, "text/plain; charset=utf-8", b"Not found")
        return self._send_body(200, "text/javascript; charset=utf-8", open(TODO_KNOP_JS, "rb").read())

    def _send_android(self, path):
        name, ctype = ANDROID_FILES[path]
        fs = os.path.join(ANDROID_DIR, name)
        if self.headers.get("Tailscale-User-Login") not in TODO_KNOP_LOGINS or not os.path.isfile(fs):
            return self._send_body(404, "text/plain; charset=utf-8", b"Not found")
        body = open(fs, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if name.endswith(".apk"):
            self.send_header("Content-Disposition", 'attachment; filename="goldfish.apk"')
        self.end_headers()
        return BytesIO(body if self.command != "HEAD" else b"")

    def _send_index_met_knop(self, path, tag):
        """index.html van de app met de todo-knop erin, als dit pad op index.html
        uitkomt (zelfde regel als _send_app: een bestaand bestand gaat voor). Anders None."""
        self.directory = self.app_dir
        fs = self.translate_path(path)
        if os.path.isfile(fs) and os.path.basename(fs) != "index.html":
            return None
        html = open(os.path.join(self.app_dir, "index.html"), "rb").read()
        html = html.replace(b"</head>", tag + b"</head>", 1)
        return self._send_body(200, "text/html; charset=utf-8", html)

    def _send_site(self, path):
        """`try_files $uri $uri.html $uri/ =404`, met 404.html als foutpagina."""
        self.directory = self.site_dir
        if not SITE_HIDDEN.search(unquote(path)):
            for candidate in (path, path + ".html"):
                fs = self.translate_path(candidate)
                if os.path.isfile(fs) or (
                        os.path.isdir(fs) and os.path.exists(os.path.join(fs, "index.html"))):
                    self.path = candidate
                    return super().send_head()
        page = os.path.join(self.site_dir, "404.html")
        body = open(page, "rb").read() if os.path.exists(page) else b"Not found"
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        return BytesIO(body if self.command != "HEAD" else b"")

    def _redirect(self, location, status=301):
        self.send_response(status)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()
        return None

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


def main() -> int:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8090
    app_url = None
    no_site = False
    if len(sys.argv) > 2 and sys.argv[2] == "--alleen-site":
        if len(sys.argv) != 5:
            sys.exit("gebruik: serve_web.py <poort> --alleen-site <site-map> <app-adres>")
        directory = site = os.path.abspath(sys.argv[3])
        app_url = sys.argv[4].rstrip("/")
    else:
        directory = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else ".")
        no_site = len(sys.argv) > 3 and sys.argv[3] == "--geen-site"
        site = os.path.abspath(sys.argv[3]) if len(sys.argv) > 3 and not no_site else None
    handler = type("Handler", (NoCacheHandler,),
                   {"app_dir": directory, "site_dir": site, "no_site": no_site,
                    "app_url": app_url})
    handler = partial(handler, directory=directory)
    with ThreadingHTTPServer((os.environ.get("HOST", "127.0.0.1"), port), handler) as server:
        server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
