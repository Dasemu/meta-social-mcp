import { getAccount, accountToken, apiHost } from "./accounts.js";

function ver() {
  return process.env.META_GRAPH_VERSION || "v21.0";
}

// El campo paging.next/previous que devuelve la Graph API incluye el access_token
// en la propia URL (para poder seguir el cursor sin credenciales aparte). Como esa
// respuesta se reenvia tal cual al modelo, hay que quitarlo antes de devolverla.
function stripTokenFromPaging(data) {
  if (!data || !data.paging) return data;
  for (const key of ["next", "previous"]) {
    const link = data.paging[key];
    if (typeof link !== "string") continue;
    try {
      const u = new URL(link);
      u.searchParams.delete("access_token");
      data.paging[key] = u.toString();
    } catch {
      // URL no parseable: la dejamos como esta
    }
  }
  return data;
}

// Traduce los errores de la Graph API a un mensaje con causa y accion recomendada, para que
// el cliente (normalmente un agente) sepa si reintentar o avisar a una persona.
const ERROR_HINTS = [
  {
    match: (e) => e.code === 190 && e.error_subcode === 460,
    kind: "TOKEN_INVALIDATED",
    retryable: false,
    hint:
      "Meta invalido la sesion del token (cambio de contrasena o revision de seguridad de la cuenta). " +
      "Genera un token nuevo; para que no vuelva a pasar usa un token de usuario del sistema del Business Manager.",
  },
  {
    match: (e) => e.code === 190 && e.error_subcode === 463,
    kind: "TOKEN_EXPIRED",
    retryable: false,
    hint: "El token ha caducado. Genera uno nuevo (npm run extend-token) o usa un token de usuario del sistema.",
  },
  {
    match: (e) => e.code === 190,
    kind: "TOKEN_INVALID",
    retryable: false,
    hint: "Token no valido o revocado. Revisa el token de esta cuenta y vuelve a generarlo si hace falta.",
  },
  {
    match: (e) => e.code === 10 || e.code === 200 || (e.code >= 200 && e.code < 300),
    kind: "PERMISSION_DENIED",
    retryable: false,
    hint: "Al token le falta un permiso para esta operacion (revisa los scopes de la app y del token).",
  },
  {
    match: (e) => [4, 17, 32, 613].includes(e.code) || e.code === 80001 || e.code === 80002,
    kind: "RATE_LIMIT",
    retryable: true,
    hint: "Limite de llamadas alcanzado. Espera unos minutos antes de reintentar; no reintentes en bucle.",
  },
  {
    match: (e) => e.code === 9007 || e.error_subcode === 2207027,
    kind: "MEDIA_NOT_READY",
    retryable: true,
    hint: "El contenedor de Instagram aun no esta listo. Espera y reintenta la publicacion del mismo contenedor.",
  },
  {
    match: (e) => e.code === 1 || e.code === 2 || e.is_transient,
    kind: "TRANSIENT",
    retryable: true,
    hint: "Error temporal de Meta. Comprueba si la accion se completo (p. ej. list_posts) antes de reintentar una vez.",
  },
  {
    match: (e) => e.code === 100,
    kind: "INVALID_PARAMETER",
    retryable: false,
    hint: "Parametro o ID no valido para esta cuenta/version de la API.",
  },
];

export class GraphApiError extends Error {
  constructor(path, apiError, status) {
    const e = apiError || {};
    const rule = ERROR_HINTS.find((r) => r.match(e));
    const codeTxt = e.code !== undefined ? ` [${e.code}${e.error_subcode ? `/${e.error_subcode}` : ""}]` : "";
    const base = `Graph API error (${path})${codeTxt}: ${e.error_user_msg || e.message || status}`;
    super(rule ? `${base}\n${rule.kind}: ${rule.hint}` : base);
    this.name = "GraphApiError";
    this.kind = rule?.kind || "UNKNOWN";
    this.retryable = rule ? rule.retryable : false;
    this.code = e.code;
    this.subcode = e.error_subcode;
    this.fbtraceId = e.fbtrace_id;
  }
}

