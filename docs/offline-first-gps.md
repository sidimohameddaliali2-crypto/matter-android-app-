# Offline-first GPS

Cheap Android phones were crashing, losing GPS, and dying before the end of a shift. The app stayed on Expo. No Rust.

## What was wrong

- The offline queue was one JSON array in AsyncStorage. Every status change rewrote the whole array, and a large queue sat in memory.
- Route tracking used a foreground `watchPositionAsync` at 4 seconds / 15 meters and stopped when the navigator blurred. The trail was not stored, so a locked phone or a dead process lost the run.
- Completion photos were resized to 1200px at JPEG 0.75, which is still large on a low-RAM camera pipeline.
- Sentry was initialized with a DSN in source and `tracesSampleRate: 1.0`, so every session sent performance traces.
- There was no local copy of today's stops, so airplane mode mid-run had nothing to show once Redux was empty.

## What changed

- `src/offline/db.ts` opens `matter-offline.db` with `expo-sqlite` (WAL, `user_version` migrations). Tables: `gps_points`, `outbox`, `run_stops`, `photos`, plus `app_meta` for the active run id and sync backoff. Tests use `MemoryOfflineRepository`.
- Background location is registered from `App.js`. Starting a route binds the run to the signed-in account and driver. A run becomes active after native tracking starts. Restart restores a matching run, and logout or switching drivers stops it. The task writes eligible fixes directly to SQLite and filters out fixes worse than 100 m or stationary fixes under 10 m and 60 s.
- The navigator's own watch is map-only now: 5 seconds / 25 meters, and only while that screen is focused and the phase is driving.
- `src/offline/syncEngine.ts` is single-flight. It sends outbox rows in batches of 20, sequentially, with exponential backoff and jitter (base 5 seconds, cap 15 minutes). HTTP 408, 429, and 5xx retry. Other 4xx are marked `failed`, matching `isRetryableError`. A response with no status stops the batch so an offline radio is not hammered.
- Each flush can send the signed-in driver's newest position to `PUT /drivers/:id/location`. The app records that live update separately from the historical trail. Unacknowledged points stay on the phone, including older points that previous builds skipped. GPS and photos saved by an older build without an owner stay local.
- Sync runs when the app becomes active, every 60 seconds while a run is active, and after a new outbox or photo enqueue. `@react-native-community/netinfo` is not installed; the timer plus backoff is the offline check.
- `EXPO_PUBLIC_OFFLINE_SQLITE` controls initial migration of the action queue. Development defaults on and release defaults off. Once migrated, the app continues reading SQLite after a flag-off update. Startup also checks for SQLite-only actions left by an earlier build. Migration verifies copied actions before removing the AsyncStorage copy.
- Starting a route prefetches `GET /deliveries/driver/today` into `run_stops`. The cache can be read through `loadCachedStops(runId)`. The navigator does not restore its UI from this cache after a cold start.
- The offline photo pipeline compresses toward 200–400 KB, copies the image into private document storage, verifies the copy, then queues it for its owner. An interrupted upload retries with the same photo ID. The file is eligible for deletion after the server URL is saved. `CameraScreen` uses the camera-proof flow from PR #4, which preserves its selected photo and hands off ownership to the action queue. Photo recovery, replay cleanup, and collection-review updates all use the selected action queue, including after migration to SQLite.

## Config

```
EXPO_PUBLIC_SENTRY_DSN=
EXPO_PUBLIC_OFFLINE_SQLITE=
```

See `.env.example`. An empty Sentry DSN disables Sentry. When a DSN is set, crash reporting stays on and `tracesSampleRate` is `0.1`. The DSN is not in source.

Background location needs a dev-client build. Expo Go will not deliver the foreground service or “allow all the time” permission.

## How to test on a low-end Android

1. Build a dev client with the location plugin flags in `app.json` (background location, foreground service, iOS `UIBackgroundModes: location`).
2. Start a route. Confirm the “Run in progress” notification. Lock the phone for several minutes and confirm new `gps_points` rows still appear.
3. Turn on airplane mode mid-run. Complete or fail a stop. Confirm the action is still in the queue. Restart the app and verify the queued action and its accepted photo are still available to the original driver.
4. Turn the network back on. Check the newest live position, the retained offline trail and the queued delivery actions. Switch accounts and confirm each account sees and sends its own work. Restore the original account and repeat after a process restart.
5. Leave a route running for a shift. Target under 15–20% battery for 8 hours. If it is higher, capture a profiler trace before changing intervals.
6. Test the flag-off update on the same device with an action still queued. Verify the original driver can finish it after restarting. Coordinate any driver pilot after integrating with the version 7 staging build.

## Server changes needed

Do not call these until they exist. The app only uses the current endpoints.

- `POST /drivers/:id/locations` accepting `[{ clientId, lat, lng, accuracy, recordedAt }]`, with a max batch size. The phone would then upload the trail instead of only the newest point.
- Treat `clientId` or an `Idempotency-Key` header as a dedupe key on `PUT /drivers/:id/location`, `POST /deliveries/:id/complete`, `PUT /deliveries/:id/status`, and `PATCH /bags/:id/return`. Retries must not double-complete a stop.
- Accept `clientId` on `POST /upload/delivery-photo` and return the same URL when the same id is uploaded again.
- Ignore unknown JSON fields on the current location body (`clientId`, `accuracy`) so today's single-point upload is not rejected with 400.
- A sync cursor or `409` body that names the stored `clientId` would let the phone mark a row synced without guessing.

## Rust

Rust is not needed for this. SQLite, a coarser location task, and smaller photos remove the memory and battery pressure we can see from the JS. Consider an optional native module later only if a profiler shows one hot function that a JS change cannot fix.
