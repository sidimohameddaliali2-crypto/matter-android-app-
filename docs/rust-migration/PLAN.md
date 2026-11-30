# Delivery Driver — Rust migration plan

Matter Nutrition's Android delivery-driver app ("Delivery Driver", package `com.matterapp.online`, version 1.0.5 / versionCode 2) moves off Expo / React Native onto a small Rust core plus a Slint UI. The goal is a lower memory footprint on drivers' phones: no JS engine, no React Native bridge, no embedded Google Maps SDK, and no second full-frame photo decode in process.

This plan was written from a full read of `src/`, `App.js`, `plugins/`, `app.json`, `scratchpad/*.test.js`, and `src/**/*.test.js`. Statuses below start as the implementation target and are updated after the build loop.

## Original stack

| Piece | What the JS app uses |
| --- | --- |
| Runtime | Expo SDK 52, React Native 0.76.9, React 18.3.1, JS only |
| Navigation | `@react-navigation/native` 6, native stack, bottom tabs |
| State | Redux Toolkit (`deliveries`, `notifications`). Auth is React context, not Redux |
| HTTP | axios, 15s timeout, base `https://matterapp.online/api` (`app.json` `extra.apiUrl`) |
| Storage | AsyncStorage |
| Maps | `react-native-maps` with the Google provider, plus external Google Maps and 2GIS links |
| Camera / QR | `expo-camera` 16, patched by `plugins/withCameraMemoryFix.js` |
| Photos | `expo-image-manipulator` (max width 1200, JPEG quality 0.75, no base64) and `expo-media-library` |
| Location | `expo-location` (fused provider on Android) |
| Push | `expo-notifications` with EAS project `fececa62-79c5-41b4-9d2f-91a193da45e3` |
| Crash reports | `@sentry/react-native`, org `matter-nutrition`, project `react-native` |
| Styling | NativeWind / Tailwind, palette in `src/theme/matterTheme.js` |

Android permissions declared in `app.json`: `CAMERA`, `RECORD_AUDIO`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `VIBRATE`, `FOREGROUND_SERVICE`. Plugins also request notification and photo-save permissions. Package visibility queries: `com.google.android.apps.maps`, `ru.dublgis.dgismobile`.

The Google Maps key lives in `app.json` under `android.config.googleMaps.apiKey`. The Rust app does not copy it. The manifest reads `${GOOGLE_MAPS_API_KEY}` from a Gradle property / `android/local.properties` (gitignored).

## Target architecture

```
rust/                          Cargo workspace, target dir rust/target
  matter-core/                 pure Rust, host-tested, no Android deps
  matter-android/              cdylib + rlib, Slint UI, JNI shims
android/                       plain Java Gradle shell (not built on this machine)
assets/                        existing icons and logos, reused
```

### matter-core

No tokio. Dependencies: `serde`, `serde_json`, `ureq` 2 with rustls (`tls`, `json`, no default features), `thiserror`. UAE time is integer offset math (UTC+4), so `chrono` is not used.

| JS | Rust module |
| --- | --- |
| delivery objects (loose JSON) | `domain` — deliveries stay `serde_json::Value` so unknown server fields survive |
| `services/deliveryParser.js` | `delivery_parser` |
| `utils/routeProgress.js` | `route_progress` |
| `utils/uaeTime.js` | `uae_time` |
| `utils/bagId.js` | `bag_id` |
| `services/api.js` | `api` — same base URL, 15s timeout, Bearer token, 401 clears the token and runs logout only when the stored token still equals the request's session token |
| `authService`, `deliveryService`, `driverService`, `bagService`, `pushTokenService`, `notificationService` | `services` |
| `offlineSyncService.js` | `offline_sync` — key `delivery_sync_queue:<account>` or unscoped `delivery_sync_queue`, mutex in place of the promise chain, same dedupe / retry / generation rules |
| `deliveriesSlice.js`, `notificationsSlice.js` | `store` |
| `AuthContext.js` | `auth_session` — keys `token`, `authSession`, `pushToken` |
| `photoStorage.js` | `photo_storage` |
| Route Navigator state machine in `RouteNavigatorScreen.js` | `route_navigator` |
| AsyncStorage | `storage::KeyValueStore` + `FileJsonStore` |

### matter-android

Slint 1.19 with `renderer-software` and, on Android only, `backend-android-activity-06`.

Software renderer instead of femtovg: femtovg keeps a GL context and a glyph/texture atlas. The software renderer draws on the CPU and can shade a line at a time, so a form-style driver UI does not pay for a GPU framebuffer. That is the lower-memory choice on mid-range phones.

`android_main` calls `slint::android::init`. Rust owns every screen and all state. Java is a set of static bridge classes under `com.matterapp.online.bridge`, called through `jni`.

### Image compression

