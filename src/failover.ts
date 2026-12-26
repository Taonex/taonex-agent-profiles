import type { AuthProfileSummary } from "./types.js";

const QUOTA_ERROR_PATTERNS: readonly RegExp[] = [
  /\b429\b.*(?:rate[ _-]?limit|too many requests|quota|limit)/i,
  /\brate[ _-]?limit(?:ed|_error|_exceeded| reached)\b/i,
  /\btoo many requests\b/i,
  /\busage[ _-]?limit(?:_reached| reached| exceeded)?\b/i,
  /\byou(?:'ve| have) hit your (?:usage )?limit\b/i,
  /\bhit your (?:5-hour|weekly|daily|monthly|plan|usage) limit\b/i,
  /\bquota[ _-]?exceeded\b/i,
  /\binsufficient_quota\b/i,
  /\bcredit balance is too low\b/i,
  /\bplan limit reached\b/i,
  /\bexceeded your current quota\b/i,
];

const HARD_QUOTA_PATTERNS: readonly RegExp[] = [
  /\busage[ _-]?limit/i,
  /\byou(?:'ve| have) hit your (?:usage )?limit\b/i,
  /\binsufficient_quota\b/i,
  /\bcredit balance is too low\b/i,
  /\bquota[ _-]?exceeded\b/i,
];

/** Default cooldown when an account hits a hard subscription/credit quota without an explicit reset timestamp (30 min). */
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000;
/** Default cooldown for transient 429 burst rate-limiting without an explicit retry-after duration (5 min). */
export const DEFAULT_RATELIMIT_COOLDOWN_MS = 5 * 60_000;
/** Minimum cooldown floor (30s) and maximum cap (7 days). */
const MIN_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 7 * 24 * 3600_000;

/**
 * Returns true when CLI / ACP error output indicates account quota exhaustion or 429 rate limiting
 * (where rotating to another account / relay profile can immediately recover the run).
 */
export function isQuotaOrRateLimitError(text: string | undefined | null): boolean {
  if (!text || typeof text !== "string") return false;
  const sample = text.slice(-8000);
  return QUOTA_ERROR_PATTERNS.some((re) => re.test(sample));
}

/**
 * Parses a cooldown duration (in ms) from CLI quota/rate-limit output, supporting:
 * - "try again in 2h 15m" / "resets in 45 minutes" / "retry after 90s"
 * - ISO timestamps ("resets_at": "2026-12-26T12:00:00Z" or "until 2026-12-26T12:00:00Z")
 * Falls back to 30m for hard quota exhaustion or 5m for burst 429 rate limits.
 */
export function parseQuotaCooldownMs(text: string | undefined | null, nowMs = Date.now()): number {
  const sample = (text ?? "").slice(-8000);

  // 1. Explicit relative duration: e.g. "try again in 1h 20m", "resets in 45 minutes", "retry after 120 seconds"
  const rel =
    /(?:try again in|resets? in|retry(?:-| )after:?)\s*(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:(?:ou)?rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i.exec(
      sample,
    );
  if (rel && (rel[1] || rel[2] || rel[3] || rel[4])) {
    const days = Number(rel[1] ?? 0);
    const hours = Number(rel[2] ?? 0);
    const mins = Number(rel[3] ?? 0);
    const secs = Number(rel[4] ?? 0);
    const total = ((days * 24 + hours) * 3600 + mins * 60 + secs) * 1000;
    if (total > 0) return clampCooldown(total);
  }

  // 2. Explicit ISO-8601 reset timestamp in output / JSON error payload
  const iso = /(?:resets?[ _-]?at|retry[ _-]?at|until)["':=\s]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i.exec(
    sample,
  );
  if (iso?.[1]) {
    const ts = Date.parse(iso[1]);
    if (Number.isFinite(ts) && ts > nowMs) {
      return clampCooldown(ts - nowMs);
    }
  }

  // 3. Fallback by error class
  const isHardQuota = HARD_QUOTA_PATTERNS.some((re) => re.test(sample));
  return isHardQuota ? DEFAULT_QUOTA_COOLDOWN_MS : DEFAULT_RATELIMIT_COOLDOWN_MS;
}

function clampCooldown(ms: number): number {
  return Math.max(MIN_COOLDOWN_MS, Math.min(MAX_COOLDOWN_MS, Math.round(ms)));
}

export function isProfileCoolingDown(profile: Pick<AuthProfileSummary, "cooldownUntil">, nowMs = Date.now()): boolean {
  return typeof profile.cooldownUntil === "number" && profile.cooldownUntil > nowMs;
}

/**
 * Pure deterministic profile selector:
 * 1. Starts with `requestedProfileId` (if provided and not `"auto"`), else `activeProfileId`.
 * 2. If the preferred profile is usable (not excluded, not cooling down, and `signedIn !== false`), returns it.
 * 3. If `autoFailover` is enabled, picks the highest-priority (`priority` ascending) profile that is
 *    `signedIn === true`, not in `excludeProfileIds`, and not cooling down.
 * 4. If every signed-in profile is in cooldown (or none confirmed signedIn), falls back to the preferred profile
 *    (unless explicitly excluded during a retry, in which case returns `undefined` so the caller stops retrying).
 */
export function selectHealthyProfile(input: {
  profiles: readonly AuthProfileSummary[];
  activeProfileId: string;
  autoFailover: boolean;
  requestedProfileId?: string;
  excludeProfileIds?: readonly string[];
  nowMs?: number;
}): { profile: AuthProfileSummary; failoverFrom?: string } | undefined {
  const { profiles, activeProfileId, autoFailover, requestedProfileId, excludeProfileIds, nowMs = Date.now() } = input;
  if (!profiles.length) return undefined;
  const excluded = new Set(excludeProfileIds ?? []);
  const wantId =
    requestedProfileId && requestedProfileId !== "auto" ? requestedProfileId : activeProfileId;
  const preferred =
    profiles.find((p) => p.id === wantId) ??
    profiles.find((p) => p.id === activeProfileId) ??
    profiles[0]!;

  const preferredUsable =
    !excluded.has(preferred.id) &&
    !isProfileCoolingDown(preferred, nowMs) &&
    preferred.signedIn !== false;

  if (preferredUsable) {
    return { profile: preferred };
  }

  if (autoFailover) {
    const sorted = [...profiles].sort((a, b) => a.priority - b.priority);
    const candidate = sorted.find(
      (p) =>
        p.id !== preferred.id &&
        !excluded.has(p.id) &&
        !isProfileCoolingDown(p, nowMs) &&
        p.signedIn === true,
    );
    if (candidate) {
      return { profile: candidate, failoverFrom: preferred.id };
    }
  }

  if (excluded.has(preferred.id)) {
    return undefined;
  }
  return { profile: preferred };
}
