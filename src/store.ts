// The workspace folder itself: creating, listing, renaming and deleting
// workspaces, safe paths inside one, and the shared log. See WORKSPACES.md.

import { createHash, randomBytes } from "node:crypto";
import { constants as C } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const FOLDERS = ["sources", "design", "slice"] as const;
export type Folder = (typeof FOLDERS)[number];

export class WorkspaceError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}
const fail = (code: string, message: string): never => {
  throw new WorkspaceError(code, message);
};

export interface WorkspaceRecord {
  version: 1;
  id: string;
  name: string;
  notes: string;
  created: string;
}

export interface LogEntry {
  time: string;
  app: string;
  action: "add" | "replace" | "remove";
  path: string;
  size?: number;
  sha256?: string;
  source?: Record<string, unknown>;
}

export interface FileInfo {
  path: string;
  size: number;
  modified: string;
  sha256?: string;
  source?: Record<string, unknown>;
  added_by?: string;
}

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const validId = (v: unknown): v is string => typeof v === "string" && v.length <= 48 && ID.test(v);

/** A readable ID: a slug of the name plus four random characters. */
export function newId(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(4);
  const tail = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return slug ? `${slug}-${tail}` : `workspace-${tail}`;
}

/** Splits and checks a workspace-relative path (WORKSPACES.md, "File paths"). */
export function checkPath(rel: unknown): { folder: Folder; parts: string[] } {
  if (typeof rel !== "string" || !rel) return fail("INVALID_PATH", "A path inside the workspace is required, like sources/part.stl.");
  const parts = rel.split("/");
  if (parts.length < 2 || parts.length > 9) return fail("INVALID_PATH", "A path must be a folder and a file name, at most 8 folders deep.");
  const [folder, ...rest] = parts;
  if (!(FOLDERS as readonly string[]).includes(folder)) return fail("INVALID_PATH", `A path must start with ${FOLDERS.map((f) => f + "/").join(", ")}.`);
  for (const p of rest) {
    if (!p || p === "." || p === ".." || p.startsWith(".") || p.length > 120 || /[\\\x00-\x1f\x7f]/.test(p)) {
      return fail("INVALID_PATH", `"${rel}" is not an allowed path.`);
    }
  }
  return { folder: folder as Folder, parts: [folder, ...rest] };
}

/** Makes a file name safe to use as the last part of a path. */
export function safeFileName(name: string): string {
  const base = path.posix.basename(name.replace(/\\/g, "/"));
  const cleaned = base.replace(/[\x00-\x1f\x7f/\\]/g, "").replace(/^\.+/, "").trim().slice(0, 120);
  return cleaned || "file";
}

export class WorkspaceStore {
  constructor(
    readonly root: string,
    /** Which app is writing, for the log. */
    readonly app: string,
  ) {}

  private dir(id: string) {
    if (!validId(id)) fail("INVALID_WORKSPACE", "That is not a workspace ID.");
    return path.join(this.root, id);
  }

  /** Throws if any part of p below the root is a symbolic link. */
  private async noLinks(p: string) {
    const rel = path.relative(this.root, p);
    if (rel.startsWith("..") || path.isAbsolute(rel)) fail("INVALID_PATH", "Path leaves the workspace root.");
    let cur = this.root;
    for (const part of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      try {
        if ((await fs.lstat(cur)).isSymbolicLink()) fail("UNSAFE_PATH", "A path goes through a link.");
      } catch (e: any) {
        if (e.code === "ENOENT") return;
        throw e;
      }
    }
  }

  async create(name: string, notes = ""): Promise<WorkspaceRecord> {
    const clean = name.trim().slice(0, 120);
    if (!clean) fail("INVALID_NAME", "Give the workspace a name.");
    for (let i = 0; i < 5; i++) {
      const id = newId(clean);
      const dir = this.dir(id);
      try {
        await fs.mkdir(dir, { mode: 0o2770 });
      } catch (e: any) {
        if (e.code === "EEXIST") continue;
        throw e;
      }
      for (const f of FOLDERS) await fs.mkdir(path.join(dir, f), { mode: 0o2770 });
      const record: WorkspaceRecord = { version: 1, id, name: clean, notes: notes.slice(0, 4000), created: new Date().toISOString() };
      await this.writeRecord(record);
      await fs.writeFile(path.join(dir, "log.jsonl"), "", { flag: "wx", mode: 0o660 });
      return record;
    }
    return fail("ID_TAKEN", "Could not find a free workspace ID; try again.");
  }

