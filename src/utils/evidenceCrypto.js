// Het bestandsformaat van een bewijspakket. Elk pakket krijgt een eigen
// willekeurige AES-256-sleutel; die sleutel is versleuteld met de publieke
// RSA-sleutel (OAEP, SHA-256). De server heeft de privésleutel niet en kan een
// pakket dus wel maken, maar nooit meer openen.
//
//   "GFEVID1\n" | uint32 BE lengte kop | kop (JSON) | versleutelde data | tag (16)
//
// De kop hoort bij de controle (AAD): wie hem aanpast, maakt het pakket kapot.
// De data is gzip(JSON { manifest, files: { naam: base64 } }).
import crypto from "node:crypto";
import zlib from "node:zlib";

const MAGIC = Buffer.from("GFEVID1\n");

export const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/** Herkenning van een sleutel: staat in de kop en in de database. */
export function keyIdOf(publicKey) {
  return sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
}

export function sealPackage(publicKey, caseId, manifest, files) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt(
    { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  const head = Buffer.from(JSON.stringify({
    case: caseId, alg: "RSA-OAEP-256+A256GCM", key_id: keyIdOf(publicKey),
    key: wrapped.toString("base64"), iv: iv.toString("base64"),
  }));
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify({
    manifest,
    files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, b.toString("base64")])),
  })));
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(head);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length);
  return Buffer.concat([MAGIC, len, head, body, cipher.getAuthTag()]);
}

/** Opent een pakket en controleert elk bestand tegen het manifest. */
export function openPackage(privateKey, data) {
  if (data.length < MAGIC.length + 20 || !data.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Geen Goldfish-bewijspakket");
  }
  const headStart = MAGIC.length + 4;
  const headEnd = headStart + data.readUInt32BE(MAGIC.length);
  const headRaw = data.subarray(headStart, headEnd);
  const head = JSON.parse(headRaw.toString());
  const key = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(head.key, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(head.iv, "base64"));
  decipher.setAAD(headRaw);
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(headEnd, data.length - 16)), decipher.final()]);
  const { manifest, files: raw } = JSON.parse(zlib.gunzipSync(plain).toString());
  const files = {};
  for (const [name, b64] of Object.entries(raw)) {
    files[name] = Buffer.from(b64, "base64");
    const expected = manifest.files?.find((f) => f.name === name)?.sha256;
    if (sha256(files[name]) !== expected) throw new Error(`Controlegetal klopt niet: ${name}`);
  }
  return { caseId: head.case, manifest, files };
}