Proof photos are compressed in the Java bridge with `BitmapFactory` (`inSampleSize`, then a scale only if the bitmap is still wider than 1200px, then JPEG quality 75). That uses Android's existing Skia decoder and never materialises a full-resolution RGBA buffer inside the Rust `image` crate. The `image` crate is intentionally not a dependency.

The old `withCameraMemoryFix` plugin existed because expo-camera boxed every JPEG plane into a `List<Byte>`. Camera2 in the bridge copies each frame once into a reused `byte[]`.

### Map

The route screen does not embed the Google Maps SDK. That SDK is a large native heap (tiles, GL textures) and was the main reason the JS route screen had to carefully avoid remounting `MapView`. Rust still runs the same directions request, polyline progress, off-route reroute (150m, two fixes), and turn-by-turn banner. "Open in Google Maps" / 2GIS are intents. This is a deliberate memory trade, recorded in the checklist as partial for the live map canvas.

### What this machine can and cannot build

- Host: `cargo fmt`, `cargo build`, `cargo test`, `cargo clippy` for `matter-core`. `matter-android` is `cargo check`'d on the host with the winit + software-renderer features; Android entry points are `cfg(target_os = "android")`.
- NDK r30 is present at `/opt/homebrew/share/android-ndk`. `cargo ndk -t arm64-v8a build --release -p matter-android` is attempted.
- There is no JDK, Android SDK, or Gradle. `android/` is written to be built elsewhere. It is not compiled here.

## Feature parity

Statuses after the host build loop on 2026-11-30. "done" means the Rust path matches the JS behaviour that was ported and covered by `cargo test` or by the screen shell. It does not mean an APK was installed on a device.

| Feature | Status |
| --- | --- |
| Login / session restore / offline auth snapshot | done |
| 401 logout only if token unchanged | done — token removed before the handler; photo upload does not run it |
| Logout unregisters push token | done — bearer is the token read before the three keys are removed |
| Delivery list, search, status tabs, today filter (UAE, next day after 14:00) | done |
| Delivery details, address copy, maps + 2GIS links | done |
| Complete delivery (photo, QR, location, proof payload) | done — bag proof uses `is_bag_code` then `to_bag_scan_code` (`BAG_`) |
| Offline queue, dedupe, retry, per-account key, generation guard | done — empty queue string is not overwritten; missing `driverId` is the path segment `undefined` |
| Fail / retry delivery | done — failed status string is `cancelled` |
| Acknowledge change banner | done |
| Bag return (single and batch) and bag id normalization | done — invalid codes are rejected; a partial failure keeps only the failed ids |
| QR scan + manual bag code | done |
| Proof photo capture, compress 1200/0.75, gallery save, retake | partial — Java `BitmapFactory` compresses (max width 1200, JPEG 75). `PhotoBridge.saveToGallery` is not called, so the gallery copy does not happen |
| Route navigator turn-by-turn, off-route reroute | done — a stop change while driving refetches directions. The live driver location is not uploaded; the JS app never called that PUT |
| Embedded Google Map canvas | partial — instruction panel plus Google Maps and 2GIS intents. No Maps SDK |
| Dashboard stats, next stop, notifications bell | done |
| Profile and sign-out confirm | done — driver id is `driverProfile.id`, then `user.id`, then `user._id` |
| Push deep link (`deliveryId`, skip navigate on `delivery_removed`) | done — dedupe key `handledNotification` |
| Expo push token registration | partial — `POST`/`DELETE /auth/push-token` is implemented. The bridge stores a token; FCM is not linked |
| Fused location provider | partial — `LocationManager` GPS/network, same timeouts (8s completion, 12s initial, watch 4s/15m). The watch stops when the driver leaves the route screen, the route finishes, or the activity is destroyed |
| Sentry | TODO — org `matter-nutrition`, project `react-native` recorded; DSN is not copied and the SDK is not linked |
| Local "new deliveries" notification | done — count increase after the first fetch calls `show_local` |
| Runtime permissions | done — camera, location, and notifications are requested before use. `READ_MEDIA_IMAGES` is unused because the gallery is not read |
| Clipboard, vibration bridge | done — address copy uses the clipboard bridge. The JS UI never vibrates; the vibrate bridge is present and unused |
| Record audio | declared to match the old manifest; nothing records audio |

## Build results (this machine)

From `rust/` after `. "$HOME/.cargo/env"`. Profiles in `rust/Cargo.toml` are `debug = 0` for dev and size-first release (`opt-level = "z"`, `lto`, `panic = "abort"`, `strip`, `codegen-units = 1`).

