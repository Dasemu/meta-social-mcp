import { Readable } from "node:stream";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { getAccount, listAccountConfigs, _resetAccountsCache } from "../src/accounts.js";
import {
  GraphApiError,
  publishInstagramPost,
  sendPrivateReply,
  publishFacebookPost,
  clearPageTokenCache,
  getFacebookPageInsights,
  getInstagramAccountInsights,
} from "../src/graph.js";
import { createUploadSlot, handleSignedUpload, requireMediaSignature } from "../src/media.js";

const saved = { ...process.env };
let calls;
let realFetch;

beforeEach(() => {
  _resetAccountsCache();
  clearPageTokenCache();
  calls = [];
  realFetch = globalThis.fetch;
});

afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

function mockFetch(responder, { pageTokens = false } = {}) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    // Consulta del token de Pagina: por defecto se responde sin token y no se registra.
    if (!pageTokens && u.searchParams.get("fields") === "access_token") {
      return { ok: true, status: 200, statusText: "x", json: async () => ({ id: "x" }) };
    }
    const body = init.body ? Object.fromEntries(new URLSearchParams(init.body.toString())) : undefined;
    calls.push({ url: String(url), method: init.method || "GET", body });
    const data = responder(String(url), body);
    return { ok: !data.error, status: data.error ? 400 : 200, statusText: "x", json: async () => data };
  };
}

test("sin META_ACCOUNTS usa la cuenta legacy", () => {
  delete process.env.META_ACCOUNTS;
  process.env.META_ACCESS_TOKEN = "t";
  process.env.META_PAGE_ID = "1";
  process.env.META_IG_BUSINESS_ID = "2";
  const acc = getAccount();
  assert.equal(acc.alias, "default");
  assert.equal(acc.pageId, "1");
  assert.equal(acc.igId, "2");
});

test("META_ACCOUNTS con varias cuentas y por defecto", () => {
  process.env.META_ACCOUNTS = JSON.stringify([
    { alias: "marca", tokenEnv: "TK_A", pageId: "10", igId: "11" },
    { alias: "creador", token: "tkb", igId: "22", api: "instagram" },
  ]);
  process.env.META_DEFAULT_ACCOUNT = "creador";
  assert.equal(getAccount().alias, "creador");
  assert.equal(getAccount("marca").pageId, "10");
  assert.equal(listAccountConfigs().length, 2);
  assert.throws(() => getAccount("otra"), /Cuenta desconocida/);
});

test("alias repetido o api desconocida fallan", () => {
  process.env.META_ACCOUNTS = JSON.stringify([
    { alias: "a", token: "x" },
    { alias: "a", token: "y" },
  ]);
  assert.throws(() => getAccount(), /alias repetido/);
  _resetAccountsCache();
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: "x", api: "tiktok" }]);
  assert.throws(() => getAccount(), /api debe ser/);
});

test("error 190/460 se explica como TOKEN_INVALIDATED y no reintentable", () => {
  const err = new GraphApiError("me", { code: 190, error_subcode: 460, message: "Session invalidated" });
  assert.equal(err.kind, "TOKEN_INVALIDATED");
  assert.equal(err.retryable, false);
  assert.match(err.message, /usuario del sistema/);
  const rl = new GraphApiError("me", { code: 4, message: "limit" });
  assert.equal(rl.kind, "RATE_LIMIT");
  assert.equal(rl.retryable, true);
});

test("reel con colaboradores, portada y share_to_feed va a graph.instagram.com con la cuenta elegida", async () => {
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "creador", token: "tkb", igId: "22", api: "instagram" }]);
  mockFetch((url) => {
    if (url.includes("/22/media_publish")) return { id: "pub1" };
    if (url.includes("/22/media")) return { id: "c1" };
    return { status_code: "FINISHED" };
  });
  const acc = getAccount("creador");
  const out = await publishInstagramPost({
    account: acc,
    igBusinessId: "22",
    videoUrl: "https://x/v.mp4",
    caption: "hola",
    options: { collaborators: ["otra_cuenta"], coverUrl: "https://x/c.jpg", shareToFeed: false },
  });
  assert.equal(out.id, "pub1");
  const create = calls[0];
  assert.ok(create.url.startsWith("https://graph.instagram.com/"));
  assert.equal(create.method, "POST");
  assert.equal(create.body.access_token, "tkb");
  assert.equal(create.body.media_type, "REELS");
  assert.deepEqual(JSON.parse(create.body.collaborators), ["otra_cuenta"]);
  assert.equal(create.body.cover_url, "https://x/c.jpg");
  assert.equal(create.body.share_to_feed, "false");
  assert.ok(!create.url.includes("access_token"), "el token no va en la URL de un POST");
});

function mockInstagramPublish() {
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: "t", igId: "22" }]);
  let n = 0;
  mockFetch((url) => {
    if (url.includes("/22/media_publish")) return { id: "pub" };
    if (url.includes("/22/media")) return { id: `c${++n}` };
    return { status_code: "FINISHED" };
  });
  return () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/22/media")).map((c) => c.body);
}

test("aiGenerated pone is_ai_generated en reels e imagenes, y sin el no se envia", async () => {
  const created = mockInstagramPublish();
  const base = { account: getAccount(), igBusinessId: "22", caption: "hola" };
  await publishInstagramPost({ ...base, videoUrl: "https://x/v.mp4", options: { aiGenerated: true } });
  await publishInstagramPost({ ...base, imageUrl: "https://x/i.jpg", options: { aiGenerated: true } });
  await publishInstagramPost({ ...base, videoUrl: "https://x/v.mp4", options: { aiGenerated: false } });
  await publishInstagramPost({ ...base, imageUrl: "https://x/i.jpg" });
  const [reel, image, off, none] = created();
  assert.equal(reel.is_ai_generated, "true");
  assert.equal(image.is_ai_generated, "true");
  assert.ok(!("is_ai_generated" in off));
  assert.ok(!("is_ai_generated" in none));
});

