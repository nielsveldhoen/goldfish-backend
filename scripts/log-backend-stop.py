#!/usr/bin/env python3
"""Schrijft een onverwachte stop van de backend in het foutlogboek.

Aangeroepen door de backendbewaker in scripts/dev.sh, na elke stop van node:
    log-backend-stop.py <exitcode> <seconden-gedraaid> <wacht-seconden> <backend.log>
Het logboek is ERROR_LOG_FILE (zelfde formaat als src/utils/errorLog.js). Zo
staat ook een stop erin die node zelf niet meer kon loggen (geheugen op,
kill -9), met het staartje van backend.log als context.
"""
import datetime
import json
import os
import sys

rc, up, wait_s, log = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
try:
    with open(log, errors="replace") as f:
        tail = f.read().splitlines()[-30:]
except OSError:
    tail = []
how = f"signaal {rc - 128}" if rc > 128 else f"exit {rc}"
now = datetime.datetime.now(datetime.timezone.utc)
entry = {
    "ts": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    # Een gewone crash heeft node zelf al als "fatal" gelogd (errorLog.js);
    # na een signaal (geheugen op, kill -9) kon dat niet, dan is dit de enige.
    "level": "fatal" if rc > 128 else "error",
    "msg": f"backend gestopt ({how} na {up} s); de bewaker herstart hem over {wait_s} s",
    "stack": "\n".join(tail),
    "source": "bewaker (dev.sh)",
}
with open(os.environ["ERROR_LOG_FILE"], "a") as f:
    f.write(json.dumps(entry, ensure_ascii=False) + "\n")
