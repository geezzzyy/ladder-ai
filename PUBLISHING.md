# Publishing ladder

Steps for whoever holds the publisher accounts.

## The short way

Pushing a version tag does everything (`.github/workflows/release.yml`):

```bash
git tag v0.6.0 && git push origin v0.6.0
```

It builds both packages and attaches them to a GitHub release, which people
can install from straight away:

```bash
npm install -g https://github.com/geezzzyy/ladder-ai/releases/download/v0.6.0/ladder-ai-0.6.0.tgz
```

It also publishes to each registry whose token is saved as a repository
secret (Settings → Secrets and variables → Actions): `NPM_TOKEN`,
`OVSX_TOKEN`, `VSCE_TOKEN`. A registry with no token is skipped, so the
first release can go out before those accounts exist. How to get each token
is below.

State at 0.6.0: both packages build, and the npm package was installed into
an empty folder and run. Nothing has been published anywhere yet.

## Before the first release

1. **The repository is public** (github.com/geezzzyy/ladder-ai), and both
   `package.json` files name it.
2. **Nothing private is in its history**: it was started as a fresh
   repository for that reason. Keep it so.
3. **The name is "Ladder AI"** (chosen 2026-12-10): `ladder-ai` on npm and
   as the extension name. The command people type is still `ladder`.
4. **Check the name "Ladder" for trademark conflicts** in the markets you care about.

## The editor extension

The built file is `extension/ladder.vsix`, one file for every system. It comes from (`pnpm build` in the root, then
`pnpm package` in `extension/`). The publisher id in `extension/package.json`
is `geezzzyy`; it must match the publisher you create on each marketplace.

### Open VSX (Antigravity, Cursor, Windsurf, VSCodium)

1. Create an Eclipse account at open-vsx.org and sign the publisher agreement.
2. Create an access token under your profile.
3. Once: `npx ovsx create-namespace geezzzyy -p <token>`
4. Each release: `npx ovsx publish extension/ladder.vsix -p <token>`

### VS Code Marketplace

1. Create a publisher at marketplace.visualstudio.com/manage (needs a Microsoft account).
2. Create a personal access token in Azure DevOps with the "Marketplace: Manage" scope.
3. Each release: `npx @vscode/vsce publish --packagePath extension/ladder.vsix -p <token>`

Keep both tokens out of the repository. For releases from CI, store them as
GitHub Actions secrets.

## The command-line tool (npm)

After step 3 above: `pnpm build && npm publish --access public`.

## Each release

1. Bump `version` in both `package.json` files and add a `CHANGELOG.md` entry
   (copy it to `extension/CHANGELOG.md`).
2. `pnpm typecheck && pnpm test && pnpm build`, then the same in `extension/` plus `pnpm package`.
3. Install the `.vsix` locally and try one Change, one Plan and one Ask.
4. Publish to Open VSX, the VS Code Marketplace and npm.
5. Tag the commit: `git tag v<version> && git push --tags`.

## Known gaps to state on the listing

- Runs on macOS and Linux. On Windows it runs inside WSL; outside WSL the panel explains how to switch.
- Linux needs bubblewrap installed.
- Needs Node.js 22+ and OpenCode installed.
