# AntigleForge — short detail

- **Updated:** 2026-12-27 (IST)
- **Why:** Added a custom text-free logo for every one of the 31 tools.
- **What it does:** Static, 100% client-side Minecraft Bedrock & Java utility suite (calculators, generators, converters, world/NBT editors). Logos are AI-generated with Meta AI (via the browse MCP) from the existing brand/forge images as style reference, then cropped, corner-rounded and exported as 256px WebP with transparent corners.
- **Key files:**
  - `assets/images/tools/<tool-slug>-logo.webp` — 31 tool logos (one per tool in `tools.html`)
  - `assets/css/theme.css` — `.tool-icon-logo`, `.tool-hero-logo`, `.tool-card-header-logo` styles
  - `tools.html`, `index.html`, `tools/*.html`, `tools/bedrock-*/index.html` — logos wired into directory cards, featured cards and tool page headers
  - `scripts/dev-server.mjs` (port 4173, serves `dist/`), `scripts/cf-dist.mjs` (builds clean `dist/`, excludes this file)
- **How to run locally:**
  ```bash
  cd ~/projects/antigle-forge
  node scripts/cf-dist.mjs        # rebuild dist/
  node scripts/dev-server.mjs     # http://localhost:4173/tools.html
  ```
- **Tests / checks:** `node --test tests/` (11/11 pass), `~/projects/video-pipeline/scripts/scan ~/projects/antigle-forge` (clean).
- **Logo source originals:** `/tmp/opencode/antigle-logos/src/` (1600×1600 WebP); processed preview sheet at `/tmp/opencode/antigle-logos/preview-sheet.jpg` (temporary, not deployed).
