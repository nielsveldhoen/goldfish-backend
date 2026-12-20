import express from "express";
import crypto from "crypto";
import { pool } from "../db.js";
import { authLimiter as confirmLimiter } from "../middleware/limiters.js";

// "Ja, dit herstelverzoek komt van mij" (migratie 067): de link uit de mail aan
// iemand wiens account door een moderator verwijderd is. Browser-flow, dus
// buiten /v2, net als e-mailverificatie. Bevestigen herstelt niets: de
// beheerder ziet het en beslist.
//
// GET toont alleen een knop (mailscanners openen links vooraf); de POST telt.
const router = express.Router();

const hashToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

// Geen inline JS (helmet-CSP blokkeert dat). Inline <style> valt binnen
// helmet's default style-src 'unsafe-inline'.
const page = (title, body) => `<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} — Goldfish</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1c1c1e;
           display: flex; justify-content: center; padding: 48px 16px; }
    .card { background: #fff; border-radius: 12px; padding: 32px; max-width: 420px;
            width: 100%; box-shadow: 0 2px 12px rgba(0,0,0,.08); }
    h1 { font-size: 20px; margin: 0 0 16px; }
    p { font-size: 14px; line-height: 1.5; }
    button { margin-top: 12px; width: 100%; padding: 12px; border: 0;
             border-radius: 8px; background: #e8863a; color: #fff;
             font-size: 16px; cursor: pointer; }
  </style>
</head>
<body><div class="card">${body}</div></body>
</html>`;

const escapeHtml = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const invalid = page(
  "Link ongeldig",
  `<h1>🐟 Link ongeldig of verlopen</h1>
   <p>Antwoord op onze mail, dan sturen we een nieuwe link.</p>`
);
const oops = page("Fout", "<h1>Er ging iets mis</h1><p>Probeer het later opnieuw.</p>");
const validToken = (t) => typeof t === "string" && t.length > 0 && t.length <= 256;
const ACTIVE = `confirm_token_hash = $1 AND confirm_expires_at > now()
                AND kind = 'deleted' AND lifted_at IS NULL`;

router.get("/", confirmLimiter, async (req, res) => {
  const { token } = req.query;
  if (!validToken(token)) return res.status(400).send(invalid);
  try {
    const { rowCount } = await pool.query(`SELECT 1 FROM account_blocks WHERE ${ACTIVE}`, [hashToken(token)]);
    if (!rowCount) return res.status(400).send(invalid);
    res.send(page(
      "Herstelverzoek bevestigen",
      `<h1>🐟 Herstelverzoek bevestigen</h1>
       <p>Klik op de knop als jij gevraagd hebt je Goldfish-account te herstellen.</p>
       <form method="POST" action="">
         <input type="hidden" name="token" value="${escapeHtml(token)}">
         <button type="submit">Ja, dit verzoek is van mij</button>
       </form>`
    ));
  } catch (err) {
    console.error(err);
    res.status(500).send(oops);
  }
});

router.post("/", confirmLimiter, async (req, res) => {
  const token = req.body?.token;
  if (!validToken(token)) return res.status(400).send(invalid);
  try {
    const { rowCount } = await pool.query(
      `UPDATE account_blocks SET confirmed_at = now(), confirm_token_hash = NULL WHERE ${ACTIVE}`,
      [hashToken(token)]);
    if (!rowCount) return res.status(400).send(invalid);
    res.send(page(
      "Bevestigd",
      `<h1>🐟 Bedankt, dat is bevestigd</h1>
       <p>We beoordelen je verzoek en laten het je per e-mail weten.</p>`
    ));
  } catch (err) {
    console.error(err);
    res.status(500).send(oops);
  }
});

export default router;
