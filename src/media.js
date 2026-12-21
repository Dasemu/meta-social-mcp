import fs from "fs";
import path from "path";
import crypto from "crypto";

const MIME_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

export function mediaDir() {
  const dir = process.env.MEDIA_DIR || path.join(process.cwd(), "media");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function extensionFor(mimeType, filename) {
  const fromName = path.extname(filename || "").replace(".", "").toLowerCase();
  if (/^[a-z0-9]{2,5}$/.test(fromName)) return fromName;
  return MIME_EXT[mimeType] || "bin";
}

function publicBaseUrl() {
  const base = process.env.MEDIA_BASE_URL;
  if (!base) throw new Error("Falta MEDIA_BASE_URL en el entorno (.env)");
  return base.replace(/\/+$/, "");
}

export function maxUploadBytes() {
  return (Number(process.env.MAX_UPLOAD_MB) || 50) * 1024 * 1024;
}

export function checkMime(mimeType) {
  if (!mimeType || !(mimeType.startsWith("image/") || mimeType.startsWith("video/"))) {
    throw new Error("mimeType debe ser image/* o video/*");
  }
}

function storeBuffer(buffer, { filename, mimeType }) {
  if (buffer.length === 0) throw new Error("El contenido esta vacio");
  if (buffer.length > maxUploadBytes()) {
    throw new Error(`El archivo supera el limite de ${maxUploadBytes() / (1024 * 1024)}MB`);
  }
  const storedName = `${crypto.randomUUID()}.${extensionFor(mimeType, filename)}`;
  fs.writeFileSync(path.join(mediaDir(), storedName), buffer);
  cleanupOldMedia();
  return { url: `${publicBaseUrl()}/media/${storedName}`, storedName, sizeBytes: buffer.length };
}

// Descarga un archivo de una URL (por ejemplo la URL firmada de un generador de imagenes o
// un enlace compartido de Nextcloud) y lo sirve desde este servidor con una URL estable.
// Asi el cliente no tiene que pasar el archivo en base64.
export async function saveMediaFromUrl({ sourceUrl, filename, mimeType }) {
  let parsed;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw new Error("sourceUrl no es una URL valida");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("sourceUrl debe ser http(s)");
  }
  const res = await fetch(parsed, { redirect: "follow" });
  if (!res.ok) throw new Error(`No se pudo descargar sourceUrl (HTTP ${res.status})`);
  const type = (mimeType || res.headers.get("content-type") || "").split(";")[0].trim();
  checkMime(type);
  const declared = Number(res.headers.get("content-length"));
  if (declared && declared > maxUploadBytes()) {
    throw new Error(`El archivo supera el limite de ${maxUploadBytes() / (1024 * 1024)}MB`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return storeBuffer(buffer, { filename: filename || path.basename(parsed.pathname), mimeType: type });
}

// ---------- Subida directa con URL firmada ----------
//
// create_upload_url devuelve una URL a la que se puede hacer `curl -T archivo` (PUT) sin
// credenciales del MCP: la firma HMAC caduca en pocos minutos y solo vale para ese nombre.
// Necesita MEDIA_SIGNING_SECRET (>= 32 caracteres).

function signingSecret() {
  const secret = process.env.MEDIA_SIGNING_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("Falta MEDIA_SIGNING_SECRET (>= 32 caracteres) en el entorno: subida firmada desactivada");
  }
  return secret;
}

function sign(storedName, mimeType, exp) {
  return crypto.createHmac("sha256", signingSecret()).update(`${storedName}\n${mimeType}\n${exp}`).digest("hex");
}

export function createUploadSlot({ filename, mimeType, expiresInSeconds = 900 }) {
  checkMime(mimeType);
  const storedName = `${crypto.randomUUID()}.${extensionFor(mimeType, filename)}`;
  const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(expiresInSeconds, 60), 3600);
  const sig = sign(storedName, mimeType, exp);
  const qs = new URLSearchParams({ type: mimeType, exp: String(exp), sig });
  return {
    uploadUrl: `${publicBaseUrl()}/upload/${storedName}?${qs}`,
    method: "PUT",
    headers: { "Content-Type": mimeType },
    url: `${publicBaseUrl()}/media/${storedName}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    maxBytes: maxUploadBytes(),
    example: `curl -sf -X PUT -H 'Content-Type: ${mimeType}' --data-binary @ARCHIVO '<uploadUrl>'`,
  };
}

// Handler Express para PUT /upload/:name (registrado antes del middleware de auth del MCP).
export function handleSignedUpload(req, res) {
  try {
    const storedName = req.params.name;
    if (!/^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(storedName)) {
      return res.status(400).json({ error: "nombre no valido" });
    }
    const { type, exp, sig } = req.query;
    const expNum = Number(exp);
    if (!type || !expNum || !sig) return res.status(400).json({ error: "faltan type/exp/sig" });
    if (expNum < Date.now() / 1000) return res.status(403).json({ error: "URL de subida caducada" });
    const expected = Buffer.from(sign(storedName, String(type), expNum));
    const given = Buffer.from(String(sig));
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      return res.status(403).json({ error: "firma no valida" });
    }
    const target = path.join(mediaDir(), storedName);
    if (fs.existsSync(target)) return res.status(409).json({ error: "ya subido" });
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).json({ error: "cuerpo vacio (usa Content-Type igual al firmado)" });
    }
    fs.writeFileSync(target, body);
    cleanupOldMedia();
    return res.status(201).json({ url: `${publicBaseUrl()}/media/${storedName}`, sizeBytes: body.length });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

export function saveMedia({ filename, mimeType, dataBase64 }) {
  checkMime(mimeType);
  if (!dataBase64) throw new Error("Falta dataBase64");
  return storeBuffer(Buffer.from(dataBase64, "base64"), { filename, mimeType });
}

function cleanupOldMedia() {
  const retentionDays = Number(process.env.MEDIA_RETENTION_DAYS) || 7;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const dir = mediaDir();
  for (const name of fs.readdirSync(dir)) {
    const filePath = path.join(dir, name);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoff) fs.unlinkSync(filePath);
    } catch {
      // ignora errores de limpieza puntuales, no deben afectar la subida actual
    }
  }
}

// Archivo ya subido a una ranura de subida (PUT /upload/<storedName>): su ruta, tamano y URL publica.
export function uploadedMedia(storedName) {
  if (!/^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(storedName)) throw new Error("nombre no valido");
  const target = path.join(mediaDir(), storedName);
  if (!fs.existsSync(target)) return undefined;
  return { path: target, sizeBytes: fs.statSync(target).size, url: `${publicBaseUrl()}/media/${storedName}` };
}
