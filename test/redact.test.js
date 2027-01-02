import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { _resetAccountsCache } from "../src/accounts.js";
import { clearPageTokenCache } from "../src/graph.js";
import { registerTools } from "../src/tools.js";

// Valores ficticios.
const USER = "fake-user-credential-0001";
const PAGE = "fake-page-credential|0002";
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const tools = {};
registerTools({ registerTool: (name, _config, handler) => (tools[name] = handler) });

beforeEach(() => {
  _resetAccountsCache();
  clearPageTokenCache();
  process.env.META_ACCOUNTS = JSON.stringify([{ alias: "a", token: USER, pageId: "55", igId: "66" }]);
  delete process.env.META_DEFAULT_ACCOUNT;
});

afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

function mockGraph(data) {
  globalThis.fetch = async (url) => {
    const lookup = new URL(String(url)).searchParams.get("fields") === "access_token";
    const body = lookup ? { id: "55", access_token: PAGE } : data;
    return { ok: !body.error, status: body.error ? 400 : 200, statusText: "x", json: async () => body };
  };
}

function assertClean(result) {
  const out = JSON.stringify(result);
  for (const secret of [USER, PAGE, encodeURIComponent(PAGE)]) assert.ok(!out.includes(secret));
  return result.content[0].text;
}

const link = (cursor) => `https://graph.facebook.com/v24.0/x?access_token=${encodeURIComponent(PAGE)}&after=${cursor}`;

test("list_conversations no devuelve credenciales en la paginacion anidada", async () => {
  mockGraph({
    data: [{ id: "t1", messages: { data: [{ id: "m1", message: "hola" }], paging: { cursors: { after: "c1" }, next: link("c1") } } }],
    paging: { cursors: { after: "c2" }, next: link("c2"), previous: link("c0") },
  });
  const out = JSON.parse(assertClean(await tools.list_conversations({ platform: "messenger", limit: 20 })));
  assert.equal(out.data[0].messages.data[0].message, "hola");
  assert.equal(out.data[0].messages.paging.cursors.after, "c1");
  assert.equal(new URL(out.paging.next).searchParams.get("after"), "c2");
});

test("se quitan los campos access_token y los valores sueltos", async () => {
  mockGraph({ id: "c1", access_token: "otro", text: `valor ${PAGE}` });
  const out = JSON.parse(assertClean(await tools.get_comment({ commentId: "c1", platform: "facebook" })));
  assert.deepEqual(out, { id: "c1", text: "valor [oculto]" });
});

test("los errores de la Graph API y de red no llevan credenciales", async () => {
  mockGraph({ error: { code: 190, message: `Malformed access token ${PAGE}` } });
  const graph = await tools.list_conversations({ platform: "messenger", limit: 20 });
  assert.equal(graph.isError, true);
  assert.match(assertClean(graph), /TOKEN_INVALID/);

  globalThis.fetch = async (url) => {
    throw new Error(`fallo de red en ${url}`);
  };
  const network = await tools.list_conversations({ platform: "messenger", limit: 20 });
  assert.equal(network.isError, true);
  assertClean(network);
});

test("un META_ACCOUNTS mal formado no cita su contenido", async () => {
  process.env.META_ACCOUNTS = `[{"alias":"a","token":${USER}}]`;
  const result = await tools.list_accounts({ verify: false });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Error: META_ACCOUNTS no es JSON valido");
});
