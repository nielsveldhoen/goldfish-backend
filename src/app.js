import "./config/env.js";
import "./config/retention.js"; // valideert de retentie/horizon-invariant bij opstart
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { fileURLToPath } from "node:url";
import { errorLogContext } from "./utils/errorLog.js";

import authRoutes from "./routes/auth.js";
import passwordResetRoutes from "./routes/passwordReset.js";
import verifyEmailRoutes from "./routes/verifyEmail.js";
import deckRoutes from "./routes/decks.js";
import cardRoutes from "./routes/cards.js";
import cardSplitRoutes from "./routes/cardSplit.js";
import cardRestoreRoutes from "./routes/cardRestore.js";
import reviewRoutes from "./routes/review.js";
import syncRoutes from "./routes/sync.js";
import statsRoutes from "./routes/stats.js";
import contactRoutes from "./routes/contacts.js";
import inviteRoutes from "./routes/invites.js";
import flagRoutes, { isModerator } from "./routes/flags.js";
import accountRoutes from "./routes/account.js";
import adminModerationRoutes from "./routes/adminModeration.js";
import confirmRestoreRoutes from "./routes/confirmRestore.js";
import { mediaAccess } from "./utils/mediaLock.js";
import subscriptionRoutes from "./routes/subscriptions.js";
import shareRoutes from "./routes/shares.js";
import groupRoutes from "./routes/groups.js";
import examRoutes from "./routes/exams.js";
import aiRoutes from "./routes/ai.js";
import knowledgeRoutes from "./routes/knowledge.js";
import insightRoutes from "./routes/insight.js";
import aiInstructionRoutes from "./routes/aiInstructions.js";
import answerCheckRoutes from "./routes/answerCheck.js";
import speechLabRoutes from "./routes/speechLab.js";
import topoRoutes from "./routes/topo.js";
import adminRoutes from "./routes/admin.js";
import srsRoutes from "./routes/srs.js";
import mediaRoutes from "./routes/media.js";
import translationRoutes from "./routes/translations.js";
import { MEDIA_DIR } from "./config/media.js";
import { assertAiConfig } from "./utils/aiProvider.js";
import { requireClientVersion, minClientBuild } from "./middleware/clientVersion.js";
import { apiLimiter, apiIpLimiter } from "./middleware/limiters.js";
import { securityEvent, clientIp } from "./utils/securityLog.js";

// AI-configuratie bij opstart afdwingen: een onbekende driver, of het eigen
// abonnement (claude-cli) in productie, is een configuratiefout — niet iets
// om pas bij de eerste call te ontdekken.
try {
  assertAiConfig();
} catch (err) {
  console.error(`Config invariant violated: ${err.message}`);
  process.exit(1);
}

const app = express();

// TRUST_PROXY = aantal vertrouwde proxy-hops vóór de app (Caddy op dezelfde
// machine: 1). Alléén zetten wanneer de app daadwerkelijk achter die proxy
// zit: staat de poort rechtstreeks open naar het netwerk, dan zou een client
// met een zelfverzonnen X-Forwarded-For-header anders per request een ander
// "IP" claimen en zo de rate limiter op /auth omzeilen. Default: geen enkele
// proxy vertrouwen (express-rate-limit telt dan op het echte socket-adres).
const trustProxy = Number(process.env.TRUST_PROXY) || 0;
if (trustProxy > 0) app.set("trust proxy", trustProxy);

// Eerst: elke fout die tijdens een request gelogd wordt, krijgt methode, pad
// en gebruiker mee in het foutlogboek (utils/errorLog.js).
app.use(errorLogContext);
app.use(helmet());

// CORS — alleen relevant voor de browser (Flutter web). De native apps
// (Android/iOS/Windows) doen geen preflight en worden hier niet geraakt.
//
// We reflecteren de toegestane origin terug i.p.v. "*", zodat het ook klopt
// als er ooit credentials (cookies) bijkomen. JWT zit nu in de Authorization-
// header — dat is géén "credentialed" request, dus Allow-Credentials is niet
// nodig.
//
// Toegestaan: elke localhost/127.0.0.1-origin (de Flutter web-dev-server kiest
// elke run een willekeurige poort), plus de expliciete productie-origins uit
// CORS_ORIGINS (komma-gescheiden). Requests zonder Origin-header (native apps,
// curl, server-to-server) worden altijd doorgelaten.
const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true); // native app / curl: geen Origin
    if (LOCALHOST_ORIGIN.test(origin)) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false); // niet toegestaan: geen CORS-headers, browser blokkeert
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Client-Build"],
};

