# Architecture

## Flow

```text
tool_call
  -> enabled / config check (fail closed)
  -> latching circuit breaker short-circuit (0 LLM cost, aborts on post-trip attempt)
  -> deterministic secret-path gate (nested shapes, = flags, symlinks)
  -> in-memory session allowlist (metacharacter-safe prefixes, dir scopes)
  -> workspace-local read fast-path (read/ls/find/grep inside cwd realpath)
  -> LLM permission autopilot (allow | ask | deny)
       -> ask: inline user escalation (Allow once / Allow for session / Deny)
       -> deny / failure: block + denial tracker (trips with reason preserved)

tool_result (including isError, images, structuredContent)
  -> enabled / config check (fail closed)
  -> overlapping chunked LLM output review (concurrency 3, maxOutputChunks cap)
       -> leak: withhold content, overwrite details with {} (pi 1.x deletes structuredContent) + abort turn
       -> failure / oversize: withhold fail-closed
       -> clean: silent pass
```

## Modules

Top level (`src/`):

- `index.ts` — wires `session_start`, `agent_start`, `tool_call`, `tool_result`, review log, and `/agent-review`.
- `tool-call-handler.ts` — layered request pipeline and inline escalation handling.
- `tool-result-handler.ts` — output inspection pipeline and fail-closed redaction.
- `command.ts` — `/agent-review` subcommands including `rules` and dry-run `test`.
- `config.ts` — strict load/validate/persist for `~/.pi/agent/agent-review/config.json` (with legacy `reviewInput`/`reviewOutput` read fallback).
- `runtime-state.ts` — in-memory per-session toggle, allowlist, latching tracker, tally, cost, and last reviews.

`src/policy/`:

- `secret-gate.ts` — recursive, symlink-aware, template-excluding hard-deny gate.
- `safe-read.ts` — realpath-verified workspace containment and local read fast-path.
- `session-allowlist.ts` — scoped rule derivation (`bash-prefix`, `bash-exact`, `tool-dir`, `tool`) and matching.
- `denial-tracker.ts` — consecutive/rolling denial circuit breaker with latched `isTripped()`.

`src/review/`:

- `payload.ts` — case/whitespace-insensitive fence neutralization, middle truncation, tail slicing, overlapping chunking.
- `intent.ts` — extracts initial user request + recent direct user messages + `ask_user_question` answers.
- `transcript.ts` — compacts visible conversation tail excluding custom review log entries.
- `tool-support.ts` — per-provider forced `toolChoice` capability map.
- `decision.ts` — validators and balanced-JSON fallback parser for 3-way input and output verdicts.
- `model-call.ts` — model/auth resolution (including header-only auth), timeout vs. parent-abort distinction, and `complete()` invocation.
- `input-reviewer.ts` — permission autopilot prompt and review call with truncated-argument warning.
- `output-reviewer.ts` — overlapping chunked multimodal output inspector with bounded concurrency and early abort on leak.

`src/ui/`:

- `escalation.ts` — ANSI/control-sanitized inline `ui.select` escalation dialog displaying authentic tool/cwd/args.
- `pickers.ts` — native `ui.select` config stage menu and reviewer model picker.
- `review-log.ts` — always persists via `appendEntry` (never `sendMessage`), registering `registerEntryRenderer` on pi 1.x and using `context.ui.notify` for blocks on pi 0.80.x, plus footer status bar formatting.

`src/shared/`:

- `guards.ts` — `isRecord`, `errorMessage`, `isNonEmptyString`.
- `messages.ts` — message unwrapping, text joining, and multimodal + `structuredContent` tool-output extraction.

## Trust model

- Only direct user messages and `ask_user_question` answers inside `Trusted user intent` authorize actions; `<untrusted_transcript>`, `<untrusted_tool_call>`, and `<untrusted_tool_output>` carry zero authority.
- User approval is handled strictly inline inside `tool_call` via `context.ui.select`; the agent never mediates or relays approvals.
- Deterministic secret-path denials run before `SessionAllowlist` and local read fast-paths and cannot be bypassed by session rules.

## pi version compatibility

The package lock currently pins `@earendil-works/pi-coding-agent@0.80.2`, while also supporting pi `1.x` features via narrow runtime detection:

- `registerEntryRenderer` (pi 1.x) renders persisted `appendEntry` logs natively; on pi 0.80.x, entries still persist via `appendEntry` (never `sendMessage`, avoiding pi 0.80.x steering-after-abort) and blocks trigger `context.ui.notify`.
- `structuredContent` on `tool_result` events (pi 1.x) is inspected and cleared automatically when `content` is replaced without `structuredContent`; `details` is overwritten with `{}` on both pi 0.80.x and 1.x.
- `blockedKind: 'permission'` is passed on escalation `ui.select` options for pi 1.x hosts and ignored by pi 0.80.x.
