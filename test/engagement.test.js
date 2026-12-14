import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetAccountsCache, getAccount } from "../src/accounts.js";
import { matchKeyword, renderTemplate, processKeywordComments, loadState } from "../src/engagement.js";
import { scheduleParams, sendDirectMessage, hideComment, clearPageTokenCache } from "../src/graph.js";

const saved = { ...process.env };
let calls;
let realFetch;

beforeEach(() => {
  clearPageTokenCache();
  _resetAccountsCache();
  calls = [];
  realFetch = globalThis.fetch;
  process.env.STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "marca", token: "tk", pageId: "P1", igId: "IG1" }]);
});

afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

function mockFetch(responder) {
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? Object.fromEntries(new URLSearchParams(init.body.toString())) : undefined;
    const u = new URL(String(url));
    // Consulta del token de Pagina (graph.js): se responde sin token y no se registra.
    if (u.searchParams.get("fields") === "access_token") {
      return { ok: true, status: 200, statusText: "x", json: async () => ({ id: "x" }) };
    }
    calls.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), method: init.method || "GET", body });
    const data = responder(u, body, init.method || "GET");
    return { ok: !data.error, status: data.error ? 400 : 200, statusText: "x", json: async () => data };
  };
}

test("matchKeyword: palabra completa, sin tildes ni mayusculas", () => {
  assert.equal(matchKeyword("Quiero las skills!!! 🙌", ["SKILLS"]), "SKILLS");
  assert.equal(matchKeyword("#Skills", ["SKILLS"]), "SKILLS");
  assert.equal(matchKeyword("mentoría por favor", ["MENTORIA"]), "MENTORIA");
  assert.equal(matchKeyword("skillset", ["SKILLS"]), undefined);
  assert.equal(matchKeyword("lo quiero ya", ["LO QUIERO"]), "LO QUIERO");
});

test("renderTemplate sustituye variables", () => {
  assert.equal(renderTemplate("Hola {username}, {keyword}{nada}", { username: "@ana", keyword: "SKILLS" }), "Hola @ana, SKILLS");
});

function igResponder(now) {
  const recent = new Date(now - 3600 * 1000).toISOString();
  const old = new Date(now - 9 * 24 * 3600 * 1000).toISOString();
  return (u, body, method) => {
    const p = u.pathname;
    if (p.endsWith("/IG1") && method === "GET") return { username: "zenvairo_es" };
    if (p.endsWith("/IG1/media")) return { data: [{ id: "M1" }] };
    if (p.endsWith("/M1/comments"))
      return {
        data: [
          { id: "C1", text: "SKILLS", username: "ana", timestamp: recent },
          { id: "C2", text: "que bonito", username: "luis", timestamp: recent },
          { id: "C3", text: "skills", username: "zenvairo_es", timestamp: recent },
          { id: "C4", text: "skills", username: "eva", timestamp: old },
        ],
      };
    if (p.endsWith("/IG1/messages")) return { recipient_id: "x", message_id: "dm1" };
    if (p.endsWith("/C1/replies")) return { id: "R1" };
    return { error: { code: 100, message: `inesperado ${p}` } };
  };
}

test("process_keyword_comments manda un DM por comentario y no repite", async () => {
  const now = Date.now();
  mockFetch(igResponder(now));
  const acc = getAccount("marca");
  const args = { acc, platform: "instagram", keywords: ["SKILLS"], message: "Hola {username}", publicReplies: ["Te lo mando por DM {username}"], now };

  const first = await processKeywordComments(args);
  assert.equal(first.sent.length, 1);
  assert.equal(first.sent[0].commentId, "C1");
  assert.equal(first.sent[0].publicReplyId, "R1");
  assert.deepEqual(first.skipped, { alreadyHandled: 0, tooOld: 1, own: 1, failedBefore: 0 });
  const dm = calls.find((c) => c.path.endsWith("/IG1/messages"));
  assert.deepEqual(JSON.parse(dm.body.recipient), { comment_id: "C1" });
  assert.deepEqual(JSON.parse(dm.body.message), { text: "Hola @ana" });
  assert.equal(loadState().comments["marca:instagram:C1"].status, "sent");

  calls = [];
  const second = await processKeywordComments(args);
  assert.equal(second.sent.length, 0);
  assert.equal(second.skipped.alreadyHandled, 1);
  assert.ok(!calls.some((c) => c.path.endsWith("/messages")));
});

test("process_keyword_comments en dryRun no envia nada", async () => {
  const now = Date.now();
  mockFetch(igResponder(now));
  const out = await processKeywordComments({ acc: getAccount("marca"), platform: "instagram", keywords: ["SKILLS"], message: "x", dryRun: true, now });
  assert.equal(out.matched.length, 1);
  assert.ok(!calls.some((c) => c.method === "POST"));
});

test("un token caducado para la ejecucion sin marcar el comentario", async () => {
  const now = Date.now();
  const base = igResponder(now);
  mockFetch((u, body, method) =>
    u.pathname.endsWith("/messages") ? { error: { code: 190, error_subcode: 460, message: "invalidated" } } : base(u, body, method)
  );
  const out = await processKeywordComments({ acc: getAccount("marca"), platform: "instagram", keywords: ["SKILLS"], message: "x", now });
  assert.equal(out.stoppedEarly, "TOKEN_INVALIDATED");
  assert.equal(loadState().comments["marca:instagram:C1"], undefined);
});

test("scheduleParams valida la ventana de Facebook", () => {
  const now = Date.parse("2026-12-14T10:00:00Z");
  assert.deepEqual(scheduleParams("2026-12-15T10:00:00Z", now), { published: "false", scheduled_publish_time: 1797328800 });
  assert.throws(() => scheduleParams("2026-12-14T10:05:00Z", now), /10 minutos/);
  assert.throws(() => scheduleParams("manana", now), /fecha valida/);
  assert.deepEqual(scheduleParams(undefined, now), {});
});

test("send_message usa la Pagina y hide_comment el campo de cada plataforma", async () => {
  mockFetch(() => ({ success: true, id: "x" }));
  const acc = getAccount("marca");
  await sendDirectMessage({ account: acc, platform: "instagram", recipientId: "U9", message: "hola" });
  assert.ok(calls[0].path.endsWith("/P1/messages"));
  assert.deepEqual(JSON.parse(calls[0].body.recipient), { id: "U9" });
  await hideComment({ account: acc, platform: "instagram", commentId: "C1" });
  assert.equal(calls[1].body.hide, "true");
  await hideComment({ account: acc, platform: "facebook", commentId: "C2", hide: false });
  assert.equal(calls[2].body.is_hidden, "false");
});
