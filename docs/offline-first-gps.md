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
- Background location is `src/location/runTracking.ts`. The task is registered at import from `App.js`. It runs only between `startRun(runId)` and `endRun()`, and the run id survives a restart. Fixes worse than 100 m, or stationary fixes under 10 m and 60 s, are dropped. Points are written to SQLite inside the task. Nothing is kept on a JS trail.
- The navigator's own watch is map-only now: 5 seconds / 25 meters, and only while that screen is focused and the phase is driving.
- `src/offline/syncEngine.ts` is single-flight. It sends outbox rows in batches of 20, sequentially, with exponential backoff and jitter (base 5 seconds, cap 15 minutes). HTTP 408, 429, and 5xx retry. Other 4xx are marked `failed`, matching `isRetryableError`. A response with no status stops the batch so an offline radio is not hammered.
- There is no batch location API. Each flush sends only the newest unsynced point to `PUT /drivers/:id/location` and includes `clientId` (and `accuracy`) as extra JSON. Older points are marked synced-locally (`synced = 2`) and kept for the trail. Synced points older than 7 days are deleted.
- Sync runs when the app becomes active, every 60 seconds while a run is active, and after a new outbox or photo enqueue. `@react-native-community/netinfo` is not installed; the timer plus backoff is the offline check.
- `OFFLINE_SQLITE` (`src/config/featureFlags.ts`) moves the existing AsyncStorage queue into the outbox once. The copy is removed only after every id is read back. A failed copy leaves AsyncStorage in place and does not switch the adapter. Dev defaults on. Release defaults off unless `EXPO_PUBLIC_OFFLINE_SQLITE=true`.
- Start route prefetches `GET /deliveries/driver/today` through `driverService.getTodayDeliveries` into `run_stops`. `loadCachedStops(runId)` reads them back offline.
- `src/offline/photoPipeline.ts` compresses toward 200–400 KB (start width 1024, quality 0.6, up to 3 passes), uploads one photo at a time, deletes the file only after a URL comes back, and caps the cache at 150 MB or 300 files, oldest synced first. `CameraScreen` still uses the previous 1200px / 0.75 path so the open camera PR and its tests stay intact. Call `saveCompressedPhoto` from that screen when that PR lands.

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
3. Turn on airplane mode mid-run. Complete or fail a stop. Confirm the action is still in the queue and the map can read `loadCachedStops`.
4. Turn the network back on. Confirm one location PUT (the newest point), then the queued delivery actions. Repeat airplane mode and confirm the same `clientId` is not inserted twice.
5. Leave a route running for a shift. Target under 15–20% battery for 8 hours. If it is higher, capture a profiler trace before changing intervals.
6. Roll out to 2–3 drivers first: set `EXPO_PUBLIC_OFFLINE_SQLITE=true` and a Sentry DSN only on that build. Watch crashes and the outbox `failed` count before turning the flag on for everyone.

## Server changes needed

Do not call these until they exist. The app only uses the current endpoints.

- `POST /drivers/:id/locations` accepting `[{ clientId, lat, lng, accuracy, recordedAt }]`, with a max batch size. The phone would then upload the trail instead of only the newest point.
- Treat `clientId` or an `Idempotency-Key` header as a dedupe key on `PUT /drivers/:id/location`, `POST /deliveries/:id/complete`, `PUT /deliveries/:id/status`, and `PATCH /bags/:id/return`. Retries must not double-complete a stop.
- Accept `clientId` on `POST /upload/delivery-photo` and return the same URL when the same id is uploaded again.
- Ignore unknown JSON fields on the current location body (`clientId`, `accuracy`) so today's single-point upload is not rejected with 400.
- A sync cursor or `409` body that names the stored `clientId` would let the phone mark a row synced without guessing.

## Rust

Rust is not needed for this. SQLite, a coarser location task, and smaller photos remove the memory and battery pressure we can see from the JS. Consider an optional native module later only if a profiler shows one hot function that a JS change cannot fix.
