# Architectuur — Goldfish backend

Hoe de Node-backend is gelaagd en waar nieuwe code hoort. Opzetten en testen
staat in [DEV_SETUP.md](DEV_SETUP.md), deploy in [DEPLOY.md](DEPLOY.md), de
API in [BACKEND_API.md](BACKEND_API.md), migraties in
[migrations/README.md](migrations/README.md). De regels hieronder worden
afgedwongen door `test/architecture.test.js`.

---

## Lagen

```
index.js ── app.js (Express, middleware, mounts onder /v2) ── ws.js (websocket)
                │                                              │
            routes/        HTTP: auth, validatie, antwoord     │
                │                                              │
   queries/ + utils/       SQL en domeinregels                 │
                │                                              │
             db.js (pg pool) ◀─────────────────────────────────┘
```

| Map | Rol |
|---|---|
| `src/index.js` | Opstarten: server, websocket, scheduler. Tests importeren alleen `app.js`, dus geen achtergrondwerk. |
| `src/app.js` | Express-opbouw: helmet, CORS, limiters, `requireClientVersion`, alle routes onder `/v2`. |
| `src/routes/` | Eén bestand per resource. Alleen HTTP. |
| `src/queries/<domein>.js` | **Nieuw.** SQL per domein (`decks`, `cards`, `shares`, ...). Functies krijgen `db` als laatste argument (default `pool`), zodat ze ook in een transactie (`client`) werken. |
| `src/utils/` | Gedeelde domeinregels en hulpfuncties. Een deel doet al SQL (`deckAccess`, `deckBlocks`, `cardDeps`, `quota`, `invites`, ...) en geldt als querymodule; nieuwe SQL gaat toch naar `queries/`. |
| `src/ai/` | AI-jobs (zie hieronder), prompts, drivers. |
| `src/jobs/` | Dagelijkse opruimjobs, gestart door `scheduler.js`. |
| `src/middleware/` | `auth`, `clientVersion`, `entitlements`, `limiters`. |
| `src/config/` | Env en constanten (limieten, prijzen, retentie). Geen logica met I/O. |
| `migrations/` | Genummerde SQL-migraties plus `_down`. Schemawijziging = nieuwe migratie, nooit een bestaande aanpassen. |

## Wat waar hoort

**`routes/`**: authenticatie (`requireAuth`, `requireAdmin`), invoervalidatie
(`utils/validate.js`), statuscodes en JSON-antwoord, het aanroepen van
queries/utils en het uitsturen van websocket-events. Geen SQL.

**`queries/` en `utils/`**: SQL, toegangsregels (wie mag welk deck lezen of
bewerken), rekenregels en transacties. Geen `req`/`res`. Hergebruik de
SQL-fragmenten uit `utils/deckAccess.js` (`canReadDeckSql`, `canEditDeckSql`,
`listableDeckSql`, ...) in plaats van toegangsvoorwaarden opnieuw uit te
schrijven.

**Websocket**: `ws.js` verzorgt verbinding, token-controle en versturen
(`broadcast`, `broadcastDeck`, `broadcastGroup`, `closeUserSockets`). Events
komen uit de routes en uit `ai/jobs.js` en `utils/` (moderatie, uitnodigingen)
nadat de wijziging is vastgelegd; `ws.js` zelf kent geen domeinregels.

**AI-jobs**: een route maakt een rij in `ai_jobs` en roept `enqueueJob` aan
(`ai/jobs.js`); de job draait in-process, meldt voortgang via websocket en
`failInterruptedJobs` ruimt bij opstart onderbroken jobs op. Providers zitten
achter `utils/aiProvider.js` (tests: `AI_PROVIDER=fake`).

**Tests**: `npm test` draait `test/**/*.test.js` tegen de test-DB (zie
DEV_SETUP.md en `test/helpers.js`). `test/architecture.test.js` is een
bronscan en heeft geen database nodig. `test/slow-db.js` zet een trage lijn
tussen de app en de database: gebruik die voor alles wat tegelijk kan gebeuren
(`slow-db-*.test.js`; meer rondes met `SLOW_DB_SEEDS=2,3,4`).

## Regels

1. **Nieuwe SQL komt niet meer in `routes/`.** Zet hem in
   `src/queries/<domein>.js`. De test faalt op elke `pool/db/client.query(`
   en op SQL-templates in `routes/`.
2. **Bestaande overtreders** staan in `KNOWN_SQL_IN_ROUTES` (28 bestanden). De
   lijst mag alleen korter: een nieuwe overtreder faalt, en een opgeloste die
   nog op de lijst staat faalt ook.
3. **Grote routebestanden splitsen.** `flags.js` (~1300 regels) en
   `insight.js` (~1300), daarna `groups.js`, `shares.js`, `ai.js`: bij de
   eerstvolgende grote wijziging opsplitsen per sub-resource, met de SQL naar
   `queries/`.
4. **Lagere lagen kennen routes niet.** `utils/`, `ai/`, `jobs/`, `config/` en
   `middleware/` importeren niets uit `routes/`. Bekende uitzondering:
   `utils/invites.js` haalt `isAdmin` en `GOLDFISH_USER_ID` uit
   `routes/admin.js`; verplaats die naar `utils/`.
5. Verhuis SQL bij het aanraken van een route mee (opruimen in dezelfde
   wijziging), en haal het bestand dan van de KNOWN-lijst.
6. **Vergrendel in vaste volgorde: deck, kaarten, afhankelijkhedengraaf**, het
   deck met `FOR NO KEY UPDATE` (behalve bij verwijderen). Een
   transactie die kaarten verplaatst, verwijdert, splitst of afhankelijk maakt
   begint met `lockDecksOfCards` (`queries/deckLocks.js`), anders ontstaan
   deadlocks.
