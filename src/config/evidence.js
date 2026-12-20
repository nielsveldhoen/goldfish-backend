// Bewijspakketten (moderatieplan deel 3, migratie 067).
//
// EVIDENCE_PUBLIC_KEY  pad naar de publieke sleutel (PEM), gemaakt met
//                      scripts/evidence-key.mjs. Leeg = er worden geen
//                      pakketten gemaakt; moderatie werkt verder gewoon.
// EVIDENCE_DIR         map voor de versleutelde pakketten. Buiten MEDIA_DIR en
//                      buiten de dagelijkse databaseback-up.
// EVIDENCE_MEDIA       "true" = foto's en geluid meenemen. Standaard uit: of
//                      we mogelijk strafbaar beeldmateriaal zelf (versleuteld)
//                      mogen bewaren moet eerst nagevraagd zijn bij de politie
//                      of een jurist. Zonder: alleen tekst en bestandsnamen
//                      (de sha256 van de inhoud).
import { fileURLToPath } from "node:url";

export const evidenceConfig = () => ({
  publicKeyFile: process.env.EVIDENCE_PUBLIC_KEY || null,
  dir: process.env.EVIDENCE_DIR || fileURLToPath(new URL("../../evidence", import.meta.url)),
  withMedia: process.env.EVIDENCE_MEDIA === "true",
});

// Na het besluit van de moderator.
export const EVIDENCE_RETENTION_MONTHS = 6;
// Een melding die is ingetrokken voordat iemand oordeelde.
export const EVIDENCE_UNDECIDED_DAYS = 30;
