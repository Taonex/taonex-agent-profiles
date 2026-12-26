import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspectSystemCodexConfigToml } from "./cc-switch.js";
import {
  decodeJwtPayload,
  ensurePrivateDir,
  maskEmail,
  maskSecret,
  readJsonSafe,
  safeSymlinkShared,
  writePrivateFile,
} from "./mask.js";
import type { ClaudeModelMapping } from "./types.js";

const CODEX_SHARED_ASSETS = ["skills", "AGENTS.md", "AGENTS.override.md", "prompts", "rules"] as const;

export interface CodexAuthInspection {
  signedIn: boolean;
  maskedAccount?: string;
  plan?: string;
  baseUrl?: string;
  models?: ClaudeModelMapping;
  detail?: string;
}

function escapeTomlString(s: string): string {
  return JSON.stringify(s);
}

export function buildCodexConfigToml(opts?: {
  mode: "oauth" | "api";
  baseUrl?: string;
  model?: string;
  wireApi?: "responses" | "chat";
}): string {
  const lines = [
    "# Managed by @taonex/agent-profiles — keeps credentials isolated per slot.",
    'cli_auth_credentials_store = "file"',
    'mcp_oauth_credentials_store = "file"',
  ];
  if (opts?.mode === "api") {
    if (opts.model?.trim()) {
      lines.push(`model = ${escapeTomlString(opts.model.trim())}`);
    }
    if (opts.baseUrl?.trim()) {
      const wire = opts.wireApi ?? "responses";
      lines.push('model_provider = "custom"');
      lines.push("");
      lines.push("[model_providers.custom]");
      lines.push('name = "Custom"');
      lines.push(`base_url = ${escapeTomlString(opts.baseUrl.trim())}`);
      lines.push('env_key = "OPENAI_API_KEY"');
      lines.push(`wire_api = ${escapeTomlString(wire)}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function prepareCodexSlotDir(input: {
  homeDir: string;
  slotDir: string;
  mode: "oauth" | "api";
  baseUrl?: string;
  model?: string;
  wireApi?: "responses" | "chat";
  apiKey?: string;
}): string {
  const realSlot = ensurePrivateDir(input.slotDir);
  const systemCodexDir = join(input.homeDir, ".codex");
  if (existsSync(systemCodexDir)) {
    safeSymlinkShared(systemCodexDir, realSlot, CODEX_SHARED_ASSETS);
  }
  writePrivateFile(
    join(realSlot, "config.toml"),
    buildCodexConfigToml({
      mode: input.mode,
      baseUrl: input.baseUrl,
      model: input.model,
      wireApi: input.wireApi,
    }),
  );
  if (input.mode === "api" && input.apiKey !== undefined) {
    writePrivateFile(join(realSlot, ".api-key"), input.apiKey.trim());
    // Also populate auth.json with OPENAI_API_KEY so `codex login status` inside CODEX_HOME succeeds cleanly.
    writePrivateFile(
      join(realSlot, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: input.apiKey.trim() }, null, 2) + "\n",
    );
  }
  return realSlot;
}

export function readSlotApiKey(slotDir: string): string | undefined {
  const p = join(slotDir, ".api-key");
  if (!existsSync(p)) return undefined;
  try {
    const k = readFileSync(p, "utf8").trim();
    return k || undefined;
  } catch {
    return undefined;
  }
}

export function inspectCodexSlot(input: {
  homeDir: string;
  dir: string;
  isSystem: boolean;
  env?: NodeJS.ProcessEnv;
}): CodexAuthInspection {
  const { homeDir, dir, isSystem, env = process.env } = input;
  const auth = readJsonSafe<Record<string, any>>(join(dir, "auth.json"));
  const sysToml = isSystem ? inspectSystemCodexConfigToml(homeDir) : {};

  if (auth && typeof auth === "object") {
    const tokens = auth.tokens && typeof auth.tokens === "object" ? (auth.tokens as Record<string, unknown>) : undefined;
    const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : undefined;
    const accessToken =
      (typeof tokens?.access_token === "string" && tokens.access_token) ||
      (typeof auth.access_token === "string" && auth.access_token) ||
      undefined;

    if (idToken || accessToken) {
      const idClaims = decodeJwtPayload(idToken);
      const accessClaims = decodeJwtPayload(accessToken);
      const profileClaim =
        (idClaims?.["https://api.openai.com/profile"] as Record<string, unknown> | undefined) ??
        (accessClaims?.["https://api.openai.com/profile"] as Record<string, unknown> | undefined);
      const authClaim =
        (idClaims?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined) ??
        (accessClaims?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined);

      const rawEmail =
        (typeof idClaims?.email === "string" && idClaims.email) ||
        (typeof profileClaim?.email === "string" && profileClaim.email) ||
        (typeof accessClaims?.email === "string" && accessClaims.email) ||
        undefined;
      const plan =
        (typeof authClaim?.chatgpt_plan_type === "string" && authClaim.chatgpt_plan_type.toLowerCase()) ||
        "oauth";
      const masked = maskEmail(rawEmail);
      return {
        signedIn: true,
        ...(masked ? { maskedAccount: masked } : {}),
        plan,
        ...(sysToml.baseUrl ? { baseUrl: sysToml.baseUrl } : {}),
        ...(sysToml.model ? { models: { model: sysToml.model } } : {}),
        detail: [masked, plan !== "oauth" ? `ChatGPT ${plan}` : "ChatGPT OAuth"].filter(Boolean).join(" · "),
      };
    }

    const fileKey = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
    if (fileKey) {
      const masked = maskSecret(fileKey);
      return {
        signedIn: true,
        ...(masked ? { maskedAccount: masked } : {}),
        plan: sysToml.baseUrl ? "relay" : "api",
        ...(sysToml.baseUrl ? { baseUrl: sysToml.baseUrl } : {}),
        ...(sysToml.model ? { models: { model: sysToml.model } } : {}),
        detail: sysToml.baseUrl ? `Custom Provider (${sysToml.baseUrl})` : "API key",
      };
    }
  }

  if (isSystem && env.OPENAI_API_KEY?.trim()) {
    const masked = maskSecret(env.OPENAI_API_KEY);
    return {
      signedIn: true,
      ...(masked ? { maskedAccount: masked } : {}),
      plan: env.OPENAI_BASE_URL || sysToml.baseUrl ? "relay" : "api",
      ...(env.OPENAI_BASE_URL || sysToml.baseUrl ? { baseUrl: env.OPENAI_BASE_URL || sysToml.baseUrl } : {}),
      detail: "OPENAI_API_KEY (env)",
    };
  }

  return {
    signedIn: false,
    ...(sysToml.baseUrl ? { baseUrl: sysToml.baseUrl } : {}),
  };
}

export function buildCodexRuntimeEnv(input: {
  mode: "system" | "oauth" | "api";
  slotDir?: string;
  baseUrl?: string;
  model?: string;
  wireApi?: "responses" | "chat";
}): { env: Record<string, string>; codexConfigArgs?: string[] } {
  if (input.mode === "system") {
    return { env: {} };
  }
  const slotDir = input.slotDir!;
  if (input.mode === "oauth") {
    // Isolate CODEX_HOME and clear ambient OPENAI_API_KEY / OPENAI_BASE_URL so subscription OAuth is used cleanly.
    return {
      env: {
        CODEX_HOME: slotDir,
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
      },
    };
  }
  const key = readSlotApiKey(slotDir) ?? "";
  const wire = input.wireApi ?? "responses";
  const env: Record<string, string> = {
    CODEX_HOME: slotDir,
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: input.baseUrl?.trim() ?? "",
  };
  const codexConfigArgs: string[] = [];
  if (input.baseUrl?.trim()) {
    codexConfigArgs.push(
      "-c",
      'model_provider="custom"',
      "-c",
      'model_providers.custom.name="Custom"',
      "-c",
      `model_providers.custom.base_url=${JSON.stringify(input.baseUrl.trim())}`,
      "-c",
      'model_providers.custom.env_key="OPENAI_API_KEY"',
      "-c",
      `model_providers.custom.wire_api=${JSON.stringify(wire)}`,
    );
  }
  return {
    env,
    ...(codexConfigArgs.length ? { codexConfigArgs } : {}),
  };
}