app.use(cors(corsOptions));
// Preflight (OPTIONS) voor álle routes expliciet afhandelen.
app.options(/.*/, cors(corsOptions));

// Een AI-job mag een foto meekrijgen (base64, tot 5 MB, zie ai/jobImages.js).
// Die body leest de route zelf, met een ruimere grens en pas ná de controle
// van het token — zo kan niemand zonder account 8 MB laten inlezen.
export const AI_JOBS_PATH = "/v2/ai/jobs";
// Idem voor de topo-editor: een deck vol kaartvormen (routes/topo.js).
export const TOPO_DECKS_RE = /^\/v2\/topo\/decks(\/[^/]+)?$/;
export const TOPO_COLLECTION_PATH = "/v2/topo/collection";
const jsonDefault = express.json({ limit: "1mb" });
app.use((req, res, next) =>
  (req.method === "POST" && req.path === AI_JOBS_PATH)
    || ((req.method === "POST" || req.method === "PUT") && TOPO_DECKS_RE.test(req.path))
    || (req.method === "POST" && req.path === TOPO_COLLECTION_PATH)
    ? next() : jsonDefault(req, res, next));
// Alleen voor het wachtwoord-reset-browserformulier (POST /auth/reset-password).
app.use(express.urlencoded({ extended: false, limit: "10kb" }));

// Request-log zonder query string: die kan tokens bevatten (/auth/verify-email, /ws).
app.use((req, _res, next) => {
  const path = req.originalUrl.split("?")[0];
  console.log(`[${new Date().toISOString()}] ${req.method} ${path}`);
  next();
});

// routes — één router met één naamset (remote/core/stable/recent).
const api = express.Router();
api.use("/auth", authRoutes);
// shareRoutes definieert o.a. GET /decks/public en moet daarom vóór het
// decks-router gemount worden (anders matcht GET /decks/:id "public" als id).
api.use(shareRoutes);
// Idem voor /decks/:id/knowledge.
api.use(knowledgeRoutes);
api.use("/decks", deckRoutes);
api.use("/cards", cardSplitRoutes);
api.use("/cards", cardRestoreRoutes);
api.use("/cards", cardRoutes);
api.use("/review", reviewRoutes);
api.use("/sync", syncRoutes);
api.use("/stats", statsRoutes);
api.use("/contacts", contactRoutes);
// Uitnodigingslinks, eventueel met decks (migratie 063).
api.use("/invites", inviteRoutes);
api.use("/flags", flagRoutes);
// Mijn account is geblokkeerd: waarom, en deblokkade aanvragen (067).
api.use("/account", accountRoutes);
api.use("/groups", groupRoutes);
api.use("/exams", examRoutes);
api.use("/subscriptions", subscriptionRoutes);
api.use("/ai/instructions", aiInstructionRoutes);
api.use("/ai", answerCheckRoutes);
api.use("/ai", aiRoutes);
api.use("/insight", insightRoutes);
// SRS v5: parameterblok per gebruiker en alle logs voor de fit in de app.
api.use("/srs", srsRoutes);
// Spraak-testlab: alleen het developer-account (404 voor de rest).
api.use("/speech-lab", speechLabRoutes);
// Topo-editor: topografie-decks in één keer opslaan (TOPOGRAFIE_PLAN.md).
api.use("/topo", topoRoutes);
// Eigen foto's en geluid uploaden (migratie 054).
api.use("/media", mediaRoutes);
api.use("/translations", translationRoutes);
// Beheer: alleen ADMIN_USERS (standaard niels), 404 voor de rest.
api.use("/admin", adminRoutes);
api.use("/admin/moderation", adminModerationRoutes);

// Open discovery-endpoint: nooit achter de client-versiegate, zodat een te oude
// client hier kan zien dat hij moet updaten (min_client_build = vereiste
// Flutter buildNumber).
app.get("/version", async (req, res) => {
  let minBuild = 0;
  try {
    minBuild = await minClientBuild();
  } catch (err) {
    console.error("/version: config-lookup mislukt", err);
  }
  res.json({ versions: ["v2"], latest: "v2", min: "v2", min_client_build: minBuild });
});

app.get("/", (req, res) => {
  res.send("Goldfish API running 🐟");
});