  private async writeRecord(r: WorkspaceRecord) {
    const dir = this.dir(r.id);
    const tmp = path.join(dir, `.workspace.json.${randomBytes(6).toString("hex")}`);
    await fs.writeFile(tmp, JSON.stringify(r, null, 2) + "\n", { mode: 0o660, flag: "wx" });
    await fs.rename(tmp, path.join(dir, "workspace.json"));
  }

  async get(id: string): Promise<WorkspaceRecord> {
    const dir = this.dir(id);
    await this.noLinks(path.join(dir, "workspace.json"));
    let raw: string;
    try {
      raw = await fs.readFile(path.join(dir, "workspace.json"), "utf8");
    } catch (e: any) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return fail("NOT_FOUND", `There is no workspace "${id}".`);
      throw e;
    }
    let r: any;
    try {
      r = JSON.parse(raw);
    } catch {
      return fail("BROKEN_WORKSPACE", `Workspace "${id}" has an unreadable workspace.json.`);
    }
    if (r?.version !== 1 || r.id !== id || typeof r.name !== "string") fail("BROKEN_WORKSPACE", `Workspace "${id}" has an invalid workspace.json.`);
    return { version: 1, id, name: r.name, notes: typeof r.notes === "string" ? r.notes : "", created: String(r.created ?? "") };
  }

  async list(): Promise<(WorkspaceRecord & { files: number; updated: string })[]> {
    const out: (WorkspaceRecord & { files: number; updated: string })[] = [];
    for (const d of await fs.readdir(this.root, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith(".") || !validId(d.name)) continue;
      try {
        const r = await this.get(d.name);
        const files = await this.files(d.name);
        const updated = files.reduce((a, f) => (f.modified > a ? f.modified : a), r.created);
        out.push({ ...r, files: files.length, updated });
      } catch (e) {
        if (!(e instanceof WorkspaceError)) throw e;
      }
    }
    return out.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  async rename(id: string, name: string, notes?: string): Promise<WorkspaceRecord> {
    const r = await this.get(id);
    const clean = name.trim().slice(0, 120);
    if (!clean) fail("INVALID_NAME", "Give the workspace a name.");
    const next = { ...r, name: clean, notes: notes === undefined ? r.notes : notes.slice(0, 4000) };
    await this.writeRecord(next);
    return next;
  }

  /** Moves a workspace into .trash, where it can still be recovered by hand. */
  async delete(id: string): Promise<string> {
    await this.get(id);
    const trash = path.join(this.root, ".trash");
    await fs.mkdir(trash, { recursive: true, mode: 0o2770 });
    const dest = path.join(trash, `${id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    await fs.rename(this.dir(id), dest);
    return dest;
  }

  /** The absolute path of a file in a workspace, after checking it. */
  async resolve(id: string, rel: string): Promise<string> {
    await this.get(id);
    const { parts } = checkPath(rel);
    const abs = path.join(this.dir(id), ...parts);
    await this.noLinks(abs);
    return abs;
  }

  async log(id: string): Promise<LogEntry[]> {
    const file = path.join(this.dir(id), "log.jsonl");
    await this.noLinks(file);
    let raw = "";
    try {
      const h = await fs.open(file, C.O_RDONLY | C.O_NOFOLLOW);
      try {
        raw = await h.readFile("utf8");
      } finally {
        await h.close().catch(() => {});
      }
    } catch (e: any) {
      if (e.code === "ELOOP") fail("UNSAFE_PATH", "The workspace log is a link.");
      if (e.code !== "ENOENT") throw e;
    }
    const out: LogEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* a torn line from a crash: skip it */
      }
    }
    return out;
  }

  async appendLog(id: string, entry: Omit<LogEntry, "time" | "app">) {
    const line = JSON.stringify({ time: new Date().toISOString(), app: this.app, ...entry }) + "\n";
    const h = await fs.open(path.join(this.dir(id), "log.jsonl"), C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW, 0o660);
    try {
      await h.write(line);
    } finally {
      await h.close();
    }
  }

  /** Every file in the workspace (or one folder), with what the log says about it. */
  async files(id: string, folder?: Folder): Promise<FileInfo[]> {
    const dir = this.dir(id);
    const latest = new Map<string, LogEntry>();
    for (const e of await this.log(id)) latest.set(e.path, e);
    const out: FileInfo[] = [];
    const walk = async (abs: string, rel: string, depth: number) => {
      let entries;
      try {
        entries = await fs.readdir(abs, { withFileTypes: true });
      } catch (e: any) {
        if (e.code === "ENOENT") return;
        throw e;
      }
      for (const d of entries) {
        if (d.name.startsWith(".")) continue;
        const a = path.join(abs, d.name), r = `${rel}/${d.name}`;
        if (d.isDirectory() && depth < 8) await walk(a, r, depth + 1);
        else if (d.isFile()) {
          const st = await fs.stat(a);
          const log = latest.get(r);
          const fresh = log && log.action !== "remove" && log.size === st.size;
          out.push({
            path: r,
            size: st.size,
            modified: st.mtime.toISOString(),
            ...(fresh && log.sha256 ? { sha256: log.sha256 } : {}),
            ...(fresh && log.source ? { source: log.source } : {}),
            ...(fresh ? { added_by: log.app } : {}),
          });
        }
      }
    };
    for (const f of folder ? [folder] : FOLDERS) await walk(path.join(dir, f), f, 1);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Picks a free name in a folder: part.stl, part-2.stl, part-3.stl ... */
  async freePath(id: string, folder: Folder, fileName: string): Promise<string> {
    const name = safeFileName(fileName);
    const ext = path.extname(name), stem = name.slice(0, name.length - ext.length) || "file";
    for (let n = 1; n < 1000; n++) {
      const rel = `${folder}/${n === 1 ? name : `${stem}-${n}${ext}`}`;
      const abs = await this.resolve(id, rel);
      try {
        await fs.lstat(abs);
      } catch (e: any) {
        if (e.code === "ENOENT") return rel;
        throw e;
      }
    }
    return fail("NAME_TAKEN", "Too many files with that name.");
  }

  /**
   * Writes a new file from a stream of bytes: a hidden temporary file in the
   * same folder, then a rename, then a log line. Never replaces a file.
   */
  async addFile(
    id: string,
    folder: Folder,
    fileName: string,
    bytes: AsyncIterable<Uint8Array>,
    opts: { maxBytes: number; source?: Record<string, unknown>; expectSha256?: string },
  ): Promise<{ path: string; size: number; sha256: string }> {
    const dir = await this.resolve(id, `${folder}/${safeFileName(fileName)}`).then(path.dirname);
    await fs.mkdir(dir, { recursive: true, mode: 0o2770 });
    const tmp = path.join(dir, `.incoming-${randomBytes(8).toString("hex")}`);
    const hash = createHash("sha256");
    let size = 0;
    const h = await fs.open(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o660);
    try {
      for await (const chunk of bytes) {
        size += chunk.length;
        if (size > opts.maxBytes) fail("TOO_LARGE", `The file is larger than ${opts.maxBytes} bytes.`);
        hash.update(chunk);
        await h.write(chunk);
      }
      await h.sync();
    } catch (e) {
      await h.close().catch(() => {});
      await fs.rm(tmp, { force: true });
      throw e;
    }
    await h.close();
    const sha256 = hash.digest("hex");
    if (opts.expectSha256 && opts.expectSha256 !== sha256) {
      await fs.rm(tmp, { force: true });
      fail("HASH_MISMATCH", "The file's SHA-256 does not match what was expected.");
    }
    // Choose the name only now, and take the next one if another upload took it
    // meanwhile: link() never overwrites.
    let rel = "";
    try {
      for (let tries = 0; ; tries++) {
        rel = await this.freePath(id, folder, fileName);
        try {
          await fs.link(tmp, await this.resolve(id, rel));
          break;
        } catch (e: any) {
          if (e.code !== "EEXIST" || tries >= 20) throw e;
        }
      }
    } finally {
      await fs.rm(tmp, { force: true });
    }
    await this.appendLog(id, { action: "add", path: rel, size, sha256, ...(opts.source ? { source: opts.source } : {}) });
    return { path: rel, size, sha256 };
  }

  async sha256(id: string, rel: string): Promise<string> {
    const abs = await this.resolve(id, rel);
    const hash = createHash("sha256");
    const h = await fs.open(abs, C.O_RDONLY | C.O_NOFOLLOW);
    try {
      for await (const chunk of h.createReadStream()) hash.update(chunk as Buffer);
    } finally {
      await h.close().catch(() => {});
    }
    return hash.digest("hex");
  }
}
