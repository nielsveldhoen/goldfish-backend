// Uitnodigingslinks (migratie 063): de regels achter routes/invites.js, de
// registratie en de eerste login.
import crypto from "crypto";
import { broadcast } from "../ws.js";
import { hasDeckSql, isDeckOwnerSql, listableDeckSql } from "./deckAccess.js";
import { notTopoCollectionSql } from "./geo.js";
import { GOLDFISH_USER_ID, isAdmin } from "../routes/admin.js";

export const INVITE_DAYS = 30;
export const INVITE_MAX_USES = 50;
export const INVITE_MAX_DECKS = 50;

// 16 willekeurige bytes als base64url.
const CODE_RE = /^[A-Za-z0-9_-]{22}$/;
export const isInviteCode = (code) => typeof code === "string" && CODE_RE.test(code);
export const newInviteCode = () => crypto.randomBytes(16).toString("base64url");
export const hashInviteCode = (code) => crypto.createHash("sha256").update(code).digest("hex");

// Mag deck `d` via deze link mee? Alleen een eigen deck van de uitnodiger, of
// een publiek deck (dat kan iedereen al volgen). Een besloten deck dat met hem
// gedeeld is geeft hij niet door (besluit Niels 2026-12-17).
export const shareableDeckSql = (inviterSql) =>
  `(d.id IS NOT NULL AND d.deleted_at IS NULL AND d.blocked_at IS NULL
    AND ${notTopoCollectionSql("d")}
    AND ((d.is_public = true AND ${listableDeckSql("d")}) OR ${isDeckOwnerSql("d", inviterSql)}))`;

// De geldige uitnodiging bij een code, of undefined (onbekend, ingetrokken,
// verlopen of vol: naar buiten toe allemaal hetzelfde).
export async function findInvite(db, code) {
  if (!isInviteCode(code)) return undefined;
  const { rows } = await db.query(
    `SELECT i.*, u.username AS inviter_username
       FROM invites i JOIN users u ON u.id = i.inviter_id
      WHERE i.code_hash = $1 AND i.revoked_at IS NULL AND i.expires_at > NOW()
        AND (SELECT COUNT(*) FROM invite_claims c
              WHERE c.invite_id = i.id AND c.redeemed_at IS NOT NULL) < i.max_uses`,
    [hashInviteCode(code)]
  );
  return rows[0];
}

