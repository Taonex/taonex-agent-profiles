import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { inspectSystemClaudeSettingsEnv } from "./cc-switch.js";
import { readSlotApiKey } from "./codex.js";
import {
  ensurePrivateDir,
  maskEmail,
  maskSecret,
  readJsonSafe,
  safeSymlinkShared,
  writePrivateFile,
} from "./mask.js";
import type { ClaudeModelMapping } from "./types.js";

const CLAUDE_SHARED_ASSETS = ["CLAUDE.md", "skills", "commands", "agents", "plugins"] as const;

export interface ClaudeAuthInspection {
  /** `null` when file inspection is inconclusive (e.g. macOS default Keychain) and caller may run `claude auth status`. */
  signedIn: boolean | null;
  maskedAccount?: string;
  plan?: string;
  baseUrl?: string;
  models?: ClaudeModelMapping;
  detail?: string;
  /** True when `~/.claude/settings.json` sets `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` (CC Switch / CCR). */
  preserveSystemEnvAuth?: boolean;
}

/**
 * Computes the macOS Keychain service suffix used by Claude Code (`sha256(CLAUDE_CONFIG_DIR).slice(0, 8)`).
 * Exported for diagnostics and tests.
 */
export function claudeKeychainServiceForDir(canonicalConfigDir: string): string {
  const hash8 = createHash("sha256").update(canonicalConfigDir, "utf8").digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash8}`;
}

export function prepareClaudeSlotDir(input: {
  homeDir: string;
  slotDir: string;
  mode: "oauth" | "api";
  apiKey?: string;
}): string {
  const realSlot = ensurePrivateDir(input.slotDir);
  const systemClaudeDir = join(input.homeDir, ".claude");
  if (existsSync(systemClaudeDir)) {
    safeSymlinkShared(systemClaudeDir, realSlot, CLAUDE_SHARED_ASSETS);
  }
  const claudeJsonPath = join(realSlot, ".claude.json");
  if (!existsSync(claudeJsonPath)) {
    writePrivateFile(claudeJsonPath, JSON.stringify({ hasCompletedOnboarding: true }, null, 2) + "\n");
  }
  if (input.mode === "api" && input.apiKey !== undefined) {
    writePrivateFile(join(realSlot, ".api-key"), input.apiKey.trim());
  }
  return realSlot;
}

export function inspectClaudeSlot(input: {
  homeDir: string;
  slotDir?: string;
  isSystem: boolean;
  platform?: NodeJS.Platform;
}): ClaudeAuthInspection {
  const { homeDir, slotDir, isSystem, platform = process.platform } = input;

  if (isSystem) {
    // 1. Check ~/.claude/settings.json `env` first (CC Switch, Claude Code Router, or user-configured relay).
    const settingsEnv = inspectSystemClaudeSettingsEnv(homeDir);
    if (settingsEnv.hasAuth) {
      return {
        signedIn: true,
        ...(settingsEnv.maskedSecret ? { maskedAccount: settingsEnv.maskedSecret } : {}),
        plan: settingsEnv.isProxyManaged ? "proxy" : settingsEnv.baseUrl ? "relay" : "api",
        ...(settingsEnv.baseUrl ? { baseUrl: settingsEnv.baseUrl } : {}),
        ...(settingsEnv.models ? { models: settingsEnv.models } : {}),
        detail: settingsEnv.isProxyManaged
          ? `CC Switch Proxy (${settingsEnv.baseUrl ?? "local"})`
          : settingsEnv.baseUrl
            ? `settings.json (${settingsEnv.baseUrl})`
            : "settings.json API",
        preserveSystemEnvAuth: true,
      };
    }

    // 2. Check ~/.claude/.credentials.json and ~/.claude.json
    const creds = readJsonSafe<Record<string, any>>(join(homeDir, ".claude", ".credentials.json"));
    const meta = readJsonSafe<Record<string, any>>(join(homeDir, ".claude.json"));
    const parsed = extractClaudeOauthMeta(creds, meta);
    if (parsed.hasCredentials) {
      return {
        signedIn: true,
        ...(parsed.maskedAccount ? { maskedAccount: parsed.maskedAccount } : {}),
        ...(parsed.plan ? { plan: parsed.plan } : {}),
        detail: [parsed.maskedAccount, parsed.plan ? `Claude ${parsed.plan}` : "Claude OAuth"]
          .filter(Boolean)
          .join(" · "),
      };
    }

    // On macOS, default OAuth tokens may live solely in Keychain (`Claude Code-credentials`) even without `.credentials.json`.
    return {
      signedIn: platform === "darwin" ? null : false,
      ...(parsed.maskedAccount ? { maskedAccount: parsed.maskedAccount } : {}),
      ...(parsed.plan ? { plan: parsed.plan } : {}),
    };
  }

  // Managed OAuth slot (`CLAUDE_CONFIG_DIR = slotDir`)
  const dir = slotDir!;
  const creds = readJsonSafe<Record<string, any>>(join(dir, ".credentials.json"));
  const meta = readJsonSafe<Record<string, any>>(join(dir, ".claude.json"));
  const parsed = extractClaudeOauthMeta(creds, meta);
  if (parsed.hasCredentials) {
    return {
      signedIn: true,
      ...(parsed.maskedAccount ? { maskedAccount: parsed.maskedAccount } : {}),
      ...(parsed.plan ? { plan: parsed.plan } : {}),
      detail: [parsed.maskedAccount, parsed.plan ? `Claude ${parsed.plan}` : "Claude OAuth"]
        .filter(Boolean)
        .join(" · "),
    };
  }
  return { signedIn: false };
}

function extractClaudeOauthMeta(
  creds: Record<string, any> | undefined,
  meta: Record<string, any> | undefined,
): { hasCredentials: boolean; maskedAccount?: string; plan?: string } {
  const oauth = creds?.claudeAiOauth && typeof creds.claudeAiOauth === "object"
    ? (creds.claudeAiOauth as Record<string, unknown>)
    : undefined;
  const hasFileToken = typeof oauth?.accessToken === "string" && oauth.accessToken.trim().length > 0;
  const acct = meta?.oauthAccount && typeof meta.oauthAccount === "object"
    ? (meta.oauthAccount as Record<string, unknown>)
    : undefined;
  const email =
    (typeof acct?.emailAddress === "string" && acct.emailAddress) ||
    (typeof oauth?.email === "string" && oauth.email) ||
    undefined;
  const subType =
    (typeof oauth?.subscriptionType === "string" && oauth.subscriptionType.toLowerCase()) ||
    (typeof acct?.billingType === "string" && acct.billingType.toLowerCase()) ||
    undefined;
  const hasAccountRecord = Boolean(acct && (acct.accountUuid || acct.emailAddress));
  const maskedAccount = maskEmail(email);
  return {
    hasCredentials: hasFileToken || hasAccountRecord,
    ...(maskedAccount ? { maskedAccount } : {}),
    ...(subType ? { plan: subType } : hasFileToken || hasAccountRecord ? { plan: "oauth" } : {}),
  };
}

export function buildClaudeRuntimeEnv(input: {
  mode: "system" | "oauth" | "api";
  slotDir?: string;
  baseUrl?: string;
  authHeader?: "auth_token" | "api_key";
  models?: ClaudeModelMapping;
  preserveSystemEnvAuth?: boolean;
}): { env: Record<string, string>; preserveSystemEnvAuth?: boolean } {
  if (input.mode === "system") {
    // CRITICAL (`anthropics/claude-code#92252`): NEVER set `CLAUDE_CONFIG_DIR="$HOME/.claude"` on the system slot!
    return {
      env: {},
      ...(input.preserveSystemEnvAuth ? { preserveSystemEnvAuth: true } : {}),
    };
  }

  const slotDir = input.slotDir!;
  if (input.mode === "oauth") {
    return {
      env: {
        CLAUDE_CONFIG_DIR: slotDir,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
        ANTHROPIC_BASE_URL: "",
      },
    };
  }

  const key = readSlotApiKey(slotDir) ?? "";
  const useApiKeyHeader =
    input.authHeader === "api_key" || (!input.authHeader && !input.baseUrl?.trim());
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: slotDir,
    ANTHROPIC_BASE_URL: input.baseUrl?.trim() ?? "",
    ANTHROPIC_API_KEY: useApiKeyHeader ? key : "",
    ANTHROPIC_AUTH_TOKEN: useApiKeyHeader ? "" : key,
  };
  if (input.models?.model?.trim()) env.ANTHROPIC_MODEL = input.models.model.trim();
  if (input.models?.opusModel?.trim()) env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.models.opusModel.trim();
  if (input.models?.sonnetModel?.trim()) env.ANTHROPIC_DEFAULT_SONNET_MODEL = input.models.sonnetModel.trim();
  if (input.models?.haikuModel?.trim()) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.models.haikuModel.trim();
  if (input.models?.subagentModel?.trim()) env.CLAUDE_CODE_SUBAGENT_MODEL = input.models.subagentModel.trim();
  return { env };
}

export function maskClaudeApiSlot(slotDir: string): string | undefined {
  return maskSecret(readSlotApiKey(slotDir));
}
