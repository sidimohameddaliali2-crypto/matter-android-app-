# Driver offline reliability

Engineering checkpoint: 4 December 2026, Asia/Dubai. These changes prepare a testable release. They do not establish real-phone battery life or authorize a driver rollout.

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
npm ci --legacy-peer-deps --no-audit --no-fund
npm run typecheck
EXPO_PUBLIC_API_URL=http://127.0.0.1:4011/api node --require ./scripts/test-deny-network.cjs node_modules/jest/bin/jest.js --ci --runInBand --no-watchman
node scripts/verify-offline-sqlite.cjs --benchmark
```

Jest exercises real screen/service logic with native camera/location/storage adapters replaced where necessary. It cannot prove native behavior. The SQLite script uses Node 22 or newer and a real temporary database file, not the memory repository.

The default network-denied run explicitly skips the separate HTTP fixture suite. The paired backend's **Driver mobile and server contract** workflow starts disposable MongoDB and the real Express routes, then runs all mobile fixture cases with `MATTER_DRIVER_E2E_URL=http://127.0.0.1:4011`. That job fails if any fixture case is skipped. It tests native-adapter doubles over real HTTP and database transactions; its S3 object store is also isolated.

GitHub Actions also generates the native Android project and compiles a standalone APK. Its separate package is `com.matterapp.online.qa` and its name is Matter QA. `MATTER_TEST_BUILD=1` requires an explicit test API URL and rejects the live Matter host. The default CI URL is a loopback synthetic fixture, so the artifact is not a production release or an immediately usable cloud-device connection. Configure an authorized isolated staging endpoint before a remote phone trial. No production signing or publishing occurs in this workflow.

The dependent **Native driver recovery** job consumes that exact APK and a pinned backend checkout on a disposable hosted Android 16 emulator. It uses the official 16 KiB system image, requires the device to report 16,384-byte pages, and disables page-size compatibility fallback. It signs in through the real HTTP API, caches work, disconnects the API and network, restarts without clearing data, records an explicit no-bag attempt, restarts again, reconnects and checks the server acknowledgement. The stopped app's actual SQLite event ID and attempt time must match the single server receipt. The job retains screenshots, native logs, memory diagnostics and the original-versus-receipt clocks. Its synthetic server uses real MongoDB transactions and an isolated object-store adapter. This is a bounded native recovery journey, not a physical-camera or battery test.

The same 15-step journey then denies camera permission on the isolated QA package, enters the printed synthetic bag ID manually while offline, restarts with its saved draft, submits it, and restarts again with its native SQLite queue intact. Reconnecting must produce one driver-custody collection with the exact saved event ID and entry time, then remain acknowledged after another restart. Warehouse receipt, the earlier no-bag report and refund records must stay unchanged. The harness removes the ADB API tunnel as well as disabling Wi-Fi/mobile data, so localhost cannot accidentally bypass the offline step. Its SDK creation and emulator lookup share one isolated AVD directory under the hosted runner's temporary directory, outside uploaded diagnostics.

New standalone bag entries save `occurredAt` once with the event ID. QR entries use their actual stored `scannedAt`; manual entries use their first recorded entry time and never claim a camera scan. Old QR queues can recover only their stored scan clock. Older manual queues without an acquisition clock keep the original queue submission time, labelled `queue_submission`; the earlier physical collection time remains unknown. Replay does not replace either clock with reconnection time or rewrite an already accepted server receipt.

Native compatibility uses Expo 52's [documented React Native 0.77 option](https://expo.dev/changelog/2025-01-21-react-native-0.77), with React Native 0.77.3 and its matching companion libraries. This is historical compatibility, not current maintenance support: [React Native now lists 0.77 as unsupported](https://reactnative.dev/releases/overview). A maintained SDK/framework migration remains necessary for long-term support, with the fleet's minimum Android version and pending-data upgrade behavior checked first.

The guarded build plugin keeps the existing API 36 target, selects compatible Gradle/NDK settings, enables 16 KiB linking, updates the bundled ML Kit scanner and excludes the unused deprecated CRSQLite extension. Ordinary SQLite and the offline scanner model remain available. The APK gate checks actual native-library and ZIP alignment before accepting the artifact, using [Android's page-size requirements](https://developer.android.com/guide/practices/page-sizes). SDK 52's Expo Go does not run React Native 0.77; use the standalone QA build for this candidate.

The native networking modules are aligned on [OkHttp 4.12.1](https://lysine.dev/okhttp/changelogs/changelog_4x/), which contains the upstream compromised-certificate blocklist. CI retains the resolved release dependency graph and verifies the version in the actual APK, as well as its checksum. It does not replace certificate or hostname validation with custom trust logic. The upstream HTTP/2 flow-control change can increase memory use with many fast concurrent streams, so representative-device memory and provider TLS acceptance remain required.

## Dependency review checkpoint

On 4 December 2026, `npm audit --omit=dev --ignore-scripts --json` reported 105 affected package entries in the original locked dependency graph: 12 critical, 56 high, 35 moderate and two low. Removing the unused deprecated `npx`/npm subtree, pinning Axios 1.20.0, applying compatible Nanoid/cross-spawn patches and upgrading the navigation parents reduced this to 39 entries: one critical, 17 high, 20 moderate and one low. These are affected package entries, including build tooling reached through production dependencies, not unique vulnerabilities or demonstrated APK exploits.

React Navigation 7 removes the old query-string/decoder chain. Camera and QR results now explicitly return to the existing delivery screen with merged evidence; completion returns to the original worklist. Tests use the actual stack router to preserve route keys, delivery identity, original photo/scan clocks and list filters without creating a second Details screen. The real Android Metro export also passes. See the [upstream migration guide](https://reactnavigation.org/docs/upgrading-from-6.x/) for the changed return behavior.

The remaining critical finding is `tar` 6.2.1 in the Expo 52 build chain. A package-only override to patched tar 8 is incompatible with the old CLI's imports and streaming API; a synthetic template check reproduced that failure. This checkpoint is not a clean security audit or a long-term supported framework release. The maintained SDK/framework migration must resolve the obsolete build chain and repeat the software, actual APK and native recovery gates. No advisory is suppressed or described as fixed merely because it was already present in the original app.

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
