#!/usr/bin/env node
// Two listeners: the MCP endpoint (with lab-app's upload callback beside it)
// and the web page. Or, with MCP_TRANSPORT=stdio, just the MCP server.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildMcpServer } from "./mcp.js";
import { WorkspaceStore } from "./store.js";
import { labAppFromEnv, uploadCallback } from "./uploads.js";
import { createWebHandler } from "./web.js";

const env = process.env;
// Files we write must stay readable and writable by the other apps in the
// share's group (WORKSPACES.md).
process.umask(0o007);

const root = path.resolve(env.WORKSPACE_ROOT ?? "/shares/workspaces");
await fs.mkdir(root, { recursive: true });
const store = new WorkspaceStore(root, env.WORKSPACE_APP_NAME ?? "workspace");
const lab = labAppFromEnv(env);
const maxFileBytes = Number(env.WORKSPACE_MAX_FILE_BYTES ?? 2 * 1024 ** 3);
const webUrl = env.WORKSPACE_WEB_URL ?? env.PUBLIC_URL;
const mcpOptions = { store, lab, webUrl, maxFileBytes, maxInlineBytes: Number(env.WORKSPACE_MAX_INLINE_BYTES ?? 4 * 1024 ** 2) };

if (env.MCP_TRANSPORT === "stdio") {
  await buildMcpServer(mcpOptions).connect(new StdioServerTransport());
  console.error("studio-workspace MCP on stdio");
} else {
  const platformAuth = env.WORKSPACE_PLATFORM_AUTH === "1";
  const mcpHost = env.MCP_HTTP_HOST ?? (platformAuth ? "0.0.0.0" : "127.0.0.1");
  const mcpPort = Number(env.MCP_HTTP_PORT ?? env.MCP_PORT ?? 3000);
  const mcpPath = env.MCP_HTTP_PATH ?? "/mcp";
  const hookPath = env.WORKSPACE_UPLOAD_CALLBACK ?? "/hooks/upload";
  const onUpload = lab ? uploadCallback(lab, store, maxFileBytes) : undefined;

  createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let p: string;
    try {
      p = new URL(req.url ?? "/", "http://local").pathname;
    } catch {
      return void res.writeHead(400).end("Bad request");
    }
    if (p === "/healthz") return void res.writeHead(200).end("ok");
    if (p === hookPath && req.method === "POST" && onUpload) return onUpload(req, res);
    if (p !== mcpPath) return void res.writeHead(404).end("Not found");
    if (platformAuth && !req.headers["x-auth-user"]) return void res.writeHead(401).end("Unauthorized");
    if (!platformAuth && mcpHost !== "127.0.0.1" && mcpHost !== "::1") return void res.writeHead(401).end("Unauthorized");
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end("Method not allowed");
    const server = buildMcpServer(mcpOptions);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error("[mcp]", e);
      if (!res.headersSent) res.writeHead(500).end("Internal error");
    }
  }).listen(mcpPort, mcpHost, () => console.error(`studio-workspace MCP on http://${mcpHost}:${mcpPort}${mcpPath}`));

  const webPort = Number(env.WEB_PORT ?? 3001);
  if (webPort > 0) {
    const webHost = env.WEB_HOST ?? (platformAuth ? "0.0.0.0" : "127.0.0.1");
    createServer(createWebHandler(store, { maxFileBytes })).listen(webPort, webHost, () => console.error(`studio-workspace web on http://${webHost}:${webPort}/`));
  }
}
