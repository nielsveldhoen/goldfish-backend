import pkg from "pg";

const { Pool, types } = pkg;

// DATE (OID 1082) terugsturen als string zodat "2026-05-15" niet naar UTC midnight wordt geconverteerd
types.setTypeParser(1082, (val) => val);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Een verbinding die stil in de pool ligt kan door Postgres worden afgebroken
// (herstart, pg_terminate_backend, weggevallen tunnel: 57P01 e.d.). Zonder
// handler is dat een onafgehandeld 'error'-event en valt de hele backend om —
// de app blijft dan "online" maar alle wijzigingen blijven in de wachtrij.
// De pool gooit de kapotte verbinding zelf weg; de volgende query krijgt een
// nieuwe.
pool.on("error", (err) => {
  console.error(`[db] verbinding in de pool weggevallen (${err.code ?? "?"}): ${err.message}`);
});

// Valt de verbinding weg terwijl een route hem in gebruik heeft, dan luistert de
// pool niet mee en zou het 'error'-event alsnog het hele proces laten stoppen.
// De lopende query krijgt de fout zelf en de route antwoordt met een 500.
pool.on("connect", (client) => client.on("error", () => {}));

// Is dit een fout omdat de database (even) niet bereikbaar is, in plaats van
// een fout in de query? Lokaal gebeurt dat als de SSH-tunnel naar de
// productie-DB hapert (dev.sh); op de server bij een herstart van Postgres.
// De client krijgt dan een 503 met code db_unavailable en een wachttijd.
const DB_DOWN_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
  "57P01", "57P02", "57P03", // admin_shutdown, crash_shutdown, cannot_connect_now
]);
export const DB_RETRY_AFTER_S = 45;

export function isDbUnavailable(err) {
  if (!err) return false;
  if (DB_DOWN_CODES.has(err.code)) return true;
  return /Connection terminated|connection timeout/i.test(err.message ?? "");
}
