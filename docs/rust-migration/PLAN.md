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

| Feature | Status |
| --- | --- |
| Login / session restore / offline auth snapshot | TODO |
| 401 logout only if token unchanged | TODO |
| Logout unregisters push token | TODO |
| Delivery list, search, status tabs, today filter (UAE, next day after 14:00) | TODO |
| Delivery details, address copy, maps + 2GIS links | TODO |
| Complete delivery (photo, QR, location, proof payload) | TODO |
| Offline queue, dedupe, retry, per-account key, generation guard | TODO |
| Fail / retry delivery | TODO |
| Acknowledge change banner | TODO |
| Bag return (single and batch) and bag id normalization | TODO |
| QR scan + manual bag code | TODO |
| Proof photo capture, compress 1200/0.75, gallery save, retake | TODO |
| Route navigator turn-by-turn, off-route reroute | TODO |
| Embedded Google Map canvas | partial — replaced by instruction panel + maps intent |
| Dashboard stats, next stop, notifications bell | TODO |
| Profile and sign-out confirm | TODO |
| Push deep link (`deliveryId`, skip navigate on `delivery_removed`) | TODO |
| Expo push token registration | partial — bridge stores a token; Expo's token service is not available outside Expo. FCM is not linked (no `google-services.json` in the repo) |
| Fused location provider | partial — `LocationManager` GPS/network, same timeouts (8s completion, 12s initial, watch 4s/15m) |
| Sentry | TODO — org `matter-nutrition`, project `react-native` recorded; DSN is not copied into new files |
| Local "new deliveries" notification | TODO |
| Runtime permissions | TODO |
| Clipboard, vibration bridge | TODO |
| Record audio | declared to match the old manifest; the JS UI never records audio |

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

- No JDK/SDK/Gradle on the build machine, so the APK is not produced here.
- Live map tiles are an external maps intent.
- Push registration produces a real device token only after an FCM (or equivalent) sender is added. The HTTP contract (`POST/DELETE /auth/push-token`) is implemented.
- Sentry native SDK is not linked, to avoid copying the DSN into new source and to keep the binary smaller.
- `RECORD_AUDIO` remains in the manifest because the old app declared it; nothing records.
- Host `cargo check` of `matter-android` uses the winit backend. The Android binary uses `backend-android-activity-06` only.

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
