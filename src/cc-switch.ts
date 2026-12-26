import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readJsonSafe } from "./mask.js";
import type { CcSwitchStatus, ClaudeModelMapping, CustomApiProfileInput, ProfileAgentKind } from "./types.js";

export interface ImportedCcSwitchProvider extends CustomApiProfileInput {
  externalSource: string;
}

/** Checks if a URL points to a localhost / 127.0.0.1 proxy (e.g. CC Switch `127.0.0.1:15721` or CCR `127.0.0.1:3456`). */
export function parseLocalProxyTarget(urlStr: string | undefined): { host: string; port: number; url: string } | undefined {
  if (!urlStr) return undefined;
  try {
    const u = new URL(urlStr.trim());
    const h = u.hostname.toLowerCase();
    if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1") return undefined;
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    return { host: h === "::1" ? "::1" : "127.0.0.1", port, url: u.origin };
  } catch {
    return undefined;
  }
}

/** Fast non-blocking TCP probe for local proxy liveness (`PROXY_MANAGED` dead-port detection). */
export function checkLocalProxyPort(host: string, port: number, timeoutMs = 180): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: ReturnType<typeof createConnection> | undefined;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    try {
      socket = createConnection({ host, port });
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    } catch {
      done(false);
    }
  });
}

function parseTomlStringValue(toml: string, key: string): string | undefined {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"'\\r\\n]+)["']`, "m");
  return re.exec(toml)?.[1]?.trim();
}

/**
 * Reads saved providers for `agent` (`"claude"` or `"codex"`) from `~/.cc-switch/cc-switch.db`
 * in strict read-only mode using Node's built-in `node:sqlite`.
 * Never modifies `cc-switch.db` and skips proxy-loopback entries without real upstream keys.
 */
