# Building & publishing Time Tracker 0.4.5 for Mac

The Windows 0.4.5 release is already published at
`https://github.com/hema2611/time-tracker-releases/releases/tag/v0.4.5`.
These steps add the **Mac** build to that *same* release. Run them **on a Mac**
(the dmg needs macOS tooling — it cannot be built on Windows).

Version is already set to `0.4.5` in `package.json`, so do **not** bump it.

---

## 1. Get the code on the Mac

```bash
git clone https://github.com/hema2611/Time-Tracker-agent.git
cd Time-Tracker-agent
# OR, if already cloned:  cd Time-Tracker-agent && git pull
```

Confirm you're on 0.4.5:

```bash
node -p "require('./package.json').version"   # -> 0.4.5
```

## 2. Install dependencies

```bash
npm install
```

## 3. Build + publish in one step (recommended)

electron-builder's `publish` config already points at
`hema2611/time-tracker-releases`. Give it a GitHub token with `repo` scope and
it will upload straight into the existing **v0.4.5** release (it matches by
version), including `latest-mac.yml`:

```bash
export GH_TOKEN=ghp_your_personal_access_token   # PAT with 'repo' scope
npm run dist:mac -- --publish always
```

Create the PAT at https://github.com/settings/tokens if you don't have one.

When it finishes, skip to **step 5 (verify)**.

---

## 4. Manual upload (only if you did NOT use --publish)

If you built without a token:

```bash
npm run dist:mac
```

Then upload every Mac artifact from `dist/` to the existing release. All three
matter — `latest-mac.yml` is the file the updater/Download-page reads, so it
must be there:

```bash
gh release upload v0.4.5 \
  dist/*.dmg \
  dist/*.dmg.blockmap \
  dist/latest-mac.yml \
  --repo hema2611/time-tracker-releases
```

(The dmg is named like `Time Tracker-0.4.5-universal.dmg` — the glob handles the
exact name. If `gh` isn't logged in: `gh auth login` first.)

## 5. Verify

```bash
gh release view v0.4.5 --repo hema2611/time-tracker-releases --json assets --jq '.assets[].name'
```

You should now see the Windows assets **plus**:
- `Time Tracker-0.4.5-universal.dmg` (name may vary slightly)
- its `.dmg.blockmap`
- `latest-mac.yml`

---

## Notes

- **Mac does NOT auto-update** — the dmg is unsigned/unnotarized, so Mac users
  must re-download 0.4.5 manually from the portal Download page. Having
  `latest-mac.yml` on the release keeps the Download page and the in-portal
  "update available" banner showing the correct latest version for Mac.
- If macOS blocks the unsigned app on first open: right-click the app →
  **Open**, or System Settings → Privacy & Security → **Open Anyway**.
- To sign/notarize later (so Mac could auto-update too) you'd need an Apple
  Developer ID cert + notarization — not set up yet.
