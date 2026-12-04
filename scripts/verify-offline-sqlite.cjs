// No emulator or network. Execute the app's real SQL repository, GPS ingestion,
// migration and synchronization against disk-backed SQLite, then reopen it.
// Node 22+ is required for node:sqlite. Native modules are explicit test doubles.
require('./test-deny-network.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const files = new Map();
let sequence = 0;
const session = { ownerKey: 'synthetic-owner-a', driverId: 'synthetic-driver-a', token: 'synthetic-token' };

function load(file) {
  file = path.resolve(file);
  if (!path.extname(file)) file += '.ts';
  if (files.has(file)) return files.get(file).exports;
  const module = { exports: {} };
  files.set(file, module);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: file,
  }).outputText;
  function importModule(name) {
    if (name === 'expo-sqlite') return {};
    if (name === 'expo-crypto') return { randomUUID: () => `synthetic-id-${++sequence}` };
    if (name === 'expo-file-system/legacy') return { getFreeDiskStorageAsync: async () => 1024 * 1024 * 1024 };
    if (name.endsWith('/driverSession')) return { readDriverSession: async () => session };
    if (name.endsWith('/photoPipeline')) return { uploadNextPendingPhoto: async () => 'empty' };
    if (name.endsWith('/services/api')) return { __esModule: true, default: {
      put: async () => { throw new Error('Unmocked live-position transport'); },
      post: async () => { throw new Error('Unmocked history transport'); },
    } };
    if (!name.startsWith('.')) throw new Error('Unexpected import: ' + name);
    return load(path.resolve(path.dirname(file), name));
  }
  new vm.Script('(function(require, module, exports) {' + code + '\n})', { filename: file })
    .runInThisContext()(importModule, module, module.exports);
  return module.exports;
}

