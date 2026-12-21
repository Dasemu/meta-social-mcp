import "dotenv/config";
import express from "express";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { filesExtension } from "./file-transfer.js";
import { registerTools } from "./tools.js";
import { mediaDir, handleSignedUpload, requireMediaSignature } from "./media.js";

function buildServer() {
  const server = new McpServer({ name: "socialmcp", version: "1.0.0" }, { extensions: [filesExtension] });
  registerTools(server);
  return server;
}

const app = express();

// Solo /mcp lee JSON: /media y /upload pueden ser publicos y no deben cargar cuerpos en memoria.
const jsonLimitMb = (Number(process.env.MAX_UPLOAD_MB) || 50) + 5;
app.use("/mcp", express.json({ limit: `${jsonLimitMb}mb` }));

// Sirve los archivos subidos via upload_media en /media/<archivo>, sin credenciales del MCP
// para que Meta pueda leerlos al publicar (con URL firmada si hay MEDIA_SIGNING_SECRET).
app.use("/media", requireMediaSignature, express.static(mediaDir()));

// Subida directa con URL firmada (create_upload_url). La firma HMAC es la autenticacion,
// asi que va antes del middleware de Bearer del MCP.
app.put("/upload/:name", handleSignedUpload);

app.use((req, res, next) => {
  const requiredToken = process.env.MCP_AUTH_TOKEN;
  if (!requiredToken) return next();
  const header = req.get("authorization") || "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (provided !== requiredToken) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
});

// Servidor stateless: cada peticion crea su propia instancia de McpServer/transport
// (patron recomendado por el SDK para streamable HTTP sin sesion).
const mcpHandler = toNodeHandler(createMcpHandler(buildServer, { responseMode: "json" }));
app.post("/mcp", async (req, res) => {
  try {
    await mcpHandler(req, res, req.body);
  } catch (err) {
    console.error("Error manejando peticion MCP:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

app.get("/mcp", (req, res) => {
  res.status(405).json({ error: "Method not allowed. Este servidor es stateless (solo POST /mcp)." });
});

app.delete("/mcp", (req, res) => {
  res.status(405).json({ error: "Method not allowed. Este servidor es stateless (solo POST /mcp)." });
});

app.get("/health", (req, res) => res.json({ ok: true }));

const port = Number(process.env.PORT) || 3300;
const host = process.env.HOST || "127.0.0.1";

app.listen(port, host, () => {
  console.log(`SocialMCP escuchando en http://${host}:${port}/mcp`);
});
