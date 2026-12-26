# Architecture

## Pipeline

```text
tool_call
  -> enabled / effective config check (trust-gated anti-weakening merge, fail closed)
  -> Layer 0: self-protection (un-disableable: auth.json, configs, extensions, .git/hooks|config)
  -> latching circuit breaker short-circuit (0 LLM cost, aborts on post-trip attempt)
  -> Layer 1a: deterministic secret-path gate (dual-form paths, ANSI-C & bash -c unwrapping, symlinks)
  -> Layer 1b: configurable danger floor (policy.builtinDenyFloor)
  -> Layer 2a: policy.denyPaths (exact bidirectional prefix match -> inline ask / headless deny)
  -> Layer 2b: policy.deny regex rules (raw + normalized paths/commands)
  -> Layer 2c: in-memory SessionAllowlist (metacharacter-safe prefixes, dir scopes)
  -> Layer 2d: policy.ignoreTools (non-builtin tools only)
  -> Layer 2e: policy.allow regex rules
  -> Layer 2f: safe-read fast-path (cwd + allowExternalReadDirs + allowTempDir + bounded secret subtree scan)
  -> optional codemodeNestedCalls: "rules-only" fast-path
  -> Layer 3: Pi 1.x native classify() (with minConfidence cascade) OR LLM permission autopilot
       -> allow: silent pass (logged via appendEntry)
       -> ask: inline ui.select (Allow once / Allow for session / Allow for project / Deny / Deny with note...)
       -> deny / failure: block + denial tracker (trips with reason preserved)

tool_result (text, isError, images, structuredContent)
  -> enabled / effective config check (fail closed)
  -> outputMode === "off": skip
  -> deterministic signature + Shannon-entropy scan (0ms/$0)
       -> outputMode === "deterministic": block definite-leak, pass others
       -> outputMode === "hybrid" (default): block definite-leak at 0ms/$0;
          pass clean built-in text at 0ms/$0; escalate suspicious, images, and non-builtin/MCP tools to LLM
       -> outputMode === "all": always run overlapping chunked multimodal LLM review
  -> leak: withhold content, overwrite details with {} (pi 1.x deletes structuredContent) + abort turn
  -> failure / oversize: withhold fail-closed
```

## Modules

Top level (`src/`):

- `index.ts` — registers CLI flags (`--auto-guard`, `--no-auto-guard`, `--auto-guard-model`), `PI_AUTO_GUARD_MODEL` (fallback `PI_AGENT_REVIEW_MODEL`), toggle shortcut (`ctrl+shift+a`), `sessionId`, `session_start`, `agent_start`, `tool_call`, `tool_result`, review log, and `/auto-guard`.
- `tool-call-handler.ts` — layered request pipeline (Layers 0–3), inline escalation, and optional redacted audit logging.
- `tool-result-handler.ts` — `outputMode` router (`off` / `deterministic` / `hybrid` / `all`), fail-closed withholding, and audit logging.
- `command.ts` — `/auto-guard` subcommands (`status`, `setup`, `on`, `off`, `config`, `input`, `output`, `model`, `rules`, Layer 0–2 dry-run `test`).
- `config.ts` — strict load/validate/persist for `<agentDir>/auto-guard/config.json` (`PI_CODING_AGENT_DIR`-aware, read-only fallback to legacy `<agentDir>/agent-review/config.json`) and trust-gated anti-weakening `.pi/auto-guard.json` merge (read-only fallback to `.pi/agent-review.json`) preserving explicit field presence.
- `runtime-state.ts` — in-memory per-session toggle, CLI/env overrides, `sessionId`, allowlist, latching tracker, tally, cost, and last reviews.

`src/policy/`:

- `path-normalize.ts` — dual-form lexical + ancestor-rebuilt realpath normalization, decorator stripping (`@`, `file://`, quotes, Unicode spaces), `~`/`$HOME` expansion, system temp dirs, and git common dir helper.
- `shell-parse.ts` — zero-dep shell tokenizer with ANSI-C `$'...'` decoding, wrapper unwrapping (`env`, `sudo`, `timeout`, etc.), redirect capture, and recursive `bash -c` unwrapping up to depth 3.
- `self-protection.ts` — Layer 0 un-disableable guard protecting `auth.json`, safety configs (`auto-guard` and legacy `agent-review`), extensions, `npm/`, `.git/hooks`, `.git/config`, `.gitmodules`, and installed extension root.
- `secret-gate.ts` — recursive, symlink-aware, template-excluding hard-deny gate exporting `isSecretPath` and `checkSecretGate`.
- `danger-floor.ts` — configurable catastrophic-command, remote-pipe-to-shell, broad `chmod 777`, and persistence blocker.
- `user-rules.ts` — regex compilation/matching (raw + normalized paths), `denyPaths` bidirectional prefix matching, and non-builtin-only `ignoreTools`.
- `safe-read.ts` — containment check plus bounded BFS secret-subtree scan (depth ≤ 5, entries ≤ 300, skipping `node_modules`/`.git`).
- `session-allowlist.ts` — scoped rule derivation (`bash-prefix`, `bash-exact`, `tool-dir`, `tool`) and metacharacter-safe matching.
- `output-scanner.ts` — 0ms secret signature + Shannon-entropy scanner (`clean` | `suspicious` | `definite-leak`) and SHA-256 `redactSecrets`.
- `denial-tracker.ts` — consecutive/rolling denial circuit breaker with latched `isTripped()`.

