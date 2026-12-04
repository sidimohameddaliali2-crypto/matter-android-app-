#!/usr/bin/env python3
"""Guard tests for the upgrade harness; these do not claim APK execution."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('upgrade', Path(__file__).with_name('native-upgrade-retention.py'))
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)


def pending_fixture():
    actor, collection, meal = 'a' * 24, 'b' * 24, 'c' * 24
    at = '2026-12-04T09:00:00.000Z'
    return {'actorId': actor, 'sqlitePath': 'qa/files/SQLite/matter-offline.db', 'asyncStoragePath': 'qa/databases/RKStorage',
            'sqliteVersion': 3, 'photoPath': 'qa/files/delivery-photos/' + upgrade.PHOTO_NAME,
            'photoSha256': upgrade.PHOTO_HASH, 'photoBytes': 6485,
            'draft': [{'id': 'BAG-00523', 'eventId': 'manual:original', 'occurredAt': at,
                       'occurredAtSource': 'manual_entry', 'acquisition': {'method': 'manual'}}],
            'gps': {'client_id': upgrade.GPS_ID, 'owner_key': upgrade.compact([actor, actor]),
                    'run_id': upgrade.GPS_RUN, 'lat': 25.2, 'lng': 55.3, 'accuracy': 20,
                    'speed': None, 'heading': None, 'recorded_at': '2026-12-04T08:00:00.000Z', 'synced': 0},
            'actions': [
                {'id': 'queued:no-bag', 'operationId': 'mobile:no-bag-original', 'deliveryId': collection,
                 'action': 'completeDelivery', 'data': {'stopType': 'Collection', 'noBagsAvailable': True,
                     'occurredAt': at}, 'timestamp': at, 'status': 'pending'},
                {'id': 'queued:photo', 'operationId': 'mobile:photo-original', 'deliveryId': meal,
                 'action': 'completeDeliveryWithPhoto', 'data': {'stopType': 'Delivery',
                     'photo': {'uri': 'file:///qa/files/delivery-photos/' + upgrade.PHOTO_NAME, 'clientId': upgrade.PHOTO_ID},
                     'proof': {'timestamp': at, 'qrSkipped': True, 'verified': False}},
                 'timestamp': at, 'status': 'pending'}]}


class UpgradeIdentityGuards(unittest.TestCase):
    def check(self, **changes):
        values = dict(baseline_hash=upgrade.BASELINE['apkSha256'], candidate_hash='a' * 64,
                      baseline_signer='b' * 64, candidate_signer='b' * 64, old_version=2, new_version=2)
        values.update(changes)
        return upgrade.validate_upgrade_identity(**values)

    def test_only_exact_retained_baseline_and_matching_candidate_signer_pass(self):
        self.check()

    def test_substituted_missing_or_same_artifact_is_rejected(self):
        for change in ({'baseline_hash': 'c' * 64}, {'candidate_hash': ''},
                       {'candidate_hash': upgrade.BASELINE['apkSha256']}):
            with self.subTest(change=change), self.assertRaises(AssertionError):
                self.check(**change)

    def test_changed_signer_or_downgrade_is_rejected(self):
        for change in ({'candidate_signer': 'c' * 64}, {'baseline_signer': ''}, {'new_version': 1}, {'old_version': 1}):
            with self.subTest(change=change), self.assertRaises(AssertionError):
                self.check(**change)

    def test_actual_apksigner_output_requires_one_complete_certificate_fingerprint(self):
        output = 'Signer #1 certificate DN: CN=Android Debug\nSigner #1 certificate SHA-256 digest: ' + 'AB' * 32
        self.assertEqual(upgrade.signer_digest(output), 'ab' * 32)
        for invalid in ['', output + '\nSigner #2 certificate SHA-256 digest: ' + 'ab' * 32, output[:-1]]:
            with self.assertRaises(AssertionError):
                upgrade.signer_digest(invalid)

    def test_installed_package_must_match_exact_artifact_bytes_without_splits(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
            self.addCleanup(journey.temp.cleanup)
            remote = '/data/app/~~synthetic==/com.matterapp.online.qa-code/base.apk'
            with patch.object(journey, 'adb', side_effect=['package:' + remote, 'a' * 64 + '  ' + remote]):
                journey.verify_installed_apk('a' * 64)
            with patch.object(journey, 'adb', side_effect=['package:' + remote, 'b' * 64 + '  ' + remote]), self.assertRaisesRegex(AssertionError, 'bytes'):
                journey.verify_installed_apk('a' * 64)
            with patch.object(journey, 'adb', return_value='package:' + remote + '\npackage:' + remote.replace('base.apk', 'split.apk')), self.assertRaisesRegex(AssertionError, 'split'):
                journey.verify_installed_apk('a' * 64)

    def test_unknown_native_entrypoint_fails_before_sdk_or_api_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = Path(__file__).resolve().parents[1] / '.github/scripts/native-driver-recovery.sh'
            env = {**os.environ, 'NATIVE_RESULTS_DIR': str(root / 'results'), 'NATIVE_BACKEND_DIR': str(root),
                   'NATIVE_ARTIFACT_DIR': str(root), 'NATIVE_JOURNEY_MODE': '/tmp/arbitrary-script.py'}
            outcome = subprocess.run(['bash', str(script)], env=env, text=True, capture_output=True, timeout=5)
            self.assertEqual(outcome.returncode, 2)
            self.assertIn('Unknown native journey entry point', outcome.stderr)
            self.assertFalse((root / 'results/sdk-install.log').exists())

    def test_fixture_jpeg_identity_is_stable_and_visibly_synthetic(self):
        path = Path(__file__).parent / 'fixtures/native-upgrade-proof.jpg'
        self.assertEqual(path.stat().st_size, 6485)
        self.assertEqual(upgrade.digest(path), upgrade.PHOTO_HASH)
        self.assertTrue(path.read_bytes().startswith(b'\xff\xd8'))

    def test_seeded_file_must_restore_exact_original_app_selinux_category(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
            self.addCleanup(journey.temp.cleanup)
            context = 'u:object_r:app_data_file:s0:c213,c256,c512,c768'
            remote = '/data/user/0/com.matterapp.online.qa/files/example.jpg'
            with patch.object(journey, 'adb', side_effect=['', context + ' ' + remote]) as adb:
                journey.restore_app_file_context(remote, context)
            self.assertEqual(adb.call_args_list[0].args, ('shell', 'restorecon', '-F', remote))
            for actual in ['u:object_r:app_data_file:s0:c214,c256,c512,c768', 'u:object_r:shell_data_file:s0']:
                with patch.object(journey, 'adb', side_effect=['', actual + ' ' + remote]), self.assertRaises(AssertionError):
                    journey.restore_app_file_context(remote, context)


class PendingEvidenceRetention(unittest.TestCase):
    def test_native_retry_metadata_may_change_but_evidence_cannot(self):
        before = pending_fixture()
        after = copy.deepcopy(before)
        after['actions'][0].update(status='failed', retries=3, error='Disconnected')
        after['gpsHistoryState'] = {'attempts': 2}
        upgrade.assert_pending_retention(before, after)

    def test_missing_duplicate_changed_or_prematurely_acknowledged_action_fails(self):
        before = pending_fixture()
        mutations = [lambda s: s['actions'].pop(), lambda s: s['actions'].append(copy.deepcopy(s['actions'][0])),
                     lambda s: s['actions'][0].update(operationId='new-operation'),
                     lambda s: s['actions'][0].update(timestamp='2026-12-04T10:00:00.000Z'),
                     lambda s: s['actions'][1]['data']['photo'].update(clientId='new-photo'),
                     lambda s: s['actions'][0].update(status='synced')]
        for mutate in mutations:
            after = copy.deepcopy(before)
            mutate(after)
            with self.assertRaises(AssertionError):
                upgrade.assert_pending_retention(before, after)

    def test_storage_path_owner_draft_gps_or_jpeg_loss_is_detected(self):
        before = pending_fixture()
        mutations = [lambda s: s.update(actorId='another-driver'), lambda s: s.update(sqlitePath='new-empty-db'),
                     lambda s: s.update(asyncStoragePath='new-async-db'), lambda s: s.update(photoSha256='a' * 64),
                     lambda s: s.update(photoBytes=0), lambda s: s.update(draft=[]),
                     lambda s: s['draft'][0].update(occurredAt='2026-12-04T10:00:00.000Z'),
                     lambda s: s['gps'].update(recorded_at='2026-12-04T10:00:00.000Z'),
                     lambda s: s['gps'].update(synced=1)]
        for mutate in mutations:
            after = copy.deepcopy(before)
            mutate(after)
            with self.assertRaises(AssertionError):
                upgrade.assert_pending_retention(before, after)


class ActualSqliteSeedPreservation(unittest.TestCase):
    def databases(self, directory):
        offline = Path(directory) / 'matter-offline.db'
        legacy = Path(directory) / 'RKStorage'
        actor, order = 'a' * 24, 'c' * 24
        with sqlite3.connect(offline) as db:
            db.executescript('PRAGMA user_version=3; CREATE TABLE outbox(client_id TEXT PRIMARY KEY,payload TEXT); '
                'CREATE TABLE gps_points(client_id TEXT PRIMARY KEY,owner_key TEXT,run_id TEXT,lat REAL,lng REAL,'
                'accuracy REAL,speed REAL,heading REAL,recorded_at TEXT,synced INTEGER);')
            db.execute('INSERT INTO outbox VALUES (?,?)', ('existing-pending', '{"original":"evidence"}'))
        with sqlite3.connect(legacy) as db:
            db.executescript('CREATE TABLE catalystLocalStorage(key TEXT PRIMARY KEY,value TEXT);')
            db.execute('INSERT INTO catalystLocalStorage VALUES (?,?)', ('authSession', upgrade.compact({'user': {'id': actor}, 'token': 'private-synthetic-token'})))
            db.execute('INSERT INTO catalystLocalStorage VALUES (?,?)', (upgrade.draft_key(actor), upgrade.compact(pending_fixture()['draft'])))
        return offline, legacy, actor, order

    def test_only_seed_rows_added_to_real_disk_sqlite_and_original_work_survives_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            offline, legacy, actor, order = self.databases(directory)
            upgrade.seed_databases(offline, legacy, actor, order, 6485, '2026-12-04T08:00:00.000Z')
            with sqlite3.connect(offline) as db:
                self.assertEqual(db.execute('SELECT * FROM outbox').fetchall(), [('existing-pending', '{"original":"evidence"}')])
                point = db.execute('SELECT client_id,owner_key,recorded_at,synced FROM gps_points').fetchall()
                self.assertEqual(point, [(upgrade.GPS_ID, upgrade.compact([actor, actor]), '2026-12-04T08:00:00.000Z', 0)])
            with sqlite3.connect(legacy) as db:
                records = dict(db.execute('SELECT key,value FROM catalystLocalStorage'))
                self.assertEqual(json.loads(records[upgrade.draft_key(actor)]), pending_fixture()['draft'])
                self.assertEqual(json.loads(records['authSession'])['token'], 'private-synthetic-token')
                proof = json.loads(records[upgrade.selection_key(actor, order)])
                self.assertEqual(proof['evidence'], {})
                self.assertEqual(proof['clientId'], upgrade.PHOTO_ID)

    def test_foreign_session_or_existing_proof_is_not_overwritten(self):
        for mode in ['foreign', 'existing']:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                offline, legacy, actor, order = self.databases(directory)
                if mode == 'existing':
                    with sqlite3.connect(legacy) as db:
                        db.execute('INSERT INTO catalystLocalStorage VALUES (?,?)', (upgrade.selection_key(actor, order), 'original-photo'))
                with self.assertRaises(AssertionError):
                    upgrade.seed_databases(offline, legacy, 'd' * 24 if mode == 'foreign' else actor, order, 6485, '2026-12-04T08:00:00.000Z')
                with sqlite3.connect(offline) as db:
                    self.assertEqual(db.execute('SELECT COUNT(*) FROM gps_points').fetchone()[0], 0)
                if mode == 'existing':
                    with sqlite3.connect(legacy) as db:
                        self.assertEqual(db.execute('SELECT value FROM catalystLocalStorage WHERE key=?', (upgrade.selection_key(actor, order),)).fetchone()[0], 'original-photo')


class UpgradeReceiptAssertions(unittest.TestCase):
    def setUp(self):
        self.before = pending_fixture()
        actor = self.before['actorId']
        collection, meal = self.before['actions']
        at = collection['timestamp']
        received = '2026-12-04T10:00:01.000Z'
        self.reconnect = '2026-12-04T10:00:00.000Z'
        self.info = {'driverA': {'id': actor}, 'collection': {'id': collection['deliveryId']},
                     'meal': {'id': meal['deliveryId']}, 'bagId': 'BAG-00523'}
        self.manual = self.before['draft'][0]
        photo_url = 'https://photos.example.invalid/synthetic.jpg'
        operation = 'complete:' + hashlib.sha256(upgrade.compact([actor, meal['operationId']]).encode()).hexdigest()
        self.state = {'deliveries': [
            {'_id': collection['deliveryId'], 'status': 'completed', 'completedAt': at,
             'collectionDetails': {'noBagsAvailable': True, 'attemptedAt': at,
                'completionReceipt': {'eventId': collection['operationId'], 'actor': actor, 'noBagsAvailable': True,
                                      'occurredAt': at, 'receivedAt': received}},
             'timeline': [{'operationId': collection['operationId']}]},
            {'_id': meal['deliveryId'], 'status': 'delivered',
             'proof': {'timestamp': received, 'receivedAt': received, 'qrSkipped': True, 'verified': False, 'photoUrl': photo_url},
             'timeline': [{'operationId': operation}]}],
            'photoReceipts': [{'actor': actor, 'orderId': meal['deliveryId'], 'clientId': upgrade.PHOTO_ID,
                'contentHash': upgrade.PHOTO_HASH, 'size': 6485, 'confirmedAt': received, 'url': photo_url}],
            'uploadedObjects': 1,
            'locations': [{'clientId': upgrade.GPS_ID, 'runId': upgrade.GPS_RUN, 'driver': actor, 'latitude': 25.2, 'longitude': 55.3,
                           'recordedAt': self.before['gps']['recorded_at'], 'receivedAt': received}],
            'bags': [{'bagId': 'BAG-00523', 'custodyVersion': 2, 'lifecycleState': 'collected', 'location': 'driver',
                      'assignedTo': {'driver': actor}, 'history': [{'eventType': 'collect', 'eventId': self.manual['eventId'],
                        'occurredAt': at, 'occurredAtSource': 'manual_entry', 'acquisition': 'manual', 'physicalScan': False,
                        'assignedBy': {'user': actor}}]}], 'reviews': []}

    def check(self):
        return upgrade.assert_upgrade_receipts(self.state, self.info, self.before, self.manual, self.reconnect)

    def test_all_original_receipts_match_without_camera_or_warehouse_claim(self):
        receipt = self.check()
        self.assertFalse(receipt['photoCaptureTimeKnown'])
        self.assertNotEqual(receipt['nativePhotoSubmissionAt'], receipt['photoReceivedAt'])
        self.assertEqual(receipt['gpsRecordedAt'], self.before['gps']['recorded_at'])
        self.assertFalse(receipt['warehouseReceiptCreated'])

    def test_dropped_duplicate_or_changed_photo_gps_or_bag_evidence_fails(self):
        mutations = [lambda s: s['photoReceipts'].clear(), lambda s: s['photoReceipts'].__imul__(2),
                     lambda s: s['photoReceipts'][0].update(contentHash='wrong'),
                     lambda s: s['photoReceipts'][0].update(actor='another-driver'),
                     lambda s: s['locations'].__imul__(2), lambda s: s['locations'][0].update(recordedAt=self.reconnect),
                     lambda s: s['bags'][0]['history'].__imul__(2), lambda s: s['bags'][0].update(returnedAt=self.reconnect),
                     lambda s: s['bags'][0]['history'][0].update(scannedAt=self.reconnect),
                     lambda s: s['bags'][0]['history'][0].update(occurredAt=self.reconnect),
                     lambda s: s['deliveries'][1]['proof'].update(photoCapturedAt=self.reconnect),
                     lambda s: s['deliveries'][0].update(collectionRefund={'history': [{'status': 'refunded'}]})]
        original = copy.deepcopy(self.state)
        for mutate in mutations:
            self.state = copy.deepcopy(original)
            mutate(self.state)
            with self.assertRaises(AssertionError):
                self.check()

    def test_native_journey_requires_all_fourteen_steps_and_never_skips_failure(self):
        methods = ['setup', 'login_and_cache', 'offline_cold_start', 'save_no_bags', 'manual_draft', 'seed_fixtures',
                   'baseline_read_and_queue_photo', 'capture_before_upgrade', 'install_replacement', 'candidate_restore',
                   'queue_retained_draft', 'reconnect_all', 'acknowledged_restart', 'final_assertions']
        with tempfile.TemporaryDirectory() as directory:
            journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
            for method in methods:
                setattr(journey, method, lambda: None)
            journey.run()
            self.assertEqual(len(journey.report['steps']), 14)
            self.assertTrue(all(step['status'] == 'passed' for step in journey.report['steps']))
            self.assertEqual(journey.report['skipped'], 0)
        with tempfile.TemporaryDirectory() as directory:
            journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
            journey.setup = lambda: upgrade.require(False, 'Original pending evidence is missing')
            with patch.object(journey, 'diagnostic'), self.assertRaises(AssertionError):
                journey.run()
            self.assertEqual(journey.report['steps'][0]['status'], 'failed')
            self.assertEqual(journey.report['status'], 'failed')
            self.assertEqual(journey.report['skipped'], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
