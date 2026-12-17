# Releasing the desktop agent

Releases are built **in the cloud by GitHub Actions** — one macOS runner and one
Windows runner — and published to the public **`timetracker-Imaginet/tracker-agent`**
repo (set in `package.json` → `build.publish`). You do **not** need a Mac, and you
should **not** build or upload by hand. The whole thing is driven by one git tag.

Workflow: [`.github/workflows/release.yml`](.github/workflows/release.yml)
(matrix `windows-latest` + `macos-latest`, runs `electron-builder --publish always`).

## Cut a release

1. **Bump the version** in `package.json` (`"version"`). This number must match the
   tag you push.
2. **Commit** your changes to `main` and push.
   ```bash
   git add -A
   git commit -m "Agent X.Y.Z: <summary>"
   git push origin main
   ```
3. **Tag and push the tag** — this is what triggers the build:
   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
4. Wait ~2–3 minutes. Watch it:
   ```bash
   gh run watch "$(gh run list --repo timetracker-Imaginet/tracker-agent --limit 1 --json databaseId --jq '.[0].databaseId')" --repo timetracker-Imaginet/tracker-agent --exit-status
   ```
5. **Verify both platforms published** (6 assets: .exe + universal .dmg, each with a
   .blockmap, plus `latest.yml` and `latest-mac.yml`):
   ```bash
   gh release view vX.Y.Z --repo timetracker-Imaginet/tracker-agent --json assets --jq '.assets[].name'
   ```

That's it — the portal Download page reads the release live, and installed Windows
agents auto-update from `latest.yml`.

## What NOT to do

- **Don't** run `npm run dist:win` + `gh release create` by hand. That builds Windows
  only and skips the macOS runner, so the release ends up with **no `.dmg`**
  (this happened once for 0.4.5 and had to be fixed by pushing the tag afterwards).
- **Don't** try to build the Mac `.dmg` on Windows — it can't be done. The macOS
  runner in CI is the only thing that produces it.

## Requirements (already set up)

- No secret needed: the workflow publishes to this repo's own Releases with the built-in
  `GITHUB_TOKEN` (`permissions: contents: write`). The repo must stay **public** so agents
  can download updates without signing in.
- Builds are **unsigned** (free plan): Windows shows a SmartScreen "unknown publisher"
  prompt (More info → Run anyway); macOS shows Gatekeeper (right-click → Open).
  Because the Mac build is unsigned, **Macs do not auto-update** — Mac users
  re-download from the portal when a new version ships. Windows auto-updates via
  electron-updater.

## Manual fallback (only if CI is down)

You can still trigger the same workflow without a new tag from the **Actions tab →
Build & Release → Run workflow** (`workflow_dispatch`). Building a `.dmg` locally is
only possible on a physical Mac (`npm install` && `npm run dist:mac`), then
`gh release upload vX.Y.Z dist/*.dmg dist/*.dmg.blockmap dist/latest-mac.yml --repo timetracker-Imaginet/tracker-agent`.