function adapter(db) {
  return {
    execAsync: async sql => db.exec(sql),
    runAsync: async (sql, ...params) => db.prepare(sql).run(...params),
    getFirstAsync: async (sql, ...params) => db.prepare(sql).get(...params) || null,
    getAllAsync: async (sql, ...params) => db.prepare(sql).all(...params),
    withTransactionAsync: async fn => {
      db.exec('BEGIN');
      try { await fn(); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}

const { SqliteOfflineRepository, MIGRATION_V1 } = load(path.join(root, 'src/offline/db.ts'));
const { ingestLocations } = load(path.join(root, 'src/location/gpsIngest.ts'));
const { flush, resetSyncStateForTests, GPS_RETENTION_MS } = load(path.join(root, 'src/offline/syncEngine.ts'));
const { createOutboxQueueStorage } = load(path.join(root, 'src/offline/queueStorage.ts'));

function action(id, accountKey, status = 'pending') {
  return { clientId: id, kind: 'completeDelivery', resourceId: id, payload: { accountKey, ordinal: Number(id.slice(1)) || 0, data: { status: 'delivered' } },
    status, attempts: 0, nextAttemptAt: null, lastError: null, createdAt: '2026-12-01T00:00:00.000Z' };
}

async function verify(temp) {
  const file = path.join(temp, 'upgrade-and-reopen.sqlite');
  let db = new DatabaseSync(file);
  db.exec(MIGRATION_V1);
  db.exec('PRAGMA user_version = 1');
  db.prepare('INSERT INTO gps_points VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('legacy-unattributed', 'old-run', 25, 55, 12, null, null, '2026-10-01T00:00:00.000Z', 1);
  let repo = new SqliteOfflineRepository(adapter(db));
  await repo.migrate();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(db.prepare('SELECT owner_key FROM gps_points WHERE client_id = ?').get('legacy-unattributed').owner_key, null);
  const start = Date.parse('2026-11-01T00:00:00Z');
  const samples = Array.from({ length: 350 }, (_, i) => ({ coords: { latitude: 25.1 + i * .0001, longitude: 55.2, accuracy: 10 }, timestamp: start + (i + 1) * 60_000 }));
  assert.equal(await ingestLocations(samples, { runId: 'run-a', ownerKey: session.ownerKey, startedAt: start }, repo), 350);
  await repo.insertGpsPoint({ clientId: 'foreign', ownerKey: 'owner-b', runId: 'run-b', lat: 25, lng: 55, accuracy: 10,
    speed: null, heading: null, recordedAt: '2026-11-01T02:00:00.000Z', synced: 0 });
  assert.equal(await repo.acknowledgeGps(session.ownerKey, ['foreign']), 0);
  let sent = [];
  const now = Date.parse('2026-12-04T10:00:00Z');
  const options = () => ({ repo, now, random: () => 1, getSession: async () => session,
    putLocation: async (_owner, point) => { sent.push(point.clientId); }, uploadNextPhoto: async () => 'empty' });
  const partial = await flush({ ...options(), postLocations: async (_owner, points) => points.slice(0, 50).map(point => point.clientId).concat('foreign', 'not-sent') });
  assert.equal(partial.gpsAcknowledged, 50);
  assert.equal(partial.pruned, 50);
  assert.equal(await repo.countPendingGps(session.ownerKey), 300);
  await repo.replaceAccountOutbox('account-a', [action('a1', 'account-a')]);
  await repo.replaceAccountOutbox('account-b', [action('b1', 'account-b')]);
  await repo.insertPhoto({ clientId: 'pending-photo', ownerAccount: session.ownerKey, deliveryId: 'stop-a', localUri: 'file://synthetic-proof.jpg', bytes: 100,
    status: 'pending', serverUrl: null, createdAt: '2026-12-01T00:00:00Z' });
  db.close();

  db = new DatabaseSync(file);
  repo = new SqliteOfflineRepository(adapter(db));
  await repo.migrate();
  resetSyncStateForTests();
  let calls = 0;
  const blocked = await flush({ ...options(), now: now + 1000, postLocations: async () => { calls += 1; return []; } });
  assert.equal(calls, 0, 'partial-ack backoff survives reopen');
  assert.equal(blocked.pruned, 0);
  assert.equal((await repo.getNextPendingPhoto(session.ownerKey)).clientId, 'pending-photo');
  assert.deepEqual((await repo.listAccountOutbox('account-a')).map(row => row.clientId), ['a1']);
  assert.deepEqual((await repo.listAccountOutbox('account-b')).map(row => row.clientId), ['b1']);

  // A partially corrupt saved payload is an error, not an empty queue. Neither
  // enqueue replacement nor cleanup may erase the original row.
  const queueStorage=createOutboxQueueStorage(repo);
  const preservationKey='delivery_sync_queue:preservation';
  const preserved={id:'preserved',action:'returnBag',deliveryId:'BAG-0001',data:{bagId:'BAG-0001'},timestamp:'2026-12-01T00:00:00Z',status:'pending'};
  await queueStorage.write(preservationKey,[preserved]);
  db.prepare("UPDATE outbox SET payload=json_set(payload,'$.item',NULL) WHERE client_id=?").run('preserved');
  const corruptBefore=db.prepare('SELECT * FROM outbox WHERE client_id=?').get('preserved');
  await assert.rejects(queueStorage.read(preservationKey),/original data was kept/);
  await assert.rejects(queueStorage.write(preservationKey,[]),/original data was kept/);
  await assert.rejects(queueStorage.remove(preservationKey),/original data was kept/);
  assert.deepEqual(db.prepare('SELECT * FROM outbox WHERE client_id=?').get('preserved'),corruptBefore);

  const fullKey='delivery_sync_queue:full';
  await queueStorage.write(fullKey,[{...preserved,id:'full-old'}]);
  db.exec("CREATE TEMP TRIGGER simulate_full BEFORE INSERT ON outbox WHEN NEW.client_id='full-new' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END");
  await assert.rejects(queueStorage.write(fullKey,[{...preserved,id:'full-old',status:'synced'},{...preserved,id:'full-new'}]),/disk is full/);
  assert.equal((await queueStorage.read(fullKey))[0].status,'pending','failed transaction rolls back earlier status updates');
  db.exec('DROP TRIGGER simulate_full');
  // A conflicting ID from another account rolls back without damaging either queue.
  await assert.rejects(repo.replaceAccountOutbox('account-a', [action('b1', 'account-a')]), /UNIQUE/);
  assert.deepEqual((await repo.listAccountOutbox('account-a')).map(row => row.clientId), ['a1']);
  assert.deepEqual((await repo.listAccountOutbox('account-b')).map(row => row.clientId), ['b1']);

  const accepted = await flush({ ...options(), now: now + 5000, postLocations: async (_owner, points) => {
    calls += 1; assert.ok(points.length <= 100); return points.map(point => point.clientId);
  } });
  assert.equal(accepted.gpsAcknowledged, 300);
  assert.equal(accepted.pruned, 300);
  assert.equal(await repo.countPendingGps(session.ownerKey), 0);
  assert.equal(await repo.countPendingGps('owner-b'), 1);
  assert.equal(db.prepare('SELECT count(*) AS total FROM gps_points WHERE owner_key IS NULL').get().total, 1);
  assert.equal(sent.length, 1, 'history retry must not resend an already dispatched live position');
  const fresh = { clientId: 'fresh', ownerKey: session.ownerKey, runId: 'run-a', lat: 25, lng: 55, accuracy: 10, speed: null, heading: null,
    recordedAt: new Date(now).toISOString(), synced: 0 };
  await repo.insertGpsPoint(fresh);
  await repo.acknowledgeGps(session.ownerKey, ['fresh']);
  assert.equal(await repo.pruneSyncedGps(new Date(now - GPS_RETENTION_MS).toISOString()), 0, 'fresh acknowledged trail is retained');
  assert.equal((await repo.getLatestGpsPoint(session.ownerKey)).clientId, 'fresh');
  db.close();
  return { migratedFrom: 1, migratedTo: 3, originalPoints: 350, acknowledgedAndPruned: 350, retainedForeign: 1,
    retainedUnattributed: 1, retainedFresh: 1, historyBatchRequests: calls, persistedPhotoAndAccountQueues: true, rollbackIsolated: true,
    corruptQueuePreserved:true, failedStorageWriteRolledBack:true };
}

// Compare the former delete/reinsert algorithm with current delta writes using
// the same 500-row queue and 40 one-row status changes in real local SQLite.
// Timings are container measurements, not phone-speed or battery claims.
async function benchmark(temp) {
  const result = [];
  const columns = 'client_id, kind, resource_id, payload, status, attempts, next_attempt_at, last_error, created_at';
  for (const mode of ['before', 'after']) {
    const db = new DatabaseSync(path.join(temp, mode + '.sqlite'));
    const repo = new SqliteOfflineRepository(adapter(db)); await repo.migrate();
    const rows = Array.from({ length: 500 }, (_, i) => action('a' + i, 'bench'));
    await repo.replaceAccountOutbox('bench', rows);
    const changesBefore = Number(db.prepare('SELECT total_changes() AS total').get().total);
    const started = performance.now();
    for (let i = 0; i < 40; i += 1) {
      rows[i] = { ...rows[i], status: 'synced' };
      if (mode === 'before') {
        db.exec('BEGIN');
        db.prepare("DELETE FROM outbox WHERE json_extract(payload, '$.accountKey') = ? AND kind IN ('completeDelivery','completeDeliveryWithPhoto','updateStatus','returnBag','updateLocation')").run('bench');
        const insert = db.prepare(`INSERT INTO outbox (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const r of rows) insert.run(r.clientId, r.kind, r.resourceId, JSON.stringify(r.payload), r.status, r.attempts, r.nextAttemptAt, r.lastError, r.createdAt);
        db.exec('COMMIT');
      } else await repo.replaceAccountOutbox('bench', rows);
    }
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const changedRows = Number(db.prepare('SELECT total_changes() AS total').get().total) - changesBefore;
    assert.equal(db.prepare("SELECT count(*) AS total FROM outbox WHERE status = 'synced'").get().total, 40);
    result.push({ mode, queueRows: 500, oneRowUpdates: 40, changedRows, elapsedMs }); db.close();
  }
  assert.equal(result[0].changedRows, 40_000);
  assert.equal(result[1].changedRows, 40);
  return result;
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'matter-offline-verify-'));
  try {
    const verified = await verify(temp);
    const bench = process.argv.includes('--benchmark') ? await benchmark(temp) : undefined;
    process.stdout.write(JSON.stringify({ verified, ...(bench && { benchmark: bench }) }, null, 2) + '\n');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
