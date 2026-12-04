#!/usr/bin/env python3
"""Tests of smoke-test guardrails and receipt assertions, not native execution."""
import copy
import importlib.util
import json
from pathlib import Path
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


if __name__ == '__main__':
    unittest.main(verbosity=2)
