# Syncing Upstream Paseo (`paseo/`)

`paseo/` is an Apache-2.0 source fork of [`getpaseo/paseo`](https://github.com/getpaseo/paseo), imported into this monorepo with `git subtree add --prefix=paseo --squash`.

## Base version

- **Initial import:** `v0.19.3` (upstream commit `18371323bb4e1293dd39a99349ffbe973b7db441`)
- **License:** Apache-2.0 (`paseo/LICENSE`). Retain `paseo/LICENSE` and all upstream copyright/attribution notices, add a short modification notice at the top of any modified upstream file (Apache-2.0 §4(b)), and keep Router branding distinct from Paseo trademarks.

## Rules for editing inside `paseo/`

1. **Keep Router code modular.** Place new Router UI and logic in dedicated files (e.g., `paseo/packages/app/src/router/`) and keep edits to upstream Paseo files to minimal 1–3 line hook calls. This minimizes merge conflicts when pulling new upstream releases.
2. **Keep `prepare` disabled in `paseo/package.json`.** Upstream sets `"prepare": "lefthook install --force"`, which writes Paseo-specific git hooks into the monorepo's shared `.git/hooks/` during `npm ci`. This monorepo replaces `prepare` with a no-op (`"prepare": "node -e \"\""`). After an upstream `git subtree pull`, verify `prepare` stays neutralized, and run installs with `ONNXRUNTIME_NODE_INSTALL=skip` to avoid the large CUDA NuGet download:
   ```bash
   cd paseo
   ONNXRUNTIME_NODE_INSTALL=skip npm ci
   ```
3. **Never touch enclave deploys from client-only PRs.** `.github/workflows/build.yml` ignores `paseo/**`, and `.dockerignore` excludes `paseo/` from the enclave Docker build context. Client changes are validated by `.github/workflows/paseo-desktop.yml`.
4. **Keep private/local configuration out of the public repo.** Never commit machine paths, private host addresses, credentials, or private plugins into `paseo/` or `adapters/`.

## Pulling a new upstream Paseo release

Start from a clean branch off `master`:

```bash
git checkout -b sync/paseo-v0.20.0 master
git subtree pull --prefix=paseo --squash https://github.com/getpaseo/paseo.git v0.20.0 -m "chore(paseo): sync upstream Paseo v0.20.0"
```

After resolving any conflicts:

1. Reinstall and verify the Paseo stack:
   ```bash
   cd paseo
   LEFTHOOK=0 ONNXRUNTIME_NODE_INSTALL=skip npm ci
   npm run build:server
   npm run build:main --workspace=@getpaseo/desktop
   npm run typecheck
   ```
2. Verify the Electron web renderer export:
   ```bash
   cd paseo
   npm run build:app-deps:clean
   (cd packages/app && PASEO_WEB_PLATFORM=electron npx expo export --platform web)
   node scripts/precompress-assets.mjs packages/app/dist
   ```
3. Open a pull request against `master` and confirm `.github/workflows/paseo-desktop.yml` passes (and `.github/workflows/build.yml` does not run).

## Pushing generic fixes back upstream

If you make a generic improvement inside `paseo/` that belongs in `getpaseo/paseo`, split it onto a branch and push to your fork:

```bash
git subtree split --prefix=paseo -b upstream-pr/my-fix
```
