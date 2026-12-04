# Driver offline reliability

Engineering checkpoint: 4 December 2026, Asia/Dubai. This branch prepares the maintained Expo 58 stack. MC-013 engineering remains CHANGE PREPARED; the full physical stock cycle remains FINDING RECORDED. These changes do not establish real-phone battery life or authorize a driver rollout.

## What the driver can do offline

After a successful login and worklist download, the original driver can reopen the app with no connection, see the cached worklist and its age, take proof, scan bags and save actions locally. A new login, new server assignments, an uncached map route and server confirmation still require a connection. Unfinished collections from earlier days retain their original scheduled time.

A locally saved action is not a server-confirmed delivery. Pending, waiting for login, held for review and confirmed outcomes remain distinct. Reconnecting or foregrounding the app starts the original account's queue; the driver does not have to repeatedly open Deliveries. A 401 keeps the action for that driver's next successful login. A 403 or bag conflict remains visible for correction or review. No account may submit another account's proof or queue.

An actual `Collection` stop also offers **No bags available**, after the driver confirms checking the location. It records the original attempt time without inventing a scan, photo or custody movement. The screen distinguishes a saved offline report from server-confirmed completion without pickup. Existing accepted proof remains available, and a contradictory bag list cannot be submitted as a no-bag outcome.

## Storage and replay

- `worklistCache` keeps driver/date-scoped worklists and server acknowledgement receipts. A stale request cannot undo a newer acknowledgement, even after confirmed queue rows are removed.
- `offlineSyncService` writes each action before starting a network request. Stable operation IDs survive restart. Actions for one resource retain their order; a stalled resource cannot be overtaken by a later status for the same stop.
- `actionSyncScheduler` listens for network and foreground changes, uses one sender and bounded retries, observes Retry-After, and pauses action timers while the app is backgrounded. Android can suspend background execution, so immediate background sync is not promised.
- `EXPO_PUBLIC_OFFLINE_SQLITE=1` selects SQLite for initial action migration. Release default remains the legacy adapter when unset. A device that has migrated continues using SQLite after a flag-off update. Migration verifies the copy before removing the legacy data. Both adapters are regression-tested.
- SQLite uses WAL and versioned migrations. Status updates write only changed rows. Pending action and GPS queries use owner/status indexes. The disk verification script exercises actual SQLite close/reopen, migration, partial acknowledgement and account isolation.
- Original actions, photos and GPS with no known owner remain local for reconciliation. They are never automatically attributed to the next person who logs in.
- An unreadable or malformed queue blocks writes and retains its original data. Storage errors must never turn a corrupt queue into an empty queue or allow an unsaved action to be transmitted.

## Photos

The actual Camera screen uses bounded JPEG compression, with at most three passes and a 400 KiB output cap. It copies the accepted photo into private persistent storage and verifies the copy before accepting it. Capture time, actor/order binding and original GPS observation remain attached to that photo. The server upload uses its stable client ID and assigned order ID; a lost response returns the same object URL on retry. Reusing the identity with changed bytes, order or content type fails visibly.

The app no longer saves every capture and retake to the public gallery. Cleanup removes only eligible acknowledged/orphaned files; it does not discard pending proof. Cache targets are 150 MiB and 300 files. At less than 20 MiB of free storage, new capture is refused with a clear message while existing work is retained. These limits are protections, not measurements of peak native camera RAM. Declared camera provenance is not device attestation.

Cleanup checks references from every saved account and legacy draft before deleting a file. If those references cannot be read, cleanup stops. An account switch during upload retains the original file and prevents completion under the next account.

## GPS and navigation

A run is bound to its signed-in owner and driver. Native tracking is restored only for a matching active run and is stopped on logout/account switch. The task filters poor/stationary fixes and stores original observation times. The map watcher runs only while the navigator is focused and driving.

Two server contracts serve different purposes:

