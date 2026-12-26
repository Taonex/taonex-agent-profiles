import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { detectCcSwitchStatus, readCcSwitchProviders } from "./cc-switch.js";
import {
  buildClaudeRuntimeEnv,
  inspectClaudeSlot,
  maskClaudeApiSlot,
  prepareClaudeSlotDir,
} from "./claude.js";
import {
  buildCodexRuntimeEnv,
  inspectCodexSlot,
  prepareCodexSlotDir,
  readSlotApiKey,
} from "./codex.js";
import {
  isQuotaOrRateLimitError,
  parseQuotaCooldownMs,
  selectHealthyProfile,
} from "./failover.js";
import { ensurePrivateDir, maskSecret, readJsonSafe, writePrivateFile } from "./mask.js";
import type {
  AuthProfileMode,
  AuthProfilePoolState,
  AuthProfileSummary,
  ClaudeModelMapping,
  CustomApiProfileInput,
  ProfileAgentKind,
  ProfileStoreOptions,
  ResolvedRuntimeProfile,
} from "./types.js";

interface StoredProfileEntry {
  id: string;
  label: string;
  mode: AuthProfileMode;
  priority: number;
  baseUrl?: string;
  authHeader?: "auth_token" | "api_key";
  models?: ClaudeModelMapping;
  wireApi?: "responses" | "chat";
  cooldownUntil?: number;
  cooldownReason?: string;
  externalSource?: string;
  createdAt: string;
}

interface StoredAgentRegistry {
  activeProfileId: string;
  autoFailover: boolean;
  profiles: StoredProfileEntry[];
}

interface RegistryFile {
  version: 1;
  agents: Partial<Record<ProfileAgentKind, StoredAgentRegistry>>;
}

const SYSTEM_PROFILE_ID = "system";

function defaultSystemEntry(): StoredProfileEntry {
  return {
    id: SYSTEM_PROFILE_ID,
    label: "System Default",
    mode: "system",
    priority: 0,
    createdAt: new Date(0).toISOString(),
  };
}

