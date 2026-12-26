// Een trage lijn naar de testdatabase, voor tests met gelijktijdige verzoeken.
//
// slowDb() zet een TCP-tussenstation tussen de pool van de app en Postgres. Elk
// bericht komt later aan, in de goede volgorde, net als bij een verre of drukke
// server. De vertraging wisselt per bericht (met een vaste seed), zodat
// verzoeken op steeds andere momenten door elkaar lopen. Vergrendelingen blijven
// daardoor veel langer vast dan lokaal: races die anders microseconden open
// staan, komen zo echt voor.
//
// `direct` is een eigen pool zonder vertraging, om klaar te zetten, na te kijken
// en een rij vast te houden.
import net from "node:net";
import pg from "pg";
import { pool } from "../src/db.js";

const { Pool } = pg;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// mulberry32: klein en herhaalbaar.
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function slowDb({ seed = 1 } = {}) {
  const target = new URL(process.env.DATABASE_URL);
  const direct = new Pool({ connectionString: target.href });
  const random = seeded(seed);
  const pairs = new Set();
  // Vertraging in ms, [van, tot]: `request` = naar de database, `reply` = terug
  // (de database is dan klaar, maar de app weet het nog niet).
  const delay = { request: [0, 0], reply: [0, 0] };

  const pipe = (from, to, way) => {
    let due = 0;
    from.on("data", (chunk) => {
      const [min, max] = delay[way];
      due = Math.max(due, Date.now() + min + random() * (max - min));
      const wait = due - Date.now();
      // Altijd via een timer, ook zonder vertraging: anders haalt een nieuw
      // bericht een ouder in dat nog wacht.
      setTimeout(() => { if (!to.destroyed) to.write(chunk); }, Math.max(0, wait));
    });
  };

  const server = net.createServer((app) => {
    const db = net.connect(Number(target.port || 5432), target.hostname);
    const pair = { app, db };
    pairs.add(pair);
    app.setNoDelay(true);
    db.setNoDelay(true);
    pipe(app, db, "request");
    pipe(db, app, "reply");
    for (const [a, b] of [[app, db], [db, app]]) {
      a.on("error", () => {});
      a.on("close", () => { b.destroy(); pairs.delete(pair); });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const via = new URL(target.href);
  via.hostname = "127.0.0.1";
  via.port = String(server.address().port);
  if (pool.totalCount > 0) throw new Error("slowDb() moet vóór de eerste query");
  pool.options.connectionString = via.href;

  return {
    direct,
    slow(request, reply = request) {
      delay.request = request;
      delay.reply = reply;
    },
    fast() {
      delay.request = [0, 0];
      delay.reply = [0, 0];
    },
    // Alle lijnen in één klap weg, midden in waar ze mee bezig zijn.
    cut() {
      for (const { app, db } of [...pairs]) { app.destroy(); db.destroy(); }
    },
    // Houdt rijen vast alsof een andere schrijver er nog mee bezig is; geeft de
    // functie die ze loslaat.
    async hold(sql, params) {
      const client = await direct.connect();
      await client.query("BEGIN");
      await client.query(sql, params);
      return async () => {
        await client.query("COMMIT");
        client.release();
      };
    },
    // Wacht tot [n] sessies in deze database op een vergrendeling staan.
    async waiting(n) {
      for (let i = 0; i < 400; i++) {
        const { rows } = await direct.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (rows[0].n >= n) return;
        await sleep(10);
      }
      throw new Error(`er stonden geen ${n} sessies te wachten`);
    },
    async close() {
      await pool.end();
      await direct.end();
      server.close();
    },
  };
}
