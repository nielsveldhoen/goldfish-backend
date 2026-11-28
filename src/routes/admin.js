// Beheer: overzicht van alle gebruikers en hoeveel ze Goldfish gebruiken.
// Alleen voor gebruikersnamen in ADMIN_USERS (komma's, standaard "niels");
// iedereen anders krijgt 404 — de route bestaat voor hen niet.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";

const router = express.Router();

export function adminNames() {
  const fromEnv = (process.env.ADMIN_USERS || "")
    .split(",").map((u) => u.trim().toLowerCase()).filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : ["niels"];
}

export async function requireAdmin(req, res, next) {
  try {
    const { rows } = await pool.query(`SELECT username FROM users WHERE id = $1`, [req.user.id]);
    const name = (rows[0]?.username || "").toLowerCase();
    if (!adminNames().includes(name)) return res.status(404).json({ error: "Not found" });
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
}

// ========================
// GET /admin/users 🔒 admin
// ========================
// Per gebruiker: account, wat hij heeft (decks, kaarten, geleerde kaarten),
// hoeveel hij oefent (deck_stats: kaarten per dag, totaal / 7 / 30 dagen,
// actieve dagen in 30), wanneer voor het laatst, en AI-gebruik (aantal calls
// en kosten in USD, totaal en 30 dagen). Nieuwste activiteit eerst.
router.get("/users", authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      WITH ds AS (
        SELECT user_id,
               SUM(cards_practiced)::int AS practiced_total,
               (SUM(cards_practiced) FILTER (WHERE date >= CURRENT_DATE - 6))::int AS practiced_7d,
               (SUM(cards_practiced) FILTER (WHERE date >= CURRENT_DATE - 29))::int AS practiced_30d,
               COUNT(DISTINCT date) FILTER (WHERE cards_practiced > 0 AND date >= CURRENT_DATE - 29)::int AS active_days_30d,
               MAX(date) FILTER (WHERE cards_practiced > 0) AS last_practice_date
          FROM deck_stats GROUP BY user_id
      ),
      dk AS (
        SELECT d.user_id,
               COUNT(DISTINCT d.id)::int AS decks,
               COUNT(c.id)::int AS cards
          FROM decks d
          LEFT JOIN cards c ON c.deck_id = d.id AND c.deleted_at IS NULL
         WHERE d.deleted_at IS NULL
         GROUP BY d.user_id
      ),
      sh AS (
        SELECT recipient_id AS user_id, COUNT(*)::int AS shared_with_me
          FROM deck_shares
         WHERE revoked_at IS NULL AND accepted_at IS NOT NULL
         GROUP BY recipient_id
      ),
      pr AS (
        SELECT user_id,
               COUNT(*) FILTER (WHERE repetitions <> '')::int AS cards_studied,
               MAX(updated_at) AS last_progress_at
          FROM user_card_progress WHERE deleted_at IS NULL GROUP BY user_id
      ),
      ai AS (
        SELECT user_id,
               COUNT(*)::int AS ai_calls,
               COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS ai_calls_30d,
               COALESCE(SUM(shadow_cost_usd), 0)::float AS ai_usd,
               COALESCE(SUM(shadow_cost_usd) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days'), 0)::float AS ai_usd_30d,
               MAX(created_at) AS last_ai_at
          FROM ai_usage GROUP BY user_id
      ),
      sub AS (
        SELECT DISTINCT ON (user_id) user_id, product_key
          FROM subscriptions
         WHERE canceled_at IS NULL AND started_at <= NOW()
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY user_id, started_at DESC
      )
      SELECT u.id, u.username, u.email, u.created_at, u.email_verified,
             u.deletion_requested_at,
             sub.product_key AS subscription,
             COALESCE(dk.decks, 0) AS decks,
             COALESCE(dk.cards, 0) AS cards,
             COALESCE(sh.shared_with_me, 0) AS shared_with_me,
             COALESCE(pr.cards_studied, 0) AS cards_studied,
             COALESCE(ds.practiced_total, 0) AS practiced_total,
             COALESCE(ds.practiced_7d, 0) AS practiced_7d,
             COALESCE(ds.practiced_30d, 0) AS practiced_30d,
             COALESCE(ds.active_days_30d, 0) AS active_days_30d,
             ds.last_practice_date,
             COALESCE(ai.ai_calls, 0) AS ai_calls,
             COALESCE(ai.ai_calls_30d, 0) AS ai_calls_30d,
             COALESCE(ai.ai_usd, 0) AS ai_usd,
             COALESCE(ai.ai_usd_30d, 0) AS ai_usd_30d,
             GREATEST(pr.last_progress_at, ai.last_ai_at,
                      ds.last_practice_date::timestamptz) AS last_active_at
        FROM users u
        LEFT JOIN ds ON ds.user_id = u.id
        LEFT JOIN dk ON dk.user_id = u.id
        LEFT JOIN sh ON sh.user_id = u.id
        LEFT JOIN pr ON pr.user_id = u.id
        LEFT JOIN ai ON ai.user_id = u.id
        LEFT JOIN sub ON sub.user_id = u.id
       ORDER BY last_active_at DESC NULLS LAST, u.created_at DESC
    `);
    res.json({ server_time: new Date().toISOString(), users: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