| Endpoint | Meaning |
| --- | --- |
| `PUT /drivers/:id/location` | Current phone position, with its original observed time. An older point cannot replace a newer live position. Server receipt time remains separate. |
| `POST /drivers/:id/locations` | Retained route history. Body is `{points:[{clientId,runId,latitude,longitude,accuracy,recordedAt,speed?,heading?}]}` with at most 100 points. Only returned `data.acknowledgedClientIds` become acknowledged locally. History ingestion never refreshes the live marker. |

A flush uploads at most three history batches. Missing/older server support backs off and retains the points. Only acknowledged GPS older than seven days is pruned. Backlog, storage pressure and recording failure have visible status. Pending history is not silently deleted to enforce an arbitrary disk quota.

Directions are cached for the exact owner, run, Dubai service date and ordered stop/pin/window set, bounded to 2 MiB and 24 hours. A changed stop or route clears old guidance immediately. Unknown connectivity uses one request and bounded backoff; explicit offline connectivity makes no new directions requests. An uncached leg shows a useful unavailable state. Route geometry is prepared once per polyline instead of recalculating trigonometry on every GPS update.

Cached route geometry does not guarantee offline base-map tiles. Google Maps may retain some previously viewed tiles, but this app does not download an offline map region. New directions, uncached map areas and changed server assignments still need connectivity.

## Matching server changes

The paired admin/backend branch is required for the complete contract:

- True `Collection` records use `POST /deliveries/:id/collect`. Older queued `/complete` requests delegate to the same guarded collection transition. Collection status, proof, bag movements, receipts and reporting share one transaction.
- Meal status updates use `PATCH /deliveries/:id/status`.
- Bag collection means driver custody. Warehouse receipt and any refund remain separate actions.
- Unknown or conflicting bag evidence creates an immutable movement review. A bag-only collection remains open and returns HTTP 409 with `bagExceptions` and `collectionOpen:true`. Food completion can return HTTP 200 with a separate bag exception. Standalone returns preserve a review receipt instead of pretending the stock moved.
- Staff see movement exceptions in Bag Operations, including unknown labels. Review notes/assignment/state are version-fenced and cannot alter custody or original evidence. An explicit corrected scan creates a new review operation while retaining the previous attempt.
- `POST /upload/delivery-photo` accepts stable `clientId` and `orderId`, uses one object key, verifies stored bytes and can repair a missing object from the original pending file.

The old admin PR 259 overlaps some contracts but conflicts with newer accepted custody rules. This work ports the needed behavior onto current main rather than merging its older policy wholesale.

## Reproducible tests without a local emulator

```sh
npm ci --no-audit --no-fund
node --test scripts/verify-build-patterns.cjs
npm run typecheck
EXPO_PUBLIC_API_URL=http://127.0.0.1:4011/api node --require ./scripts/test-deny-network.cjs node_modules/jest/bin/jest.js --ci --runInBand --no-watchman
node scripts/verify-offline-sqlite.cjs --benchmark
```

Use Node 22.13 or newer on the 22 line, or a supported Node 24/26 release. Jest exercises real screen/service logic with native camera/location/storage adapters replaced where necessary. React Native Testing Library 14 and Test Renderer 1.3 use explicit asynchronous rendering, input and cleanup for React 19.3. Existing identity, evidence-clock and queue assertions are retained. These tests cannot prove native behavior. The SQLite script uses a real temporary database file, not the memory repository.

The default network-denied run explicitly skips the separate HTTP fixture suite. The paired backend's **Driver mobile and server contract** workflow starts disposable MongoDB and the real Express routes, then runs all mobile fixture cases with `MATTER_DRIVER_E2E_URL=http://127.0.0.1:4011`. That job fails if any fixture case is skipped. It tests native-adapter doubles over real HTTP and database transactions; its S3 object store is also isolated.

GitHub Actions also generates the native Android project and compiles a standalone APK. Its separate package is `com.matterapp.online.qa` and its name is Matter QA. `MATTER_TEST_BUILD=1` requires an explicit test API URL and rejects the live Matter host. The default CI URL is a loopback synthetic fixture, so the artifact is not a production release or an immediately usable cloud-device connection. Configure an authorized isolated staging endpoint before a remote phone trial. No production signing or publishing occurs in this workflow.