| Command | Result |
| --- | --- |
| `cargo fmt --all` | ok |
| `cargo test --workspace --offline` | ok. matter-android 2 passed, matter-core 131 passed, doc-tests 0 |
| `cargo clippy --workspace --all-targets --offline -- -D warnings` | ok in 9.31s (`Finished dev profile`) |
| `cargo ndk -t arm64-v8a build --release -p matter-android` | failed. `i-slint-backend-android-activity` build.rs panics: `No Android platforms found` (`android.jar`). `/usr/bin/java` is the macOS stub ("Unable to locate a Java Runtime"). No `d8`. The NDK target `aarch64-linux-android` is installed. JDK and Android SDK were not installed. No `libmatter_android.so` |

Host `cargo build` of `matter-android` succeeded before the review fixes (`Finished dev profile` in 5.35s). The clippy run above compiles the same crates after those fixes. The release `.so` was not produced, so there is no size to report.

## Memory rationale

- Drop the Hermes/JSC heap, the React tree, and the RN bridge.
- Software-rendered Slint instead of a GPU toolkit.
- No Maps SDK in-process.
- Photo downsample happens inside BitmapFactory, which the process already links via the framework.
- One JSON file replaces AsyncStorage's SQLite/database page cache.
- Offline queue and deliveries are plain `serde_json` values, not a second normalised copy plus a JS proxy.
- Camera frames use one reused buffer. The expo-camera `List<Byte>` copy is gone.
- Dependencies stay off tokio, off chrono, and off the `image` crate.

## Build

From `rust/` after `. "$HOME/.cargo/env"`:

```bash
export ANDROID_NDK_HOME=/opt/homebrew/share/android-ndk
cargo fmt
cargo build
cargo test
cargo clippy -- -D warnings
cargo check -p matter-android
cargo ndk -t arm64-v8a -o ../android/app/src/main/jniLibs build --release -p matter-android
```

`cargo ndk` needs the NDK. The Gradle project is not built here (no JDK/SDK). On a machine with a JDK:

```bash
# android/local.properties (gitignored) — do not commit the key
# sdk.dir=/path/to/Android/sdk
# GOOGLE_MAPS_API_KEY=<the key previously in app.json>
cd android && ./gradlew :app:assembleDebug
```

## Known gaps

- No JDK, Android SDK, or Gradle on this machine, and they were not installed. `cargo ndk -t arm64-v8a build --release -p matter-android` stops in the Slint Android backend build script, which runs `javac` against `android.jar` and then `d8`. There is no `libmatter_android.so` and no APK.
- Slint 1.19's `backend-android-activity-06` hard-depends on the Skia renderer. The UI code selects `renderer-software`. On Android the backend still links Skia. That is upstream, not a feature flag in this repo.
- A worker holds the `AppStore` mutex for the whole HTTP call (15s timeout). The 401 handler does not take that lock, so it does not deadlock. Search and the today toggle take that same lock on the UI thread and wait until the request finishes.
- `publish` still clones the delivery list to draw the screen. The list is the driver's assignment (the fallback request asks for up to 5000 rows).
- Live map tiles are an external maps intent.
- Proof photos are not copied into the gallery. Compression is implemented; `saveToGallery` is not called.
- Push registration produces a real device token only after an FCM (or equivalent) sender is added. The HTTP contract (`POST/DELETE /auth/push-token`) is implemented.
- Sentry native SDK is not linked, to avoid copying the DSN into new source and to keep the binary smaller.
- `RECORD_AUDIO` remains in the manifest because the old app declared it; nothing records.
- Host builds of `matter-android` use the winit backend. The Android binary uses `backend-android-activity-06` only.

Captured from `app.json` so that Expo file can be removed: name Delivery Driver, package `com.matterapp.online`, version 1.0.5 / versionCode 2, API `https://matterapp.online/api`, EAS project `fececa62-79c5-41b4-9d2f-91a193da45e3`, Sentry org `matter-nutrition`, project `react-native`. The Google Maps key is not copied into this plan or into Rust. Put it in `android/local.properties` as `GOOGLE_MAPS_API_KEY` on a machine that builds the APK.

## Module ownership during the port

| Work | Crate path |
| --- | --- |
| Domain, parser, UAE time, bag id, route geometry, tests | `rust/matter-core/src/{domain,delivery_parser,uae_time,bag_id,route_progress}.rs` |
| API client and services | `rust/matter-core/src/api.rs`, `rust/matter-core/src/services/` |
| Storage, offline sync, store, auth session, photo files | `rust/matter-core/src/{storage,offline_sync,store,auth_session,photo_storage}.rs` |
| Route navigator logic + location bridge | `rust/matter-core/src/route_navigator.rs`, `rust/matter-android/src/platform/location.rs` |
| Camera, QR, gallery, clipboard, notifications, intents | `rust/matter-android/src/platform/` |
| Slint screens | `rust/matter-android/ui/`, `rust/matter-android/src/lib.rs` |
| Gradle, manifest, Java bridges | `android/` |
