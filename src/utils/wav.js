// WAV (PCM 16-bit mono 16 kHz) lezen, schrijven en stiltes knippen, voor de
// herkenner (PRO_FEATURES_PLAN.md Feature 1a). De server knipt zelf: wat er
// ná het knippen naar Azure gaat, is wat we rekenen — een aangepaste app kan
// geen lange stilte insturen.

export const SAMPLE_RATE = 16_000;
const FRAME = 320; // 20 ms

export class WavError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid_audio";
  }
}

/** Buffer → Int16Array met de samples. Alleen PCM 16-bit mono 16 kHz. */
export function parseWav(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new WavError("not a WAV file");
  }
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      if (!fmt) throw new WavError("data before fmt");
      if (fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== SAMPLE_RATE || fmt.bits !== 16) {
        throw new WavError("expected PCM 16-bit mono 16 kHz");
      }
      const end = Math.min(buf.length, body + size);
      const bytes = buf.subarray(body, end - ((end - body) % 2));
      // Kopie: de buffer hoeft niet uitgelijnd te zijn.
      const samples = new Int16Array(bytes.length / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
      return samples;
    }
    pos = body + size + (size % 2);
  }
  throw new WavError("no data chunk");
}

/** Int16Array → WAV-buffer. */
export function encodeWav(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

export const durationMs = (samples) => Math.round((samples.length / SAMPLE_RATE) * 1000);

/**
 * Stiltes knippen: stilte aan begin en eind weg, pauzes langer dan
 * `maxPauseMs` terug naar `keepPauseMs`, `marginMs` rond spraak blijft.
 * Spraak = een frame (20 ms) dat duidelijk boven de ruisvloer uitkomt (de
 * stillere frames van deze opname; constant autogeluid telt zo als stilte).
 * Geeft { samples, speech } (speech = of er iets van spraak in zat).
 */
export function trimSilence(samples, { marginMs = 150, maxPauseMs = 300, keepPauseMs = 200, minRms = 300, ratio = 2.5 } = {}) {
  const frames = Math.floor(samples.length / FRAME);
  if (frames === 0) return { samples: new Int16Array(0), speech: false };
  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) sum += samples[i] * samples[i];
    rms[f] = Math.sqrt(sum / FRAME);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const floor = sorted[Math.floor(frames * 0.2)];
  const threshold = Math.max(minRms, floor * ratio);
  const isSpeech = Array.from(rms, (r) => r >= threshold);
  if (!isSpeech.some(Boolean)) return { samples: new Int16Array(0), speech: false };

  // Marge rond spraak meenemen.
  const margin = Math.round(marginMs / 20);
  const keep = new Array(frames).fill(false);
  isSpeech.forEach((s, f) => {
    if (!s) return;
    for (let k = Math.max(0, f - margin); k <= Math.min(frames - 1, f + margin); k++) keep[k] = true;
  });

  // Pauzes tussen spraak inkorten; begin en eind vallen vanzelf weg.
  const maxPause = Math.round(maxPauseMs / 20);
  const keepPause = Math.round(keepPauseMs / 20);
  const out = [];
  let f = 0;
  while (f < frames) {
    if (keep[f]) { out.push(f); f++; continue; }
    let g = f;
    while (g < frames && !keep[g]) g++;
    const inside = out.length > 0 && g < frames;
    if (inside) {
      const len = g - f;
      const n = len > maxPause ? keepPause : len;
      for (let k = 0; k < n; k++) out.push(f + k);
    }
    f = g;
  }
  const result = new Int16Array(out.length * FRAME);
  out.forEach((fr, i) => result.set(samples.subarray(fr * FRAME, (fr + 1) * FRAME), i * FRAME));
  return { samples: result, speech: true };
}