// ---------- Token de Pagina ----------
// Las llamadas a nodos de Pagina (publicar, listar posts, insights...) exigen un Page Access
// Token ("nueva experiencia de las paginas": error 190/2069032 o #200 publish_actions si se usa
// un token de usuario o de usuario del sistema). Si la cuenta esta configurada con un token de
// usuario, se obtiene aqui el token de la Pagina a partir de el (GET {pageId}?fields=access_token)
// y se guarda en memoria. Si la consulta falla o no devuelve token, se usa el token configurado.
const PAGE_TOKEN_TTL_MS = 60 * 60 * 1000;
const pageTokenCache = new Map();

export function clearPageTokenCache() {
  pageTokenCache.clear();
}

async function resolveToken(acc) {
  const base = accountToken(acc);
  if (!acc.pageId || (acc.api && acc.api !== "facebook")) return base;
  const cached = pageTokenCache.get(acc.alias);
  if (cached && cached.base === base && cached.expires > Date.now()) return cached.token;
  let token = base;
  try {
    const url = new URL(`${apiHost(acc)}/${ver()}/${acc.pageId}`);
    url.searchParams.set("fields", "access_token");
    url.searchParams.set("access_token", base);
    const res = await fetch(url.toString());
    const data = await res.json();
    if (res.ok && !data.error && typeof data.access_token === "string" && data.access_token) {
      token = data.access_token;
    }
  } catch {
    token = base;
  }
  pageTokenCache.set(acc.alias, { base, token, expires: Date.now() + PAGE_TOKEN_TTL_MS });
  return token;
}

