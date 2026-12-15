# CLAUDE.md

Work on `tv-logos` as a reviewable plugin artifact for `m3u-editor`.

## Expectations

- Keep the runtime surface centered on `plugin.json` and `plugin.js` (JavaScript, plugin API 2 for M3U Editor 1.0).
- Prefer small, explicit manifest changes over hidden behavior.
- Avoid top-level side effects in `plugin.js`; reach M3U Editor only through `ctx`.
- Keep release artifacts reproducible with `bash scripts/package-plugin.sh`, and check the plugin with `node scripts/validate-plugin.mjs tv-logos`.
- Update the published checksum whenever the release zip changes.
