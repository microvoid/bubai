# Bubai Mobile (`@bubai/mobile`)

Expo + React Native mobile client for Bubai (iOS & Android), pairing `agentes-chat`-inspired chat infrastructure with Buzz Mobile's visual design tokens and Botmux terminal/approval workflows.

## Local Development

```bash
# From repository root
pnpm install

# Start Metro bundler
pnpm --filter @bubai/mobile start

# Build & run on iOS Simulator
pnpm --filter @bubai/mobile ios

# Build & run on Android Emulator
pnpm --filter @bubai/mobile android
```

Set `EXPO_PUBLIC_SERVER_URL` to point to your Bubai server (defaults to `http://127.0.0.1:4000` on iOS Simulator and `http://10.0.2.2:4000` on Android Emulator), or change it inside **Settings → Bubai Server**.

## Release & Distribution Notes

### GitHub Actions CI TestFlight release（推荐）

Push an `ios-v<version>-<build>` tag pointing to `origin/main` (for example `ios-v1.0.0-26`) via SSH to automatically trigger [.github/workflows/mobile-ios-testflight.yml](../../.github/workflows/mobile-ios-testflight.yml) under the `mobile-ios-release` GitHub Environment. The `macos-latest` runner performs Expo iOS prebuild, CocoaPods install, manual Apple Distribution signing & Xcode archive/IPA export, IPA verification, `xcrun altool` upload, and App Store Connect polling until the build reaches `processingState=VALID` and is assigned to **Bub AI Internal** (`internalBuildState=IN_BETA_TESTING`), without touching any local OS keychain. See [DEPLOY.md](../../DEPLOY.md) for the exact tag/push commands, `gh run list` lookup, and the list of required `mobile-ios-release` environment Secrets and Variables.

### General build & signing notes

- **Local builds** (`expo prebuild --platform ios` / `expo prebuild --platform android`, simulator/emulator runs, and Hermes bundle export) require **zero** external credentials.
- **TestFlight / App Store** has separate build/signing and upload steps: producing a distribution IPA requires Apple signing credentials; uploading an already signed IPA can use an App Store Connect API Key without an Xcode account session.
- **Play Store / Signed Release APK (`eas build --profile preview --platform android`)** requires an Android upload keystore when distributing outside local debug builds.

### Existing local TestFlight upload workflow

The previously successful uploader uses the shared team configuration at `~/Projects/github/snapmemos/.release/signing/app-store-connect.json`, outside this repository. Its fields are `keyId`, `issuerId`, `privateKeyPath`, `role`, and `teamId`; keep their values and the private key out of logs and source control. A missing Xcode account session does not establish that this API configuration is missing or invalid.

1. Inspect the signed IPA's bundle ID, version, and build number, then query App Store Connect for that exact build before uploading. If it already exists, inspect its processing status instead of uploading a duplicate.
2. The known local reference scripts are `upload.py` and `asc-build.py` in `~/Library/Caches/Codex/BubaiTestFlight/build-23-0b9ceb2/`. They contain fixed build/version guards and previous-build references: copy and adapt them to the intended release before use; do not run the Build 23 scripts unchanged for another build.
3. Set `API_PRIVATE_KEYS_DIR` to the parent directory of `privateKeyPath` (the file must be named `AuthKey_<keyId>.p8`). The uploader runs `xcrun altool --upload-package <IPA> --api-key <keyId> --api-issuer <issuerId> --output-format json`, using values loaded from the configuration. It can first validate the IPA with `--validate-app`.
4. Confirm Apple's upload receipt, then wait for the exact build to report `processingState=VALID`. Verify membership in the intended **Bub AI Internal** group and `internalBuildState=IN_BETA_TESTING` before reporting that testers can install it. An exported IPA or an upload receipt alone is not that verification.

Uploading a pre-signed IPA through this API workflow requires no OS keychain inspection or modification. The repository's [no-keychain restriction](../../docs/team/PROJECT_CONTEXT.md) still applies; this upload workflow does not authorize keychain access for building or signing. Report archive/signing failures separately from upload authentication failures.

### Native E2E