function shortId(prefix: "oauth" | "api"): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export class AgentProfileManager {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly ccSwitchDir: string;
  private readonly probeProxy?: (host: string, port: number) => Promise<boolean>;

  constructor(opts: ProfileStoreOptions = {}) {
    this.homeDir = opts.homeDir ?? homedir();
    this.rootDir = opts.rootDir ?? join(this.homeDir, ".taonex", "agent-profiles");
    this.ccSwitchDir = opts.ccSwitchDir ?? process.env.CC_SWITCH_CONFIG_DIR ?? join(this.homeDir, ".cc-switch");
    this.probeProxy = opts.probeProxy;
  }

  private get registryPath(): string {
    return join(this.rootDir, "registry.json");
  }

  slotDir(agent: ProfileAgentKind, profileId: string): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(profileId) || profileId === SYSTEM_PROFILE_ID) {
      throw new Error(`invalid managed profile id: ${profileId}`);
    }
    return join(this.rootDir, "slots", agent, profileId);
  }

  private loadRegistry(): RegistryFile {
    const raw = readJsonSafe<RegistryFile>(this.registryPath);
    if (!raw || raw.version !== 1 || typeof raw.agents !== "object") {
      return { version: 1, agents: {} };
    }
    return raw;
  }

  private saveRegistry(reg: RegistryFile): void {
    ensurePrivateDir(this.rootDir);
    writePrivateFile(this.registryPath, JSON.stringify(reg, null, 2) + "\n");
  }

  private ensureAgentState(reg: RegistryFile, agent: ProfileAgentKind): StoredAgentRegistry {
    let st = reg.agents[agent];
    if (!st || !Array.isArray(st.profiles)) {
      st = {
        activeProfileId: SYSTEM_PROFILE_ID,
        autoFailover: true,
        profiles: [defaultSystemEntry()],
      };
      reg.agents[agent] = st;
    }
    if (!st.profiles.some((p) => p.id === SYSTEM_PROFILE_ID)) {
      st.profiles.unshift(defaultSystemEntry());
    }
    st.profiles.sort((a, b) => a.priority - b.priority);
    st.profiles.forEach((p, idx) => {
      p.priority = idx;
    });
    if (!st.profiles.some((p) => p.id === st.activeProfileId)) {
      st.activeProfileId = SYSTEM_PROFILE_ID;
    }
    return st;
  }

  /** Creates a fresh isolated OAuth slot for `codex` or `claude` and returns its slot ID + login environment. */
  createOAuthSlot(
    agent: ProfileAgentKind,
    opts: { label?: string; activate?: boolean } = {},
  ): { profileId: string; slotDir: string; env: Record<string, string> } {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const id = shortId("oauth");
    const oauthCount = st.profiles.filter((p) => p.mode === "oauth").length + 1;
    const label = opts.label?.trim() || `Account #${oauthCount + 1}`;
    const rawDir = this.slotDir(agent, id);
    const realSlot =
      agent === "codex"
        ? prepareCodexSlotDir({ homeDir: this.homeDir, slotDir: rawDir, mode: "oauth" })
        : prepareClaudeSlotDir({ homeDir: this.homeDir, slotDir: rawDir, mode: "oauth" });

    st.profiles.push({
      id,
      label,
      mode: "oauth",
      priority: st.profiles.length,
      createdAt: new Date().toISOString(),
    });
    if (opts.activate !== false) {
      st.activeProfileId = id;
    }
    this.saveRegistry(reg);
    const env =
      agent === "codex"
        ? buildCodexRuntimeEnv({ mode: "oauth", slotDir: realSlot }).env
        : buildClaudeRuntimeEnv({ mode: "oauth", slotDir: realSlot }).env;
    return { profileId: id, slotDir: realSlot, env };
  }

  /** Prepares environment variables for running an interactive/guided CLI login inside an existing profile slot. */
  prepareLoginEnv(
    agent: ProfileAgentKind,
    profileId?: string,
  ): { profileId: string; env: Record<string, string> } {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const targetId = profileId?.trim() || st.activeProfileId;
    const entry = st.profiles.find((p) => p.id === targetId);
    if (!entry || entry.mode === "system") {
      return { profileId: SYSTEM_PROFILE_ID, env: {} };
    }
    const rawDir = this.slotDir(agent, entry.id);
    const realSlot =
      agent === "codex"
        ? prepareCodexSlotDir({ homeDir: this.homeDir, slotDir: rawDir, mode: "oauth" })
        : prepareClaudeSlotDir({ homeDir: this.homeDir, slotDir: rawDir, mode: "oauth" });
    const env =
      agent === "codex"
        ? buildCodexRuntimeEnv({ mode: "oauth", slotDir: realSlot }).env
        : buildClaudeRuntimeEnv({ mode: "oauth", slotDir: realSlot }).env;
    return { profileId: entry.id, env };
  }

  /** Creates or updates a managed custom API / relay profile slot (`0600` local file-backed key). */
  upsertApiProfile(input: CustomApiProfileInput): string {
    const key = input.apiKey.trim();
    if (!key) throw new Error("API key cannot be empty");
    const label = input.label.trim();
    if (!label) throw new Error("Profile label cannot be empty");
    if (input.baseUrl?.trim()) {
      let parsed: URL;
      try {
        parsed = new URL(input.baseUrl.trim());
      } catch {
        throw new Error("Invalid Base URL");
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Base URL must use https:// or http://");
      }
    }

    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, input.agent);
    let existing = input.id
      ? st.profiles.find((p) => p.id === input.id && p.mode === "api")
      : input.externalSource
        ? st.profiles.find((p) => p.externalSource === input.externalSource && p.mode === "api")
        : undefined;

    const id = existing?.id ?? shortId("api");
    const rawDir = this.slotDir(input.agent, id);
    if (input.agent === "codex") {
      prepareCodexSlotDir({
        homeDir: this.homeDir,
        slotDir: rawDir,
        mode: "api",
        baseUrl: input.baseUrl,
        model: input.models?.model,
        wireApi: input.wireApi ?? "responses",
        apiKey: key,
      });
    } else {
      prepareClaudeSlotDir({
        homeDir: this.homeDir,
        slotDir: rawDir,
        mode: "api",
        apiKey: key,
      });
    }

    const cleanModels = sanitizeModels(input.models);
    if (existing) {
      existing.label = label;
      existing.baseUrl = input.baseUrl?.trim() || undefined;
      existing.authHeader = input.authHeader;
      existing.models = cleanModels;
      existing.wireApi = input.agent === "codex" ? (input.wireApi ?? "responses") : undefined;
      existing.cooldownUntil = undefined;
      existing.cooldownReason = undefined;
      if (input.externalSource) existing.externalSource = input.externalSource;
    } else {
      existing = {
        id,
        label,
        mode: "api",
        priority: st.profiles.length,
        ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        ...(input.authHeader ? { authHeader: input.authHeader } : {}),
        ...(cleanModels ? { models: cleanModels } : {}),
        ...(input.agent === "codex" ? { wireApi: input.wireApi ?? "responses" } : {}),
        ...(input.externalSource ? { externalSource: input.externalSource } : {}),
        createdAt: new Date().toISOString(),
      };
      st.profiles.push(existing);
    }

    if (input.activate !== false) {
      st.activeProfileId = id;
    }
    this.saveRegistry(reg);
    return id;
  }

  /** Imports all non-proxy providers for `agent` from `~/.cc-switch/cc-switch.db` (read-only). */
  importCcSwitchProfiles(agent: ProfileAgentKind): { imported: number; profileIds: string[] } {
    const items = readCcSwitchProviders(this.ccSwitchDir, agent);
    const ids: string[] = [];
    for (const item of items) {
      ids.push(this.upsertApiProfile({ ...item, activate: false }));
    }
    return { imported: ids.length, profileIds: ids };
  }

  activateProfile(agent: ProfileAgentKind, profileId: string): void {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const target = st.profiles.find((p) => p.id === profileId);
    if (!target) throw new Error(`Unknown profile: ${profileId}`);
    st.activeProfileId = target.id;
    this.saveRegistry(reg);
  }

  setAutoFailover(agent: ProfileAgentKind, enabled: boolean): void {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    st.autoFailover = enabled;
    this.saveRegistry(reg);
  }

  renameProfile(agent: ProfileAgentKind, profileId: string, label: string): void {
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Profile label cannot be empty");
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const target = st.profiles.find((p) => p.id === profileId);
    if (!target) throw new Error(`Unknown profile: ${profileId}`);
    target.label = trimmed.slice(0, 80);
    this.saveRegistry(reg);
  }

  reorderProfiles(agent: ProfileAgentKind, orderedIds: readonly string[]): void {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const rank = new Map(orderedIds.map((id, idx) => [id, idx]));
    st.profiles.sort((a, b) => {
      const ra = rank.get(a.id) ?? 9999 + a.priority;
      const rb = rank.get(b.id) ?? 9999 + b.priority;
      return ra - rb;
    });
    st.profiles.forEach((p, idx) => {
      p.priority = idx;
    });
    this.saveRegistry(reg);
  }

  deleteProfile(agent: ProfileAgentKind, profileId: string): void {
    if (profileId === SYSTEM_PROFILE_ID) {
      throw new Error("The system default profile cannot be deleted");
    }
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const idx = st.profiles.findIndex((p) => p.id === profileId);
    if (idx < 0) return;
    st.profiles.splice(idx, 1);
    st.profiles.forEach((p, i) => {
      p.priority = i;
    });
    if (st.activeProfileId === profileId) {
      st.activeProfileId = st.profiles[0]?.id ?? SYSTEM_PROFILE_ID;
    }
    this.saveRegistry(reg);
    const dir = this.slotDir(agent, profileId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  markProfileCooldown(
    agent: ProfileAgentKind,
    profileId: string,
    opts: { errorText?: string; durationMs?: number; reason?: string; nowMs?: number } = {},
  ): { cooldownUntil: number; reason: string } {
    const nowMs = opts.nowMs ?? Date.now();
    const duration = opts.durationMs ?? parseQuotaCooldownMs(opts.errorText, nowMs);
    const cooldownUntil = nowMs + duration;
    const reason = (opts.reason ?? summarizeQuotaReason(opts.errorText)).slice(0, 120);

    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const target = st.profiles.find((p) => p.id === profileId);
    if (target) {
      target.cooldownUntil = cooldownUntil;
      target.cooldownReason = reason;
      this.saveRegistry(reg);
    }
    return { cooldownUntil, reason };
  }

  clearProfileCooldown(agent: ProfileAgentKind, profileId: string): void {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const target = st.profiles.find((p) => p.id === profileId);
    if (target) {
      target.cooldownUntil = undefined;
      target.cooldownReason = undefined;
      this.saveRegistry(reg);
    }
  }

  private summarizeProfilesSync(
    agent: ProfileAgentKind,
    st: StoredAgentRegistry,
    opts?: { systemSignedInFallback?: boolean | null; nowMs?: number },
  ): { summaries: AuthProfileSummary[]; systemBaseUrl?: string; systemPreserveEnv?: boolean } {
    const nowMs = opts?.nowMs ?? Date.now();
    let systemBaseUrl: string | undefined;
    let systemPreserveEnv = false;

    const summaries: AuthProfileSummary[] = st.profiles.map((entry) => {
      const cooling = typeof entry.cooldownUntil === "number" && entry.cooldownUntil > nowMs;
      const baseFields = {
        id: entry.id,
        agent,
        label: entry.label,
        mode: entry.mode,
        priority: entry.priority,
        active: entry.id === st.activeProfileId,
        ...(cooling ? { cooldownUntil: entry.cooldownUntil, cooldownReason: entry.cooldownReason } : {}),
        ...(entry.externalSource ? { externalSource: entry.externalSource } : {}),
      };

      if (entry.mode === "system") {
        if (agent === "codex") {
          const insp = inspectCodexSlot({
            homeDir: this.homeDir,
            dir: join(this.homeDir, ".codex"),
            isSystem: true,
          });
          systemBaseUrl = insp.baseUrl;
          const signedIn = insp.signedIn || opts?.systemSignedInFallback === true
            ? true
            : opts?.systemSignedInFallback ?? false;
          return {
            ...baseFields,
            signedIn,
            ...(insp.maskedAccount ? { maskedAccount: insp.maskedAccount } : {}),
            ...(insp.plan ? { plan: insp.plan } : {}),
            ...(insp.baseUrl ? { baseUrl: insp.baseUrl } : {}),
            ...(insp.models ? { models: insp.models } : {}),
            ...(insp.detail ? { detail: insp.detail } : {}),
          };
        }
        const insp = inspectClaudeSlot({ homeDir: this.homeDir, isSystem: true });
        systemBaseUrl = insp.baseUrl;
        systemPreserveEnv = Boolean(insp.preserveSystemEnvAuth);
        const signedIn =
          insp.signedIn !== null
            ? insp.signedIn || opts?.systemSignedInFallback === true
            : (opts?.systemSignedInFallback ?? null);
        return {
          ...baseFields,
          signedIn,
          ...(insp.maskedAccount ? { maskedAccount: insp.maskedAccount } : {}),
          ...(insp.plan ? { plan: insp.plan } : {}),
          ...(insp.baseUrl ? { baseUrl: insp.baseUrl } : {}),
          ...(insp.models ? { models: insp.models } : {}),
          ...(insp.detail ? { detail: insp.detail } : {}),
        };
      }

      const rawSlotDir = this.slotDir(agent, entry.id);
      if (entry.mode === "oauth") {
        const dir = existsSync(rawSlotDir) ? ensurePrivateDir(rawSlotDir) : rawSlotDir;
        if (agent === "codex") {
          const insp = existsSync(dir)
            ? inspectCodexSlot({ homeDir: this.homeDir, dir, isSystem: false })
            : { signedIn: false };
          return {
            ...baseFields,
            signedIn: insp.signedIn,
            ...(insp.maskedAccount ? { maskedAccount: insp.maskedAccount } : {}),
            ...(insp.plan ? { plan: insp.plan } : {}),
            ...(insp.detail ? { detail: insp.detail } : {}),
          };
        }
        const insp = existsSync(dir)
          ? inspectClaudeSlot({ homeDir: this.homeDir, slotDir: dir, isSystem: false })
          : { signedIn: false };
        return {
          ...baseFields,
          signedIn: insp.signedIn,
          ...(insp.maskedAccount ? { maskedAccount: insp.maskedAccount } : {}),
          ...(insp.plan ? { plan: insp.plan } : {}),
          ...(insp.detail ? { detail: insp.detail } : {}),
        };
      }

      // mode === "api"
      const key = existsSync(rawSlotDir) ? readSlotApiKey(rawSlotDir) : undefined;
      const masked = agent === "claude" && existsSync(rawSlotDir) ? maskClaudeApiSlot(rawSlotDir) : maskSecret(key);
      return {
        ...baseFields,
        signedIn: Boolean(key),
        ...(masked ? { maskedAccount: masked } : {}),
        plan: entry.baseUrl ? "relay" : "api",
        ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        ...(entry.models ? { models: entry.models } : {}),
        ...(entry.wireApi ? { wireApi: entry.wireApi } : {}),
        detail: [masked, entry.baseUrl ?? "Official API"].filter(Boolean).join(" · "),
      };
    });

    return { summaries, systemBaseUrl, systemPreserveEnv };
  }

  /** Synchronous snapshot of the profile pool (uses cached `proxyWarning` if provided, without awaiting TCP connect). */
  getPoolStateSync(
    agent: ProfileAgentKind,
    opts?: { systemSignedInFallback?: boolean | null; cachedProxyWarning?: string; nowMs?: number },
  ): AuthProfilePoolState {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const { summaries, systemBaseUrl } = this.summarizeProfilesSync(agent, st, opts);
    const hasCcSwitchDb = existsSync(join(this.ccSwitchDir, "cc-switch.db"));
    const hasCcSwitchJson = existsSync(join(this.ccSwitchDir, "settings.json"));
    const hasCcr = agent === "claude" && existsSync(join(this.homeDir, ".claude-code-router", "config.json"));
    const importableCount = hasCcSwitchDb ? readCcSwitchProviders(this.ccSwitchDir, agent).length : 0;
    const isLocalProxy = Boolean(
      systemBaseUrl && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(systemBaseUrl.trim()),
    );
    return {
      agent,
      activeProfileId: st.activeProfileId,
      autoFailover: st.autoFailover,
      profiles: summaries,
      ccSwitch: {
        detected: hasCcSwitchDb || hasCcSwitchJson || hasCcr || isLocalProxy,
        importableCount,
        proxyManaged: isLocalProxy,
        ...(isLocalProxy && systemBaseUrl ? { proxyUrl: systemBaseUrl } : {}),
        ...(isLocalProxy && opts?.cachedProxyWarning ? { proxyWarning: opts.cachedProxyWarning } : {}),
      },
    };
  }

  /** Builds the complete desensitized pool state (including async CC Switch local proxy liveness check). */
  async getPoolState(
    agent: ProfileAgentKind,
    opts?: { systemSignedInFallback?: boolean | null; nowMs?: number },
  ): Promise<AuthProfilePoolState> {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const { summaries, systemBaseUrl } = this.summarizeProfilesSync(agent, st, opts);
    const ccSwitch = await detectCcSwitchStatus({
      homeDir: this.homeDir,
      ccSwitchDir: this.ccSwitchDir,
      agent,
      systemBaseUrl,
      probeProxy: this.probeProxy,
    });
    return {
      agent,
      activeProfileId: st.activeProfileId,
      autoFailover: st.autoFailover,
      profiles: summaries,
      ccSwitch,
    };
  }

  /**
   * Synchronously resolves the profile + spawn environment for a CLI task or ACP turn.
   * Supports per-member `requestedProfileId` AND automatic failover away from cooling-down/excluded profiles.
   */
  resolveRuntimeProfile(
    agent: ProfileAgentKind,
    opts?: {
      requestedProfileId?: string;
      excludeProfileIds?: readonly string[];
      systemSignedInFallback?: boolean | null;
      nowMs?: number;
    },
  ): ResolvedRuntimeProfile | undefined {
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    const { summaries, systemPreserveEnv } = this.summarizeProfilesSync(agent, st, {
      systemSignedInFallback: opts?.systemSignedInFallback ?? true,
      nowMs: opts?.nowMs,
    });
    const picked = selectHealthyProfile({
      profiles: summaries,
      activeProfileId: st.activeProfileId,
      autoFailover: st.autoFailover,
      requestedProfileId: opts?.requestedProfileId,
      excludeProfileIds: opts?.excludeProfileIds,
      nowMs: opts?.nowMs,
    });
    if (!picked) return undefined;

    const entry = st.profiles.find((p) => p.id === picked.profile.id)!;
    if (entry.mode === "system") {
      if (agent === "codex") {
        return {
          profile: picked.profile,
          env: buildCodexRuntimeEnv({ mode: "system" }).env,
          ...(picked.failoverFrom ? { failoverFrom: picked.failoverFrom } : {}),
        };
      }
      const built = buildClaudeRuntimeEnv({
        mode: "system",
        preserveSystemEnvAuth: systemPreserveEnv,
      });
      return {
        profile: picked.profile,
        env: built.env,
        ...(built.preserveSystemEnvAuth ? { preserveSystemEnvAuth: true } : {}),
        ...(picked.failoverFrom ? { failoverFrom: picked.failoverFrom } : {}),
      };
    }

    const rawDir = this.slotDir(agent, entry.id);
    const realSlot =
      agent === "codex"
        ? prepareCodexSlotDir({
            homeDir: this.homeDir,
            slotDir: rawDir,
            mode: entry.mode,
            baseUrl: entry.baseUrl,
            model: entry.models?.model,
            wireApi: entry.wireApi,
          })
        : prepareClaudeSlotDir({
            homeDir: this.homeDir,
            slotDir: rawDir,
            mode: entry.mode,
          });

    if (agent === "codex") {
      const built = buildCodexRuntimeEnv({
        mode: entry.mode,
        slotDir: realSlot,
        baseUrl: entry.baseUrl,
        model: entry.models?.model,
        wireApi: entry.wireApi,
      });
      return {
        profile: picked.profile,
        env: built.env,
        ...(built.codexConfigArgs ? { codexConfigArgs: built.codexConfigArgs } : {}),
        ...(picked.failoverFrom ? { failoverFrom: picked.failoverFrom } : {}),
      };
    }

    const built = buildClaudeRuntimeEnv({
      mode: entry.mode,
      slotDir: realSlot,
      baseUrl: entry.baseUrl,
      authHeader: entry.authHeader,
      models: entry.models,
    });
    return {
      profile: picked.profile,
      env: built.env,
      ...(picked.failoverFrom ? { failoverFrom: picked.failoverFrom } : {}),
    };
  }

  /**
   * Checks if a failed run's error text was caused by quota / 429 exhaustion; if `autoFailover` is enabled
   * and another healthy profile is available, records cooldown on `failedProfileId` and returns the backup profile.
   */
  failoverOnQuotaError(
    agent: ProfileAgentKind,
    failedProfileId: string,
    errorText: string,
    opts?: {
      requestedProfileId?: string;
      attemptedProfileIds?: readonly string[];
      promoteActive?: boolean;
      nowMs?: number;
    },
  ): ResolvedRuntimeProfile | undefined {
    if (!isQuotaOrRateLimitError(errorText)) return undefined;
    const reg = this.loadRegistry();
    const st = this.ensureAgentState(reg, agent);
    this.markProfileCooldown(agent, failedProfileId, { errorText, nowMs: opts?.nowMs });
    if (!st.autoFailover) return undefined;

    const exclude = new Set([...(opts?.attemptedProfileIds ?? []), failedProfileId]);
    const next = this.resolveRuntimeProfile(agent, {
      requestedProfileId: opts?.requestedProfileId,
      excludeProfileIds: [...exclude],
      nowMs: opts?.nowMs,
    });
    if (!next || exclude.has(next.profile.id) || next.profile.signedIn !== true) {
      return undefined;
    }
    if (opts?.promoteActive && (!opts.requestedProfileId || opts.requestedProfileId === "auto")) {
      this.activateProfile(agent, next.profile.id);
    }
    return {
      ...next,
      failoverFrom: failedProfileId,
    };
  }
}

function sanitizeModels(m: ClaudeModelMapping | undefined): ClaudeModelMapping | undefined {
  if (!m) return undefined;
  const out: ClaudeModelMapping = {};
  if (m.model?.trim()) out.model = m.model.trim();
  if (m.opusModel?.trim()) out.opusModel = m.opusModel.trim();
  if (m.sonnetModel?.trim()) out.sonnetModel = m.sonnetModel.trim();
  if (m.haikuModel?.trim()) out.haikuModel = m.haikuModel.trim();
  if (m.subagentModel?.trim()) out.subagentModel = m.subagentModel.trim();
  return Object.keys(out).length ? out : undefined;
}

function summarizeQuotaReason(errorText: string | undefined): string {
  if (!errorText) return "Quota / rate limit reached";
  if (/credit balance is too low|insufficient_quota/i.test(errorText)) return "Insufficient quota / credit balance";
  if (/usage[ _-]?limit|hit your (?:usage )?limit/i.test(errorText)) return "Subscription usage limit reached";
  if (/429|rate[ _-]?limit|too many requests/i.test(errorText)) return "Rate limit (429)";
  return "Quota / rate limit reached";
}
