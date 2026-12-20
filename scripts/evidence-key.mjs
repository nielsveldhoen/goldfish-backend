#!/usr/bin/env node
// Maak de sleutel voor de bewijspakketten (moderatieplan deel 3). Draai dit op
// je eigen computer, niet op de server:
//
//   node scripts/evidence-key.mjs <map>
//
//   <map>/goldfish-bewijs-privé.pem     met wachtwoord; bewaar twee kopieën
//                                       buiten de server (bv. wachtwoordmanager
//                                       en USB-stick). Kwijt = bewijs onleesbaar.
//   <map>/goldfish-bewijs-publiek.pem   deze gaat naar de server; zet het pad in
//                                       EVIDENCE_PUBLIC_KEY in .env.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { askPassword } from "./evidence-password.mjs";
import { keyIdOf } from "../src/utils/evidenceCrypto.js";

const dir = process.argv[2];
if (!dir) {
  console.error("Gebruik: node scripts/evidence-key.mjs <map>");
  process.exit(1);
}
const password = await askPassword("Wachtwoord voor de privésleutel (minstens 12 tekens): ");
if (password.length < 12) {
  console.error("Te kort: minstens 12 tekens.");
  process.exit(1);
}
if (password !== await askPassword("Nog een keer: ")) {
  console.error("De wachtwoorden zijn niet gelijk.");
  process.exit(1);
}
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 4096 });
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const write = (name, data, mode) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data, { mode, flag: "wx" }); // nooit een bestaande sleutel overschrijven
  console.log(file);
};
write("goldfish-bewijs-privé.pem",
  privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: password }), 0o600);
write("goldfish-bewijs-publiek.pem", publicKey.export({ type: "spki", format: "pem" }), 0o644);
console.log(`Sleutelherkenning: ${keyIdOf(publicKey)}`);