async function graphRequest(path, { method = "GET", params = {}, account } = {}) {
  const acc = account || getAccount();
  // getPageAndIgIds/extend-token pasan su propio access_token en params.
  const token = params.access_token || (await resolveToken(acc));

  const url = new URL(`${apiHost(acc)}/${ver()}/${path}`);
  const qs = { ...params, access_token: token };
  const entries = Object.entries(qs).filter(([, v]) => v !== undefined && v !== null);

  let res;
  if (method === "GET" || method === "DELETE") {
    entries.forEach(([k, v]) => url.searchParams.set(k, String(v)));
    res = await fetch(url.toString(), { method });
  } else {
    // POST en el cuerpo: evita URLs enormes con captions largos y no deja el token en logs de URL.
    const body = new URLSearchParams();
    entries.forEach(([k, v]) => body.set(k, typeof v === "object" ? JSON.stringify(v) : String(v)));
    res = await fetch(url.toString(), { method, body });
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Graph API (${path}) devolvio una respuesta no JSON (HTTP ${res.status})`);
  }
  if (!res.ok || data.error) {
    if (data?.error?.code === 190 && !params.access_token) pageTokenCache.delete(acc.alias);
    throw new GraphApiError(path, data?.error, res.statusText);
  }
  return stripTokenFromPaging(data);
}

// ---------- Publicacion: Facebook Page ----------

// Programacion nativa de Facebook: published=false + scheduled_publish_time (Unix, entre
// 10 minutos y 30 dias en el futuro). Instagram no tiene programacion por API.
export function scheduleParams(scheduledTime, now = Date.now()) {
  if (!scheduledTime) return {};
  const ms = /^\d+$/.test(String(scheduledTime)) ? Number(scheduledTime) * 1000 : Date.parse(scheduledTime);
  if (Number.isNaN(ms)) throw new Error(`scheduledTime no es una fecha valida: ${scheduledTime}`);
  const delta = ms - now;
  if (delta < 10 * 60 * 1000 || delta > 30 * 24 * 3600 * 1000) {
    throw new Error("scheduledTime debe estar entre 10 minutos y 30 dias en el futuro (limite de Facebook)");
  }
  return { published: "false", scheduled_publish_time: Math.floor(ms / 1000) };
}

export async function publishFacebookPost({ account, pageId, message, imageUrl, videoUrl, linkUrl, media, scheduledTime }) {
  const schedule = scheduleParams(scheduledTime);
  if (media && media.length >= 2) {
    return publishFacebookCarousel({ account, pageId, message, media, linkUrl, schedule });
  }
  if (videoUrl) {
    return graphRequest(`${pageId}/videos`, {
      account,
      method: "POST",
      params: { file_url: videoUrl, description: message, ...schedule },
    });
  }
  if (imageUrl) {
    return graphRequest(`${pageId}/photos`, {
      account,
      method: "POST",
      params: { url: imageUrl, caption: message, ...schedule },
    });
  }
  return graphRequest(`${pageId}/feed`, {
    account,
    method: "POST",
    params: { message, link: linkUrl, ...schedule },
  });
}

export async function listScheduledFacebookPosts({ account, pageId, limit = 25 }) {
  return graphRequest(`${pageId}/scheduled_posts`, {
    account,
    params: { fields: "id,message,scheduled_publish_time,created_time,permalink_url", limit },
  });
}

export async function deleteObject({ account, objectId }) {
  return graphRequest(objectId, { account, method: "DELETE" });
}

// FB multi-foto/video: cada elemento se sube sin publicar y luego se referencia
// desde un post de feed via attached_media.
async function publishFacebookCarousel({ account, pageId, message, media, linkUrl, schedule = {} }) {
  if (media.length < 2 || media.length > 10) {
    throw new Error("Un post multi-foto/video de Facebook admite entre 2 y 10 elementos");
  }
  const attachments = [];
  for (const item of media) {
    const isVideo = item.type === "video";
    const uploaded = await graphRequest(`${pageId}/${isVideo ? "videos" : "photos"}`, {
      account,
      method: "POST",
      params: isVideo
        ? { file_url: item.url, published: "false" }
        : { url: item.url, published: "false" },
    });
    attachments.push({ media_fbid: uploaded.id });
  }

  const params = { message, link: linkUrl, ...schedule };
  attachments.forEach((att, i) => {
    params[`attached_media[${i}]`] = JSON.stringify(att);
  });

  return graphRequest(`${pageId}/feed`, { account, method: "POST", params });
}

// ---------- Publicacion: Instagram (cuenta profesional) ----------

// Opciones extra de Instagram (todas opcionales):
//   collaborators  hasta 3 usernames invitados como coautores (reels, imagenes y carruseles).
//   coverUrl       solo reels: URL publica de un JPEG para la portada (gana a thumbOffsetMs).
//   thumbOffsetMs  solo reels/videos: milisegundo del fotograma usado como miniatura.
//   shareToFeed    solo reels: true = aparece tambien en el feed (por defecto de Meta: true).
//   altText        solo imagenes (y elementos imagen de carruseles): texto alternativo.
//   aiGenerated    true = etiqueta "Informacion de IA" de Instagram (reels, imagenes y carruseles). En un
//                  carrusel va solo en el contenedor padre: Meta da error si se envia en los hijos.
function igExtras({ collaborators, coverUrl, thumbOffsetMs, shareToFeed, altText, aiGenerated }, kind) {
  const p = {};
  if (collaborators?.length) p.collaborators = JSON.stringify(collaborators);
  if (kind === "reel") {
    if (coverUrl) p.cover_url = coverUrl;
    if (thumbOffsetMs !== undefined) p.thumb_offset = thumbOffsetMs;
    if (shareToFeed !== undefined) p.share_to_feed = shareToFeed ? "true" : "false";
  }
  if (kind === "image" && altText) p.alt_text = altText;
  if (aiGenerated) p.is_ai_generated = "true";
  return p;
}

export async function publishInstagramPost({ account, igBusinessId, imageUrl, videoUrl, caption, media, options = {} }) {
  if (media && media.length >= 2) {
    return publishInstagramCarousel({ account, igBusinessId, caption, media, options });
  }
  if (!imageUrl && !videoUrl) {
    throw new Error("Instagram requiere imageUrl o videoUrl (contenido accesible por URL publica)");
  }
  const mediaParams = videoUrl
    ? { video_url: videoUrl, media_type: "REELS", caption: caption || "", ...igExtras(options, "reel") }
    : { image_url: imageUrl, caption: caption || "", ...igExtras(options, "image") };

  // 1. Crear contenedor de media
  const container = await graphRequest(`${igBusinessId}/media`, {
    account,
    method: "POST",
    params: mediaParams,
  });

  // Imagenes y videos necesitan tiempo de procesamiento antes de publicarse
  await waitUntilContainerReady(container.id, { account, video: Boolean(videoUrl) });

  // 2. Publicar el contenedor
  const published = await graphRequest(`${igBusinessId}/media_publish`, {
    account,
    method: "POST",
    params: { creation_id: container.id },
  });
  return { ...published, containerId: container.id };
}

// Historias de Instagram: media_type=STORIES con image_url o video_url. No llevan caption.
export async function publishInstagramStory({ account, igBusinessId, imageUrl, videoUrl }) {
  if (Boolean(imageUrl) === Boolean(videoUrl)) throw new Error("Una historia necesita imageUrl o videoUrl (solo uno)");
  const container = await graphRequest(`${igBusinessId}/media`, {
    account,
    method: "POST",
    params: { media_type: "STORIES", ...(videoUrl ? { video_url: videoUrl } : { image_url: imageUrl }) },
  });
  await waitUntilContainerReady(container.id, { account, video: Boolean(videoUrl) });
  const published = await graphRequest(`${igBusinessId}/media_publish`, {
    account,
    method: "POST",
    params: { creation_id: container.id },
  });
  return { ...published, containerId: container.id };
}

// IG carrusel: cada elemento es un child container (is_carousel_item=true),
// se agrupan en un container padre de tipo CAROUSEL y se publica ese.
async function publishInstagramCarousel({ account, igBusinessId, caption, media, options = {} }) {
  if (media.length < 2 || media.length > 10) {
    throw new Error("Un carrusel de Instagram admite entre 2 y 10 elementos");
  }

  const childIds = [];
  let hasVideo = false;
  for (const item of media) {
    const isVideo = item.type === "video";
    hasVideo ||= isVideo;
    const child = await graphRequest(`${igBusinessId}/media`, {
      account,
      method: "POST",
      params: isVideo
        ? { video_url: item.url, media_type: "VIDEO", is_carousel_item: "true" }
        : {
            image_url: item.url,
            is_carousel_item: "true",
            ...(item.altText ? { alt_text: item.altText } : {}),
          },
    });
    childIds.push(child.id);
  }
  // Los hijos se procesan en paralelo en Meta: se espera a todos despues de crearlos.
  for (const id of childIds) {
    await waitUntilContainerReady(id, { account, video: hasVideo });
  }

  const parent = await graphRequest(`${igBusinessId}/media`, {
    account,
    method: "POST",
    params: {
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption: caption || "",
      ...igExtras({ collaborators: options.collaborators, aiGenerated: options.aiGenerated }, "carousel"),
    },
  });
  await waitUntilContainerReady(parent.id, { account, video: hasVideo });

  const published = await graphRequest(`${igBusinessId}/media_publish`, {
    account,
    method: "POST",
    params: { creation_id: parent.id },
  });
  return { ...published, containerId: parent.id };
}

// Un reel de 60-90 s puede tardar varios minutos en procesarse: el limite es configurable
// (IG_VIDEO_TIMEOUT_SECONDS, 300 por defecto; imagenes: IG_IMAGE_TIMEOUT_SECONDS, 60).
async function waitUntilContainerReady(containerId, { account, video = false, intervalMs = 3000 } = {}) {
  const timeoutSeconds = video
    ? Number(process.env.IG_VIDEO_TIMEOUT_SECONDS) || 300
    : Number(process.env.IG_IMAGE_TIMEOUT_SECONDS) || 60;
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last;
  while (Date.now() < deadline) {
    const status = await graphRequest(containerId, {
      account,
      params: { fields: "status_code,status" },
    });
    last = status;
    if (status.status_code === "FINISHED" || status.status_code === "PUBLISHED") return;
    if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
      throw new Error(
        `El contenedor de Instagram fallo al procesarse (${containerId}): ${status.status || status.status_code}. ` +
          "Revisa formato (MP4 H.264/AAC, 9:16, <15 min para reels; JPEG para imagenes) y que la URL sea publica."
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `MEDIA_NOT_READY: Instagram no termino de procesar el contenedor ${containerId} en ${timeoutSeconds}s ` +
      `(ultimo estado: ${last?.status_code || "desconocido"}). No se ha publicado nada: puedes reintentar mas tarde ` +
      "con publish_container pasando este containerId, sin volver a subir el archivo."
  );
}

// Publica un contenedor ya creado (util tras un MEDIA_NOT_READY por timeout).
export async function publishInstagramContainer({ account, igBusinessId, containerId }) {
  await waitUntilContainerReady(containerId, { account, video: true });
  const published = await graphRequest(`${igBusinessId}/media_publish`, {
    account,
    method: "POST",
    params: { creation_id: containerId },
  });
  return { ...published, containerId };
}

// ---------- Lectura de historico propio ----------

const FB_POST_FIELDS =
  "id,message,created_time,permalink_url,full_picture,attachments{media_type,url,media},status_type";

const IG_MEDIA_FIELDS =
  "id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count";

export async function listFacebookPosts({ account, pageId, limit = 10, after }) {
  return graphRequest(`${pageId}/posts`, {
    account,
    params: { fields: FB_POST_FIELDS, limit, after },
  });
}

export async function listInstagramMedia({ account, igBusinessId, limit = 10, after }) {
  return graphRequest(`${igBusinessId}/media`, {
    account,
    params: { fields: IG_MEDIA_FIELDS, limit, after },
  });
}

// ---------- Comentarios ----------

// Los comentarios de Facebook e Instagram tienen campos distintos (message/from frente a
// text/username): pedir un campo que no existe en la plataforma da error #100.
const FB_COMMENT_FIELDS = "id,message,from,created_time,like_count,comment_count";
const IG_COMMENT_FIELDS = "id,text,username,from,timestamp,like_count";

function commentFields(platform) {
  return platform === "instagram" ? IG_COMMENT_FIELDS : FB_COMMENT_FIELDS;
}

export async function listComments({ account, platform, objectId, isComment = false, limit = 25, after }) {
  // En IG, las respuestas de un comentario cuelgan de /replies, no de /comments.
  const edge = platform === "instagram" && isComment ? "replies" : "comments";
  return graphRequest(`${objectId}/${edge}`, {
    account,
    params: { fields: commentFields(platform), limit, after },
  });
}

export async function getComment({ account, platform, commentId }) {
  return graphRequest(commentId, { account, params: { fields: commentFields(platform) } });
}

// FB: una respuesta es un comentario anidado, se crea igual que un comentario normal
// sobre el comment-id padre (edge /comments).
export async function replyFacebookComment({ account, commentId, message }) {
  return graphRequest(`${commentId}/comments`, {
    account,
    method: "POST",
    params: { message },
  });
}

// IG: las respuestas usan un edge dedicado /replies sobre el ig-comment-id.
export async function replyInstagramComment({ account, commentId, message }) {
  return graphRequest(`${commentId}/replies`, {
    account,
    method: "POST",
    params: { message },
  });
}

// ---------- Respuestas privadas (DM a quien comento) ----------
//
// Meta permite UN mensaje privado por comentario, dentro de los 7 dias siguientes al
// comentario. Despues solo se puede seguir la conversacion si la persona contesta (ventana
// de 24 h). Endpoint: POST /{id}/messages con recipient={comment_id} y message={text}.
//   - Instagram con API de Instagram Login: graph.instagram.com/{ig-id}/messages
//     (permisos instagram_business_basic + instagram_business_manage_comments).
//   - Instagram con Facebook Login: graph.facebook.com/{ig-id}/messages con token de Pagina
//     (instagram_basic, instagram_manage_comments, instagram_manage_messages, pages_read_engagement).
//   - Facebook: graph.facebook.com/{page-id}/messages con token de Pagina (pages_messaging).
export async function sendPrivateReply({ account, platform, ownerId, commentId, message }) {
  return graphRequest(`${ownerId}/messages`, {
    account,
    method: "POST",
    params: {
      recipient: { comment_id: commentId },
      message: { text: message },
      ...(platform === "facebook" ? { messaging_type: "RESPONSE" } : {}),
    },
  });
}

// ---------- Moderacion ----------

// Ocultar: IG usa `hide`, FB `is_hidden`. Un comentario oculto solo lo ve quien lo escribio.
export async function hideComment({ account, platform, commentId, hide = true }) {
  return graphRequest(commentId, {
    account,
    method: "POST",
    params: platform === "instagram" ? { hide: hide ? "true" : "false" } : { is_hidden: hide ? "true" : "false" },
  });
}

// ---------- Bandeja de mensajes (DMs) ----------
//
// Con api "facebook" los DMs de Instagram y Messenger cuelgan de la Pagina
// (/{page-id}/conversations?platform=instagram|messenger, envio por /{page-id}/messages).
// Con api "instagram" (Instagram Login) cuelgan de la cuenta de IG.
// Fuera de la ventana de 24 h desde el ultimo mensaje de la persona, Meta rechaza el envio.
function inboxOwner(account, platform) {
  if (account.api === "instagram") return account.igId;
  if (!account.pageId) throw new Error(`La cuenta "${account.alias}" no tiene pageId: los DMs van por la Pagina`);
  return account.pageId;
}

export async function listConversations({ account, platform = "instagram", limit = 20, after }) {
  return graphRequest(`${inboxOwner(account, platform)}/conversations`, {
    account,
    params: {
      platform,
      fields: "id,updated_time,participants,messages.limit(1){id,message,from,created_time}",
      limit,
      after,
    },
  });
}

export async function getConversationMessages({ account, conversationId, limit = 20 }) {
  return graphRequest(conversationId, {
    account,
    params: { fields: `participants,messages.limit(${limit}){id,message,from,to,created_time,attachments}` },
  });
}

export async function sendDirectMessage({ account, platform = "instagram", recipientId, message }) {
  return graphRequest(`${inboxOwner(account, platform)}/messages`, {
    account,
    method: "POST",
    params: {
      recipient: { id: recipientId },
      message: { text: message },
      ...(account.api === "instagram" ? {} : { messaging_type: "RESPONSE" }),
    },
  });
}

// ---------- Verificacion de cuentas ----------

export async function getOwnUsername(account) {
  if (!account.igId) return undefined;
  const me = await graphRequest(account.igId, { account, params: { fields: "username" } });
  return me.username;
}

export async function verifyAccount(account) {
  const out = {};
  if (account.pageId && account.api !== "instagram") {
    out.page = await graphRequest(account.pageId, { account, params: { fields: "id,name" } });
  }
  if (account.igId) {
    out.instagram = await graphRequest(account.igId, {
      account,
      params: { fields: account.api === "instagram" ? "id,username,account_type" : "id,username" },
    });
  }
  return out;
}

// ---------- Insights ----------
//
// Meta deprecia y renombra metricas de insights entre versiones de la Graph API con
// cierta frecuencia, asi que estas listas son solo un valor por defecto razonable:
// si la API responde con error de metrica invalida, hay que pasar `metrics` explicito
// con las metricas vigentes para la version configurada (META_GRAPH_VERSION).
//
// Confirmado en v26.0: toda la familia "post_impressions*"/"post_engaged_users" fue
// retirada (error #100). Las metricas de post que siguen aceptando son post_clicks,
// post_reactions_by_type_total, post_reactions_like_total, post_activity_by_action_type
// (universales), y para posts de video/reel ademas post_video_views, post_video_view_time,
// post_video_avg_time_watched, blue_reels_play_count (fallan con #100 en posts sin video,
// por eso no van en el default).
const DEFAULT_FB_POST_METRICS = [
  "post_clicks",
  "post_reactions_by_type_total",
  "post_reactions_like_total",
  "post_activity_by_action_type",
];
const DEFAULT_IG_MEDIA_METRICS = ["reach", "likes", "comments", "saved", "shares", "total_interactions"];
// Confirmed on v26.0. IG metrics such as profile_views or views need metric_type=total_value,
// so they are not part of the default. Instagram rejects requests without `period`.
const DEFAULT_FB_PAGE_METRICS = [
  "page_media_view",
  "page_total_media_view_unique",
  "page_post_engagements",
  "page_follows",
];
const DEFAULT_IG_ACCOUNT_METRICS = ["reach", "follower_count"];

// El period por defecto de la API para /{post-id}/insights cuando se omite `period` no
// es fiable: en la practica hemos visto que sin period explicito Meta aplica una ventana
// de fechas estrecha (dias recientes) y devuelve data:[] para posts fuera de ella, en vez
// de agregar "desde que se publico" como cabria esperar. Por eso aqui SIEMPRE se manda
// period explicito (lifetime salvo que se pida otro), y nunca since/until — since/until
// combinado con period=lifetime tampoco tiene sentido (lifetime ya es "desde publicacion").
export async function getFacebookPostInsights({ account, postId, metrics, period = "lifetime" }) {
  return graphRequest(`${postId}/insights`, {
    account,
    params: { metric: (metrics?.length ? metrics : DEFAULT_FB_POST_METRICS).join(","), period },
  });
}

export async function getInstagramMediaInsights({ account, mediaId, metrics }) {
  return graphRequest(`${mediaId}/insights`, {
    account,
    params: { metric: (metrics?.length ? metrics : DEFAULT_IG_MEDIA_METRICS).join(",") },
  });
}

export async function getFacebookPageInsights({ account, pageId, metrics, period = "day", since, until }) {
  return graphRequest(`${pageId}/insights`, {
    account,
    params: {
      metric: (metrics?.length ? metrics : DEFAULT_FB_PAGE_METRICS).join(","),
      period,
      since,
      until,
    },
  });
}

export async function getInstagramAccountInsights({ account, igBusinessId, metrics, period = "day", since, until }) {
  return graphRequest(`${igBusinessId}/insights`, {
    account,
    params: {
      metric: (metrics?.length ? metrics : DEFAULT_IG_ACCOUNT_METRICS).join(","),
      period,
      since,
      until,
    },
  });
}

// ---------- Utilidades de configuracion ----------

export async function getPageAndIgIds(userToken) {
  const accounts = await graphRequest("me/accounts", {
    params: { fields: "name,access_token", access_token: userToken },
  });
  const results = [];
  for (const page of accounts.data || []) {
    let igId = null;
    try {
      const ig = await graphRequest(page.id, {
        params: { fields: "instagram_business_account", access_token: userToken },
      });
      igId = ig.instagram_business_account?.id || null;
    } catch {
      igId = null;
    }
    results.push({
      pageId: page.id,
      pageName: page.name,
      pageAccessToken: page.access_token,
      igBusinessId: igId,
    });
  }
  return results;
}

export async function exchangeForLongLivedToken({ appId, appSecret, shortToken }) {
  return graphRequest("oauth/access_token", {
    params: {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortToken,
    },
  });
}
