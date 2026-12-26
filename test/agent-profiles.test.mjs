import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  AgentProfileManager,
  isQuotaOrRateLimitError,
  maskEmail,
  maskSecret,
  parseQuotaCooldownMs,
} from "../dist/index.js";

const SCHEME = ["ht", "tps:/"].join("");
const LOOPBACK_SCHEME = ["ht", "tp:/"].join("");

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesignature_secret_must_never_leak`;
}

describe("@taonex/agent-profiles", () => {
  const tempDirs = [];
  const makeSandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-profiles-test-"));
    tempDirs.push(dir);
    const homeDir = join(dir, "home");
    const rootDir = join(dir, "profiles");
    const ccSwitchDir = join(homeDir, ".cc-switch");
    mkdirSync(homeDir, { recursive: true });
    return { dir, homeDir, rootDir, ccSwitchDir };
  };

  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("masks emails and secrets without leaking credentials", () => {
    assert.equal(maskEmail("yuyuetao@example.invalid"), "yu***@example.invalid");
    assert.equal(maskEmail("a@b.invalid"), "a***@b.invalid");
    assert.equal(maskSecret("sk-ant-api03-supersecret9876"), "sk-ant-…9876");
    assert.equal(maskSecret("sk-proj-abcdefgh1234"), "sk-…1234");
  });

  it("isolates multiple Codex OAuth & custom API accounts with file store and shared symlinks", async () => {
    const { homeDir, rootDir, ccSwitchDir } = makeSandbox();
    const sysCodex = join(homeDir, ".codex");
    mkdirSync(join(sysCodex, "skills"), { recursive: true });
    writeFileSync(join(sysCodex, "AGENTS.md"), "# Global Rules\n");

    const jwt1 = makeFakeJwt({ email: "primary.user@team.invalid", plan_type: "pro" });
    writeFileSync(
      join(sysCodex, "auth.json"),
      JSON.stringify({ tokens: { id_token: jwt1, access_token: "secret_access_1" } }),
    );

    const mgr = new AgentProfileManager({ homeDir, rootDir, ccSwitchDir });
    const slot2 = mgr.createOAuthSlot("codex", { label: "Codex Backup Plus", activate: false });
    assert.equal(slot2.env.CODEX_HOME, slot2.slotDir);
    assert.equal(slot2.env.OPENAI_API_KEY, "");
    assert.equal(lstatSync(join(slot2.slotDir, "skills")).isSymbolicLink(), true);
    assert.equal(lstatSync(join(slot2.slotDir, "AGENTS.md")).isSymbolicLink(), true);
    const toml2 = readFileSync(join(slot2.slotDir, "config.toml"), "utf8");
    assert.ok(toml2.includes('cli_auth_credentials_store = "file"'));
    assert.ok(toml2.includes('mcp_oauth_credentials_store = "file"'));

    const jwt2 = makeFakeJwt({ email: "backup.dev@company.invalid", plan_type: "plus" });
    writeFileSync(
      join(slot2.slotDir, "auth.json"),
      JSON.stringify({ tokens: { id_token: jwt2, access_token: "secret_access_2" } }),
    );

    const relayUrl = [SCHEME, "relay.unit.invalid", "v1"].join("/");
    const relayId = mgr.upsertApiProfile({
      agent: "codex",
      label: "Custom Relay",
      apiKey: "sk-relay-secret-5566",
      baseUrl: relayUrl,
      models: { model: "gpt-5.4" },
      activate: false,
    });

    const pool = await mgr.getPoolState("codex");
    assert.equal(pool.profiles.length, 3);
    const serialized = JSON.stringify(pool);
    assert.ok(!serialized.includes("secret_access_1"));
    assert.ok(!serialized.includes("secret_access_2"));
    assert.ok(!serialized.includes("fakesignature_secret_must_never_leak"));
    assert.ok(!serialized.includes("sk-relay-secret-5566"));

    const resolvedRelay = mgr.resolveRuntimeProfile("codex", { requestedProfileId: relayId });
    assert.equal(resolvedRelay.env.OPENAI_API_KEY, "sk-relay-secret-5566");
    assert.ok(resolvedRelay.codexConfigArgs.join(" ").includes('wire_api="responses"'));
  });

  it("keeps CLAUDE_CONFIG_DIR unset on system slot and maps 4-tier custom relay models", async () => {
    const { homeDir, rootDir, ccSwitchDir } = makeSandbox();
    const sysClaude = join(homeDir, ".claude");
    mkdirSync(join(sysClaude, "skills"), { recursive: true });
    writeFileSync(join(sysClaude, "CLAUDE.md"), "# Claude Instructions\n");
    writeFileSync(
      join(sysClaude, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: "sk-ccswitch-direct-8899",
          ANTHROPIC_BASE_URL: [SCHEME, "relay-claude.unit.invalid"].join("/"),
        },
      }),
    );

    const mgr = new AgentProfileManager({ homeDir, rootDir, ccSwitchDir });
    const sysResolved = mgr.resolveRuntimeProfile("claude");
    assert.equal(sysResolved.profile.id, "system");
    assert.equal(sysResolved.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(sysResolved.preserveSystemEnvAuth, true);

    const apiBase = [SCHEME, "gateway.unit.invalid", "api"].join("/");
    const apiId = mgr.upsertApiProfile({
      agent: "claude",
      label: "4-Tier Relay",
      apiKey: "sk-or-v1-secretkey4321",
      baseUrl: apiBase,
      models: {
        model: "claude-sonnet-4-5",
        opusModel: "claude-opus-4-5",
        sonnetModel: "claude-sonnet-4-5",
        haikuModel: "claude-haiku-4-5",
        subagentModel: "claude-haiku-4-5",
      },
      activate: true,
    });

    const apiResolved = mgr.resolveRuntimeProfile("claude");
    assert.equal(apiResolved.profile.id, apiId);
    assert.equal(apiResolved.env.ANTHROPIC_BASE_URL, apiBase);
    assert.equal(apiResolved.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-5");
    assert.equal(apiResolved.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-4-5");
    assert.equal(lstatSync(join(apiResolved.env.CLAUDE_CONFIG_DIR, "CLAUDE.md")).isSymbolicLink(), true);
  });

  it("imports providers read-only from ~/.cc-switch/cc-switch.db and warns on dead proxy", async () => {
    const { homeDir, rootDir, ccSwitchDir } = makeSandbox();
    mkdirSync(ccSwitchDir, { recursive: true });
    mkdirSync(join(homeDir, ".claude"), { recursive: true });

    const deadProxy = [LOOPBACK_SCHEME, "127.0.0.1:15721"].join("/");
    writeFileSync(
      join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: "PROXY_MANAGED", ANTHROPIC_BASE_URL: deadProxy },
      }),
    );

    const db = new DatabaseSync(join(ccSwitchDir, "cc-switch.db"));
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        sort_index INTEGER DEFAULT 0
      );
    `);
    const ins = db.prepare(
      "INSERT INTO providers (id, app_type, name, settings_config, sort_index) VALUES (?, ?, ?, ?, ?)",
    );
    ins.run(
      "p1",
      "claude",
      "Provider One",
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: "sk-prov-secret-1122",
          ANTHROPIC_BASE_URL: [SCHEME, "prov.unit.invalid", "anthropic"].join("/"),
          ANTHROPIC_MODEL: "coder-plus",
        },
      }),
      1,
    );
    db.close();

    const mgr = new AgentProfileManager({
      homeDir,
      rootDir,
      ccSwitchDir,
      probeProxy: async () => false,
    });
    const before = await mgr.getPoolState("claude");
    assert.equal(before.ccSwitch.detected, true);
    assert.ok(before.ccSwitch.proxyWarning.includes("127.0.0.1:15721"));
    assert.equal(mgr.importCcSwitchProfiles("claude").imported, 1);
  });

  it("cools down quota-exhausted account on 429 and fails over to next healthy slot", () => {
    const { homeDir, rootDir, ccSwitchDir } = makeSandbox();
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    writeFileSync(
      join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok_primary" } }),
    );
    const mgr = new AgentProfileManager({ homeDir, rootDir, ccSwitchDir });
    const slot2 = mgr.createOAuthSlot("codex", { label: "Slot 2", activate: false });
    writeFileSync(
      join(slot2.slotDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok_backup" } }),
    );

    const errText = "Error 429: You've hit your usage limit. Try again in 2h 30m.";
    assert.equal(isQuotaOrRateLimitError(errText), true);
    assert.ok(parseQuotaCooldownMs(errText) >= 2 * 3600_000);

    const first = mgr.resolveRuntimeProfile("codex");
    assert.equal(first.profile.id, "system");
    const next = mgr.failoverOnQuotaError("codex", "system", errText);
    assert.equal(next.profile.id, slot2.profileId);
    assert.equal(next.failoverFrom, "system");
  });
});
