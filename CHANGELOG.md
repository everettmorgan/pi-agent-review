# Changelog

All notable changes to `pi-auto-guard` (formerly `pi-agent-review`) are documented here.

## [0.5.0] - 2026-12-26

### Changed
- **Renamed package from `pi-agent-review` to `pi-auto-guard`** to eliminate code-review naming confusion and improve discoverability for Pi auto-mode / permission-guard searches.
- Renamed slash command (`/auto-guard`), CLI flags (`--auto-guard`, `--no-auto-guard`, `--auto-guard-model`), env var (`PI_AUTO_GUARD_MODEL`), status bar (`guard on`/`off`), log entry type (`auto-guard-log`), config paths (`<agentDir>/auto-guard/config.json`, `.pi/auto-guard.json`), audit dir (`<agentDir>/auto-guard/audit/`), and reviewer session ID (`auto-guard:default`).
- **Seamless migration:** existing `<agentDir>/agent-review/config.json`, `.pi/agent-review.json`, and `PI_AGENT_REVIEW_MODEL` continue to load read-only when the new `auto-guard` equivalents are absent; writes always target `auto-guard`.
- Layer 0 self-protection guards both `auto-guard` and legacy `agent-review` config paths.
- Reworked `README.md` (install command above the fold, outcome-driven bullets, fair comparison table giving `pi-verdict` accurate credit, removed low-count downloads badge) and re-rendered `media/demo.png` for `pi-auto-guard v0.5.0`.
- Resolved all remaining transitive `devDependency` security advisories via lockfile overrides (`npm audit`: 0 vulnerabilities).

## [0.4.0] - 2026-12-26

### Added
- **Layered deterministic defense pipeline before any LLM call:**
  - **Layer 0 self-protection** (`src/policy/self-protection.ts`): un-disableable guard blocking read/write to `<agentDir>/auth.json` and writes/mutations to safety configs, extension directories, `npm/`, `.git/hooks`, `.git/config`, `.gitmodules`, and the installed extension root.
  - **Layer 1 danger floor** (`src/policy/danger-floor.ts`): configurable deterministic block (`policy.builtinDenyFloor`) for catastrophic `rm -rf` / PowerShell forced root deletes, `mkfs`/`dd of=/dev/`, fork bombs, remote `curl|sh` / `iex(iwr ...)`, recursive `chmod 777 /`, and shell startup / `authorized_keys` / `crontab` / `launchctl load` / `systemctl enable` persistence.
  - **Zero-dependency shell parser** (`src/policy/shell-parse.ts`): ANSI-C `$'...'` decoding, wrapper unwrapping (`env`, `sudo`, `timeout`, etc.), and recursive `bash -c` / `sh -lc` inspection up to depth 3.
  - **Dual-form path normalization** (`src/policy/path-normalize.ts`): lexical + ancestor-rebuilt realpath resolution handling `~`, `$HOME`, `${HOME}`, `@` mentions, `file://` URLs, Unicode whitespace, system temp dirs, and git worktree common dirs.
- **Persistent policy rules & trust-gated project config:**
  - `policy.allow` / `policy.deny` regex rules (standard JS regex syntax or `/pattern/flags`), `policy.denyPaths` (exact bidirectional prefix matching with zero-plaintext reviewer hint), `policy.ignoreTools` (non-builtin tools only), `policy.allowIntents` / `policy.denyIntents`, `policy.allowExternalReadDirs`, and `policy.allowTempDir`.
  - Trusted `.pi/agent-review.json` anti-weakening merge: projects can tighten controls and add allow rules, while omitted fields preserve global settings and projects can never disable global input/output review or `builtinDenyFloor`.
  - Inline escalation adds **Allow for project** (writing hardened regex rules into `.pi/agent-review.json` when trusted and not a protected path) and **Deny with note...** (passing user guidance back to the agent), plus `review.promptTimeoutMs`.
- **Default `outputMode: "hybrid"` DLP:**
  - 0ms/$0 deterministic secret signature + Shannon-entropy scanner (`src/policy/output-scanner.ts`). Clean built-in text outputs skip the LLM; definite leaks block immediately; suspicious text, images, and non-builtin/MCP tool outputs escalate to multimodal LLM inspection.
  - Modes: `hybrid` (default), `all` (strict LLM on every output), `deterministic` (0ms regex only), and `off`.
- **Reviewer resilience & Pi 1.x native classifier adapter:**
  - Provider-aware `reviewer.byProvider`, ordered `reviewer.fallbacks`, `reviewer.disableThinking` (default `true`), `cacheRetention: "short"`, dedicated `sessionId: "agent-review:default"`, and zero `temperature` parameter (fixes HTTP 400 on newer Anthropic models).
  - Runtime-detected Pi 1.x `findOfType("classifier")` + `classify()` adapter (`src/review/native-classifier.ts`) with `reviewer.minConfidence` cascade that never relaxes a low-confidence `ask` or `deny` to `allow`.
- **Ergonomics, observability & packaging:**
  - `PI_CODING_AGENT_DIR` support, CLI flags (`--agent-review`, `--no-agent-review`, `--agent-review-model`), `PI_AGENT_REVIEW_MODEL` env var, `ctrl+shift+a` toggle shortcut (`review.toggleShortcut`), and `review.codemodeNestedCalls` (`"full"` | `"rules-only"`).
  - Opt-in SHA-256 secret-redacted JSONL audit log (`review.audit`) under `<agentDir>/agent-review/audit/` with 20-file retention.
  - `/agent-review setup` wizard + self-check, `/agent-review output hybrid|all|deterministic|off|on`, and Layer 0–2 `/agent-review test`.
  - Moved host-provided `@earendil-works/*` and `typebox` packages into `peerDependencies`, leaving only `safe-stable-stringify` in `dependencies`.
  - Added `media/demo.png` showcase image (`pi.image`), `SECURITY.md`, issue forms, and expanded unit + real Pi runtime E2E coverage.

### Fixed
- Omitted-path `ls`/`find`/`grep` fast-path bypass: bounded BFS subtree check (depth ≤ 5, entries ≤ 300, skipping `node_modules`/`.git`) catches nested `.env`/secret files before fast-allowing.
- Relative-path rule matching: `policy.allow` / `policy.deny` now match normalized lexical and real paths in addition to raw tool arguments.
- Hardened project `bash-prefix` allow rules against shell chaining (`&&`, `;`, `|`, `` ` ``, `$()`, newlines).

## [0.3.0] - 2026-12-26
- First-principles redesign: replaced brokered `request_user_approval` tool with inline `tool_call` escalation (`ui.select`), added deterministic secret-path gate, workspace-local read fast-path, session allowlist, latching circuit breaker, overlapping chunked multimodal output DLP, and `appendEntry`-only review logging.
- Configured npm OIDC Trusted Publishing with provenance and manual staged release approval.

## [0.2.0] - 2026-12-26
- Initial public release as a Pi extension package.
