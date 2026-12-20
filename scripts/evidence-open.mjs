#!/usr/bin/env node
// Open een bewijspakket met de privésleutel en controleer alle controlegetallen:
//
//   node scripts/evidence-open.mjs <pakket.gfevidence> <privésleutel.pem> [map]
//
// Zonder map: alleen controleren en tonen wat erin zit. Met map: uitpakken.
// Noteer het openen daarna in de app (Beheer, Moderatiezaken, Logboek).
// LET OP: pak mogelijk kindermisbruik niet zelf uit; overleg eerst met de politie.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { askPassword } from "./evidence-password.mjs";
import { openPackage, sha256 } from "../src/utils/evidenceCrypto.js";

const [file, keyFile, out] = process.argv.slice(2);
if (!file || !keyFile) {
  console.error("Gebruik: node scripts/evidence-open.mjs <pakket> <privésleutel.pem> [map]");
  process.exit(1);
}
try {
  const passphrase = await askPassword("Wachtwoord van de privésleutel: ");
  const key = crypto.createPrivateKey({ key: fs.readFileSync(keyFile), passphrase });
  const data = fs.readFileSync(file);
  const { manifest, files } = openPackage(key, data);
  console.log(`Zaak ${manifest.case} (${manifest.kind}), vastgelegd ${manifest.captured_at}`);
  console.log(`sha256 van het pakket: ${sha256(data)}`);
  for (const f of manifest.files) console.log(`  ok  ${f.sha256}  ${f.name} (${f.bytes} bytes)`);
  if (!manifest.with_media && manifest.media.length) {
    console.log(`Zonder foto's en geluid; ${manifest.media.length} bestandsnamen (sha256) staan in het manifest.`);
  }
  if (out) {
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: "wx" });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(out, path.basename(name)), content, { mode: 0o600, flag: "wx" });
    }
    console.log(`Uitgepakt in ${out}`);
  }
} catch (err) {
  console.error(`Openen mislukt: ${err.message}`);
  process.exit(1);
}
