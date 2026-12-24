// Fractionele sleutels voor de eigen volgorde (ORDER_PLAN §3.1). Zelfde
// algoritme als frontend/lib/utils/sort_keys.dart: een breuk in base 62, die
// als tekst (COLLATE "C") goed sorteert en nooit op '0' eindigt.
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Langer mag de database niet opslaan (CHECK cards_sort_key_format).
export const MAX_SORT_KEY = 64;

function midpoint(a, b) {
  if (b !== null) {
    let n = 0;
    while (n < b.length && (a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const lo = a === "" ? 0 : DIGITS.indexOf(a[0]);
  const hi = b === null ? DIGITS.length : DIGITS.indexOf(b[0]);
  if (hi - lo > 1) return DIGITS[Math.round((lo + hi) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[lo] + midpoint(a.slice(1), null);
}

/** [n] oplopende sleutels strikt tussen [a] en [b]; null = geen grens. */
export function keysBetween(a, b, n) {
  if (n <= 0) return [];
  if (a !== null && b !== null && a >= b) throw new Error("keysBetween: a must be below b");
  const mid = midpoint(a ?? "", b);
  const left = Math.floor((n - 1) / 2);
  return [...keysBetween(a, mid, left), mid, ...keysBetween(mid, b, n - 1 - left)];
}