// Foto's en geluid op kaarten (migratie 053, WIKIDATA_DECKS_PLAN.md Deel A).
// De bestandsnaam is de sha256 van de inhoud, dus de cache mag eeuwig gelden.
// Openbaar (zonder token): <img>/<audio> op web kunnen geen Authorization-
// header meesturen. Ook eigen uploads (migratie 054) staan hier: de naam is
// een sha256 van de inhoud en dus niet te raden.
// Cross-Origin-Resource-Policy: de webapp draait op een ander domein dan de
// API, en helmet zet standaard same-origin.
export { MEDIA_DIR };
const MEDIA_NAME = /^\/[0-9a-f]{64}\.(webp|jpg|m4a)$/;
app.use("/media", (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).end();
  if (!MEDIA_NAME.test(req.path)) return res.status(404).end();
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  // Bestanden van geblokkeerde decks: alleen met een sleutel (mediaLock.js).
  mediaAccess(req.path.slice(1, 65), req.query.k, isModerator).then((access) => {
    if (access === "denied") {
      res.setHeader("Cache-Control", "no-store");
      return res.status(404).end();
    }
    res.locals.privateMedia = access === "private";
    next();
  }, next);
}, express.static(MEDIA_DIR, {
  immutable: true,
  maxAge: "365d",
  setHeaders: (res) => {
    if (res.locals.privateMedia) res.setHeader("Cache-Control", "private, no-store");
  },
  index: false,
  dotfiles: "deny",
}), (req, res) => res.status(404).end());

// Wachtwoord-reset en e-mailverificatie (browser-flows): de link uit de mail
// opent in een browser, die geen X-Client-Build meestuurt — daarom buiten /v2
// en buiten de versiegate, net als /version.
//
// Referrer-Policy same-origin i.p.v. helmets no-referrer: bij no-referrer
// stuurt de browser bij het POST-formulier `Origin: null`, en Caddy (tailnet-
// testomgeving, thuis/gen-caddyfile.py) weigert elke Origin die niet van
// *.home.veldhoen.me is met een 403 — de bevestigknop gaf dan "Access denied"
// en het account bleef onbevestigd (14-12-2026).
const sameOriginReferrer = (req, res, next) => {
  res.set("Referrer-Policy", "same-origin");
  next();
};
app.use("/auth/reset-password", sameOriginReferrer, passwordResetRoutes);
app.use("/auth/verify-email", sameOriginReferrer, verifyEmailRoutes);
// Herstelverzoek van een verwijderd account bevestigen (067).
app.use("/auth/confirm-restore", sameOriginReferrer, confirmRestoreRoutes);

// Alle API-routes zitten onder een expliciet versie-prefix en achter de
// client-versiegate. Nu alleen /v2; een toekomstige versie krijgt een eigen
// mount (bijv. app.use("/v3", apiV3)).
//
// apiLimiter is het vangnet per IP over de hele API (SECURITY_PLAN 2.3); de
// strengere limiters per route (auth, join, publieke zoek, uitnodigen) staan
// daar los naast.
app.use("/v2", apiIpLimiter, apiLimiter, requireClientVersion, api);

// Sluitstuk: geen enkele fout mag als stack trace of DB-detail bij de client
// belanden (SECURITY_PLAN 1.4). Express 5 vangt ook rejections uit async
// handlers en stuurt ze hierheen; zonder deze handler antwoordt Express met een
// HTML-pagina die in development de stack bevat.
//
// Het enige geval dat de client écht moet kunnen onderscheiden is een te grote
// body: die komt van body-parser met status 413 (of 400 bij kapotte JSON), en
// een client die dat als "server stuk" leest, blijft eindeloos hetzelfde te
// grote bericht opnieuw sturen.
app.use((err, req, res, _next) => {
  if (res.headersSent) return;

  if (err.type === "entity.too.large") {
    securityEvent("payload_too_large", {
      ip: clientIp(req),
      method: req.method,
      path: req.originalUrl.split("?")[0],
      limit: err.limit,
    });
    return res.status(413).json({ error: "Payload too large" });
  }

  // Onparseerbare of verkeerd-getypeerde JSON: een clientfout, geen serverfout.
  if (err.type === "entity.parse.failed" || err.status === 400) {
    return res.status(400).json({ error: "Invalid request body" });
  }

  console.error("unhandled error:", err);
  res.status(500).json({ error: "Server error" });
});

export default app;