The dependent **Native driver recovery** job consumes that exact APK and a pinned backend checkout on a disposable hosted Android 16 emulator. It uses the official 16 KiB system image, requires the device to report 16,384-byte pages, and disables page-size compatibility fallback. It signs in through the real HTTP API, caches work, disconnects the API and network, restarts without clearing data, records an explicit no-bag attempt, restarts again, reconnects and checks the server acknowledgement. The stopped app's actual SQLite event ID and attempt time must match the single server receipt. The job retains screenshots, native logs, memory diagnostics and the original-versus-receipt clocks. Its synthetic server uses real MongoDB transactions and an isolated object-store adapter. The API 36 recovery and upgrade fixtures both use 4 GiB after the earlier 2 GiB fixture [killed the foreground app under OS memory pressure](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/runs/47321907378). Host and emulator memory records are retained. This is a bounded native recovery journey, not a physical-camera, phone-memory or battery acceptance result.

The same 15-step journey then denies camera permission on the isolated QA package, enters the printed synthetic bag ID manually while offline, restarts with its saved draft, submits it, and restarts again with its native SQLite queue intact. Reconnecting must produce one driver-custody collection with the exact saved event ID and entry time, then remain acknowledged after another restart. Warehouse receipt, the earlier no-bag report and refund records must stay unchanged. The harness removes the ADB API tunnel as well as disabling Wi-Fi/mobile data, so localhost cannot accidentally bypass the offline step. Its SDK creation and emulator lookup share one isolated AVD directory under the hosted runner's temporary directory, outside uploaded diagnostics.

A separate **Android API 24 driver smoke** job uses the same APK on an Android 7, x86_64, 4 KiB image with a declared 2 GiB emulator fixture. It repeats the ten login, cached-work, offline no-bag, restart and acknowledgement stages against the same pinned backend. The actual APK must declare minimum API 24, and all ten steps must pass without skips. Host/emulator memory evidence, the image fingerprint and APK hash are retained. This is an oldest-OS compatibility check; it neither replaces the Android 16 / 16 KiB journey nor certifies a physical 2 GiB phone.

New standalone bag entries save `occurredAt` once with the event ID. QR entries use their actual stored `scannedAt`; manual entries use their first recorded entry time and never claim a camera scan. Old QR queues can recover only their stored scan clock. Older manual queues without an acquisition clock keep the original queue submission time, labelled `queue_submission`; the earlier physical collection time remains unknown. Replay does not replace either clock with reconnection time or rewrite an already accepted server receipt.

## Supported stack and pending-data upgrade