export function readCcSwitchProviders(ccSwitchDir: string, agent: ProfileAgentKind): ImportedCcSwitchProvider[] {
  const dbPath = join(ccSwitchDir, "cc-switch.db");
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true });
    db.exec("PRAGMA query_only = ON;");
    const cols = db.prepare("PRAGMA table_info(providers)").all() as Array<{ name?: string }>;
    if (!cols.length) return [];
    const colNames = new Set(cols.map((c) => String(c.name ?? "")));
    if (!colNames.has("id") || !colNames.has("name") || !colNames.has("settings_config")) return [];

    const selectCols = ["id", "name", "settings_config"];
    if (colNames.has("app_type")) selectCols.push("app_type");
    if (colNames.has("sort_index")) selectCols.push("sort_index");

    const where = colNames.has("app_type") ? "WHERE LOWER(app_type) = ?" : "";
    const order = colNames.has("sort_index") ? "ORDER BY sort_index ASC, name ASC" : "ORDER BY name ASC";
    const stmt = db.prepare(`SELECT ${selectCols.join(", ")} FROM providers ${where} ${order}`);
    const rows = (where ? stmt.all(agent) : stmt.all()) as Array<Record<string, unknown>>;

    const out: ImportedCcSwitchProvider[] = [];
    for (const row of rows) {
      const id = String(row.id ?? "").trim();
      const name = String(row.name ?? "").trim();
      const rawCfg = typeof row.settings_config === "string" ? row.settings_config : "";
      if (!id || !name || !rawCfg) continue;

      let cfg: Record<string, any>;
      try {
        cfg = JSON.parse(rawCfg) as Record<string, any>;
      } catch {
        continue;
      }

      if (agent === "claude") {
        const env = (cfg.env && typeof cfg.env === "object" ? cfg.env : cfg) as Record<string, unknown>;
        const authToken = typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN.trim() : "";
        const apiKey = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
        const key = authToken || apiKey;
        // Skip empty or CC Switch's internal placeholder token `PROXY_MANAGED`
        if (!key || key === "PROXY_MANAGED") continue;
        const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL.trim() : undefined;
        if (parseLocalProxyTarget(baseUrl)) continue;
        const models: ClaudeModelMapping = {};
        if (typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim()) {
          models.model = env.ANTHROPIC_MODEL.trim();
        }
        if (typeof env.ANTHROPIC_DEFAULT_OPUS_MODEL === "string" && env.ANTHROPIC_DEFAULT_OPUS_MODEL.trim()) {
          models.opusModel = env.ANTHROPIC_DEFAULT_OPUS_MODEL.trim();
        }
        if (typeof env.ANTHROPIC_DEFAULT_SONNET_MODEL === "string" && env.ANTHROPIC_DEFAULT_SONNET_MODEL.trim()) {
          models.sonnetModel = env.ANTHROPIC_DEFAULT_SONNET_MODEL.trim();
        }
        if (typeof env.ANTHROPIC_DEFAULT_HAIKU_MODEL === "string" && env.ANTHROPIC_DEFAULT_HAIKU_MODEL.trim()) {
          models.haikuModel = env.ANTHROPIC_DEFAULT_HAIKU_MODEL.trim();
        }
        if (typeof env.CLAUDE_CODE_SUBAGENT_MODEL === "string" && env.CLAUDE_CODE_SUBAGENT_MODEL.trim()) {
          models.subagentModel = env.CLAUDE_CODE_SUBAGENT_MODEL.trim();
        }
        out.push({
          agent: "claude",
          label: `CC Switch · ${name}`,
          apiKey: key,
          authHeader: authToken ? "auth_token" : "api_key",
          ...(baseUrl ? { baseUrl } : {}),
          ...(Object.keys(models).length ? { models } : {}),
          activate: false,
          externalSource: `cc-switch:${id}`,
        });
      } else if (agent === "codex") {
        const authObj = (cfg.auth && typeof cfg.auth === "object" ? cfg.auth : cfg) as Record<string, unknown>;
        const key =
          (typeof authObj.OPENAI_API_KEY === "string" && authObj.OPENAI_API_KEY.trim()) ||
          (typeof cfg.apiKey === "string" && cfg.apiKey.trim()) ||
          "";
        if (!key || key === "PROXY_MANAGED") continue;
        const toml = typeof cfg.config === "string" ? cfg.config : "";
        const baseUrl =
          (typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()) ||
          (toml ? parseTomlStringValue(toml, "base_url") : undefined);
        if (parseLocalProxyTarget(baseUrl)) continue;
        const model =
          (typeof cfg.model === "string" && cfg.model.trim()) ||
          (toml ? parseTomlStringValue(toml, "model") : undefined);
        out.push({
          agent: "codex",
          label: `CC Switch · ${name}`,
          apiKey: key,
          ...(baseUrl ? { baseUrl } : {}),
          ...(model ? { models: { model } } : {}),
          wireApi: "responses",
          activate: false,
          externalSource: `cc-switch:${id}`,
        });
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Detects CC Switch / CCR presence and checks whether any active local proxy port is reachable. */
export async function detectCcSwitchStatus(input: {
  homeDir: string;
  ccSwitchDir: string;
  agent: ProfileAgentKind;
  systemBaseUrl?: string;
  probeProxy?: (host: string, port: number) => Promise<boolean>;
}): Promise<CcSwitchStatus> {
  const { homeDir, ccSwitchDir, agent, systemBaseUrl, probeProxy = checkLocalProxyPort } = input;
  const hasCcSwitchDb = existsSync(join(ccSwitchDir, "cc-switch.db"));
  const hasCcSwitchJson = existsSync(join(ccSwitchDir, "settings.json"));
  const hasCcr = agent === "claude" && existsSync(join(homeDir, ".claude-code-router", "config.json"));
  const importable = hasCcSwitchDb ? readCcSwitchProviders(ccSwitchDir, agent) : [];

  let proxyUrl: string | undefined;
  let proxyWarning: string | undefined;
  const proxyTarget = parseLocalProxyTarget(systemBaseUrl);
  if (proxyTarget) {
    proxyUrl = proxyTarget.url;
    const alive = await probeProxy(proxyTarget.host, proxyTarget.port);
    if (!alive) {
      proxyWarning = `Local proxy ${proxyTarget.host}:${proxyTarget.port} is not responding (start CC Switch / CCR or switch to another profile).`;
    }
  }

  return {
    detected: hasCcSwitchDb || hasCcSwitchJson || hasCcr || Boolean(proxyTarget),
    importableCount: importable.length,
    proxyManaged: Boolean(proxyTarget),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(proxyWarning ? { proxyWarning } : {}),
  };
}

/** Inspects `~/.codex/config.toml` for custom `base_url` / `model_provider` configured by CC Switch or the user. */
export function inspectSystemCodexConfigToml(homeDir: string): { provider?: string; baseUrl?: string; model?: string } {
  const cfgPath = join(homeDir, ".codex", "config.toml");
  if (!existsSync(cfgPath)) return {};
  try {
    const raw = readFileSync(cfgPath, "utf8");
    const provider = parseTomlStringValue(raw, "model_provider");
    const model = parseTomlStringValue(raw, "model");
    const baseUrl = parseTomlStringValue(raw, "base_url");
    return {
      ...(provider ? { provider } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
    };
  } catch {
    return {};
  }
}

/** Inspects `~/.claude/settings.json` for `env.ANTHROPIC_*` configured by CC Switch, CCR, or the user. */
export function inspectSystemClaudeSettingsEnv(homeDir: string): {
  hasAuth: boolean;
  authKind?: "auth_token" | "api_key";
  maskedSecret?: string;
  baseUrl?: string;
  models?: ClaudeModelMapping;
  isProxyManaged?: boolean;
} {
  const settings = readJsonSafe<{ env?: Record<string, unknown> }>(join(homeDir, ".claude", "settings.json"));
  const env = settings?.env;
  if (!env || typeof env !== "object") return { hasAuth: false };
  const authToken = typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN.trim() : "";
  const apiKey = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
  const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim()
    ? env.ANTHROPIC_BASE_URL.trim()
    : undefined;
  const models: ClaudeModelMapping = {};
  if (typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim()) models.model = env.ANTHROPIC_MODEL.trim();
  if (typeof env.ANTHROPIC_DEFAULT_OPUS_MODEL === "string" && env.ANTHROPIC_DEFAULT_OPUS_MODEL.trim()) {
    models.opusModel = env.ANTHROPIC_DEFAULT_OPUS_MODEL.trim();
  }
  if (typeof env.ANTHROPIC_DEFAULT_SONNET_MODEL === "string" && env.ANTHROPIC_DEFAULT_SONNET_MODEL.trim()) {
    models.sonnetModel = env.ANTHROPIC_DEFAULT_SONNET_MODEL.trim();
  }
  if (typeof env.ANTHROPIC_DEFAULT_HAIKU_MODEL === "string" && env.ANTHROPIC_DEFAULT_HAIKU_MODEL.trim()) {
    models.haikuModel = env.ANTHROPIC_DEFAULT_HAIKU_MODEL.trim();
  }
  if (typeof env.CLAUDE_CODE_SUBAGENT_MODEL === "string" && env.CLAUDE_CODE_SUBAGENT_MODEL.trim()) {
    models.subagentModel = env.CLAUDE_CODE_SUBAGENT_MODEL.trim();
  }
  const rawSecret = authToken || apiKey;
  const isProxyManaged = rawSecret === "PROXY_MANAGED" || Boolean(parseLocalProxyTarget(baseUrl));
  return {
    hasAuth: Boolean(rawSecret),
    ...(authToken ? { authKind: "auth_token" as const } : apiKey ? { authKind: "api_key" as const } : {}),
    ...(rawSecret
      ? {
          maskedSecret:
            rawSecret === "PROXY_MANAGED"
              ? "PROXY_MANAGED"
              : rawSecret.length > 8
                ? `${rawSecret.slice(0, 3)}…${rawSecret.slice(-4)}`
                : "••••",
        }
      : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(Object.keys(models).length ? { models } : {}),
    ...(isProxyManaged ? { isProxyManaged: true } : {}),
  };
}