// Levert de decks van een uitnodiging uit aan `userId`. Binnen de transactie
// van de aanroeper; stuur de broadcasts (announceRedeemed) pas na de COMMIT.
//
// Eén keer per gebruiker: wie een deck daarna weghaalt, of wie de eigenaar
// eruit zet, krijgt het niet terug door de link nog eens te openen.
//
// Retourneert { invite_id, inviter_username, valid, added, missing, owners }:
// valid = false als de link intussen ingetrokken of vol is. Verlopen telt
// alleen bij het openen; wie op tijd registreerde, mag later inloggen.
export async function redeemInvite(client, inviteId, userId) {
  // FOR UPDATE: twee gelijktijdige claims mogen niet samen over max_uses heen.
  const { rows: [invite] } = await client.query(
    `SELECT i.*, u.username AS inviter_username
       FROM invites i JOIN users u ON u.id = i.inviter_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [inviteId]
  );
  if (!invite) return null;

  const result = {
    invite_id: invite.id,
    inviter_username: invite.inviter_username,
    valid: true,
    added: [],
    missing: [],
    owners: [],
  };

  const { rows: [used] } = await client.query(
    `SELECT COUNT(*)::int AS n, COALESCE(bool_or(user_id = $2), false) AS mine
       FROM invite_claims WHERE invite_id = $1 AND redeemed_at IS NOT NULL`,
    [inviteId, userId]
  );
  if (used.mine) return { ...result, already: true };
  if (invite.revoked_at !== null || used.n >= invite.max_uses) {
    // De wachtende rij weg, anders komt dezelfde melding bij elke login terug.
    await client.query(
      `DELETE FROM invite_claims WHERE invite_id = $1 AND user_id = $2`, [inviteId, userId]);
    return { ...result, valid: false };
  }

  await client.query(
    `INSERT INTO invite_claims (invite_id, user_id, redeemed_at) VALUES ($1, $2, NOW())
     ON CONFLICT (invite_id, user_id) DO UPDATE SET redeemed_at = NOW()`,
    [inviteId, userId]
  );

  const { rows: decks } = await client.query(
    `SELECT i.title AS old_title, d.id, d.title, d.user_id, d.is_public,
            ${shareableDeckSql("$2::uuid")} AS shareable,
            ${hasDeckSql("d", "$3::uuid")} AS has_access,
            s.revoked_at
       FROM invite_decks i
       LEFT JOIN decks d ON d.id = i.deck_id
       LEFT JOIN deck_shares s
         ON s.deck_id = d.id AND s.recipient_id = $3 AND s.group_id IS NULL
      WHERE i.invite_id = $1
      ORDER BY i.position`,
    [inviteId, invite.inviter_id, userId]
  );

  const admin = decks.some((d) => d.user_id === GOLDFISH_USER_ID) && await isAdmin(userId, client);

  for (const d of decks) {
    // Eerder uit een besloten deck gezet (of zelf weggegaan)? Dan zet een link
    // van vóór dat moment hem niet terug.
    const blocked = d.revoked_at !== null && !d.is_public
      && d.revoked_at > invite.created_at;
    // Goldfish-decks voorlopig alleen voor beheerders (zie routes/admin.js).
    const hidden = d.user_id === GOLDFISH_USER_ID && !admin;
    if (d.has_access && d.shareable) continue;
    if (!d.shareable || blocked || hidden) {
      result.missing.push(d.old_title);
      continue;
    }
    // Direct geaccepteerd: de ontvanger koos hier zelf voor via de link. Een
    // publiek deck van een ander is gewoon volgen; de rest telt als gedeeld,
    // zodat de eigenaar deze persoon in zijn deelblad ziet en kan verwijderen.
    await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET accepted_at = NOW(), inactive = false, updated_at = NOW(),
         can_edit = CASE WHEN deck_shares.revoked_at IS NULL
                         THEN deck_shares.can_edit ELSE false END,
         revoked_at = NULL`,
      [d.id, d.user_id, userId,
        d.is_public && d.user_id !== invite.inviter_id ? "subscribed" : "invited"]
    );
    result.added.push({ id: d.id, title: d.title });
    if (d.user_id) result.owners.push({ owner_id: d.user_id, deck_id: d.id });
  }
  return result;
}

// Na de COMMIT: eigen andere apparaten laten synchroniseren, en de lijst
// "gedeeld met" bij de eigenaars verversen.
export function announceRedeemed(userId, result) {
  if (result.added.length > 0) {
    broadcast(userId, "share_resolved", result.added.map((d) => ({ deck_id: d.id })));
  }
  for (const { owner_id, deck_id } of result.owners) {
    broadcast(owner_id, "shares_updated", [{ deck_id }]);
  }
}

// De vorm voor de app.
export function shapeRedeemed({ owners, ...result }) {
  return { already: false, ...result };
}

// Eerste login na registreren via een link. Retourneert null als er niets
// klaarstond. Een fout hier mag het inloggen nooit tegenhouden; de rij blijft
// dan staan voor de volgende login.
export async function redeemPendingInvite(pool, userId) {
  let client;
  try {
    const { rows } = await pool.query(
      `SELECT invite_id FROM invite_claims
        WHERE user_id = $1 AND redeemed_at IS NULL ORDER BY created_at LIMIT 1`,
      [userId]
    );
    if (rows.length === 0) return null;
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await redeemInvite(client, rows[0].invite_id, userId);
    await client.query("COMMIT");
    if (!result) return null;
    announceRedeemed(userId, result);
    return shapeRedeemed(result);
  } catch (err) {
    console.error("redeemPendingInvite failed:", err);
    await client?.query("ROLLBACK").catch(() => {});
    return null;
  } finally {
    client?.release();
  }
}
