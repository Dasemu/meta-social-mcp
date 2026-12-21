import crypto from "crypto";
import fs from "fs";
import { fromJsonSchema } from "@modelcontextprotocol/server";

// Servidor de la extension experimental MCP "File Uploads and Downloads"
// (io.modelcontextprotocol/files). Solo la parte de subidas: el cliente (Claude) sube el archivo
// adjunto del usuario por PUT a una URL que devuelve la herramienta, sin pasar los bytes por /mcp.
export const FILES_EXTENSION = "io.modelcontextprotocol/files";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const PENDING_TTL_MS = 60 * 60 * 1000;

export const filesExtension = {
  id: FILES_EXTENSION,
  setup(ctx) {
    ctx.capability({ upload: {} });
  },
};

// True solo si esta misma llamada declara soporte de `upload`/`download`.
export function callDeclares(ctx, direction) {
  const files = ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES]?.extensions?.[FILES_EXTENSION];
  if (!files || typeof files !== "object" || Array.isArray(files)) return false;
  if (files.revision !== undefined) return false; // revision desconocida: como no declarada
  const setting = files[direction];
  return typeof setting === "object" && setting !== null && !Array.isArray(setting);
}

export function fileArgumentSchema({ accept, maxSize, description } = {}) {
  return {
    type: "object",
    ...(description ? { description } : {}),
    "x-mcp-file": { ...(accept ? { accept } : {}), ...(maxSize ? { maxSize } : {}) },
    properties: {
      id: { type: "string", minLength: 1, maxLength: 128 },
      name: { type: "string" },
      mimeType: { type: "string" },
      size: { type: "integer", minimum: 0 },
      digest: {
        type: "object",
        properties: { algorithm: { const: "sha-256" }, value: { type: "string" } },
        required: ["algorithm", "value"],
      },
    },
    required: ["id", "mimeType", "size"],
  };
}

export function fileToolInput(extraProperties, fileOptions) {
  return fromJsonSchema({
    type: "object",
    properties: { ...extraProperties, file: fileArgumentSchema(fileOptions) },
    required: ["file"],
  });
}

export class FileTransferRefusal extends Error {}
export class InvalidRequestState extends Error {}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

// Subidas pendientes: el requestState es un id aleatorio de un solo uso ligado a la herramienta y sus argumentos.
export class PendingUploads {
  constructor() {
    this.pending = new Map();
  }

  purge() {
    const now = Date.now();
    for (const [id, upload] of this.pending) if (upload.expires < now) this.pending.delete(id);
  }

  create(tool, args, details) {
    this.purge();
    const id = crypto.randomBytes(32).toString("base64url");
    this.pending.set(id, { tool, args: JSON.stringify(sortKeys(args)), expires: Date.now() + PENDING_TTL_MS, used: false, ...details });
    return id;
  }

  // Segunda llamada: valida el estado, lo marca como usado y devuelve los detalles guardados.
  consume(id, tool, args) {
    const upload = this.pending.get(id);
    if (!upload || upload.used || upload.expires < Date.now()) throw new InvalidRequestState();
    if (upload.tool !== tool || upload.args !== JSON.stringify(sortKeys(args))) throw new InvalidRequestState();
    upload.used = true;
    this.pending.delete(id);
    return upload;
  }
}

export function stagedFileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return undefined;
  }
}

