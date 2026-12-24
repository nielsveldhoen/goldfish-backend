// Wie kaarten toevoegt of verwijdert telt dat in zijn eigen app; de database telt
// het bij alle anderen die het deck hebben (migratie 071). Daarvoor moet hij weten
// wie de dader is. Geldt tot het einde van de transactie, dus aanroepen ná BEGIN.
export async function setStatsActor(client, userId) {
  await client.query(`SELECT set_config('goldfish.actor', $1, true)`, [userId]);
}

// Voor één losse statement zonder transactie: als voorwaarde in de WHERE.
export const statsActorSql = (param) => `set_config('goldfish.actor', ${param}::text, true) IS NOT NULL`;