For the 22 numbered interaction groups, boot a test simulator/emulator with the Bubai development build installed. Run `pnpm install --frozen-lockfile` and `pnpm -r --filter @bubai/auth... build` from the repository root. Start Metro from the checkout under test in `apps/mobile` with `pnpm exec expo start --dev-client --localhost --port 8081 --clear`. Restart Metro after changing app code if it is running in CI mode, which disables file watching. With Maestro, Java, Xcode (iOS) or adb (Android) in your path, run:

```sh
bun run test:e2e:native ios "$SIMULATOR_ID"
bun run test:e2e:native android "$ANDROID_SERIAL"
```

Each invocation starts fresh local fixture services for the selected device, prepares the real login mailbox, community, members, gateway and test image, then runs groups 01–22 in order. Group 01 clears that development app's local data. Each group writes its own JUnit report and native failure artifacts under the printed output directory. Set `NATIVE_OUTPUT_DIR` to keep reports in a particular directory and `MAESTRO_BIN` or `ADB` for tools installed outside your path.

Run `bun tests/native/fixtures.ts` from the repository root to start two disposable servers with separate databases. The fixture prints the Maestro environment values. Copy the archived channel ID and both fault-proxy URLs into the shell variables used below. Start a fresh fixture for each full run so that roster changes from an earlier run do not affect the invitation flow. Port 4291 serves the open workspace and port 4292 serves the signed-in workspace.

Build the development app with its native dependencies, install it on a test simulator, and start Metro with `EXPO_PUBLIC_SERVER_URL=http://127.0.0.1:4291`. Run the UI flows from the repository root:

```sh
maestro --device "$SIMULATOR_ID" test \
  -e OPEN_SERVER=http://127.0.0.1:4291 -e AUTH_SERVER=http://127.0.0.1:4292 \
  -e TEST_EMAIL=native-ui@example.test -e TEST_PASSWORD=Demo-password-1234 \
  -e FAULT_SERVER="$FAULT_SERVER" -e AUTH_FAULT_SERVER="$AUTH_FAULT_SERVER" \
  -e ARCHIVED_CHANNEL="$ARCHIVED_CHANNEL" apps/mobile/e2e/*.yaml
```

The two loopback proxies can interrupt WebSockets while a channel or thread is open and return a 503 or 401 during session recovery. They operate only on the disposable servers.

For an Android emulator, install the development APK and use `adb reverse tcp:PORT tcp:PORT` for Metro, the fixture servers, and both printed proxy ports before running Maestro against its serial.

The HTTP and WebSocket regressions also run as part of `bun run test:e2e`. Terminating the fixture process removes its temporary databases.

Push-enabled builds use the EAS project ID in `EXPO_PUBLIC_EAS_PROJECT_ID` and the project's APNs or FCM credentials. The server sends through Expo Push Service. Set `EXPO_ACCESS_TOKEN` when the project requires enhanced push security.

To test foreground and cold-start notification taps on iOS, start the workspace fixture above. Set `SIMULATOR_ID`, `DISCUSSION`, and `ROOT_MESSAGE` to the simulator and the fixture's seeded IDs. Grant the dev app notification permission and run:

```sh
bun tests/native/notification-fixture.ts
# In another shell, use the URL printed by the notification fixture.
maestro --device "$SIMULATOR_ID" test -e OPEN_SERVER="$OPEN_SERVER" \
  -e NOTIFICATION_SERVER="$NOTIFICATION_SERVER" tests/native/notification-taps.yaml
```

This delivers notifications through the simulator operating system using `simctl push`. Production delivery also requires provider credentials.

For cross-community taps, export the strict fixture's `AUTH_SERVER`, `TEST_EMAIL` and `TEST_PASSWORD` in addition to the simulator and fixture IDs above. The relay seeds two communities and a reply visible only in the target community.

```sh
bun tests/native/notification-fixture.ts --cross-community
# In another shell, use ORG_A and NOTIFICATION_SERVER printed by this relay.
maestro --device "$SIMULATOR_ID" test -e OPEN_SERVER="$OPEN_SERVER" -e AUTH_SERVER="$AUTH_SERVER" \
  -e TEST_EMAIL="$TEST_EMAIL" -e TEST_PASSWORD="$TEST_PASSWORD" \
  -e ORG_A="$ORG_A" -e NOTIFICATION_SERVER="$NOTIFICATION_SERVER" tests/native/notification-cross-community.yaml
```
