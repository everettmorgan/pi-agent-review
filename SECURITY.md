# Security Policy

## Scope & Threat Model

`pi-auto-guard` (formerly `pi-agent-review`) is an **application-layer permission autopilot and secret-leak firewall** for Pi. It reduces accidental damage, secret exposure, and prompt-injection blast radius inside Pi's `tool_call` and `tool_result` hooks.

**It is not an OS sandbox.** A process already running with host shell permissions can bypass application-layer checks via indirect runtime behavior (for example, arbitrary scripts writing files via dynamic paths or reading environment variables already loaded into a subprocess). For untrusted repositories or hostile workloads, pair `pi-auto-guard` with a container, VM, or OS sandbox.

## Reporting a Vulnerability

Please do **not** open a public issue for exploitable bypasses that disclose sensitive data or weaken Layer 0 self-protection.

- Use GitHub **Private Vulnerability Reporting** on `everettmorgan/pi-agent-review` (**Security → Report a vulnerability**), or
- Email **everett@ejmlabs.com** with:
  - Extension version and Pi version
  - Minimal tool call / command reproducing the bypass
  - Relevant non-secret config snippet
  - Expected vs. actual verdict

False positives or non-sensitive rule tweaks can be submitted via the **False positive / Bypass** issue template.

## Security Guarantees

- **Layer 0 self-protection cannot be disabled** by config or project overrides (`auth.json`, `auto-guard` and legacy `agent-review` configs, extensions, `.git/hooks`, `.git/config`, `.gitmodules`, installed extension root).
- **Project configs are trust-gated and anti-weakening:** `.pi/auto-guard.json` (and legacy `.pi/agent-review.json`) is ignored unless Pi marks the project trusted, and even when trusted it cannot turn off global input/output review, lower `outputMode` below the global setting, or disable `builtinDenyFloor`.
- **No plaintext `denyPaths` sent to reviewer LLMs:** the reviewer only sees a generic hint that local protected paths exist.
- **Fail-closed defaults:** invalid configs, reviewer errors, timeouts, oversize tool outputs (`all` / escalated `hybrid`), and headless `ask` decisions block or withhold rather than passing through.
- **Opt-in redacted audit logs:** `review.audit` is off by default; when enabled, matched secrets are replaced with `<redacted:category#sha256_8>` before writing to disk.

## Supported Versions

Only the latest published minor release (`0.5.x`) receives security fixes.
