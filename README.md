# Delivery Driver

Android app for Matter Nutrition drivers. Package `com.matterapp.online`, version 1.0.5 (versionCode 2). The UI is [Slint](https://slint.dev/). The delivery rules, offline queue, and HTTP client are Rust. Java is a thin Android shell: camera, QR, location, notifications, and photo compression.

The API base is `https://matterapp.online/api`.

## Layout

```
rust/matter-core/      domain, HTTP, storage, offline queue, store (no Android)
rust/matter-android/   Slint screens and JNI bridges
android/               Java/Gradle shell. It does not run cargo
assets/                icons and logos
docs/rust-migration/   plan and parity checklist
```

Proof photos are compressed in Java with `BitmapFactory` (max width 1200, JPEG quality 75). The route screen does not embed the Google Maps SDK. Directions and the turn-by-turn banner stay in the app. "Open in Google Maps" and 2GIS are intents.

## Host checks

```bash
. "$HOME/.cargo/env"
cd rust
cargo fmt --all
cargo test --workspace --offline
cargo clippy --workspace --all-targets --offline -- -D warnings
```

On this migration, that test run passed 2 tests in `matter-android` and 131 in `matter-core`. Clippy with `-D warnings` passed.

## Android library

The release library is `libmatter_android.so`. Slint's Android backend compiles a small Java helper, so this step needs a JDK and an Android SDK (`android.jar` and `d8`) as well as the NDK. This machine has the NDK and the `aarch64-linux-android` rustc target. It does not have a JDK or an Android SDK, so the `.so` was not produced here.

On a machine that has them:

```bash
. "$HOME/.cargo/env"
export ANDROID_NDK_HOME=/opt/homebrew/share/android-ndk
export ANDROID_HOME=/path/to/Android/sdk
cd rust
cargo ndk -t arm64-v8a build --release -p matter-android
```

The `.so` lands at `rust/target/aarch64-linux-android/release/libmatter_android.so`. To package it, pass `-o ../android/app/src/main/jniLibs` (that path is relative to `rust/`).

## APK

`android/` is a plain Gradle project (AGP 8.7.2, Gradle 8.11.1, minSdk 26, compile/target 36). The wrapper jar is not in the repo. On a machine with a JDK and the Android SDK, generate the wrapper or use a local Gradle 8.11.1, then:

```bash
# android/local.properties (gitignored)
# sdk.dir=/path/to/Android/sdk
# GOOGLE_MAPS_API_KEY=<key>
cd android
gradle :app:assembleDebug
```

Gradle does not compile Rust. Copy the `.so` into `android/app/src/main/jniLibs` first. `minifyEnabled` is off so the JNI class names stay stable. Sentry is not linked. There is no FCM sender in this repo; push HTTP is implemented and the device token stays empty until a sender calls `NotifyBridge.setToken`.

## Gaps

See `docs/rust-migration/PLAN.md` for the parity checklist and the build log summary. The live map is an instruction panel plus an external maps intent. Gallery save of proof photos is not wired. The store mutex is held across HTTP, so a UI action that needs the store waits for the request.