test("en un carrusel is_ai_generated va solo en el contenedor padre", async () => {
  const created = mockInstagramPublish();
  await publishInstagramPost({
    account: getAccount(),
    igBusinessId: "22",
    caption: "hola",
    media: [
      { url: "https://x/1.jpg", type: "image" },
      { url: "https://x/2.mp4", type: "video" },
    ],
    options: { aiGenerated: true },
  });
  const [first, second, parent] = created();
  assert.ok(!("is_ai_generated" in first));
  assert.ok(!("is_ai_generated" in second));
  assert.equal(parent.media_type, "CAROUSEL");
  assert.equal(parent.is_ai_generated, "true");
});

test("respuesta privada manda recipient.comment_id al endpoint /messages", async () => {
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: "t", igId: "22", pageId: "10" }]);
  mockFetch(() => ({ recipient_id: "r", message_id: "m" }));
  await sendPrivateReply({ account: getAccount(), platform: "instagram", ownerId: "22", commentId: "c9", message: "hola" });
  assert.ok(calls[0].url.endsWith("/22/messages"));
  assert.deepEqual(JSON.parse(calls[0].body.recipient), { comment_id: "c9" });
  assert.deepEqual(JSON.parse(calls[0].body.message), { text: "hola" });
});

test("subida firmada: acepta la firma correcta y rechaza la manipulada", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "socialmcp-"));
  process.env.MEDIA_DIR = dir;
  process.env.MEDIA_BASE_URL = "https://mcp.example.com/social";
  process.env.MEDIA_SIGNING_SECRET = "s".repeat(40);
  const slot = createUploadSlot({ filename: "a.png", mimeType: "image/png" });
  const u = new URL(slot.uploadUrl);
  const name = u.pathname.split("/").pop();
  const res = () => {
    const r = { code: 0, body: null };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    return r;
  };
  const query = Object.fromEntries(u.searchParams);
  const bad = res();
  const upload = (q, body) =>
    Object.assign(Readable.from([Buffer.from(body)]), { params: { name }, query: q, headers: { "content-type": "image/png" } });
  await handleSignedUpload(upload({ ...query, sig: "0".repeat(64) }, "x"), bad);
  assert.equal(bad.code, 403);
  const ok = res();
  await handleSignedUpload(upload(query, "png"), ok);
  assert.equal(ok.code, 201);
  assert.equal(new URL(ok.body.url).pathname, new URL(slot.url).pathname);
  assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "png");

  const download = (q) => {
    const r = res();
    let passed = false;
    requireMediaSignature({ path: `/${name}`, query: q }, r, () => (passed = true));
    return passed ? 200 : r.code;
  };
  const signed = Object.fromEntries(new URL(ok.body.url).searchParams);
  assert.equal(download(signed), 200);
  assert.equal(download({}), 403);
  assert.equal(download({ ...signed, exp: String(Number(signed.exp) + 60) }), 403);
});

test("publicar en Facebook usa el token de Pagina obtenido del token de usuario", async () => {
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: "USER", pageId: "55", igId: "66" }]);
  mockFetch(
    (url) => {
      const u = new URL(url);
      if (u.searchParams.get("fields") === "access_token") return { id: "55", access_token: "PAGE" };
      return { id: "post1" };
    },
    { pageTokens: true }
  );
  const account = getAccount("a");
  await publishFacebookPost({ account, pageId: "55", message: "hola", imageUrl: "https://x/y.jpg" });
  await publishFacebookPost({ account, pageId: "55", message: "otra", imageUrl: "https://x/z.jpg" });
  const lookups = calls.filter((c) => new URL(c.url).searchParams.get("fields") === "access_token");
  assert.equal(lookups.length, 1, "el token de Pagina se cachea");
  assert.equal(new URL(lookups[0].url).searchParams.get("access_token"), "USER");
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 2);
  for (const p of posts) assert.equal(p.body.access_token, "PAGE");
});

test("si no se puede obtener el token de Pagina se usa el configurado", async () => {
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: "PAGETOKEN", pageId: "55" }]);
  mockFetch(
    (url) => {
      const u = new URL(url);
      if (u.searchParams.get("fields") === "access_token") return { error: { code: 100, message: "no" } };
      return { id: "post1" };
    },
    { pageTokens: true }
  );
  await publishFacebookPost({ account: getAccount("a"), pageId: "55", message: "hola", imageUrl: "https://x/y.jpg" });
  const post = calls.find((c) => c.method === "POST");
  assert.equal(post.body.access_token, "PAGETOKEN");
});

test("account insights default to valid metrics and a daily period", async () => {
  mockFetch(() => ({ data: [] }));
  const account = { alias: "a", token: "t" };
  await getFacebookPageInsights({ account, pageId: "1" });
  await getInstagramAccountInsights({ account, igBusinessId: "2" });
  const [fb, ig] = calls.map((call) => new URL(call.url).searchParams);
  assert.equal(fb.get("metric"), "page_media_view,page_total_media_view_unique,page_post_engagements,page_follows");
  assert.equal(fb.get("period"), "day");
  assert.equal(ig.get("metric"), "reach,follower_count");
  assert.equal(ig.get("period"), "day");
});
