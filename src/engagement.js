// Automatizacion "comenta PALABRA y te lo mando por DM".
//
// Recorre los comentarios de las ultimas publicaciones de una cuenta, detecta los que
// contienen alguna palabra clave y envia a cada autor UNA respuesta privada (limite de Meta:
// un DM por comentario, dentro de 7 dias). Opcionalmente responde tambien en publico.
//
// Para no repetir envios aunque el servidor sea stateless, guarda los comentarios ya
// atendidos en STATE_DIR/handled-comments.json (por defecto ./state). Un comentario que
// falla se reintenta en las siguientes ejecuciones hasta MAX_ATTEMPTS veces.

import fs from "fs";
import path from "path";
import {
  listInstagramMedia,
  listFacebookPosts,
  listComments,
  sendPrivateReply,
  replyInstagramComment,
  replyFacebookComment,
  getOwnUsername,
} from "./graph.js";
import { requireIgId, requirePageId } from "./accounts.js";

const MAX_ATTEMPTS = 3;
const ACCOUNT_WIDE_ERRORS = ["TOKEN_INVALIDATED", "TOKEN_EXPIRED", "TOKEN_INVALID", "PERMISSION_DENIED", "RATE_LIMIT"];
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 3600 * 1000;

function stateFile() {
  const dir = process.env.STATE_DIR || path.join(process.cwd(), "state");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "handled-comments.json");
}

export function loadState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  } catch {
    return { comments: {} };
  }
}

export function saveState(state) {
  // Se poda lo que ya no puede recibir respuesta privada (mas de 30 dias) para que no crezca.
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(state.comments)) {
    if (Date.parse(v.at) < cutoff) delete state.comments[k];
  }
  const file = stateFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

// Normaliza para comparar: sin tildes, mayusculas, solo letras/numeros.
export function normalize(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase();
}

// Coincidencia por palabra completa: "skills!!", "#SKILLS" o "quiero las skills" cuentan;
// "skillset" no.
export function matchKeyword(textValue, keywords) {
  const tokens = new Set(normalize(textValue).split(/[^A-Z0-9]+/).filter(Boolean));
  return keywords.find((k) => {
    const parts = normalize(k).split(/[^A-Z0-9]+/).filter(Boolean);
    if (parts.length === 1) return tokens.has(parts[0]);
    // Varias palabras: tienen que aparecer seguidas.
    const flat = ` ${normalize(textValue).split(/[^A-Z0-9]+/).filter(Boolean).join(" ")} `;
    return flat.includes(` ${parts.join(" ")} `);
  });
}

export function renderTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ""));
}

function commentInfo(platform, c) {
  return platform === "instagram"
    ? { id: c.id, text: c.text, username: c.username, authorId: c.from?.id, time: c.timestamp }
    : { id: c.id, text: c.message, username: c.from?.name, authorId: c.from?.id, time: c.created_time };
}

async function recentPosts({ acc, platform, postsLimit }) {
  const res =
    platform === "instagram"
      ? await listInstagramMedia({ account: acc, igBusinessId: requireIgId(acc), limit: postsLimit })
      : await listFacebookPosts({ account: acc, pageId: requirePageId(acc), limit: postsLimit });
  return (res.data || []).map((p) => p.id);
}

async function allComments({ acc, platform, postId, maxComments }) {
  const out = [];
  let after;
  while (out.length < maxComments) {
    const page = await listComments({ account: acc, platform, objectId: postId, limit: 50, after });
    out.push(...(page.data || []));
    after = page.paging?.cursors?.after;
    if (!page.paging?.next || !after) break;
  }
  return out.slice(0, maxComments);
}

export async function processKeywordComments({
  acc,
  platform,
  keywords,
  message,
  publicReplies = [],
  postIds,
  postsLimit = 10,
  maxCommentsPerPost = 500,
  maxSends = 50,
  dryRun = false,
  now = Date.now(),
}) {
  if (!keywords?.length) throw new Error("Pasa al menos una palabra clave");
  const state = loadState();
  const ownerId = platform === "instagram" ? requireIgId(acc) : requirePageId(acc);
  const ownUsername = platform === "instagram" ? await getOwnUsername(acc).catch(() => undefined) : undefined;
  const ids = postIds?.length ? postIds : await recentPosts({ acc, platform, postsLimit });

  const summary = { account: acc.alias, platform, dryRun, postsChecked: ids.length, commentsChecked: 0, sent: [], matched: [], skipped: { alreadyHandled: 0, tooOld: 0, own: 0, failedBefore: 0 }, errors: [] };
  let sends = 0;

  for (const postId of ids) {
    const comments = await allComments({ acc, platform, postId, maxComments: maxCommentsPerPost });
    for (const raw of comments) {
      summary.commentsChecked++;
      const c = commentInfo(platform, raw);
      const keyword = matchKeyword(c.text, keywords);
      if (!keyword) continue;
      if ((ownUsername && c.username === ownUsername) || (platform === "facebook" && c.authorId === ownerId)) {
        summary.skipped.own++;
        continue;
      }
      const key = `${acc.alias}:${platform}:${c.id}`;
      const prev = state.comments[key];
      if (prev?.status === "sent") {
        summary.skipped.alreadyHandled++;
        continue;
      }
      if (prev?.status === "failed") {
        summary.skipped.failedBefore++;
        continue;
      }
      if (c.time && now - Date.parse(c.time) > PRIVATE_REPLY_WINDOW_MS) {
        summary.skipped.tooOld++;
        continue;
      }
      const vars = { username: c.username ? `@${c.username}`.replace(/^@@/, "@") : "", name: c.username || "", keyword };
      const entry = { postId, commentId: c.id, username: c.username, keyword, text: c.text };
      if (dryRun) {
        summary.matched.push(entry);
        continue;
      }
      if (sends >= maxSends) {
        summary.matched.push({ ...entry, pending: "maxSends alcanzado: se enviara en la proxima ejecucion" });
        continue;
      }
      sends++;
      try {
        const dm = await sendPrivateReply({ account: acc, platform, ownerId, commentId: c.id, message: renderTemplate(message, vars) });
        const record = { status: "sent", at: new Date(now).toISOString(), messageId: dm.message_id || dm.id, postId };
        if (publicReplies.length) {
          const reply = renderTemplate(publicReplies[summary.sent.length % publicReplies.length], vars);
          try {
            const pub =
              platform === "instagram"
                ? await replyInstagramComment({ account: acc, commentId: c.id, message: reply })
                : await replyFacebookComment({ account: acc, commentId: c.id, message: reply });
            record.publicReplyId = pub.id;
          } catch (err) {
            record.publicReplyError = err.message;
          }
        }
        state.comments[key] = record;
        saveState(state);
        summary.sent.push({ ...entry, ...record });
      } catch (err) {
        // Sin token valido, sin permisos o con limite de llamadas fallaran todos: no es culpa
        // del comentario, asi que no cuenta como intento y se para la ejecucion.
        if (ACCOUNT_WIDE_ERRORS.includes(err.kind)) {
          summary.errors.push({ ...entry, error: err.message, kind: err.kind });
          summary.stoppedEarly = err.kind;
          return summary;
        }
        const attempts = (prev?.attempts || 0) + 1;
        state.comments[key] = {
          status: attempts >= MAX_ATTEMPTS ? "failed" : "retry",
          attempts,
          at: new Date(now).toISOString(),
          lastError: err.message.split("\n")[0],
        };
        saveState(state);
        summary.errors.push({ ...entry, attempts, error: err.message, kind: err.kind });
      }
    }
  }
  return summary;
}
