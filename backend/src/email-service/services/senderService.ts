import fs from "fs";
import { env } from "../../config/env.js";

/**
 * Which "From" addresses a mailbox may send as.
 *
 * Every account always owns `<username>@<MAIL_DOMAIN>`. On top of that,
 * Postfix's virtual alias map (default /etc/postfix/virtual) is read so a
 * second domain like `kontakt@lagorix.de -> lagorix` shows up as a sender
 * address for `lagorix` without any extra config in Mailux. The file is
 * re-parsed only when its mtime changes.
 */

type VirtualCache = { mtimeMs: number; byUser: Map<string, string[]> };

let cache: VirtualCache | null = null;

const ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseVirtualMap(content: string): Map<string, string[]> {
  const byUser = new Map<string, string[]>();
  const localSuffix = `@${env.mailDomain}`.toLowerCase();

  for (const rawLine of content.split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const [address, ...rest] = line.split(/\s+/);
    // Skip catch-alls ("@lagorix.de") and anything that isn't a full address.
    if (!address || !ADDRESS_RE.test(address)) continue;

    const targets = rest
      .join(" ")
      .split(",")
      .map((target) => target.trim().toLowerCase())
      .filter(Boolean);

    for (const target of targets) {
      // "lagorix" and "lagorix@<MAIL_DOMAIN>" both mean the local account.
      const user = target.endsWith(localSuffix) ? target.slice(0, -localSuffix.length) : target;
      if (user.includes("@")) continue;

      const list = byUser.get(user) ?? [];
      if (!list.includes(address.toLowerCase())) list.push(address.toLowerCase());
      byUser.set(user, list);
    }
  }

  return byUser;
}

function virtualAddressesFor(username: string): string[] {
  try {
    const stat = fs.statSync(env.virtualMapPath);
    if (!cache || cache.mtimeMs !== stat.mtimeMs) {
      cache = {
        mtimeMs: stat.mtimeMs,
        byUser: parseVirtualMap(fs.readFileSync(env.virtualMapPath, "utf8")),
      };
    }
    return cache.byUser.get(username.toLowerCase()) ?? [];
  } catch {
    // No virtual map (single-domain setup) or not readable - just the default address.
    return [];
  }
}

export function defaultAddressFor(username: string): string {
  return `${username}@${env.mailDomain}`.toLowerCase();
}

/** Default address first, then every virtual alias that points at this user. */
export function getSenderAddresses(username: string): string[] {
  const own = defaultAddressFor(username);
  return [own, ...virtualAddressesFor(username).filter((address) => address !== own)];
}

export function isAllowedSender(username: string, address: string): boolean {
  return getSenderAddresses(username).includes(address.trim().toLowerCase());
}
