// Alle rate limiters op één plek (SECURITY_PLAN.md fase 2 + 4.1).
//
// Ze stonden eerst verspreid over de route-bestanden. Centraal heeft twee
// voordelen: je ziet in één oogopslag wat er beschermd is en met welk budget,
// en elke limiet-hit loopt door dezelfde handler — die hem als security-event
// logt (4.1). Een limiter die stilletjes vuurt, vertelt je niets over wie er
// aan het rammen is.
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import jwt from "jsonwebtoken";
import { securityEvent, clientIp } from "../utils/securityLog.js";

const WINDOW_MS = 15 * 60 * 1000;

// Gedeelde handler: log de hit en geef het standaardantwoord.
function limitHandler(name, message) {
  return (req, res) => {
    securityEvent("rate_limit_hit", {
      limiter: name,
      ip: clientIp(req),
      user_id: req.user?.id ?? null,
      method: req.method,
      // Alleen het pad, nooit de query string (die kan tokens bevatten).
      path: req.originalUrl.split("?")[0],
    });
    res.status(429).json({ error: message });
  };
}

// Sleutel voor het vangnet over de API: de user-id uit een geldig JWT, anders
// het IP. Deze limiter draait vóór authMiddleware (die per route zit), dus hij
// verifieert het token zelf — alleen de handtekening (één HMAC), geen
// revocatie-lookup: voor een tempo-rem is dat genoeg, en een vervalst token
// valt gewoon terug op het IP. Zo deelt een klas achter één school-NAT niet
// samen één budget.
function userOrIpKey(req, res) {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    try {
      const decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET, { algorithms: ["HS256"] });
      if (decoded?.userId) return `u:${decoded.userId}`;
    } catch {
      // ongeldig of verlopen: IP-sleutel
    }
  }
  return ipKeyGenerator(req.ip ?? "", 56);
}

function make(name, { max, message, perUser = false, keyGenerator = null }) {
  return rateLimit({
    windowMs: WINDOW_MS,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitHandler(name, message),
    // Per-user-limiters moeten ná authMiddleware gemount worden; zonder
    // req.user valt de sleutel terug op het IP.
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(perUser && !keyGenerator
      ? { keyGenerator: (req, res) => req.user?.id ?? ipKeyGenerator(req.ip ?? "", 56) }
      : {}),
  });
}

// Vangnet over de hele /v2-API. Ruim boven normaal sync-gedrag (een actieve
// client doet tientallen requests per kwartier, geen honderden), laag genoeg om
// scripted scraping af te remmen.
//
// Per gebruiker (geldig JWT) of anders per IP: zie userOrIpKey.
export const apiLimiter = make("api", {
  max: 600,
  message: "Too many requests, try again later",
  keyGenerator: userOrIpKey,
});

// Grof vangnet per IP over de hele API, náást apiLimiter: remt wie vanaf één
// adres met veel accounts tegelijk werkt. Ruim genoeg voor een klaslokaal
// (30 leerlingen × normaal sync-gedrag) achter één NAT.
export const apiIpLimiter = make("api_ip", {
  max: 5000,
  message: "Too many requests, try again later",
});

// Auth-routes: register, login, resend-verification, forgot-password. Ook de
// browser-flows (reset-password, verify-email) draaien hierop.
export const authLimiter = make("auth", {
  max: 20,
  message: "Too many attempts, try again later",
});

// Groepsjoin verifieert een wachtwoord → zelfde brute-force-profiel als /auth.
export const joinLimiter = make("group_join", {
  max: 20,
  message: "Too many attempts, try again later",
});

// Publieke discovery is de duurste read (ILIKE over alle publieke decks).
export const publicSearchLimiter = make("public_search", {
  max: 120,
  message: "Too many attempts, try again later",
});

// Uitnodigen: POST /contacts (het e-mail-orakel, bevinding 1.5),
// POST /decks/:id/share en POST /groups/:id/invites. Sleutel = user-id: de
// aanvaller is hier per definitie ingelogd, en een IP-sleutel zou gebruikers
// achter dezelfde NAT-uitgang op één hoop gooien.
export const inviteLimiter = make("invite", {
  max: 30,
  message: "Too many invitations, try again later",
  perUser: true,
});

// Een uitnodigingslink bekijken (zonder login). Per IP, en ruimer dan /auth:
// een hele klas opent dezelfde link achter één adres. De code is 128 bits, dus
// raden is geen zorg.
export const invitePreviewLimiter = make("invite_preview", {
  max: 200,
  message: "Too many requests, try again later",
});

// Kaarten en decks melden (routes/flags.js). Per gebruiker: elke melding
// komt op de Te doen-lijst van alle editors, dus spammen kost hen werk.
export const flagLimiter = make("flag", {
  max: 60,
  message: "Too many reports, try again later",
  perUser: true,
});

// AI-calls (jobs starten, inzichtsessies, antwoorden laten beoordelen). Per
// gebruiker. Dit remt alleen het tempo; het kostenplafond is de dagcap in
// config/products.js (een in-memory limiter is geen plafond).
export const aiLimiter = make("ai", {
  max: 120,
  message: "Too many AI requests, try again later",
  perUser: true,
});
