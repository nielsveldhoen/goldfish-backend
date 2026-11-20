import { randomUUID } from "node:crypto";
import "../src/config/env.js";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { pool } from "../src/db.js";

export function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

export function expiredTokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: "-10s" });
}

export function wrongSecretTokenFor(userId) {
  return jwt.sign({ userId }, "not-the-real-secret", { expiresIn: "1h" });
}

export async function createUser() {
  const suffix = crypto.randomBytes(6).toString("hex");
  const result = await pool.query(
    `INSERT INTO users (email, username, password_hash, email_verified)
     VALUES ($1, $2, $3, true)
     RETURNING *`,
    [`test-${suffix}@goldfish.test`, `test-${suffix}`, "x"]
  );
  return result.rows[0];
}

export async function createDeck(userId, title = "Testdeck") {
  const result = await pool.query(
    `INSERT INTO decks (user_id, title) VALUES ($1, $2) RETURNING *`,
    [userId, title]
  );
  return result.rows[0];
}

export async function createCard(deckId) {
  const result = await pool.query(
    `INSERT INTO cards (deck_id, question, answer)
     VALUES ($1, 'vraag?', 'antwoord') RETURNING *`,
    [deckId]
  );
  return result.rows[0];
}

export async function createProgress(userId, cardId) {
  const result = await pool.query(
    `INSERT INTO user_card_progress (user_id, card_id, remote_score, stable_score, due_date, repetitions, is_core)
     VALUES ($1, $2, 2, 1, '2026-01-01', 'x', false) RETURNING *`,
    [userId, cardId]
  );
  return result.rows[0];
}

// Wederzijds geaccepteerd contact tussen twee users (voorwaarde voor delen).
export async function createContact(userIdA, userIdB, status = "accepted") {
  const result = await pool.query(
    `INSERT INTO contacts (requester_id, addressee_id, status)
     VALUES ($1, $2, $3) RETURNING *`,
    [userIdA, userIdB, status]
  );
  return result.rows[0];
}

// Actieve, geaccepteerde share (recipient heeft direct toegang). Voor tests
// die de invite/accept-flow zelf niet onderzoeken.
export async function createAcceptedShare(deckId, ownerId, recipientId, { canEdit = false, kind = "invited" } = {}) {
  const result = await pool.query(
    `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at, can_edit)
     VALUES ($1, $2, $3, $4, NOW(), $5) RETURNING *`,
    [deckId, ownerId, recipientId, kind, canEdit]
  );
  return result.rows[0];
}

// Eigenaarloze (geörphande) decks vallen buiten cleanupUser (user_id NULL);
// ruim ze per deck op.
export async function cleanupDeck(deckId) {
  await pool.query(`DELETE FROM deck_shares WHERE deck_id = $1`, [deckId]);
  await pool.query(`DELETE FROM group_decks WHERE deck_id = $1`, [deckId]);
  await pool.query(
    `DELETE FROM user_card_progress
     WHERE card_id IN (SELECT id FROM cards WHERE deck_id = $1)`,
    [deckId]
  );
  await pool.query(`DELETE FROM cards WHERE deck_id = $1`, [deckId]);
  await pool.query(`DELETE FROM decks WHERE id = $1`, [deckId]);
}

// Idem voor eigenaarloze (soft-deleted) groepen na een account-purge.
export async function cleanupGroup(groupId) {
  await pool.query(`DELETE FROM deck_shares WHERE group_id = $1`, [groupId]);
  await pool.query(`DELETE FROM group_decks WHERE group_id = $1`, [groupId]);
  await pool.query(`DELETE FROM group_members WHERE group_id = $1`, [groupId]);
  await pool.query(`DELETE FROM groups WHERE id = $1`, [groupId]);
}

export async function cleanupUser(userId) {
  // Sharing/groepen eerst: deck_shares en group_decks hebben FK's zonder
  // cascade naar decks, en deck_shares.group_id verwijst naar groups.
  await pool.query(
    `DELETE FROM deck_shares
     WHERE owner_id = $1 OR recipient_id = $1
        OR deck_id IN (SELECT id FROM decks WHERE user_id = $1)
        OR group_id IN (SELECT id FROM groups WHERE owner_id = $1)`,
    [userId]
  );
  await pool.query(
    `DELETE FROM group_decks
     WHERE added_by = $1
        OR deck_id IN (SELECT id FROM decks WHERE user_id = $1)
        OR group_id IN (SELECT id FROM groups WHERE owner_id = $1)`,
    [userId]
  );
  await pool.query(
    `DELETE FROM group_members
     WHERE user_id = $1 OR group_id IN (SELECT id FROM groups WHERE owner_id = $1)`,
    [userId]
  );
  await pool.query(`DELETE FROM groups WHERE owner_id = $1`, [userId]);
  await pool.query(
    `DELETE FROM contacts WHERE requester_id = $1 OR addressee_id = $1`,
    [userId]
  );
  await pool.query(`DELETE FROM user_card_progress WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM deck_stats WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM user_daily_snapshot WHERE user_id = $1`, [userId]);
  await pool.query(
    `DELETE FROM cards WHERE deck_id IN (SELECT id FROM decks WHERE user_id = $1)`,
    [userId]
  );
  await pool.query(`DELETE FROM decks WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM email_verification_tokens WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM password_reset_tokens WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
}

export async function closePool() {
  await pool.end();
}

// ── AI (AI_PLAN.md) ──────────────────────────────────────────────────────────

export async function createCardWith(deckId, question, answer, { blockId = null } = {}) {
  const result = await pool.query(
    `INSERT INTO cards (deck_id, question, answer, block_id) VALUES ($1, $2, $3, $4) RETURNING *`,
    [deckId, question, answer, blockId]
  );
  return result.rows[0];
}

// Voegt een blok toe aan decks.blocks (AI_PLAN §1b) en geeft zijn id terug.
// Kaartafhankelijkheden bestaan alleen binnen een blok (migratie 039).
export async function createBlock(deckId, name = "Blok", dependsOn = []) {
  const id = randomUUID();
  await pool.query(
    `UPDATE decks SET blocks = blocks || $2::jsonb WHERE id = $1`,
    [deckId, JSON.stringify([{ id, name, depends_on: dependsOn }])]
  );
  return id;
}

// Voortgangsrij met gekozen scores (voor de scorekopie bij split/merge).
export async function createProgressWith(userId, cardId, { stable = 1, remote = 2, due = "2026-01-01", core = false, repetitions = "x" } = {}) {
  const result = await pool.query(
    `INSERT INTO user_card_progress (user_id, card_id, remote_score, stable_score, due_date, repetitions, is_core)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [userId, cardId, remote, stable, due, repetitions, core]
  );
  return result.rows[0];
}

// Actief abonnement; `pro_max` ontgrendelt de AI-entitlements.
export async function grantProduct(userId, productKey = "pro_max") {
  await pool.query(
    `INSERT INTO subscriptions (user_id, product_key, started_at)
     VALUES ($1, $2, NOW() - interval '1 hour')`,
    [userId, productKey]
  );
}

export async function liveProgress(cardId) {
  const { rows } = await pool.query(
    `SELECT * FROM user_card_progress WHERE card_id = $1 AND deleted_at IS NULL ORDER BY user_id`,
    [cardId]
  );
  return rows;
}
