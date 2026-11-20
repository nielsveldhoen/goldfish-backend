// Foto's bij een AI-job ("maak vragen van deze foto"). Uitdrukkelijk NIET
// opgeslagen: niet in de database, niet op schijf, niet in een log. De foto
// leeft alleen hier in het geheugen van dit proces, van het starten van de
// job tot het eind ervan (klaar of mislukt), en wordt dan weggegooid.
//
// Gevolg van een herstart: de foto is weg, maar de job ook — lopende jobs
// worden bij opstart 'failed' (failInterruptedJobs).
//
// Een job die nooit draait (zou niet moeten kunnen) laat zijn foto niet
// eeuwig staan: na MAX_AGE_MS ruimt een timer hem op.
const MAX_AGE_MS = 30 * 60 * 1000;

const images = new Map(); // jobId → { images: [{ mediaType, data }], timer }

export function putJobImages(jobId, list) {
  dropJobImages(jobId);
  const timer = setTimeout(() => images.delete(jobId), MAX_AGE_MS);
  timer.unref?.();
  images.set(jobId, { images: list, timer });
}

export function getJobImages(jobId) {
  return images.get(jobId)?.images ?? [];
}

export function dropJobImages(jobId) {
  const entry = images.get(jobId);
  if (!entry) return;
  clearTimeout(entry.timer);
  images.delete(jobId);
}

// Tests: hoeveel foto's er nog in het geheugen staan.
export function jobImageCount() {
  return images.size;
}

// ── Controle van wat de client stuurt ────────────────────────────────────────

// De vormen die alle drivers aankunnen.
export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

// De Claude-API neemt tot 5 MB per foto; de app verkleint vooraf (lange zijde
// ~1600 px, JPEG), dus dit is ruim.
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// Herkent het bestandstype aan de eerste bytes; vertrouwt niet op wat de
// client zegt.
function sniff(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("ascii", 0, 6))) return "image/gif";
  return null;
}

// { image: { media_type, data } } uit de request → { image } of { error }.
// `data` is base64 zonder data:-voorvoegsel.
export function parseImage(raw) {
  if (raw === undefined || raw === null) return { image: null };
  if (typeof raw !== "object" || typeof raw.data !== "string") {
    return { error: "image must be an object with media_type and data" };
  }
  if (!IMAGE_TYPES.includes(raw.media_type)) {
    return { error: `image.media_type must be one of: ${IMAGE_TYPES.join(", ")}` };
  }
  if (raw.data.length === 0 || raw.data.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 4
      || !BASE64_RE.test(raw.data)) {
    return { error: "image.data must be base64 (max 5 MB)", code: "image_too_large" };
  }
  const buf = Buffer.from(raw.data, "base64");
  if (buf.length > IMAGE_MAX_BYTES) {
    return { error: "image is too large (max 5 MB)", code: "image_too_large" };
  }
  const actual = sniff(buf);
  if (!actual) return { error: "image is not a JPEG, PNG, WebP or GIF", code: "image_invalid" };
  return { image: { mediaType: actual, data: raw.data } };
}