`src/review/`:

- `native-classifier.ts` — runtime-detected Pi 1.x `findOfType("classifier")` + `classify()` adapter.
- `model-call.ts` — `byProvider` + `fallbacks` candidate chain, `modelRegistry.complete` preference with `@earendil-works/pi-ai/compat` fallback, `cacheRetention: "short"`, dedicated `sessionId` (`auto-guard:default`), `disableThinkingOptions`, timeout vs. parent-abort distinction.
- `input-reviewer.ts` — permission autopilot prompt (`allowIntents`/`denyIntents`, zero-plaintext `denyPaths` hint), native classifier + `minConfidence` cascade that never relaxes `ask`/`deny` to `allow`, truncated-argument warning.
- `output-reviewer.ts` — overlapping chunked multimodal output inspector with bounded concurrency and early abort on leak.
- `payload.ts` — fence neutralization, middle truncation, tail slicing, overlapping chunking.
- `intent.ts` — extracts initial user request + recent direct user messages + `ask_user_question` answers.
- `transcript.ts` — compacts visible conversation tail excluding custom review log entries.
- `tool-support.ts` — per-provider forced `toolChoice` capability map and `disableThinkingOptions` (never sets `temperature`).
- `decision.ts` — validators and balanced-JSON fallback parser for 3-way input and output verdicts.

`src/audit/`:

- `audit-log.ts` — opt-in secret-redacted JSONL writer under `<agentDir>/auto-guard/audit/<sessionId>.jsonl` with 20-file retention.

`src/ui/`:

- `escalation.ts` — ANSI/control-sanitized inline `ui.select` (+ optional `ui.input` for `Deny with note...`), hardened `deriveProjectRulePattern`, `promptTimeoutMs`, and Pi 1.x `blockedKind: "permission"`.
- `pickers.ts` — config stage menu, `outputMode` picker, and model picker listing `[classifier]` models when available.
- `review-log.ts` — always persists via `appendEntry` (never `sendMessage`), registering `registerEntryRenderer` on Pi 1.x and using `context.ui.notify` for blocks on Pi 0.80.x, plus footer status bar formatting (`guard on` / `guard off`).

`src/shared/`:

- `guards.ts` — `isRecord`, `errorMessage`, `isNonEmptyString`.
- `messages.ts` — message unwrapping, text joining, and multimodal + `structuredContent` tool-output extraction.

## Trust Model

- Only direct user messages and `ask_user_question` answers inside `Trusted user intent` authorize actions; `<untrusted_transcript>`, `<untrusted_tool_call>`, and `<untrusted_tool_output>` carry zero authority.
- User approval is handled strictly inline inside `tool_call` via `context.ui.select`; the agent never mediates or relays approvals.
- Layer 0 self-protection, secret-path gate, and `danger-floor` (when enabled) run before any allowlist or user allow rule.
- `.pi/auto-guard.json` (and legacy `.pi/agent-review.json`) is only loaded when Pi reports the project trusted, and omitted fields never override global settings.

## Pi Version Compatibility

`package-lock.json` pins `@earendil-works/pi-coding-agent@0.80.2` for CI/tests; `package.json` declares `@earendil-works/*` and `typebox` as `peerDependencies` and feature-detects Pi `1.x` APIs at runtime:

| Capability | Pi `0.80.x` | Pi `1.x` (feature-detected) |
| --- | --- | --- |
| Flags / shortcuts / `ui.select` / `ui.input` / `timeout` | Supported natively | Supported natively |
| Review log persistence | `appendEntry` + `ui.notify` on blocks (never `sendMessage`) | `appendEntry` + `registerEntryRenderer` |
| Tool-output `structuredContent` | N/A (`details: {}` cleared) | Inspected & deleted on withhold |
| Escalation `blockedKind: "permission"` | Safely ignored | Passed in dialog options |
| Nested `codemode` `parentToolCallId` | Absent (`codemodeNestedCalls` inert) | Supported (`"full"` / `"rules-only"`) |
| Native classifier (`findOfType` / `classify`) | Unavailable (uses LLM) | Supported with `minConfidence` cascade |
| Project trust (`isProjectTrusted()`) | Defaults untrusted if absent | Gates `.pi/agent-review.json` & `Allow for project` |
| `modelRegistry.complete()` | Falls back to `@earendil-works/pi-ai/compat` | Used directly when present |
