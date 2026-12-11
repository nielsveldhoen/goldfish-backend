// Geüploade foto's en geluiden controleren en (geluid) omzetten.
//
// Foto: alleen JPEG of WebP, herkend aan de eerste bytes (niet aan het
// Content-Type van de client), met de afmetingen uit de header.
//
// Geluid: herkend aan de eerste bytes (mp3, m4a/mp4, ogg, webm, wav, flac,
// aac), daarna door ffmpeg naar m4a (AAC, mono). ffmpeg krijgt het formaat
// expliciet mee en mag alleen het ene invoerbestand lezen: anders kan een
// "geluid" dat eigenlijk een afspeellijst is (HLS, concat) andere bestanden
// op de server laten inlezen. Eén omzetting tegelijk, met een tijdslimiet,
// zodat een stapel uploads de server niet traag maakt voor de rest.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ---------- foto ----------

function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    const len = buf.readUInt16BE(i + 2);
    // SOF0..SOF15 behalve DHT (C4), JPG (C8) en DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8X") {
    return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
  }
  if (chunk === "VP8 ") {
    return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const b = buf.readUInt32LE(21);
    return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff) };
  }
  return null;
}

/** { ext, w, h } voor een JPEG of WebP, anders null. */
export function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const size = jpegSize(buf);
    return size && size.w > 0 && size.h > 0 ? { ext: "jpg", ...size } : null;
  }
  if (buf.length > 12 && buf.toString("latin1", 0, 4) === "RIFF"
      && buf.toString("latin1", 8, 12) === "WEBP") {
    const size = webpSize(buf);
    return size && size.w > 0 && size.h > 0 ? { ext: "webp", ...size } : null;
  }
  return null;
}

// ---------- geluid ----------

/** Het ffmpeg-invoerformaat (-f) voor deze bytes, of null als het geen bekend geluid is. */
export function sniffAudio(buf) {
  if (buf.length < 12) return null;
  const s = (a, b) => buf.toString("latin1", a, b);
  if (s(0, 3) === "ID3") return "mp3";
  if (s(4, 8) === "ftyp") return "mov";          // m4a, mp4, 3gp, mov
  if (s(0, 4) === "OggS") return "ogg";
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return "matroska"; // webm, mka
  if (s(0, 4) === "RIFF" && s(8, 12) === "WAVE") return "wav";
  if (s(0, 4) === "fLaC") return "flac";
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return "aac";   // ADTS
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return "mp3";   // MPEG-frame
  return null;
}

const TIMEOUT_MS = 30_000;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exit ${code}: ${err.trim()}`));
    });
  });
}

// Eén omzetting tegelijk.
let queue = Promise.resolve();
function serial(fn) {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

const MAX_BITRATE = 64_000;
const MIN_BITRATE = 16_000;
const MIN_SOURCE_BITRATE = 32_000;

/**
 * Zet geluid om naar m4a (AAC, mono) dat in elke browser en op elk toestel
 * speelt. De bitrate gaat omlaag als het anders niet onder [maxBytes] past.
 *
 * Geeft { data } of { error: "invalid_audio" | "too_long" }.
 */
export function convertAudio(buf, maxBytes) {
  const format = sniffAudio(buf);
  if (!format) return Promise.resolve({ error: "invalid_audio" });
  return serial(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gf-audio-"));
    const input = path.join(dir, "in");
    const output = path.join(dir, "out.m4a");
    try {
      await fs.writeFile(input, buf);
      const common = ["-v", "error", "-protocol_whitelist", "file", "-f", format];
      let duration;
      try {
        const out = await run("ffprobe", [...common, "-select_streams", "a:0",
          "-show_entries", "stream=codec_type:format=duration", "-of", "json", input]);
        const info = JSON.parse(out);
        if (!info.streams?.length) return { error: "invalid_audio" };
        duration = Number(info.format?.duration);
        // Een opname uit de browser (MediaRecorder, webm) zet geen of een
        // verkeerde duur in de header. Dan echt afspelen naar niets: kost een
        // fractie van het omzetten, en levert de juiste duur.
        const progress = await run("ffmpeg", ["-nostdin", ...common, "-i", input,
          "-map", "0:a:0", "-f", "null", "-progress", "pipe:1", "-"]);
        const times = [...progress.matchAll(/out_time_us=(\d+)/g)].map((m) => Number(m[1]));
        const decoded = times.length ? times[times.length - 1] / 1e6 : NaN;
        if (Number.isFinite(decoded) && decoded > 0) duration = decoded;
      } catch {
        return { error: "invalid_audio" };
      }
      if (!Number.isFinite(duration) || duration <= 0) return { error: "invalid_audio" };

      // Ruimte voor de mp4-container: 8% plus een paar KB.
      const fit = Math.floor(((maxBytes - 4096) * 8 * 0.92) / duration);
      // Niet groter maken dan het origineel: een opname van 32 kbit/s wordt
      // er bij 64 kbit/s niet beter van, alleen twee keer zo groot.
      const source = Math.round((buf.length * 8 * 1.25) / duration);
      let bitrate = Math.min(MAX_BITRATE, fit, Math.max(MIN_SOURCE_BITRATE, source));
      if (bitrate < MIN_BITRATE) return { error: "too_long" };
      // Waar het resultaat op uit moet komen. De AAC-encoder van ffmpeg haalt
      // de gevraagde bitrate niet altijd (bij een browseropname soms anderhalf
      // keer zoveel); dan nog eens, met een evenredig lagere bitrate.
      const goal = Math.min(maxBytes,
        Math.max(buf.length * 1.3, 4096 + (MIN_SOURCE_BITRATE * duration) / 8));

      let data;
      for (let attempt = 0; attempt < 3; attempt++) {
        const rate = bitrate >= 48_000 ? 44100 : bitrate >= 32_000 ? 32000 : 22050;
        try {
          await run("ffmpeg", ["-nostdin", ...common, "-i", input,
            "-map", "0:a:0", "-vn", "-map_metadata", "-1", "-ac", "1", "-ar", String(rate),
            "-c:a", "aac", "-b:a", String(bitrate), "-movflags", "+faststart",
            "-f", "mp4", "-y", output]);
        } catch {
          return { error: "invalid_audio" };
        }
        data = await fs.readFile(output);
        if (data.length <= goal) break;
        const next = Math.floor(bitrate * (goal / data.length) * 0.95);
        if (next < MIN_BITRATE) break;
        bitrate = next;
      }
      if (data.length > maxBytes) return { error: "too_long" };
      return { data };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
