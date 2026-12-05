// Uploads from a person's or agent's computer go through lab-app: we ask it for
// a one-use link, it takes the bytes into /data/incoming, then calls us back.

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { timingSafeEqual, createHash } from "node:crypto";
import { WorkspaceError, safeFileName, validId, type WorkspaceStore } from "./store.js";

export interface LabApp {
  url: string;
  token: string;
  /** Where lab-app saves upload files (the upload's `folder`). */
  incoming: string;
  /** The upload's name in app.yaml. */
  upload: string;
}

export function labAppFromEnv(env: NodeJS.ProcessEnv): LabApp | undefined {
  if (!env.LABAPP_URL || !env.LABAPP_TOKEN) return undefined;
  return {
    url: env.LABAPP_URL.replace(/\/+$/, ""),
    token: env.LABAPP_TOKEN.trim(),
    incoming: path.resolve(env.WORKSPACE_UPLOAD_DIR ?? "/data/incoming"),
    upload: env.WORKSPACE_UPLOAD_NAME ?? "file",
  };
}

export async function requestUploadLink(lab: LabApp, workspace: string, fileName: string, ttlSeconds = 1800) {
  const res = await fetch(`${lab.url}/uploads`, {
    method: "POST",
    headers: { authorization: `Bearer ${lab.token}`, "content-type": "application/json" },
    body: JSON.stringify({ upload: lab.upload, params: { workspace, filename: fileName }, ttl: ttlSeconds, filename: fileName }),
  });
  if (!res.ok) throw new WorkspaceError("UPLOAD_LINK_FAILED", `lab-app refused the upload link (${res.status}).`);
  return (await res.json()) as { url: string; id: string; expires_at?: unknown; max_size?: unknown; send_with?: string };
}

const same = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** lab-app's callback once an upload file has arrived. */
export function uploadCallback(lab: LabApp, store: WorkspaceStore, maxBytes: number) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (status: number, body: unknown) =>
      void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!same(given, lab.token)) return reply(401, { error: "unauthorized" });
    let meta: any;
    try {
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const c of req) {
        n += (c as Buffer).length;
        if (n > 65536) return reply(413, { error: "callback body too large" });
        chunks.push(c as Buffer);
      }
      meta = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const header = req.headers["x-labapp-upload"];
      if (typeof header === "string") meta = { ...JSON.parse(header), ...meta };
    } catch {
      return reply(400, { error: "unreadable callback" });
    }
    const workspace = meta?.params?.workspace;
    const saved = typeof meta?.path === "string" ? path.resolve(meta.path) : "";
    // Only ever touch a file lab-app saved in our incoming folder.
    if (!validId(workspace) || !saved || path.dirname(saved) !== lab.incoming) return reply(400, { error: "bad upload" });
    let status: number, out: unknown;
    try {
      const st = await fs.lstat(saved);
      if (!st.isFile() || st.size !== meta.size) throw new WorkspaceError("SIZE_MISMATCH", "The upload's size does not match.");
      const name = safeFileName(String(meta?.params?.filename ?? meta.filename ?? path.basename(saved)));
      const added = await store.addFile(workspace, "sources", name, createReadStream(saved), {
        maxBytes,
        expectSha256: typeof meta.sha256 === "string" ? meta.sha256 : undefined,
        source: { upload: meta.id ?? null, filename: meta.filename ?? name },
      });
      [status, out] = [200, { workspace, ...added }];
    } catch (e) {
      const known = e instanceof WorkspaceError;
      if (!known) console.error("[upload]", (e as Error).message);
      [status, out] = [known ? 409 : 500, { error: known ? e.code : "UPLOAD_FAILED", message: known ? e.message : "Could not store the upload." }];
    }
    // The file is ours to remove either way: lab-app deletes a refused one too.
    await fs.rm(saved, { force: true });
    return reply(status, out);
  };
}
