# Driver app review rules

This is the Matter delivery driver app (Expo, React Native, Android). Drivers use it on the road, often offline. Reviewers, human or AI, should flag any change that breaks one of these rules. See `docs/offline-first-gps.md` for the full design.

## Offline queue and proof

- A locally saved action is never shown as a server-confirmed delivery. Pending, waiting for login, held for review and confirmed stay distinct.
- Every action is written to local storage before its network request starts. Operation IDs stay stable across restarts, so a replay can't create a duplicate.
- Actions for one stop keep their order. A later status must never overtake an earlier one for the same stop.
- Nothing queued is dropped silently. A 401 keeps the action for that driver's next login; a 403 or bag conflict stays visible for correction.
- No account may submit or see another account's proof, photos, GPS or queue. Data with no known owner is never attributed to the next login.
- SQLite schema changes are a new versioned migration that keeps reading older rows. Never edit an existing migration.

## Builds and releases

- Test and CI builds (`MATTER_TEST_BUILD=1`) must never point at the live `matterapp.online` API. Keep the guard in `app.config.js`.
- Any change to native code, Expo plugins, permissions or native dependencies needs a new store build. Call it out in the PR description.
- Keep the Android floor at API 24 and the reviewed target SDK unless the PR says why it changes.
- Don't add Android permissions the app doesn't use. Don't commit secrets; anything named `EXPO_PUBLIC_` is visible in the app.

## Tests

- Behaviour changes to sync, proof, bags or collections come with a Jest test. Tests run with network blocked; don't make them call a real server.
