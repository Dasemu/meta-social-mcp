import { test } from "node:test";
import assert from "node:assert/strict";
import { callDeclares, fileArgumentSchema, InvalidRequestState, PendingUploads } from "../src/file-transfer.js";

const ctx = (files) => ({
  mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/files": files } } } },
});

test("solo una llamada que declara la direccion la recibe", () => {
  assert.equal(callDeclares(undefined, "upload"), false);
  assert.equal(callDeclares({ mcpReq: {} }, "upload"), false);
  assert.equal(callDeclares(ctx({ download: {} }), "upload"), false);
  assert.equal(callDeclares(ctx({ upload: {} }), "upload"), true);
  assert.equal(callDeclares(ctx({ upload: {}, revision: "9" }), "upload"), false);
});

test("el esquema del archivo sigue la extension", () => {
  const schema = fileArgumentSchema({ accept: ["image/png"], maxSize: 10 });
  assert.deepEqual(schema["x-mcp-file"], { accept: ["image/png"], maxSize: 10 });
  assert.deepEqual(schema.required, ["id", "mimeType", "size"]);
});

test("el requestState es de un solo uso y esta ligado a herramienta y argumentos", () => {
  const pending = new PendingUploads();
  const args = { file: { id: "f", size: 3, mimeType: "image/png" } };
  const id = pending.create("tool", args, { storedName: "x.png", size: 3 });
  assert.throws(() => pending.consume(id, "otra", args), InvalidRequestState);
  const again = pending.create("tool", args, { storedName: "x.png", size: 3 });
  assert.throws(() => pending.consume(again, "tool", { file: { ...args.file, size: 4 } }), InvalidRequestState);
  const ok = pending.create("tool", { file: { size: 3, mimeType: "image/png", id: "f" } }, { storedName: "x.png", size: 3 });
  assert.equal(pending.consume(ok, "tool", args).storedName, "x.png");
  assert.throws(() => pending.consume(ok, "tool", args), InvalidRequestState);
});
