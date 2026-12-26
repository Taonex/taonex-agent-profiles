export const SUPPORTED_PROFILE_AGENTS = ["codex", "claude"] as const;
export type ProfileAgentKind = (typeof SUPPORTED_PROFILE_AGENTS)[number];

export function isProfileAgentKind(kind: string | undefined): kind is ProfileAgentKind {
  return kind === "codex" || kind === "claude";
}

/**
 * - "system": Inherits the host user's default CLI configuration (`~/.codex`, `~/.claude`, or local CC Switch / CCR).
 * - "oauth":  An isolated first-party subscription account slot (`CODEX_HOME` or `CLAUDE_CONFIG_DIR`).
 * - "api":    A managed custom API / relay endpoint slot with local file-backed credentials (`0600`).
 */
export type AuthProfileMode = "system" | "oauth" | "api";

export interface ClaudeModelMapping {
  /** Primary default model (`ANTHROPIC_MODEL`). */
  model?: string;
  /** Default Opus tier mapping (`ANTHROPIC_DEFAULT_OPUS_MODEL`). */
  opusModel?: string;
  /** Default Sonnet tier mapping (`ANTHROPIC_DEFAULT_SONNET_MODEL`). */
  sonnetModel?: string;
  /** Default Haiku tier mapping (`ANTHROPIC_DEFAULT_HAIKU_MODEL`). */
  haikuModel?: string;
  /** Subagent model mapping (`CLAUDE_CODE_SUBAGENT_MODEL`). */
  subagentModel?: string;
}

/** Desensitized profile view safe to send over WebSocket / REST (contains zero raw tokens or keys). */
export interface AuthProfileSummary {
  id: string;
  agent: ProfileAgentKind;
  label: string;
  mode: AuthProfileMode;
  /** Priority order (0-based, lower = tried earlier during auto-failover). */
  priority: number;
  /** Whether this profile is currently the machine's default active profile for this agent. */
  active: boolean;
  /** Whether valid credentials exist in this slot (`null` when CLI fallback probe is needed). */
  signedIn: boolean | null;
  /** Masked identity hint, e.g. `al***@example.com`, `sk-…9f2a`, or `CC Switch (settings.json)`. */
  maskedAccount?: string;
  /** Detected subscription tier or provider kind, e.g. `plus`, `pro`, `max`, `team`, `relay`. */
  plan?: string;
  /** Base URL for custom relay / proxy profiles (if non-default). */
  baseUrl?: string;
  /** Optional model / 4-tier mapping summary for display. */
  models?: ClaudeModelMapping;
  /** Wire API format for Codex custom providers (`"responses"` for Codex >= 0.95). */
  wireApi?: "responses" | "chat";
  /** Epoch ms until which this profile is cooling down due to quota / rate-limit exhaustion. */
  cooldownUntil?: number;
  /** Short human-readable reason for cooldown. */
  cooldownReason?: string;
  /** External import provenance if imported from CC Switch (e.g. `cc-switch:openrouter`). */
  externalSource?: string;
  /** Short status detail line. */
  detail?: string;
}

export interface CcSwitchStatus {
  /** Whether `~/.cc-switch/cc-switch.db` or CC Switch / CCR settings were detected on this machine. */
  detected: boolean;
  /** Number of importable providers for this agent in `~/.cc-switch/cc-switch.db`. */
  importableCount: number;
  /** Whether the `"system"` slot is currently routed through a local proxy URL (e.g. `127.0.0.1:15721` or `:3456`). */
  proxyManaged: boolean;
  /** Local proxy URL if detected (e.g. `http://127.0.0.1:15721`). */
  proxyUrl?: string;
  /** Non-empty warning if `proxyManaged` is true and the local proxy port is not listening. */
  proxyWarning?: string;
}

export interface AuthProfilePoolState {
  agent: ProfileAgentKind;
  activeProfileId: string;
  autoFailover: boolean;
  profiles: AuthProfileSummary[];
  ccSwitch: CcSwitchStatus;
}

export interface CustomApiProfileInput {
  /** Optional existing `api-*` profile ID when updating in place; omit to create a new slot. */
  id?: string;
  agent: ProfileAgentKind;
  label: string;
  apiKey: string;
  baseUrl?: string;
  /** For Claude relays: `"auth_token"` (`ANTHROPIC_AUTH_TOKEN`, default for custom baseUrl) or `"api_key"` (`ANTHROPIC_API_KEY`). */
  authHeader?: "auth_token" | "api_key";
  models?: ClaudeModelMapping;
  /** For Codex custom providers: defaults to `"responses"` (required by Codex CLI >= 0.95). */
  wireApi?: "responses" | "chat";
  /** Activate immediately upon saving (default `true`). */
  activate?: boolean;
  /** Internal provenance tag when imported from CC Switch. */
  externalSource?: string;
}

export interface ResolvedRuntimeProfile {
  profile: AuthProfileSummary;
  /** Environment variables to merge into the spawned CLI / ACP process. */
  env: Record<string, string>;
  /**
   * True when the `"system"` Claude slot already defines `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`
   * in `~/.claude/settings.json` (e.g. CC Switch / CCR), so callers MUST NOT overwrite `ANTHROPIC_API_KEY=""`.
   */
  preserveSystemEnvAuth?: boolean;
  /** For Codex custom API slots, extra `-c key=value` overrides if needed. */
  codexConfigArgs?: string[];
  /** Set when auto-failover picked a backup profile instead of the requested/active one. */
  failoverFrom?: string;
}

export interface ProfileStoreOptions {
  /** Directory storing `registry.json` and `slots/<agent>/<id>/`. Defaults to `~/.taonex/agent-profiles`. */
  rootDir?: string;
  /** User home directory (`~/.codex`, `~/.claude`, `~/.cc-switch`). Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Override CC Switch directory. Defaults to `process.env.CC_SWITCH_CONFIG_DIR || ~/.cc-switch`. */
  ccSwitchDir?: string;
  /** Optional custom loopback proxy liveness check (primarily for deterministic unit tests). */
  probeProxy?: (host: string, port: number) => Promise<boolean>;
}
