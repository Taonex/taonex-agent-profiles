import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Masks an email address so account hints are recognizable without leaking full PII (`alice@example.com` -> `al***@example.com`). */
export function maskEmail(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return undefined;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

/** Masks an API key or bearer token (`sk-ant-api03-abcdef1234` -> `sk-…1234`). Never returns more than 4 trailing chars. */
export function maskSecret(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s.length <= 8) return "••••";
  const prefix = s.startsWith("sk-ant-") ? "sk-ant-" : s.startsWith("sk-") ? "sk-" : s.slice(0, 3);
  return `${prefix}…${s.slice(-4)}`;
}

/** Decodes a JWT payload segment (base64url) locally without network calls or exposing the raw token. */
export function decodeJwtPayload(token: string | undefined | null): Record<string, unknown> | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.trim().split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Ensures a private `0700` directory exists and returns its canonical realpath (critical for macOS Keychain SHA-256 hashing). */
export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore on filesystems without POSIX chmod */
  }
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Atomically writes a private `0600` file so concurrent readers never observe half-written JSON/TOML/keys. */
export function writePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, filePath);
}

export function readJsonSafe<T = Record<string, unknown>>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Symlinks an allowlisted shared asset (e.g. `skills`, `AGENTS.md`, `CLAUDE.md`) from the user's
 * primary CLI directory into an isolated slot directory without overwriting real slot-owned files.
 */
export function safeSymlinkShared(sourceRoot: string, targetRoot: string, names: readonly string[]): void {
  for (const name of names) {
    const src = join(sourceRoot, name);
    const dst = join(targetRoot, name);
    if (!existsSync(src)) continue;
    try {
      const st = lstatSync(dst);
      if (st.isSymbolicLink()) {
        unlinkSync(dst);
      } else {
        // Real file or directory created inside the slot: respect slot-local override.
        continue;
      }
    } catch {
      /* dst does not exist yet */
    }
    try {
      symlinkSync(src, dst);
    } catch {
      /* ignore cross-device or permission edge cases */
    }
  }
}
