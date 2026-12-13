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
