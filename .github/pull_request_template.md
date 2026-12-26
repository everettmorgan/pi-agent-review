## What

<!-- What does this change and why. -->

## Security & Policy Impact

<!-- Check any layers touched and note false-positive / bypass tests added. -->

- [ ] No security/policy behavior changed
- [ ] Layer 0–2 deterministic policy changed (`self-protection`, `danger-floor`, `secret-gate`, `path-normalize`, `shell-parse`, `user-rules`, `safe-read`, `output-scanner`)
- [ ] Reviewer prompts, model routing, or native classifier adapter changed
- [ ] Config schema, trust-gated merge, or audit log changed

## Checks

- [ ] `npm run typecheck` passes
- [ ] `npm run lint` passes (0 errors, 0 warnings)
- [ ] `npm test` passes (unit + real Pi runtime E2E)
- [ ] Tests added/updated for behavior changes (including bypass/false-positive cases for policy edits)
- [ ] `README.md`, `CHANGELOG.md`, and `docs/architecture.md` updated if commands, config, or behavior changed
