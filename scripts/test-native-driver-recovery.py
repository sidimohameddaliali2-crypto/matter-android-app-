#!/usr/bin/env python3
"""Tests of smoke-test guardrails and receipt assertions, not native execution."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('native_recovery', Path(__file__).with_name('native-driver-recovery.py'))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


class NativeRecoveryAssertions(unittest.TestCase):
    def setUp(self):
        self.info = {'driverA': {'id': 'driver-a'}, 'collection': {'id': 'collection-a'}}
        self.bags = [{'_id': 'bag-1', 'bagId': 'BAG-00523', 'lifecycleState': 'with_customer',
                      'location': 'customer', 'status': 'in_use', 'custodyVersion': 1,
                      'assignedTo': {'driver': 'driver-a'}, 'history': []}]
        self.attempt = '2026-12-04T09:00:00.000Z'
        self.saved = '2026-12-04T09:00:02.000Z'
        self.reconnected = '2026-12-04T09:02:00.000Z'
        self.state = {'deliveries': [{'_id': 'collection-a', 'status': 'completed', 'completedAt': self.attempt,
                        'collectionDetails': {'noBagsAvailable': True, 'collectedAt': None, 'attemptedAt': self.attempt,
                            'completionReceipt': {'eventId': 'collection:test-event', 'actor': 'driver-a',
                              'noBagsAvailable': True, 'occurredAt': self.attempt, 'receivedAt': '2026-12-04T09:02:01.000Z'}},
                        'timeline': [{'operationId': 'collection:test-event', 'newValues': {'noBagsAvailable': True}}]}],
                      'bags': copy.deepcopy(self.bags), 'reviews': [], 'photoReceipts': [], 'uploadedObjects': 0,
                      'requests': [{'method': 'POST', 'path': '/api/deliveries/collection-a/collect'}]}

    def check(self):
        return native.assert_receipt(self.state, self.info, self.bags, self.attempt, self.saved, self.reconnected)

    def test_valid_one_receipt_preserves_attempt_and_no_custody(self):
        result = self.check()
        self.assertEqual(result['timelineCount'], 1)
        self.assertEqual(result['occurredAt'], self.attempt)

    def test_retries_may_reach_http_without_duplicate_business_receipts(self):
        self.state['requests'] *= 2
        self.assertEqual(self.check()['collectionWriteRequests'], 2)

    def test_duplicate_timeline_receipt_fails(self):
        self.state['deliveries'][0]['timeline'] *= 2
        with self.assertRaisesRegex(AssertionError, 'duplicate'):
            self.check()

    def test_wrong_original_driver_fails(self):
        self.state['deliveries'][0]['collectionDetails']['completionReceipt']['actor'] = 'driver-b'
        with self.assertRaisesRegex(AssertionError, 'original driver'):
            self.check()

    def test_receipt_must_match_exact_native_sqlite_event_and_clock(self):
        pending = {'eventId': 'collection:test-event', 'occurredAt': self.attempt}
        native.assert_receipt(self.state, self.info, self.bags, self.attempt, self.saved, self.reconnected, pending)
        pending['eventId'] = 'collection:another-event'
        with self.assertRaisesRegex(AssertionError, 'exact event ID/time'):
            native.assert_receipt(self.state, self.info, self.bags, self.attempt, self.saved, self.reconnected, pending)

    def test_reconnect_time_cannot_replace_original_attempt(self):
        self.state['deliveries'][0]['collectionDetails']['completionReceipt']['occurredAt'] = self.reconnected
        with self.assertRaisesRegex(AssertionError, 'attempt time'):
            self.check()

    def test_server_receipt_cannot_precede_reconnect(self):
        self.state['deliveries'][0]['collectionDetails']['completionReceipt']['receivedAt'] = self.attempt
        with self.assertRaisesRegex(AssertionError, 'Receipt time'):
            self.check()

    def test_no_bags_cannot_claim_pickup(self):
        self.state['deliveries'][0]['collectionDetails']['collectedAt'] = self.attempt
        with self.assertRaisesRegex(AssertionError, 'pickup'):
            self.check()

    def test_changed_custody_fails(self):
        self.state['bags'][0]['custodyVersion'] = 2
        with self.assertRaisesRegex(AssertionError, 'bag custody'):
            self.check()

    def test_offline_api_writes_fail_even_without_completion_receipt(self):
        record = self.state['deliveries'][0]
        record['status'] = 'assigned'
        record['collectionDetails'] = {}
        with self.assertRaisesRegex(AssertionError, 'while the API was disconnected'):
            native.assert_unsubmitted(self.state, self.info, self.bags)
        self.state['requests'] = []
        native.assert_unsubmitted(self.state, self.info, self.bags)


class NativeHarnessGuards(unittest.TestCase):
    def apk(self, directory, *, package=native.PACKAGE, api=native.API, qa=True, abi=True):
        path = Path(directory) / 'fixture.apk'
        with zipfile.ZipFile(path, 'w') as archive:
            archive.writestr('assets/app.config', json.dumps({'android': {'package': package},
                                                           'extra': {'apiUrl': api, 'testBuild': qa}}))
            archive.writestr('lib/' + ('x86_64' if abi else 'arm64-v8a') + '/libfixture.so', b'synthetic')
        return path

    def test_only_qa_package_with_loopback_config_and_native_emulator_abi_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.apk(directory)
            native.validate_apk(path, "package: name='com.matterapp.online.qa' versionCode='1'")

    def test_production_package_is_rejected_before_install(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.apk(directory)
            with self.assertRaisesRegex(AssertionError, 'isolated'):
                native.validate_apk(path, "package: name='com.matterapp.online' versionCode='1'")

    def test_non_loopback_or_untagged_build_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(AssertionError, 'loopback'):
                native.validate_apk(self.apk(directory, api='https://example.invalid/api'), "package: name='com.matterapp.online.qa'")
            with self.assertRaisesRegex(AssertionError, 'MATTER_TEST_BUILD'):
                native.validate_apk(self.apk(directory, qa=False), "package: name='com.matterapp.online.qa'")

    def test_missing_x86_native_libraries_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(AssertionError, 'x86_64'):
                native.validate_apk(self.apk(directory, abi=False), "package: name='com.matterapp.online.qa'")

    def test_native_selector_ignores_hidden_bounds_and_selects_specific_label(self):
        tree = ET.fromstring('<hierarchy><node text="No bags available" bounds="[0,0][0,0]" />'
            '<node text="Customer, No bags available, More text" bounds="[0,0][400,500]" />'
            '<node content-desc="No bags available" enabled="true" bounds="[30,500][200,600]" /></hierarchy>')
        node = native.find_node(tree, 'No bags available')
        self.assertEqual(native.bounds(node), (30, 500, 200, 600))

    def test_a_failed_step_is_persisted_as_failed_and_never_skipped(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with patch.object(journey, 'diagnostic'), self.assertRaisesRegex(AssertionError, 'missing actual UI'):
                journey.step('required-native-step', lambda: native.require(False, 'missing actual UI'))
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(report['steps'][0]['status'], 'failed')
            self.assertEqual(report['skipped'], 0)

    def test_both_native_journeys_execute_all_fifteen_required_steps(self):
        methods = ['setup', 'login_and_cache', 'offline_cold_start', 'save_no_bags', 'pending_after_restart',
                   'reconnect', 'server_confirmation', 'acknowledged_restart', 'repeated_resume', 'final_assertions',
                   'manual_entry_without_camera_offline', 'manual_draft_restart_and_save', 'manual_pending_after_restart',
                   'manual_reconnect', 'manual_acknowledged_restart']
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            for method in methods:
                setattr(journey, method, lambda: None)
            journey.run()
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(report['status'], 'passed')
            self.assertEqual(report['skipped'], 0)
            self.assertEqual(len(report['steps']), 15)
            self.assertTrue(all(step['status'] == 'passed' for step in report['steps']))
            self.assertEqual(report['steps'][10]['name'], 'denied_camera_manual_entry_offline')
            self.assertEqual(report['steps'][-1]['name'], 'manual_acknowledgement_survives_restart')


class ManualRecoveryAssertions(unittest.TestCase):
    def setUp(self):
        self.info = {'driverA': {'id': 'driver-a'}, 'collection': {'id': 'collection-a'}, 'bagId': 'BAG-00523'}
        self.original_bags = [{'_id': 'bag-a', 'bagId': 'BAG-00523', 'lifecycleState': 'with_customer',
                               'location': 'customer', 'status': 'in_use', 'custodyVersion': 1,
                               'assignedTo': {'driver': 'driver-a'}, 'history': []}]
        self.collection = {'_id': 'collection-a', 'status': 'completed', 'collectionDetails': {'noBagsAvailable': True},
                           'bagReturnReceipts': [], 'collectionRefund': {'history': []}}
        self.entry = '2026-12-04T10:00:00.000Z'
        self.saved = '2026-12-04T10:00:03.000Z'
        self.reconnect = '2026-12-04T10:02:00.000Z'
        self.pending = {'eventId': 'manual-entry-id', 'occurredAt': self.entry, 'occurredAtSource': 'manual_entry'}
        bag = copy.deepcopy(self.original_bags[0])
        bag.update(lifecycleState='collected', location='driver', custodyVersion=2,
                   history=[{'eventType': 'collect', **self.pending, 'timestamp': '2026-12-04T10:02:01.000Z',
                             'assignedBy': {'user': 'driver-a'}, 'acquisition': 'manual', 'physicalScan': False}])
        self.state = {'bags': [bag], 'deliveries': [copy.deepcopy(self.collection)], 'reviews': [], 'photoReceipts': [],
                      'uploadedObjects': 0, 'requests': [{'method': 'PATCH', 'path': '/api/bags/BAG-00523/return'}]}

    def check(self):
        return native.assert_manual_receipt(self.state, self.info, self.original_bags, self.collection,
                                            self.entry, self.saved, self.reconnect, self.pending)

    def test_manual_native_event_and_clock_match_one_collection_without_other_effects(self):
        receipt = self.check()
        self.assertEqual(receipt['eventId'], self.pending['eventId'])
        self.assertEqual(receipt['historyCount'], 1)
        self.assertFalse(receipt['warehouseReceiptCreated'])

    def test_native_manual_time_cannot_be_replaced_by_receipt_time(self):
        self.state['bags'][0]['history'][0]['occurredAt'] = self.reconnect
        with self.assertRaisesRegex(AssertionError, 'exact manual event ID/time'):
            self.check()

    def test_manual_entry_cannot_claim_camera_evidence(self):
        for change in ({'physicalScan': True}, {'scannedAt': self.entry}, {'acquisition': 'qr'}):
            with self.subTest(change=change):
                event = self.state['bags'][0]['history'][0]
                original = copy.deepcopy(event)
                event.update(change)
                with self.assertRaisesRegex(AssertionError, 'physical camera scan'):
                    self.check()
                self.state['bags'][0]['history'][0] = original

    def test_manual_record_source_and_owner_must_survive(self):
        event = self.state['bags'][0]['history'][0]
        event['occurredAtSource'] = 'server_received'
        with self.assertRaisesRegex(AssertionError, 'clock source'):
            self.check()
        event['occurredAtSource'] = 'manual_entry'
        event['assignedBy']['user'] = 'driver-b'
        with self.assertRaisesRegex(AssertionError, 'recording actor'):
            self.check()

    def test_duplicate_custody_or_history_fails(self):
        self.state['bags'][0]['custodyVersion'] = 3
        with self.assertRaisesRegex(AssertionError, 'one bag custody version'):
            self.check()
        self.state['bags'][0]['custodyVersion'] = 2
        self.state['bags'][0]['history'] *= 2
        with self.assertRaisesRegex(AssertionError, 'exactly one collect event'):
            self.check()

    def test_warehouse_receipt_or_refund_mutation_fails(self):
        self.state['bags'][0]['returnedAt'] = self.reconnect
        with self.assertRaisesRegex(AssertionError, 'warehouse return receipt'):
            self.check()
        del self.state['bags'][0]['returnedAt']
        self.state['deliveries'][0]['collectionRefund']['status'] = 'refunded'
        with self.assertRaisesRegex(AssertionError, 'warehouse receipt or refund'):
            self.check()

    def test_offline_manual_write_cannot_be_hidden_by_an_unchanged_server_bag(self):
        self.state['bags'] = copy.deepcopy(self.original_bags)
        with self.assertRaisesRegex(AssertionError, 'write reached the backend while disconnected'):
            native.assert_manual_unsubmitted(self.state, self.info, self.original_bags, self.collection)
        self.state['requests'] = []
        native.assert_manual_unsubmitted(self.state, self.info, self.original_bags, self.collection)


class NativeAvdDirectoryGuards(unittest.TestCase):
    def run_setup(self, mode='success'):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        tools, runner, results = root / 'bin', root / 'runner', root / 'results'
        for directory in (tools, runner, results):
            directory.mkdir()
        (tools / 'avdmanager').write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
args=sys.argv[1:]
name=args[args.index('--name')+1]
path=pathlib.Path(args[args.index('--path')+1])
home=pathlib.Path(os.environ['ANDROID_AVD_HOME'])
assert path == home / (name+'.avd')
assert pathlib.Path(os.environ['ANDROID_USER_HOME']) == pathlib.Path(os.environ['ANDROID_SDK_HOME']) / '.android'
assert os.environ['ANDROID_EMULATOR_HOME'] == os.environ['ANDROID_USER_HOME']
assert home == pathlib.Path(os.environ['ANDROID_USER_HOME']) / 'avd'
path.mkdir()
if os.environ['AVD_TEST_MODE'] != 'missing-index': (home / (name+'.ini')).write_text('path='+str(path))
if os.environ['AVD_TEST_MODE'] != 'missing-config': (path / 'config.ini').write_text('AvdId='+name)
pathlib.Path(os.environ['AVD_TEST_ENV']).write_text(json.dumps({k:os.environ[k] for k in ('HOME','ANDROID_HOME','ANDROID_SDK_HOME','ANDROID_USER_HOME','ANDROID_EMULATOR_HOME','ANDROID_AVD_HOME')}))
''')
        (tools / 'emulator').write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
assert sys.argv[1:] == ['-list-avds']
previous=json.loads(pathlib.Path(os.environ['AVD_TEST_ENV']).read_text())
assert all(os.environ[k] == v for k,v in previous.items())
if os.environ['AVD_TEST_MODE'] != 'undiscoverable': print('matter-native-recovery')
''')
        for tool in tools.iterdir():
            tool.chmod(0o755)
        helper = Path(__file__).resolve().parents[1] / '.github/scripts/native-avd.sh'
        env = {**os.environ, 'PATH': str(tools) + os.pathsep + os.environ['PATH'], 'RUNNER_TEMP': str(runner),
               'ANDROID_HOME': '/unchanged/sdk', 'ANDROID_AVD_HOME': '/old/incorrect/avd',
               'AVD_TEST_MODE': mode, 'AVD_TEST_ENV': str(root / 'created-env.json')}
        outcome = subprocess.run(['bash', '-c', 'set -euo pipefail; source "$1"; prepare_native_avd "$2" "$3"',
                                  'avd-test', str(helper), 'system-images;android-36;google_apis_ps16k;x86_64', str(results)],
                                 env=env, text=True, capture_output=True, timeout=5)
        return root, results, outcome

    def test_creation_and_discovery_share_task_owned_home_outside_results(self):
        root, results, outcome = self.run_setup()
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        env = json.loads((root / 'created-env.json').read_text())
        self.assertEqual(env['HOME'], os.environ['HOME'])
        self.assertEqual(env['ANDROID_HOME'], '/unchanged/sdk')
        self.assertTrue(Path(env['ANDROID_AVD_HOME']).is_relative_to(root / 'runner'))
        self.assertFalse(Path(env['ANDROID_AVD_HOME']).is_relative_to(results))
        self.assertEqual((results / 'avd-discovery.txt').read_text().strip(), 'matter-native-recovery')

    def test_missing_index_config_or_emulator_discovery_stops_before_launch(self):
        for mode in ('missing-index', 'missing-config', 'undiscoverable'):
            with self.subTest(mode=mode):
                _, results, outcome = self.run_setup(mode)
                self.assertNotEqual(outcome.returncode, 0)
                self.assertTrue((results / 'avd-environment.txt').exists())


if __name__ == '__main__':
    unittest.main(verbosity=2)
