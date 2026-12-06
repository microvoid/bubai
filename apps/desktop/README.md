# BubAI Desktop (macOS)

The Tauri app embeds `apps/web` and a standalone Bun-compiled CLI. Users do not need Node or Bun installed to run the shipped app.

## Desktop settings

Choose the server on the sign-in screen or in Settings. Server addresses must be HTTP(S) origins without embedded credentials, paths, query strings or fragments. Switching servers stops the owned bridge before reloading. Chat works with anonymous instances; local Agent management requires a signed-in account.

Settings includes local CLI detection, directory/channel selection, Agent creation/removal, bridge controls and recent logs. Botmux has a separate connection panel: start its local dashboard, discover its existing agents, select one and connect it to a BubAI channel. Botmux endpoints are restricted to loopback addresses; its own local credentials are never sent to the BubAI server. A successful connection waits for the gateway to confirm the selected Agent online.

Credentials are stored in a private file (`credentials.json`, mode `0600`) under the application's data directory. Desktop shares `~/.bubai` and the detached CLI daemon (`bridge.sock` + `bridge.log`) with BubCLI by default (honoring `BUBAI_CONFIG_DIR` when set). On launch, Desktop also symlinks `bub` into the first writable PATH directory (`/opt/homebrew/bin`, `/usr/local/bin`, or `~/.local/bin`) without overwriting unrelated user CLI installations, and `_desktop start` automatically upgrades any running daemon whose version differs from the bundled CLI. Removing an Agent or changing a Botmux binding restarts the local CLI daemon and can interrupt its active turns.

Enable alerts in Settings and also permit BubAI in macOS System Settings → Notifications. The plugin can send notifications but cannot reliably read the macOS permission switch. Background mentions, direct messages and approvals use native alerts; clicking one opens its conversation. Settings also provides the global shortcut and update controls. Because the bridge runs as a detached CLI daemon, closing or quitting Desktop leaves local Agents online; use Settings → Stop Bridge (or `bub stop`) to stop it.

## Local builds

```sh
pnpm install --frozen-lockfile
pnpm --filter @bubai/desktop build
pnpm --filter @bubai/desktop smoke
```

`build` compiles the host sidecar; Tauri's `beforeBuildCommand` builds the web app once. `build:universal` additionally requires both Rust targets (`rustup target add aarch64-apple-darwin x86_64-apple-darwin`). The sidecar script builds both architectures (Intel uses Bun's baseline build for older CPUs and Rosetta), merges them with `lipo` and creates `bub-universal-apple-darwin` for Tauri's `externalBin` resolution. The merged file is ad-hoc signed locally and signed with Developer ID inside a release bundle.

Local builds deliberately leave updater artifacts disabled. Release builds merge a generated config that enables them and supplies the public key and endpoint; no private signing key belongs in the repository.

The local build scripts merge `tauri.local.conf.json` to ad-hoc sign the entire app. This makes local bundle-integrity checks meaningful; it is not a Developer ID signature or notarization. The release workflow uses its separate generated configuration and Apple signing credentials.

## Signed release workflow

`.github/workflows/desktop-release.yml` runs for an existing `desktop-vX.Y.Z` tag, or manually from `main` with that tag as input. The tag must point to a commit on `main`, and its version must match `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.

Configure the GitHub `desktop-release` environment with these secrets:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Password for that certificate |
| `APPLE_SIGNING_IDENTITY` | Complete `Developer ID Application: ...` identity |
| `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_P8` | App Store Connect API Key ID, Issuer UUID and `.p8` key content for notarization (preferred) |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Alternative Apple ID, app-specific password and team for notarization (if not using API Key) |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri updater signing private key |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Key password, optional for an unencrypted key |

Configure these environment variables (GitHub Actions variables, not secrets):

| Variable | Value |
| --- | --- |
| `BUBAI_UPDATER_PUBLIC_KEY` | Public key generated with the Tauri signer |
| `BUBAI_UPDATER_ENDPOINT` | Stable HTTPS URL serving the published desktop `latest.json` |

The endpoint must track desktop releases. This repository also releases the CLI, so a generic GitHub `releases/latest/download/latest.json` URL can stop working when a newer CLI release becomes GitHub's latest release. Use a desktop-specific update endpoint or arrange for the endpoint to serve the selected desktop release's manifest.

The workflow builds and notarizes the app, verifies it, uploads the Universal DMG, `.app.tar.gz`, `.sig` and `latest.json`, then automatically publishes the release and updates the `desktop-latest` pointer release's `latest.json`. The manifest maps both `darwin-aarch64` and `darwin-x86_64` to the same signed Universal archive. Existing published releases are never overwritten.

## Verification

```sh
pnpm --filter @bubai/desktop test:scripts
node apps/desktop/scripts/build-sidecar.mjs --universal
node apps/desktop/scripts/smoke.mjs --universal
node apps/desktop/scripts/smoke.mjs --bundle-dir apps/desktop/src-tauri/target/release/bundle
BUBAI_TEST_SIDECAR="$PWD/apps/desktop/src-tauri/binaries/bub-universal-apple-darwin" bun test apps/cli/src/desktop.test.ts apps/cli/src/desktop-botmux.test.ts
```

The sidecar smoke runs `--help` and `--version` using a temporary CLI configuration directory. It never starts a real Agent. Passing `--bundle-dir` also checks the packaged sidecar, app executable and code signature. The CI-only `--release --universal` mode additionally requires Developer ID, Gatekeeper acceptance, a valid stapled notarization ticket, a verified DMG and matching updater manifest/signature files.

These checks do not replace a fresh-machine launch, WKWebView input/clipboard checks, a real Agent round trip, or installing an update over the previous release. A successful unsigned local build does not establish that signing or notarization has passed.

The CLI integration tests use disposable config directories and local fake gateways/CLI/Botmux services. They exercise actual subprocesses, registrations and turn completion without using real accounts or model services. Browser E2E tests replace the OS IPC boundary; they do not establish that macOS delivered a native notification or invoked a global shortcut.

References: [Tauri sidecars](https://v2.tauri.app/develop/sidecar/), [macOS signing](https://v2.tauri.app/distribute/sign/macos/), [signed updater configuration](https://v2.tauri.app/plugin/updater/).
