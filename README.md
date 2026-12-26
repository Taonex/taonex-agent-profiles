# @taonex/agent-profiles

Zero-dependency Node.js library for managing **multiple official first-party accounts**, **custom API / relay providers**, **CC Switch (`~/.cc-switch`) coexistence & read-only import**, and **automatic quota-exhaustion (`429`) failover** across AI coding CLIs (**OpenAI Codex CLI** and **Anthropic Claude Code**).

面向 **OpenAI Codex CLI** 与 **Anthropic Claude Code** 的零依赖多账号物理槽位隔离、自定义中转四档模型映射、`CC Switch` 无感共存导入与 `429` 额度耗尽自动冷却切号核心库。

## License / 开源与商业授权说明 (`PolyForm-Small-Business-1.0.0`)

Licensed under the standard **[PolyForm Small Business License 1.0.0](./LICENSE)** (SPDX: `PolyForm-Small-Business-1.0.0`; see also [`NOTICE`](./NOTICE)):
- **个人、学术研究、安全审计与小微团队免费**：个人开发者、安全代码审计，以及总人数少于 100 人且上一财年营收低于 100 万美元（按通胀调整）的小型团队可免费使用与修改。
- **中大型企业与商业转售需商业授权**：人数达 100 人或年营收达门槛以上的企业生产部署，或将其作为商业托管 / 竞品分发，请联系 Taonex（https://taonex.cloud）获取商业授权。

## Core Features / 核心特性

- **Physical Multi-Account Slot Isolation (多原版账号物理槽位隔离)**:
  - **Codex CLI**: Isolated per-slot `CODEX_HOME` directories configured with `cli_auth_credentials_store = "file"` and `mcp_oauth_credentials_store = "file"` to prevent macOS Keychain overwrites and MCP lock contention, while symlinking shared `skills`, `AGENTS.md`, `AGENTS.override.md`, `prompts`, and `rules`.
  - **Claude Code**: Isolated per-slot canonical `CLAUDE_CONFIG_DIR` directories with symlinked shared `CLAUDE.md`, `skills`, `commands`, `agents`, and `plugins` — keeping `CLAUDE_CONFIG_DIR` unset on the default `"system"` slot so existing macOS Keychain login hashes remain valid.
- **Custom Relay & 4-Tier Model Mapping (自定义 API 与四档模型映射)**:
  - Supports Anthropic-compatible relays with 4-tier model env mapping (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`).
  - Supports OpenAI Responses-API endpoints (`wire_api = "responses"`) for Codex CLI.
- **CC Switch Coexistence & Read-Only Import (`CC Switch` 兼容与一键只读导入)**:
  - Preserves existing `~/.claude/settings.json` and `~/.codex/config.toml` setups without destructive overwrites.
  - Detects unreachable `PROXY_MANAGED` loopback proxy ports (such as `127.0.0.1:15721`) and surfaces actionable warnings.
  - Imports saved providers read-only from `~/.cc-switch/cc-switch.db` using Node's built-in `node:sqlite`.
- **Zero-Leak Masked Summaries & Automatic Quota Failover (脱敏摘要与 `429` 自动冷却切号)**:
  - Only masked hints (`yu***@example.com`, `pro`, `sk-…1234`) are exposed in status summaries; raw tokens never leave `0600` local files.
  - Automatically parses `429` / `usage limit` errors into cooldown timers and fails over to the next healthy profile in the pool.

## Quick Start

```ts
import { AgentProfileManager, isQuotaOrRateLimitError } from "@taonex/agent-profiles";

const manager = new AgentProfileManager();

// 1. Create an isolated second official Codex slot for guided login
const backupSlot = manager.createOAuthSlot("codex", {
  label: "Backup Plus Account",
  activate: false,
});
// Launch `codex login` with `backupSlot.env` (sets isolated CODEX_HOME)

// 2. Resolve runtime environment for task execution
const runtime = manager.resolveRuntimeProfile("codex");

// 3. On 429 / quota exhaustion, cool down current profile and pick next healthy slot
if (runtime && isQuotaOrRateLimitError(stderrText)) {
  const next = manager.failoverOnQuotaError("codex", runtime.profile.id, stderrText);
  if (next) {
    // Re-run cleanly with next.env (strip stale sessionId across accounts!)
  }
}
```

## Build & Test

Requires Node.js `>= 22.5.0` (for built-in `node:sqlite` and `node:test`).

```bash
npm install
npm run build
npm test
```
