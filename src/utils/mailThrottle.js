// Throttle per e-mailadres voor mails die iedereen voor een willekeurig adres
// kan laten versturen (forgot-password, resend-verification).
//
// De authLimiter remt per IP; wie IP's roteert kan één slachtoffer daarmee
// nog steeds bestoken, en elke mail kost Resend-tegoed. Deze throttle telt per
// adres. Wordt hij geraakt, dan antwoordt de route exact hetzelfde als anders
// en gaat er alleen géén mail — zo verraadt hij niet of het adres bestaat.
//
// In-memory: na een herstart begint de telling opnieuw. Dat is acceptabel,
// dit is een rem, geen plafond.
import crypto from "crypto";

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 3;
const MAX_KEYS = 50_000; // geheugengrens: bij overschrijding de map leegmaken

const sent = new Map(); // sha256(email) → timestamps (ms)

const keyFor = (email) => crypto.createHash("sha256").update(email).digest("hex");

// true = mail mag (en is meegeteld), false = throttled.
export function allowMail(kind, email, now = Date.now()) {
  if (sent.size > MAX_KEYS) sent.clear();
  const key = `${kind}:${keyFor(email)}`;
  const recent = (sent.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    sent.set(key, recent);
    return false;
  }
  recent.push(now);
  sent.set(key, recent);
  return true;
}

// Tests.
export function resetMailThrottle() {
  sent.clear();
}

export const MAIL_THROTTLE = Object.freeze({ WINDOW_MS, MAX_PER_WINDOW });