The frozen checkpoint `79ee45872c472972b7df5fe02e87e4a76626cb0b` used Expo 52 / React Native 0.77.3. Its actual QA APK passed the 44-library native-layout gate and packaged OkHttp 4.12.1 gate. That is a reproducible upgrade baseline, not evidence that its obsolete framework is still maintained. [React Native lists 0.77 as unsupported](https://reactnative.dev/releases/overview).

This branch pins Expo 58.1.1, React Native 0.88.1, React 19.3.0 and the native-module versions in Expo's reviewed compatibility bundle. RN 0.88 is actively supported at this checkpoint. SDK 57 / RN 0.86 is already at the end of its support cycle, so it is not the destination. [Expo's SDK matrix](https://docs.expo.dev/versions/latest/) retains **Android 7 / API 24** as the minimum. Compiling against API 37 and targeting API 36 does not require drivers to have those Android versions.

The generated supported project uses AGP 9.2.1, Gradle 9.4.1, Java 17 and the supported RN NDK 27.1.12297006. The Gradle distribution has its official SHA256 pinned. The [New Architecture](https://docs.expo.dev/guides/new-architecture/) is required and enabled; the old opt-out is removed. Release R8 optimization remains enabled. Reanimated/Worklets use the SDK's Babel configuration, and the app has the required gesture root. Tailwind 3.3.2, NativeWind 2.0.11, Redux Toolkit 2.11.0 and React Redux 9.2.0 are explicitly retained from the tested checkpoint to avoid unrelated styling/state changes.

CI installs the stable `platforms;android-37.0` package and build tools 37.0.0 with Android command-line tools 24.0, pinned to official archive `17093898`. These exact names come from [Google's SDK repository](https://dl.google.com/android/repository/repository2-3.xml). The earlier setup failed before compilation because it requested the unavailable `platforms;android-37` name with the action's old default tools; no preview channel, Android minimum or target change is used to resolve that setup failure.

The old SDK 52 AGP, dev-menu, ML Kit and CRSQLite workarounds are removed. SDK 58 already provides efficient camera byte copying and the bundled offline ML Kit 17.3.0 scanner. Its remaining camera lifecycle patch releases only that view's bound use cases and removes its Activity observer. NDK r27 source builds retain the documented 16 KiB linker flags. The unchanged strict APK gate checks every packaged native library, ELF layout, ZIP alignment and official `zipalign` results under [Android's page-size requirements](https://developer.android.com/guide/practices/page-sizes).

The [first optimized supported APK](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/runs/47329071337) compiled and passed all 66 native-library layout checks, but native startup exposed an erased reflection constructor in WorkManager's Room database. Its selected Room 2.5.0 and WorkManager 2.9.1 rules keep the class names without the no-argument constructors that [R8 full mode requires explicitly](https://r8.googlesource.com/r8/+/refs/heads/main/compatibility-faq.md). The release adds narrow constructor keeps for `WorkDatabase_Impl`, `ArrayCreatingInputMerger` and `OverwritingInputMerger`, while optimization remains enabled. CI checks these constructors in the actual APK's DEX, retains the R8 mapping/configuration, and still requires the native startup and recovery journeys. No database version, schema, path, background-task policy or data migration changes with this fix.

RN 0.88.1 still declares the OkHttp 4.x family. The application therefore retains the enforced [OkHttp 4.12.1](https://lysine.dev/okhttp/changelogs/changelog_4x/) BOM, which contains the upstream compromised-certificate blocklist. Maven Central publication of the BOM, core and URLConnection artifacts was verified. CI retains the actual resolved release modules and checks the version and SHA256 of the actual APK; a new build must pass those checks again. There is no custom trust-manager or hostname-verifier override. Upstream HTTP/2 flow-control changes can increase memory with many fast concurrent streams, so representative-device memory and provider TLS acceptance remain required.

Existing storage operations import the documented [`expo-file-system/legacy`](https://docs.expo.dev/versions/latest/sdk/filesystem-legacy/) entry point. Root-level deprecated legacy methods would throw in SDK 58. Photo transfer uses the supported modern `File(existingUri).createUploadTask()` API, described below, while keeping the original file and storage paths. The migration does not change the following data identities:

| Persisted data | Retained identity and location |
| --- | --- |
| App identity | Production package `com.matterapp.online`; isolated QA package `com.matterapp.online.qa`; app version 1.0.5 and Android version code 2. No production signing changes. |
| Session and notification state | Existing `token`, `authSession`, `pushToken` and `handledNotification` keys. Owner identity remains the existing account/driver pair. |
| Legacy/account queues | `delivery_sync_queue` and `delivery_sync_queue:<account>`, with original operation IDs and occurrence clocks. Unscoped entries are not assigned to a new account. |
| Queue migration markers | `offline_action_queue_storage` and `offline_queue_migrated:<queue-key>`, including SQLite discovery after a flag-off update. |
| Worklists and acknowledgement journal | `driver_worklist:v1:` and `driver_worklist_receipts:v1:` with the same owner/driver key encoding and revision ordering. |
| Bag drafts | `bag_return_draft:v1:` with the same owner key, bag identity, acquisition method and recorded time. |
| Accepted photo selection | `delivery_photo_selection:` with the same actor/order binding and client photo ID. |
| Photo files | Private Android `files/delivery-photos/`; the legacy document-directory API resolves to the same app `filesDir` in both stacks. Original stored URIs and filenames are retained. |
| SQLite | `files/SQLite/matter-offline.db`; WAL and the existing migrations through `user_version=3`. Tables `gps_points`, `outbox`, `run_stops`, `photos` and `app_meta` are unchanged. |
| Route/run state | `matter.route-directions.v1`, `active_run_id` and existing owner-scoped GPS status metadata. Recorded GPS coordinates and observation times are unchanged. |

The SDK 58 template's public debug keystore is byte-identical to the checkpoint template. That source comparison is not final APK signing evidence. CI retains actual APK signer, package, minimum API and target API reports. The dependent **Native in-place upgrade retention** job requires the fixed checkpoint APK SHA256 `affed7e3bd75e097595ce754c54c0f7d66bb360d5b9d3f4a498ac66af82be387`, compares actual signer certificates, and installs the same-run supported APK with `adb install -r`. It never substitutes an expired baseline or uninstalls or clears app data. Its 14 required stages create real offline no-bag work and a manual bag draft, then use a clearly synthetic JPEG and historical GPS row to check storage recovery. Both runtimes must read the pending evidence. The candidate must retain the application UID, database paths/schema, proof bytes, account ownership, event IDs and original clocks, then produce exactly one receipt per action after reconnect. Stopped-process fixture writes preserve Unix ownership and the app's SELinux context. These fixtures do not establish physical camera capture or location acquisition.

This is a one-time SDK 58 migration gate for [PR #6](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/pull/6). It runs on every revision of that PR, with all 14 stages and artifact/signature/receipt checks required. Its [retained baseline artifact](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/runs/47318195476) expires on 18 December 2026; if it is missing, this migration gate fails. Unrelated future PRs and main-branch pushes do not run this fixed-baseline upgrade job. The ordinary API 36 recovery and API 24 smoke jobs continue on every PR and main-branch push. A future framework upgrade must first record a reviewed baseline source, retained APK hash and signer, then explicitly scope its in-place upgrade gate to that migration; an expired APK must never be silently replaced.

The [retained run 47340516044](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/runs/47340516044) built APK SHA256 `b63e124b23b9de748d2544a54f789b2560f671f1ee2b4877135e7460606f0e86`, passed all 66 native-library layout checks, the packaged HTTP and reflection-constructor checks, and all 15 Android 16 recovery steps without skips. Its software job passed 370 tests, type checking, five build-pattern cases and actual disk-SQLite recovery; the ten opt-in HTTP cases passed separately in the paired backend workflow.

That run also exposed two independent gaps. Android 7's keyboard preparation passed, but its symbolic visibility output needed an API-specific reader that still requires the observed keyboard to be hidden. The upgrade journey passed its first nine steps, including the original application's read of the synthetic evidence and in-place installation with the same UID and retained bytes. Returning to the cached worklist then exposed overlapping focus/return refreshes: the older request was incorrectly presented as a driver error. The candidate classifies only same-account superseded requests as silent cancellations while retaining real permission, storage and account-change errors. The failed receipts remain evidence; they are not counted as complete journeys.

The later [run 47357351420](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/runs/47357351420) passed the APK gates, all 15 API 36 recovery stages and all ten API 24 stages. Its upgrade preserved the original pending evidence and passed 11 stages, then failed the original-photo receipt check. The native exception was not retained. A separate reproduction using the installed Expo 58 FormData implementation confirms that it rejects the uploader's old React Native `{uri,name,type}` file part before HTTP; the previous mocked-fetch bridge did not exercise that boundary.

The candidate replaces that transfer with the public [File upload task](https://docs.expo.dev/versions/v58.0.0/sdk/filesystem/#createuploadtaskurl-options). It streams the original private file natively with the same actor token, order and stable photo ID, keeps the 30-second cancellation limit, releases the task, and checks HTTP status and response content before accepting a receipt. It does not copy the whole image into a JavaScript multipart buffer, replace the file, change its acquisition clock or alter global fetch. The installed file-system version is 58.0.16. Focused tests exercise the actual framework converter and public upload wrapper; the bridge replaces only the native I/O boundary with isolated real HTTP. The complete native upgrade must still confirm the original bytes and exactly one server receipt. Failed reconnect checks retain synthetic server and stopped queue diagnostics instead of discarding the last observed state.

The same API 24 screenshots exposed system navigation buttons overlapping the app's bottom-tab labels, whose accessibility bounds were clipped to zero. The fixed tab-bar height and padding had overwritten the navigation library's safe-area handling. The candidate adds the observed bottom inset to both total height and content padding, preserves the camera/QR hide-and-return behavior, and reserves label space for system font scaling. A settled native tab screen must expose all five labels with positive bounds inside their matching clickable targets and observed QA content bounds. An observed system navigation region is checked when available; missing region evidence is recorded as unavailable, not invented. The retained bad API 24 hierarchy is a negative regression case. Passing the earlier data journey does not establish acceptance of the corrected layout.

Use the matching [Driver reliability Actions run](https://github.com/sidimohameddaliali2-crypto/matter-android-app-/actions/workflows/bag-integrity.yml), APK hash and pinned backend revision for current acceptance. All 15 recovery, ten API 24 and 14 upgrade steps must pass without skips on the candidate, together with the compiled backup-policy and native label-bounds gates. Physical camera, locked-screen GPS, battery, low-memory, actual production-signed update and provider checks remain separate acceptance gates. The fleet trial must record the actual installed release/package/signing identity, intended SQLite flag and migration cohort, accepted owner/date/device scope, fallback preserving unsent work, success measure and release approval. Never uninstall or clear app data to repair a queue.

## Dependency review checkpoint

On 4 December 2026, the original locked graph's `npm audit --omit=dev --json` reported 105 affected package entries: 12 critical, 56 high, 35 moderate and two low. The frozen SDK 52 checkpoint reduced this to 39 entries: one critical, 17 high, 20 moderate and one low. Its remaining critical entry was `tar` 6.2.1 in the old Expo build chain. A tar-8-only override was incompatible with that CLI and was not shipped.

The initial supported SDK 58 graph reported six moderate entries through Expo fingerprinting and Sentry's build plugins. Reviewed parent-scoped overrides now select `minimatch` 11.0.8 for Expo fingerprinting, and `glob` 14.0.6 with `minimatch` 11.0.8 for Sentry. The exact final lock's `npm audit --omit=dev --json` reports **zero affected entries in every severity**. No advisory is suppressed, and no suggested framework downgrade is applied. This is a dated dependency-database result, not a claim that all app behavior is secure.

The build-pattern gate exercises the actual Expo and Sentry caller modules, checks their exact reviewed versions, preserves ignored and retained files, verifies absolute source-map matching and rejects the reported pattern amplification case. It passes on the local Node 24 runtime and is retained in Node 22 CI. Clean native-project generation and Android Metro export also exercise the patched build graph.

Axios remains pinned to 1.20.0, the unused obsolete `npx`/npm subtree stays removed, and React Navigation 7 removes the old decoder chain. Camera and QR results explicitly return to the original delivery route with merged evidence; completion returns to the original worklist. Tests use the actual stack router to preserve route keys, delivery identity, original photo/scan clocks and list filters without adding a second Details screen. See the [Navigation 7 migration guide](https://reactnavigation.org/docs/upgrading-from-6.x/).

## Android backup and transfer exclusions

On 4 December 2026, the actual QA APK with SHA256 `63a50fc9ab2a9709dc52187fcfeb2bc9f8d1fad28ac574f78a06d7fa7cc83996` declared `allowBackup=true` and no effective backup rules or custom backup agent. Its normal application databases and files, including the AsyncStorage session, were eligible under Android's defaults. This is evidence of a configuration gap, not evidence that a backup or disclosure occurred.

The candidate explicitly sets Expo's `android.allowBackup=false`. The build plugin also generates legacy full-backup exclusions and separate Android 12+ cloud-backup and device-transfer exclusions for all nine documented app-data domains, including device-protected storage and app-owned external files. [Android documents the default inclusion rules and the manufacturer-dependent device-transfer exception to `allowBackup=false`](https://developer.android.com/identity/data/autobackup); [Expo supports the explicit backup setting](https://docs.expo.dev/versions/v58.0.0/config/app/#allowbackup).

This changes only backup eligibility. It does not move, delete, encrypt or migrate tokens, queues, photos or databases, and it keeps the same package, signing and storage paths. Pending evidence remains on the original installation for normal restart and same-package update recovery. It is deliberately excluded from OS backup and device cloning; a lost or wiped phone cannot recover that unsynced evidence through this mechanism. Existing backups are not deleted by this change.

The APK gate resolves the compiled manifest's actual resource IDs, checks every packaged XML configuration and records the APK and rule hashes. A safe but unreferenced XML file cannot satisfy it. The gate rejects custom backup agents or newly configured transfer protocols for review. Android 16 QPR2's separate cross-platform protocol requires verified iOS bundle/team mapping; this app does not configure that protocol, and the change does not invent those identities. The verified scope is Android cloud-backup and device-transfer exclusion packaging. Manufacturer-specific physical transfer behavior, native recovery and operational approval remain separate acceptance gates.

## Controlled performance evidence

| Workload | Before | Candidate | What this establishes |
| --- | --- | --- | --- |
| 120 GPS updates over ten simulated minutes after a route request failure | 61 directions requests | At most 6; zero when explicitly offline | Fewer redundant network requests. |
| Same route fixture, 120 GPS projections | 18,000 trigonometric calls | 75, identical projected distance | Less repeated geometry work. |
| 500 pending actions in SQLite, 40 status updates | 40,000 changed SQLite rows | 40 | Less database write amplification. |
| Saving 20 bag returns locally | Previously waited on each network attempt | 44 ms in one container run, no HTTP wait | Driver acknowledgement is independent of network latency. |

These are controlled software measurements. They do not establish 100-times overall speed, battery percentage, native frame rate or performance on a particular phone. Retain a comparable release/device/workload baseline before making those claims.

## Device and operational acceptance

Use a low-memory Android and an Android version representative of the fleet, through a browser-accessible real-device service or a staff test phone. A cloud machine can handle native build/test work without installing an emulator on Jacob's laptop.

1. Log in and download a synthetic worklist, then disable connectivity. Capture a photo and scan real test labels. Kill and reopen the app; confirm the original evidence and worklist survive.
2. Reconnect, including a connection lost just after server commit. Confirm one collection/custody event and one photo URL, with original capture time and a separate server receipt time.
3. Repeat with expired login, a different account, reassignment, unknown/duplicate labels and corrected scans. Confirm unresolved collections stay open and staff can review the evidence.
4. Lock the screen and test Battery Saver/Doze, process death, phone reboot, permission denial/revocation and End Run with pending GPS. Force-stop is distinct from ordinary process death; Android may require explicit reopening before scheduled work resumes.
5. Measure startup, capture-to-preview, save latency, map frame rate, heap after repeated camera cycles, disk growth, GPS backlog and battery over a representative route. Compare the same device, route, brightness/network and release configuration. Check thermal behavior and low-storage recovery.
6. Install an update with a pending action and test SQLite flag-off recovery. Keep an app/server fallback that preserves pending evidence; never tell drivers to clear app data or uninstall to resolve a queue problem.

For Matter, maintain MC-013 in the existing Change Register. A prepared APK or passing test is not READY FOR TRIAL without a named owner, date, scope, prerequisites and approval. The independently documented obsolete production collection timer also remains a separate deployment/host-operation gate; app code changes do not retire it.
