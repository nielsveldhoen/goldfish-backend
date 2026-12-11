// Foto's en geluid op kaarten: waar de bestanden staan en hoe groot ze mogen
// zijn (besluit Niels 2026-12-11).
//
// Foto's maakt de app zelf klein (JPEG) vóór het uploaden; de server controleert
// alleen. Geluid zet de server om naar m4a (AAC, mono), want niet elk toestel
// speelt elk formaat af — maar de upload zelf mag niet groter zijn dan de
// limiet: is hij dat wel, dan krijgt de gebruiker dat te horen en maakt hij
// het bestand zelf kleiner.
import { fileURLToPath } from "node:url";

export const MEDIA_DIR = process.env.MEDIA_DIR
  || fileURLToPath(new URL("../../media", import.meta.url));

const KB = 1024;
const MB = 1024 * KB;

// file: per bestand (foto of geluid, zoals geüpload én na omzetten).
// total: alles wat de gebruiker heeft geüpload en nog op een kaart staat.
export const MEDIA_LIMITS = Object.freeze({
  free: Object.freeze({ file: 200 * KB, total: 10 * MB }),
  large: Object.freeze({ file: 500 * KB, total: 1024 * MB }),
});

// Hoeveel media één kant van een kaart mag hebben.
export const MAX_MEDIA_PER_SIDE = 4;

// Voorvertoning van een foto (`preview` op het item): de app maakt hem zelf
// (1–3 KB) en uploadt hem als gewone foto; op een kaart mag hij hooguit dit
// groot zijn. Hij staat altijd op het apparaat, de foto zelf alleen zolang je
// de kaart oefent.
export const PREVIEW_MAX_BYTES = 4 * KB;
