// The Workspace MCP tools.

import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { openPublicUrl } from "./fetch.js";
import { FOLDERS, WorkspaceError, checkPath, safeFileName, type WorkspaceStore } from "./store.js";
import { requestUploadLink, type LabApp } from "./uploads.js";

export interface McpOptions {
  store: WorkspaceStore;
  webUrl?: string;
  lab?: LabApp;
  maxFileBytes: number;
  maxInlineBytes: number;
}

type Content = { content: any[]; isError?: boolean; structuredContent?: Record<string, unknown> };
const ok = (data: Record<string, unknown>): Content => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });

async function guard(fn: () => Promise<Content>): Promise<Content> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof WorkspaceError) return { content: [{ type: "text", text: `${e.message} (${e.code})` }], isError: true };
    console.error("[mcp]", e);
    return { content: [{ type: "text", text: "Something went wrong on the workspace server." }], isError: true };
  }
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const TEXT_EXT = new Set([".txt", ".md", ".py", ".json", ".jsonl", ".csv", ".gcode", ".scad", ".svg", ".xml", ".yaml", ".yml", ".ini", ".cfg", ".obj"]);

export function buildMcpServer(o: McpOptions) {
  const { store } = o;
  const server = new McpServer(
    { name: "studio-workspace", version: "0.1.0" },
    {
      instructions:
        "Shared workspaces for 3D Studio. A workspace is one folder for one job, used by every 3D Studio app (Browse, Model, Slice, Print). " +
        "Create one with workspace_create, or find one with workspace_list, and pass its ID to the other apps. Files are named by path inside the workspace, like sources/part.stl. " +
        "Bring files in with workspace_import_url (a public https link) or workspace_upload_link (a file on your computer); Browse adds model-site files itself. " +
        "Never pull file bytes through the conversation to move them between apps: pass the workspace ID and path.",
    },
  );
  const wsId = z.string().describe("The workspace ID, like headphone-stand-7k2p.");
  const link = (id: string) => (o.webUrl ? `${o.webUrl.replace(/\/+$/, "")}/#/w/${id}` : undefined);

  server.registerTool("workspace_create", {
    title: "Create a workspace",
    description: "Create a new workspace for a job. Returns its ID, which every 3D Studio app takes.",
    inputSchema: { name: z.string().min(1).max(120).describe("A short name for the job, like 'Headphone stand'."), notes: z.string().max(4000).optional() },
  }, (a) => guard(async () => {
    const r = await store.create(a.name, a.notes);
    return ok({ workspace: r.id, name: r.name, folders: FOLDERS.map((f) => f + "/"), web_url: link(r.id) });
  }));

  server.registerTool("workspace_list", {
    title: "List workspaces",
    description: "All workspaces, most recently changed first, with their names and file counts.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, () => guard(async () => {
    const all = await store.list();
    return ok({ workspaces: all.map((w) => ({ workspace: w.id, name: w.name, notes: w.notes || undefined, files: w.files, created: w.created, updated: w.updated })) });
  }));

  server.registerTool("workspace_files", {
    title: "List a workspace's files",
    description: "The files in a workspace, by path, with size, SHA-256 and where each came from when known. sources/ holds downloads and uploads, design/ the Model app's work, slice/ the Slice app's plates.",
    inputSchema: { workspace: wsId, folder: z.enum(FOLDERS).optional().describe("Only this folder.") },
    annotations: { readOnlyHint: true },
  }, (a) => guard(async () => {
    const r = await store.get(a.workspace);
    return ok({ workspace: r.id, name: r.name, notes: r.notes || undefined, files: await store.files(a.workspace, a.folder), web_url: link(r.id) });
  }));

  server.registerTool("workspace_rename", {
    title: "Rename a workspace",
    description: "Change a workspace's name or notes. The ID stays the same.",
    inputSchema: { workspace: wsId, name: z.string().min(1).max(120), notes: z.string().max(4000).optional() },
  }, (a) => guard(async () => {
    const r = await store.rename(a.workspace, a.name, a.notes);
    return ok({ workspace: r.id, name: r.name, notes: r.notes });
  }));

  server.registerTool("workspace_delete", {
    title: "Delete a workspace",
    description: "Move a whole workspace and all its files to the trash. Only do this when the person asks for it.",
    inputSchema: { workspace: wsId, confirm: z.literal(true).describe("Must be true: the person asked to delete this workspace.") },
    annotations: { destructiveHint: true },
  }, (a) => guard(async () => {
    await store.delete(a.workspace);
    return ok({ workspace: a.workspace, deleted: true, note: "Moved to the trash on the server; ask the server's owner if it needs restoring." });
  }));

  server.registerTool("workspace_import_url", {
    title: "Import a file from a link",
    description: "Download a public https:// link on the server straight into the workspace's sources/ folder. The file never passes through the conversation.",
    inputSchema: { workspace: wsId, url: z.string().url(), filename: z.string().max(120).optional().describe("Name to save it as; defaults to the name the site gives.") },
    annotations: { openWorldHint: true },
  }, (a) => guard(async () => {
    await store.get(a.workspace);
    const dl = await openPublicUrl(a.url);
    const declared = Number(dl.response.headers["content-length"] ?? 0);
    if (declared > o.maxFileBytes) {
      dl.response.destroy();
      throw new WorkspaceError("TOO_LARGE", `The file is ${declared} bytes, over the ${o.maxFileBytes}-byte limit.`);
    }
    const name = safeFileName(a.filename ?? dl.fileName ?? "download");
    const added = await store.addFile(a.workspace, "sources", name, dl.response, { maxBytes: o.maxFileBytes, source: { url: `${dl.finalUrl.origin}${dl.finalUrl.pathname}` } });
    return ok({ workspace: a.workspace, ...added });
  }));

  server.registerTool("workspace_upload_link", {
    title: "Get an upload link",
    description: "A one-use link to upload a file from your computer into the workspace's sources/ folder. Run the returned send_with command with the file's real path; the bytes go straight to the server, not through the conversation. Then call workspace_files to see it.",
    inputSchema: { workspace: wsId, filename: z.string().min(1).max(120) },
  }, (a) => guard(async () => {
    if (!o.lab) throw new WorkspaceError("FEATURE_UNAVAILABLE", "Uploads are not set up on this server.");
    await store.get(a.workspace);
    const name = safeFileName(a.filename);
    const linkInfo = await requestUploadLink(o.lab, a.workspace, name);
    return ok({ workspace: a.workspace, filename: name, upload_url: linkInfo.url, send_with: linkInfo.send_with ?? `curl -fsS -X PUT --data-binary @<file> '${linkInfo.url}'`, expires_at: linkInfo.expires_at, max_size: linkInfo.max_size, note: "The file lands in sources/; if the name is taken, a number is added." });
  }));

  server.registerTool("workspace_read", {
    title: "Read a file",
    description: "Look at one file: an image is returned as a picture, a text file (scripts, notes, G-code start) as text. Other files return only their details. Use it to look, not to move files between apps.",
    inputSchema: { workspace: wsId, path: z.string().describe("Path inside the workspace, like design/bracket.py.") },
    annotations: { readOnlyHint: true },
  }, (a) => guard(async () => {
    checkPath(a.path);
    const abs = await store.resolve(a.workspace, a.path);
    const st = await fs.stat(abs).catch(() => { throw new WorkspaceError("NOT_FOUND", `There is no file ${a.path}.`); });
    const ext = path.extname(abs).toLowerCase();
    if (IMAGE_TYPES[ext] && st.size <= o.maxInlineBytes) {
      const data = (await fs.readFile(abs)).toString("base64");
      return { content: [{ type: "image", data, mimeType: IMAGE_TYPES[ext] }, { type: "text", text: `${a.path} (${st.size} bytes)` }] };
    }
    if (TEXT_EXT.has(ext)) {
      const h = await fs.open(abs, "r");
      try {
        const n = Math.min(st.size, o.maxInlineBytes);
        const buf = Buffer.alloc(n);
        await h.read(buf, 0, n, 0);
        return { content: [{ type: "text", text: buf.toString("utf8") + (n < st.size ? `\n… (first ${n} of ${st.size} bytes)` : "") }] };
      } finally {
        await h.close();
      }
    }
    return ok({ path: a.path, size: st.size, modified: st.mtime.toISOString(), note: "This kind of file is not shown here; open it in Model or Slice." });
  }));

  return server;
}
