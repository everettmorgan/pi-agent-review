# Contributing

Thanks for helping improve `pi-agent-review`!

## Setup

```bash
npm install
```

`pi-agent-review` keeps `@earendil-works/*` and `typebox` as `peerDependencies` (installed locally as `devDependencies` for tests/typecheck) so the published package only ships `safe-stable-stringify` at runtime.

## Checks

All three must pass; CI runs them on every pull request.

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # xo (auto-fix with npm run lint:fix)
npm test            # vitest (unit + real Pi runtime E2E)
```

Before opening a PR that touches packaging or `files`, also verify:

```bash
npm pack --dry-run
```

## Pull requests

- Branch from `main`; keep each PR focused on one change.
- Add or update tests for behavior changes. Pure logic lives in small, testable modules — see [docs/architecture.md](docs/architecture.md).
- Keep functions small: `xo.config.js` caps complexity (`10`), nesting depth (`3`), statements (`25`), parameters (`5`), and line length (`200`). Prefer decomposition over disabling a rule.
- Security-sensitive changes (Layer 0 `self-protection.ts`, `danger-floor.ts`, `secret-gate.ts`, `path-normalize.ts`, `shell-parse.ts`, `user-rules.ts`, `output-scanner.ts`, `audit-log.ts`, reviewer prompts, or `escalation.ts`) need a unit test covering the new behavior and any bypass/false-positive case.
- Update [README.md](README.md) and [CHANGELOG.md](CHANGELOG.md) when you change commands, config, or user-visible behavior.

## Adding a deterministic rule

- **Secret path:** add to `src/policy/secret-gate.ts` (and verify safe templates like `.env.example` / `.pub` stay allowed).
- **Catastrophic command:** add to `src/policy/danger-floor.ts` (keep it narrow so normal local project work stays frictionless).
- **Output DLP signature:** add to `src/policy/output-scanner.ts` (distinguish `definite-leak` from `suspicious` so `hybrid` mode doesn't create false-positive blocks).

## Releases

Bump `version` in `package.json`, update `CHANGELOG.md`, tag `vX.Y.Z` on `main`, push the tag, and publish a GitHub release. Publishing a release runs `.github/workflows/publish.yml`, which stages the release on npm via npm Trusted Publishing (OIDC) with provenance for manual 2FA approval (`npm stage approve` or the npmjs.com Staged Packages tab).

The npm package carries the `pi-package` keyword, so it is auto-discovered on [pi.dev/packages/pi-agent-review](https://pi.dev/packages/pi-agent-review).

Install a release with either:

```bash
pi install npm:pi-agent-review@X.Y.Z
pi install git:github.com/everettmorgan/pi-agent-review@vX.Y.Z
```
