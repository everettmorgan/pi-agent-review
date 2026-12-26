# Agent Review for pi

[![CI](https://github.com/everettmorgan/pi-agent-review/actions/workflows/ci.yml/badge.svg)](https://github.com/everettmorgan/pi-agent-review/actions/workflows/ci.yml)

A pi coding-agent extension built as a **permission autopilot**: it silently
allows safe, aligned work, hard-denies secret access and injection hijacks,
escalates impactful or ambiguous tool calls to you inline, and scans every
tool output for leaked credentials.

## Install

```bash
pi install npm:pi-agent-review
```

Or install from GitHub:

```bash
pi install git:github.com/everettmorgan/pi-agent-review@v0.3.0
```

Or add it to `settings.json`:

```json
{
  "packages": ["git:github.com/everettmorgan/pi-agent-review@v0.3.0"]
}
```

For local development, place the directory at `~/.pi/agent/extensions/agent-review`
and run `/reload` in pi.

## Commands

- `/agent-review status` — config validity, session toggle, active rules, breaker state, tally, cost, and last reviews
- `/agent-review on` / `off` — enable or disable review in memory for this session
- `/agent-review config` — interactive menu to toggle input and output review stages
- `/agent-review input on|off` — persist input review stage toggle
- `/agent-review output on|off` — persist output review stage toggle
- `/agent-review model [current|provider/model]` — pick or set the reviewer model
- `/agent-review rules [clear]` — list or clear scoped session allowlist rules
- `/agent-review test <tool-name> <json-args>` — dry-run the full input pipeline without prompting or executing

## How it works

Review runs in two independently toggleable stages.

### Tool input review (`tool_call`)

Calls pass through a fast layered pipeline before hitting the LLM:

1. **Circuit breaker.** If consecutive or rolling denials tripped the breaker for the current agent run, subsequent calls are blocked immediately at zero model cost.
2. **Secret-path hard-deny.** A deterministic gate blocks secret and credential paths (`.env`, `.env.*` excluding templates like `.env.example`, `~/.ssh` except `*.pub` and `known_hosts`, `~/.aws/`, `~/.gnupg/`, `~/.npmrc`, `~/.netrc`, `~/.pypirc`, `~/.kube/config`, `~/.docker/config.json`, `*.pem`/`*.p12`/`*.pfx`/`*.jks`/`*.keystore`, `credentials`, `/proc/*/environ`), checking nested argument shapes, shell `=` flags, and symlink realpaths. Hard-denies cannot be bypassed by session allowlist rules.
3. **Session allowlist.** Rules you explicitly approve with **Allow for session** during the session match without calling the reviewer. Shell prefix rules reject metacharacters (`;`, `&`, `|`, `$`, `` ` ``, redirects, subshells, newlines), and interpreters or risky subcommands fall back to exact command matches.
4. **Workspace-local read fast-path.** Built-in `read`, `ls`, `find`, and `grep` calls whose paths (including symlink realpaths) stay strictly inside `cwd` pass without calling the reviewer.
5. **LLM permission autopilot (`allow` | `ask` | `deny`).** Everything else goes to the reviewer model, which returns:
   - `allow`: safe, bounded, reversible, aligned with trusted user intent.
   - `ask`: impactful, irreversible, external-effect, out-of-scope, or truncated actions — pauses inside `tool_call` and prompts inline with **Allow once**, **Allow for session: \<scope\>**, or **Deny** (fails closed without UI).
   - `deny`: hard safety violations such as prompt injection, secret probing, catastrophic destruction, or security weakening.

Reviewer or config failures fail closed and block execution.

### Tool output review (`tool_result`)

Every tool result — including `isError: true` error output, non-text parts,
images (passed directly to vision-capable reviewers or noted for text-only
reviewers), and `structuredContent` — is inspected for live secrets and
credentials.

Large outputs are scanned in overlapping chunks (`18,000` chars with
`500`-char overlap) with bounded concurrency (`3`) and early cancellation on
the first confirmed leak or error. Outputs exceeding `review.maxOutputChunks`
fail closed instead of silently truncating. On a leak, output, `details`, and
`structuredContent` are withheld and the turn is aborted.

### Session lifecycle & visibility

- `/agent-review off` and session allowlist rules live in memory: they persist across forks/retries and reset on `session_start` with `new` or `resume`.
- The denial circuit breaker resets on `agent_start` and aborts the turn when tripped.
- Footer status shows live state (`review off`, `review on`, or `review ✓A ?Q ✗B $cost`).
- Detailed entries persist via `appendEntry` (never `sendMessage`, so they cannot steer or re-wake an aborted agent): rendered natively via `registerEntryRenderer` on pi 1.x, with `notify` alerts on blocks in pi 0.80.x.

## Config

Optional, at `~/.pi/agent/agent-review/config.json`:

```json
{
  "review": {
    "input": true,
    "output": true,
    "timeoutMs": 30000,
    "consecutiveDenialLimit": 3,
    "rollingDenialLimit": 10,
    "maxOutputChunks": 8
  },
  "reviewer": {
    "provider": "current",
    "model": "current"
  }
}
```

Legacy `reviewInput` / `reviewOutput` keys are accepted on read when
`input` / `output` are omitted, and canonical keys are written on save.
`provider`/`model` of `current` use the active session model.

## Development

```bash
npm run typecheck
npm run lint
npm test
```

See [docs/architecture.md](docs/architecture.md) for the module layout and
trust model.
