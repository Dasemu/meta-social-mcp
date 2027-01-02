// Registro de cuentas: permite gestionar varias Paginas de Facebook / cuentas de Instagram
// desde un mismo servidor. Cada herramienta acepta un parametro opcional `account` (alias);
// si se omite se usa la cuenta por defecto.
//
// Configuracion:
//   META_ACCOUNTS='[{"alias":"marca","tokenEnv":"META_TOKEN_MARCA","pageId":"123","igId":"178..."},
//                   {"alias":"creador","tokenEnv":"META_TOKEN_CREADOR","igId":"178...","api":"instagram"}]'
//   META_DEFAULT_ACCOUNT=marca   (opcional; por defecto, la primera de la lista)
//
// Campos de cada cuenta:
//   alias     (obligatorio) nombre corto que se pasa como `account` en las herramientas.
//   token     token de acceso en claro, o
//   tokenEnv  nombre de la variable de entorno que contiene el token (recomendado: el JSON
//             queda sin secretos).
//   pageId    ID de la Facebook Page (necesario para publicar en Facebook y, con api
//             "facebook", para las respuestas privadas de Facebook).
//   igId      ID de la cuenta profesional de Instagram.
//   api       "facebook" (por defecto: graph.facebook.com, token de Pagina o de usuario del
//             sistema con la Pagina vinculada) o "instagram" (graph.instagram.com, token de
//             "Instagram API with Instagram Login", para cuentas sin Pagina de Facebook).
//
// Sin META_ACCOUNTS se mantiene el comportamiento anterior: una unica cuenta "default"
// construida con META_ACCESS_TOKEN, META_PAGE_ID y META_IG_BUSINESS_ID.

import { registerSecret } from "./redact.js";

const API_HOSTS = {
  facebook: "https://graph.facebook.com",
  instagram: "https://graph.instagram.com",
};

let cache = null;

function parseAccounts() {
  const raw = process.env.META_ACCOUNTS;
  if (!raw || !raw.trim()) {
    return [
      {
        alias: "default",
        tokenEnv: "META_ACCESS_TOKEN",
        pageId: process.env.META_PAGE_ID || undefined,
        igId: process.env.META_IG_BUSINESS_ID || undefined,
        api: "facebook",
      },
    ];
  }

  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    // Sin el mensaje de JSON.parse: cita un trozo del texto, que puede contener tokens.
    throw new Error("META_ACCOUNTS no es JSON valido");
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("META_ACCOUNTS debe ser un array JSON con al menos una cuenta");
  }

  const seen = new Set();
  return list.map((acc, i) => {
    if (!acc || typeof acc.alias !== "string" || !acc.alias.trim()) {
      throw new Error(`META_ACCOUNTS[${i}]: falta "alias"`);
    }
    const alias = acc.alias.trim();
    if (seen.has(alias)) throw new Error(`META_ACCOUNTS: alias repetido "${alias}"`);
    seen.add(alias);
    const api = acc.api || "facebook";
    if (!API_HOSTS[api]) {
      throw new Error(`META_ACCOUNTS[${i}] (${alias}): api debe ser "facebook" o "instagram"`);
    }
    if (!acc.token && !acc.tokenEnv) {
      throw new Error(`META_ACCOUNTS[${i}] (${alias}): falta "token" o "tokenEnv"`);
    }
    return {
      alias,
      token: acc.token,
      tokenEnv: acc.tokenEnv,
      pageId: acc.pageId ? String(acc.pageId) : undefined,
      igId: acc.igId ? String(acc.igId) : undefined,
      api,
    };
  });
}

function load() {
  if (!cache) {
    const accounts = parseAccounts();
    const def = process.env.META_DEFAULT_ACCOUNT || accounts[0].alias;
    if (!accounts.some((a) => a.alias === def)) {
      throw new Error(`META_DEFAULT_ACCOUNT="${def}" no coincide con ningun alias de META_ACCOUNTS`);
    }
    cache = { accounts, defaultAlias: def };
  }
  return cache;
}

export function listAccountConfigs() {
  const { accounts, defaultAlias } = load();
  return accounts.map((a) => ({ ...a, isDefault: a.alias === defaultAlias }));
}

export function getAccount(alias) {
  const { accounts, defaultAlias } = load();
  const wanted = alias || defaultAlias;
  const acc = accounts.find((a) => a.alias === wanted);
  if (!acc) {
    const known = accounts.map((a) => a.alias).join(", ");
    throw new Error(`Cuenta desconocida "${wanted}". Cuentas configuradas: ${known}`);
  }
  return acc;
}

export function accountToken(acc) {
  const token = acc.token || (acc.tokenEnv ? process.env[acc.tokenEnv] : undefined);
  if (!token) {
    throw new Error(
      `La cuenta "${acc.alias}" no tiene token: define ${acc.tokenEnv || "token"} en el entorno (.env)`
    );
  }
  registerSecret(token);
  return token;
}

export function apiHost(acc) {
  return API_HOSTS[acc.api || "facebook"];
}

export function requirePageId(acc) {
  if (!acc.pageId) {
    throw new Error(
      `La cuenta "${acc.alias}" no tiene pageId configurado (Facebook no disponible para esta cuenta)`
    );
  }
  if (acc.api === "instagram") {
    throw new Error(
      `La cuenta "${acc.alias}" usa la API de Instagram Login: no puede operar sobre Facebook`
    );
  }
  return acc.pageId;
}

export function requireIgId(acc) {
  if (!acc.igId) {
    throw new Error(`La cuenta "${acc.alias}" no tiene igId configurado (Instagram no disponible)`);
  }
  return acc.igId;
}

// Solo para tests.
export function _resetAccountsCache() {
  cache = null;
}
