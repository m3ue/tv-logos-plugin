# AGENTS.md

This repository builds the `tv-logos` plugin for `m3u-editor`.

## Guardrails

- Keep `plugin.json` and `plugin.js` (JavaScript, plugin API 2 for M3U Editor 1.0) as the runtime source of truth.
- Do not add top-level side effects to `plugin.js`: it exports `runAction` and `runHook`, and reaches M3U Editor only through `ctx`.
- Keep runtime files reviewable and minimal.
- Do not widen manifest permissions without updating the README and release notes.
- Package only runtime files for release artifacts.

## Security

- GitHub CI is a quality signal, not a trust boundary.
- The host still checks the release's checksum, trusts it explicitly (automatically for the m3ue org) and verifies its files' hashes before each run.
- Treat `network_egress`, `filesystem_write`, and `schema_manage` as high-risk permissions.
