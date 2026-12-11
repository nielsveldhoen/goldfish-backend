// Lokaal draaien op de productie-database (scripts/dev.sh): een upload komt
// dan in backend/media op deze machine, maar de kaart staat in de echte
// database. Daarom het bestand meteen ook naar de server, in dezelfde map als
// de vogelfoto's (zoals scripts/deploy-media.sh dat doet). Op de server zelf
// staan deze variabelen niet en gebeurt er niets.
//
//   MEDIA_PUSH_TARGET = root@<server>:/home/goldfish/backend/media/
//   MEDIA_PUSH_KEY    = pad naar de SSH-sleutel
//   MEDIA_PUSH_OWNER  = eigenaar op de server (standaard goldfish)
import { execFile } from "node:child_process";

export function mediaPushEnabled() {
  return Boolean(process.env.MEDIA_PUSH_TARGET && process.env.MEDIA_PUSH_KEY);
}

/** Zet [file] op de server. Gooit een fout als dat niet lukt. */
export function pushMediaFile(file) {
  if (!mediaPushEnabled()) return Promise.resolve();
  const owner = process.env.MEDIA_PUSH_OWNER || "goldfish";
  return new Promise((resolve, reject) => {
    execFile("rsync", [
      "-t", "--ignore-existing", `--chown=${owner}:${owner}`, "--chmod=F644",
      "-e", `ssh -i ${process.env.MEDIA_PUSH_KEY} -o BatchMode=yes -o ConnectTimeout=10`,
      file, process.env.MEDIA_PUSH_TARGET,
    ], { timeout: 30_000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`rsync: ${stderr?.trim() || err.message}`));
      else resolve();
    });
  });
}
