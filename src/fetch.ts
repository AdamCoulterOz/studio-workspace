// Downloads a public HTTPS URL. Every hop (redirects included) must be HTTPS
// on a public address, and the connection goes to the address that was
// checked, so a DNS answer can't be swapped for a home-network one.

import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import type { IncomingMessage } from "node:http";
import { WorkspaceError } from "./store.js";

function privateV4(ip: string) {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}
export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return !privateV4(ip);
  if (!net.isIPv6(ip)) return false;
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPublicAddress(v.slice(7));
  return !(v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff") || v.startsWith("64:ff9b") || v.startsWith("2001:db8"));
}

async function publicAddress(host: string): Promise<{ address: string; family: number }> {
  const all = net.isIP(host) ? [{ address: host, family: net.isIPv6(host) ? 6 : 4 }] : await dns.lookup(host, { all: true });
  if (!all.length || !all.every((a) => isPublicAddress(a.address))) {
    throw new WorkspaceError("URL_NOT_PUBLIC", "The link must point at a public internet address.");
  }
  return all[0];
}

/** A lookup that always answers the checked address. Node asks for a list when it may try several. */
export function pinnedLookup(addr: { address: string; family: number }) {
  return (_host: string, opts: unknown, cb: (...args: any[]) => void) =>
    (opts as { all?: boolean } | undefined)?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family);
}

export interface Download {
  response: IncomingMessage;
  finalUrl: URL;
  fileName?: string;
}

export async function openPublicUrl(raw: string, maxRedirects = 5, timeoutMs = 60_000): Promise<Download> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WorkspaceError("INVALID_URL", "That is not a valid URL.");
  }
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (url.protocol !== "https:" || url.username || url.password) throw new WorkspaceError("INVALID_URL", "Only plain https:// links are accepted.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addr = await publicAddress(host);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = https.get(url, {
        lookup: pinnedLookup(addr),
        headers: { "user-agent": "studio-workspace/0.1", accept: "*/*" },
        timeout: timeoutMs,
      }, resolve);
      req.on("timeout", () => req.destroy(new WorkspaceError("TIMEOUT", "The download timed out.")));
      req.on("error", reject);
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (status !== 200) {
      response.resume();
      throw new WorkspaceError("DOWNLOAD_FAILED", `The site answered ${status}.`);
    }
    return { response, finalUrl: url, fileName: fileNameFrom(response, url) };
  }
  throw new WorkspaceError("TOO_MANY_REDIRECTS", "The link redirected too many times.");
}

function fileNameFrom(res: IncomingMessage, url: URL): string | undefined {
  const cd = res.headers["content-disposition"] ?? "";
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim().replace(/^"|"$/g, ""));
    } catch { /* fall through */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(cd)?.[1];
  if (plain) return plain.trim();
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (!last) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
