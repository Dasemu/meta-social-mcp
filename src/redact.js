// Ultimo filtro antes de devolver algo al cliente MCP: ninguna respuesta ni mensaje de error
// debe llevar credenciales. La Graph API las incluye, por ejemplo, en los enlaces paging.next /
// paging.previous de cualquier nivel (tambien en listas anidadas como data[].messages.paging).

const MASK = "[oculto]";
const SECRET_KEYS = ["access_token", "fb_exchange_token", "client_secret", "appsecret_proof"];
const SECRET_PARAM = new RegExp(`\\b(${SECRET_KEYS.join("|")})(=|%3D)[^&\\s"'<>#\\\\]+`, "gi");
const SECRET_ENV = ["META_ACCESS_TOKEN", "META_APP_SECRET", "MCP_AUTH_TOKEN", "MEDIA_SIGNING_SECRET"];
// Por debajo de este largo un valor no es un token real y podria coincidir con texto normal.
const MIN_SECRET_LENGTH = 16;

const known = new Set();

// Registra un token en uso para ocultarlo aunque aparezca suelto en un texto.
export function registerSecret(value) {
  if (typeof value === "string" && value.length >= MIN_SECRET_LENGTH) known.add(value);
}

export function redactText(value) {
  let out = String(value).replace(SECRET_PARAM, `$1$2${MASK}`);
  SECRET_ENV.forEach((name) => registerSecret(process.env[name]));
  for (const secret of known) {
    out = out.replaceAll(secret, MASK).replaceAll(encodeURIComponent(secret), MASK);
  }
  return out;
}

// Copia de un valor JSON sin credenciales, a cualquier profundidad.
export function redact(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SECRET_KEYS.includes(key))
        .map(([key, v]) => [key, redact(v)])
    );
  }
  return value;
}
