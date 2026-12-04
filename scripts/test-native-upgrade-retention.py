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
from unittest.mock import Mock, patch
from xml.etree import ElementTree as ET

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

    def test_baseline_no_bag_flow_uses_legacy_controls_and_captures_unsubmitted_state(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
            self.addCleanup(journey.temp.cleanup)
            journey.info = {'collection': {'id': 'collection'}}
            journey.original_bags = []
            state = {'deliveries': [{'_id': 'collection', 'status': 'assigned'}], 'bags': [], 'requests': []}
            confirm = ET.fromstring('<hierarchy><node text="CONFIRM NO BAGS" bounds="[0,0][90,30]"/></hierarchy>')
            with patch.object(journey, 'tap'), patch.object(journey, 'scroll_to', return_value='legacy option') as scroll, \
                 patch.object(journey, 'wait_text') as wait, patch.object(journey, 'tree', return_value=confirm), \
                 patch.object(journey, 'tap_node') as tap, patch.object(journey, 'api', return_value=state), \
                 patch.object(journey, 'diagnostic'):
                journey.save_no_bags()
            scroll.assert_called_once_with('No bags available')
            self.assertEqual([call.args[0] for call in wait.call_args_list],
                             ['No bags available?', 'No-bag report saved', upgrade.native.PENDING_TEXT])
            self.assertEqual(tap.call_args_list[-1].args[0], confirm[0])
            self.assertEqual(json.loads((Path(directory) / 'offline-server-state.json').read_text()), state)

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
        after['actions'][0].update(status='failed', retries=3, revision=6, error='Disconnected', retryable=True,
                                   lastAttempt='2026-12-04T09:01:00.000Z', nextAttemptAt='2026-12-04T09:02:00.000Z')
        after['gpsHistoryState'] = {'attempts': 2, 'nextAttemptAt': 1796374920000, 'blocked': False, 'message': 'Disconnected'}
        upgrade.assert_pending_retention(before, after)

    def retrying(self):
        snapshot = pending_fixture()
        snapshot['actions'][0].update(status='failed', retries=1, revision=2, error='Disconnected', retryable=True,
                                      lastAttempt='2026-12-04T09:01:00.000Z', nextAttemptAt='2026-12-04T09:02:00.000Z')
        snapshot['gpsHistoryState'] = {'attempts': 2, 'nextAttemptAt': 1796374920000, 'blocked': False, 'message': 'Disconnected'}
        return snapshot

    def test_observed_runtime_progress_preserves_evidence_without_freezing_status_revision(self):
        before = self.retrying()
        after = copy.deepcopy(before)
        after['actions'][0].update(retries=4, revision=8, lastAttempt='2026-12-04T09:03:00.000Z',
                                   nextAttemptAt='2026-12-04T09:04:00.000Z')
        after['gpsHistoryState'].update(attempts=3, nextAttemptAt=1796375040000)
        upgrade.assert_pending_retention(before, after)
        with self.assertRaisesRegex(AssertionError, 'Stopped APK installation'):
            upgrade.assert_stopped_install_retention(before, after)

    def test_stopped_install_requires_the_entire_snapshot_to_stay_identical(self):
        before = self.retrying()
        upgrade.assert_stopped_install_retention(before, copy.deepcopy(before))
        changes = [lambda s: s['actions'][0].update(revision=3),
                   lambda s: s['actions'][0].update(status='syncing'),
                   lambda s: s['gpsHistoryState'].update(attempts=3),
                   lambda s: s.update(unexpectedEvidence='new-field')]
        for change in changes:
            after = copy.deepcopy(before)
            change(after)
            with self.subTest(change=change), self.assertRaisesRegex(AssertionError, 'Stopped APK installation'):
                upgrade.assert_stopped_install_retention(before, after)

    def test_corrupt_or_replayed_retry_counters_and_clocks_cannot_pass(self):
        before = self.retrying()
        changes = [dict(revision=1), dict(retries=0), dict(revision='3'), dict(revision=True), dict(retries=-1),
                   dict(retries=2), dict(revision=3, lastAttempt=None),
                   dict(revision=3, lastAttempt='2026-12-04T08:59:00.000Z'),
                   dict(revision=3, lastAttempt='not-a-clock'),
                   dict(revision=3, lastAttempt='2026-12-04T09:03:00.000Z'),
                   dict(revision=3, retryable=False), dict(revision=3, lastErrorStatus=401)]
        for values in changes:
            after = copy.deepcopy(before)
            after['actions'][0].update(values)
            with self.subTest(values=values), self.assertRaises(AssertionError):
                upgrade.assert_pending_retention(before, after)

    def test_unknown_action_or_gps_fields_remain_immutable_evidence(self):
        before = self.retrying()
        before['actions'][0]['futureEvidence'] = {'original': 'kept'}
        before['gpsHistoryState']['futureEvidence'] = {'original': 'kept'}
        for section in ['action', 'gps']:
            after = copy.deepcopy(before)
            target = after['actions'][0] if section == 'action' else after['gpsHistoryState']
            target['futureEvidence'] = {'original': 'changed'}
            with self.subTest(section=section), self.assertRaises(AssertionError):
                upgrade.assert_pending_retention(before, after)
        after = copy.deepcopy(before)
        after['actions'][0]['serverReceipt'] = {'invented': True}
        with self.assertRaises(AssertionError):
            upgrade.assert_pending_retention(before, after)

    def test_interrupted_sync_retains_prior_deadline_but_cannot_rewrite_occurrence(self):
        before = self.retrying()
        after = copy.deepcopy(before)
        after['actions'][0].update(status='syncing', revision=3, error=None, lastAttempt='2026-12-04T09:03:00.000Z')
        upgrade.assert_pending_retention(before, after)
        after['actions'][0]['data']['occurredAt'] = after['actions'][0]['lastAttempt']
        with self.assertRaises(AssertionError):
            upgrade.assert_pending_retention(before, after)

    def test_gps_retry_bookkeeping_cannot_reset_regress_or_become_unknown(self):
        before = self.retrying()
        for values in [None, [], {}, {'attempts': 1}, {'attempts': '3'},
                       {'attempts': 3, 'nextAttemptAt': 1796374919999},
                       {'attempts': 2, 'nextAttemptAt': 1796375040000},
                       {'attempts': 3, 'nextAttemptAt': 1796375040000, 'blocked': True}]:
            after = copy.deepcopy(before)
            after['gpsHistoryState'] = values
            with self.subTest(values=values), self.assertRaises(AssertionError):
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


class ReconnectFailureDiagnostics(unittest.TestCase):
    def journey(self, directory, *, foreign=False):
        results = Path(directory) / 'results'
        journey = upgrade.UpgradeJourney(SimpleNamespace(results=str(results), apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
        self.addCleanup(journey.temp.cleanup)
        before = pending_fixture()
        journey.info = {'driverA': {'id': before['actorId'], 'token': 'never-retain-auth-token'}}
        journey.before = before
        journey.photo_path = before['photoPath']
        journey.sqlite_path = before['sqlitePath']
        journey.report['nativeManualPending'] = {}
        journey.component = upgrade.native.PACKAGE + '/.MainActivity'
        database = journey.private / 'fixture.db'
        with sqlite3.connect(database) as db:
            db.execute('PRAGMA user_version=3')
            db.execute('CREATE TABLE outbox(payload TEXT)')
            db.execute('CREATE TABLE gps_points(client_id TEXT,recorded_at TEXT,synced INTEGER)')
            db.execute('CREATE TABLE app_meta(key TEXT,value TEXT)')
            for action in before['actions']:
                if action['action'] == 'completeDeliveryWithPhoto':
                    action.update(status='failed', error='Unsupported FormDataPart implementation', retries=2)
                db.execute('INSERT INTO outbox VALUES(?)', (json.dumps({'accountKey': 'delivery_sync_queue:' + ('foreign' if foreign else before['actorId']),
                                                                      'item': action}),))
            db.execute('INSERT INTO gps_points VALUES(?,?,?)', (upgrade.GPS_ID, before['gps']['recorded_at'], 1))
        journey.stop = Mock()
        journey.diagnostic = Mock()
        journey.api = Mock(return_value={'requests': []})
        def pull(remote, label):
            self.assertEqual(journey.stop.call_count, 1)
            self.assertEqual(remote, journey.sqlite_path)
            self.assertEqual(label, 'failed-reconnect-offline')
            return database
        journey.pull_database = Mock(side_effect=pull)
        def adb(*args, **_kwargs):
            if args == ('shell', 'stat', '-c', '%s', journey.photo_path):
                return '6485'
            if args == ('shell', 'sha256sum', journey.photo_path):
                return upgrade.PHOTO_HASH + '  ' + journey.photo_path
            if args == ('shell', 'stat', '-c', '%u:%g:%a', journey.photo_path):
                return '10123:10123:600'
            raise AssertionError('Unexpected failure-diagnostic command')
        journey.adb = Mock(side_effect=adb)
        journey.app_file_context = Mock(return_value='u:object_r:app_data_file:s0:c123,c256,c512,c768')
        return journey

    def test_failed_reconnect_retains_last_server_state_and_actual_stopped_queue_without_auth(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            state = {'deliveries': [{'status': 'assigned'}], 'requests': [{'method': 'POST', 'path': '/api/upload/delivery-photo'}]}
            journey.capture_failed_reconnect(state)
            self.assertEqual(json.loads((journey.results / 'upgrade-failed-server-state.json').read_text()), state)
            saved = json.loads((journey.results / 'upgrade-failed-native-state.json').read_text())
            self.assertEqual(saved['actions'], journey.before['actions'])
            self.assertEqual(saved['actions'][1]['error'], 'Unsupported FormDataPart implementation')
            self.assertEqual(saved['gps'][0]['synced'], 1)
            self.assertEqual(saved['photoSha256'], upgrade.PHOTO_HASH)
            self.assertEqual(saved['photoBytes'], 6485)
            self.assertEqual(saved['photoOwnerMode'], '10123:10123:600')
            self.assertTrue(saved['photoExists'])
            self.assertEqual(journey.report['failedReconnectDiagnostics']['stoppedNativeQueueSaved'], True)
            self.assertEqual(journey.pull_database.call_count, 1)
            self.assertNotIn('never-retain-auth-token', ''.join(file.read_text() for file in journey.results.glob('*.json')))

    def test_an_unreadable_photo_diagnostic_does_not_hide_queue_error_or_claim_file_loss(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            journey.adb = Mock(return_value='')
            journey.capture_failed_reconnect(None)
            saved = json.loads((journey.results / 'upgrade-failed-native-state.json').read_text())
            self.assertIsNone(saved['photoExists'])
            self.assertNotIn('photoSha256', saved)
            self.assertEqual(saved['actions'][1]['error'], 'Unsupported FormDataPart implementation')

    def test_foreign_queue_is_not_exported_in_failure_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory, foreign=True)
            with self.assertRaisesRegex(AssertionError, 'another account'):
                journey.capture_failed_reconnect({'requests': []})
            self.assertFalse((journey.results / 'upgrade-failed-native-state.json').exists())

    def test_timeout_keeps_original_receipt_failure_and_attempts_diagnostics_without_skipping(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            journey.adb = Mock(return_value='')
            state = {'requests': []}
            journey.api = Mock(return_value=state)
            journey.capture_failed_reconnect = Mock(side_effect=RuntimeError('diagnostic transport failed'))
            with patch.object(upgrade.time, 'monotonic', side_effect=[0, 0, 181]), patch.object(upgrade.time, 'sleep'), \
                    patch.object(upgrade, 'assert_upgrade_receipts', side_effect=AssertionError('original photo not delivered')):
                with self.assertRaisesRegex(AssertionError, 'original photo not delivered'):
                    journey.reconnect_all()
            journey.capture_failed_reconnect.assert_called_once_with(state)
            self.assertEqual(journey.report['failedReconnectDiagnostics']['captureErrorType'], 'RuntimeError')
            self.assertNotIn('receipt', journey.report)
            self.assertFalse((journey.results / 'upgrade-acknowledged-server-state.json').exists())


class QaDocumentPathGuards(unittest.TestCase):
    def journey(self, directory):
        journey = upgrade.UpgradeJourney(SimpleNamespace(results=directory, apk_dir='unused', source_sha='a' * 40, backend_sha='b' * 40))
        self.addCleanup(journey.temp.cleanup)
        journey.original_uid = 'package:' + upgrade.native.PACKAGE + ' uid:10123'
        return journey

    def observed_adb(self, *, declared=None, canonical=None, metadata=None, package_info=None):
        paths = tuple(value + '/files' for value in upgrade.QA_DATA_DIRS)
        declared = declared or upgrade.QA_DATA_DIRS[1]
        canonical = canonical or dict(zip(paths, paths))
        metadata = metadata or {path: '253:98765:10123:10123:700' for path in paths}

        def adb(*args):
            if args == ('shell', 'pm', 'list', 'packages', '-U', upgrade.native.PACKAGE):
                return package_info or 'package:' + upgrade.native.PACKAGE + ' uid:10123'
            if args == ('shell', 'dumpsys', 'package', upgrade.native.PACKAGE):
                return '    dataDir=' + declared + '\n'
            if args[:3] == ('shell', 'readlink', '-f'):
                return canonical[args[3]]
            if args[:5] == ('shell', 'stat', '-L', '-c', '%d:%i:%u:%g:%a'):
                return metadata[args[5]]
            raise AssertionError('Unexpected document preflight command')
        return adb

    def test_bind_mount_or_symlink_aliases_preserve_the_package_declared_path(self):
        paths = tuple(value + '/files' for value in upgrade.QA_DATA_DIRS)
        for declared in upgrade.QA_DATA_DIRS:
            for canonical in [dict(zip(paths, paths)), {path: paths[0] for path in paths}]:
                with self.subTest(declared=declared, canonical=canonical), tempfile.TemporaryDirectory() as directory:
                    journey = self.journey(directory)
                    with patch.object(journey, 'adb', side_effect=self.observed_adb(declared=declared, canonical=canonical)):
                        self.assertEqual(journey.qa_document_directory('before-seed'), declared + '/files')
                        self.assertEqual(journey.qa_document_directory('after-upgrade'), declared + '/files')
                    receipt = json.loads((Path(directory) / 'journey.json').read_text())['storagePathChecks'][0]
                    self.assertTrue(receipt['validated'])
                    self.assertEqual([item['canonical'] for item in receipt['aliases']], [canonical[path] for path in paths])

    def test_unknown_canonical_path_is_recorded_and_rejected_without_stat_or_seed(self):
        paths = tuple(value + '/files' for value in upgrade.QA_DATA_DIRS)
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            foreign = '/data/user/0/another.app/files'
            with patch.object(journey, 'adb', side_effect=self.observed_adb(canonical={paths[0]: foreign})) as adb:
                with self.assertRaisesRegex(AssertionError, 'Unexpected canonical QA document path'):
                    journey.qa_document_directory('before-seed')
            self.assertFalse(any(call.args[:2] == ('shell', 'stat') for call in adb.call_args_list))
            receipt = json.loads((Path(directory) / 'journey.json').read_text())['storagePathChecks'][0]
            self.assertEqual(receipt['aliases'][0]['canonical'], foreign)
            self.assertNotIn('validated', receipt)

    def test_different_device_inode_owner_group_mode_or_unreadable_identity_is_rejected(self):
        paths = tuple(value + '/files' for value in upgrade.QA_DATA_DIRS)
        for changed in ['254:98765:10123:10123:700', '253:98766:10123:10123:700',
                        '253:98765:0:10123:700', '253:98765:10123:10124:700',
                        '253:98765:10123:10123:777', '', '253:0:10123:10123:700']:
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                values = {paths[0]: '253:98765:10123:10123:700', paths[1]: changed}
                with patch.object(journey, 'adb', side_effect=self.observed_adb(metadata=values)), self.assertRaises(AssertionError):
                    journey.qa_document_directory('before-seed')

    def test_foreign_declared_path_or_changed_package_uid_fails_before_path_access(self):
        cases = [{'declared': '/data/user/0/another.app'},
                 {'declared': '/data/user/0/' + upgrade.native.PACKAGE + '/..'},
                 {'package_info': 'package:' + upgrade.native.PACKAGE + ' uid:10124'},
                 {'package_info': 'package:another.app uid:10123'}]
        for values in cases:
            with self.subTest(values=values), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                with patch.object(journey, 'adb', side_effect=self.observed_adb(**values)) as adb, self.assertRaises(AssertionError):
                    journey.qa_document_directory('before-seed')
                self.assertEqual(adb.call_count, 2)

    def test_update_cannot_replace_the_original_directory_or_change_its_declared_uri_base(self):
        paths = tuple(value + '/files' for value in upgrade.QA_DATA_DIRS)
        for changes in [{'metadata': {path: '253:98766:10123:10123:700' for path in paths}},
                        {'declared': upgrade.QA_DATA_DIRS[0]}]:
            with self.subTest(changes=changes), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                with patch.object(journey, 'adb', side_effect=self.observed_adb()):
                    journey.qa_document_directory('before-seed')
                with patch.object(journey, 'adb', side_effect=self.observed_adb(**changes)), self.assertRaisesRegex(AssertionError, 'app update'):
                    journey.qa_document_directory('after-upgrade')

    def test_invalid_preflight_stops_before_any_database_seed_or_native_file_write(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            with patch.object(journey, 'stop'), \
                 patch.object(journey, 'qa_document_directory', side_effect=AssertionError('invalid path')), \
                 patch.object(journey, 'find_database') as find, patch.object(upgrade, 'seed_databases') as seed, \
                 patch.object(journey, 'replace_seed_database') as replace, patch.object(journey, 'adb') as adb:
                with self.assertRaisesRegex(AssertionError, 'invalid path'):
                    journey.seed_fixtures()
            find.assert_not_called()
            seed.assert_not_called()
            replace.assert_not_called()
            adb.assert_not_called()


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
