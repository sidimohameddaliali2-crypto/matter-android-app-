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
                        'collectionDetails': {'noBagsAvailable': True, 'collectedPhotoUrl': '/uploads/door.jpg', 'collectedAt': None, 'attemptedAt': self.attempt,
                            'completionReceipt': {'eventId': 'collection:test-event', 'actor': 'driver-a',
                              'noBagsAvailable': True, 'occurredAt': self.attempt, 'receivedAt': '2026-12-04T09:02:01.000Z'}},
                        'proof': {'photoSource': 'camera'},
                        'timeline': [{'operationId': 'collection:test-event', 'newValues': {'noBagsAvailable': True}}]}],
                      'bags': copy.deepcopy(self.bags), 'reviews': [], 'photoReceipts': [{'orderId': 'collection-a', 'actor': 'driver-a',
                          'url': '/uploads/door.jpg', 'clientId': 'photo-1'}], 'uploadedObjects': 1,
                      'requests': [{'method': 'POST', 'path': '/api/deliveries/collection-a/collect/v3'}]}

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
        pending = {'eventId': 'collection:test-event', 'occurredAt': self.attempt, 'photoId': 'photo-1'}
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

    def test_missing_or_foreign_door_photo_fails(self):
        for receipts in ([], [{**self.state['photoReceipts'][0], 'orderId': 'other-stop'}]):
            with self.subTest(receipts=receipts), self.assertRaisesRegex(AssertionError, 'door photo|Door photo'):
                self.state['photoReceipts'] = receipts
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
            with patch.dict(os.environ, PAIRED_COLLECTIONS_BROWSER='0'):
                journey.run()
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(report['status'], 'passed')
            self.assertEqual(report['skipped'], 0)
            self.assertEqual(len(report['steps']), 15)
            self.assertTrue(all(step['status'] == 'passed' for step in report['steps']))
            self.assertEqual(report['steps'][10]['name'], 'denied_camera_manual_entry_offline')
            self.assertEqual(report['steps'][-1]['name'], 'manual_acknowledgement_survives_restart')

    def test_paired_mode_requires_multi_bag_after_all_existing_recovery_steps(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, PAIRED_COLLECTIONS_BROWSER='1'):
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with patch.object(journey, 'step') as step:
                journey.run()
            names = [call.args[0] for call in step.call_args_list]
            self.assertEqual(len(names), 16)
            self.assertEqual(names[-2:], ['manual_acknowledgement_survives_restart', 'paired_multi_bag'])

    def test_paired_location_accuracy_uses_one_focused_emulator_choice_and_requires_enabled_location(self):
        def prompt(package='com.google.android.gms', message=None):
            root = ET.Element('hierarchy')
            ET.SubElement(root, 'node', {'package': package, 'resource-id': package + ':id/message',
                'text': message or 'For a better experience, your device will need to use Location Accuracy '})
            for detail in ('Device location', 'Location Accuracy, which provides more accurate location for apps and services.'):
                ET.SubElement(root, 'node', {'package': package, 'resource-id': package + ':id/text', 'text': detail})
            ET.SubElement(root, 'node', {'package': package, 'resource-id': 'android:id/button1', 'text': 'Turn on',
                'class': 'android.widget.Button', 'enabled': 'true', 'clickable': 'true', 'bounds': '[10,10][80,40]'})
            return root

        def app(label):
            root = ET.Element('hierarchy')
            ET.SubElement(root, 'node', {'package': native.PACKAGE, 'content-desc': label,
                'enabled': 'true', 'clickable': 'true', 'bounds': '[80,80][160,140]'})
            return root

        focus = '  mCurrentFocus=Window{abc u0 com.google.android.gms/com.google.android.location.settings.LocationSettingsCheckerActivity}'
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            journey.report['steps'].append({'name': 'paired_multi_bag', 'status': 'running'})
            frames = [app('Take delivery photo'), prompt('another.app'), prompt(message='Different settings'),
                      prompt(), prompt(), prompt(), prompt(), app('Use Photo'), app('Stop details')]
            with patch.object(journey, 'read_tree', side_effect=frames), patch.object(journey, 'tap_node') as tap, \
                 patch.object(journey, 'adb', side_effect=['1', 'mCurrentFocus=null', '1', focus, 'true']) as adb, \
                 patch.object(native.time, 'sleep'):
                journey.capture_paired_photo('Take delivery photo')
                self.assertEqual([native.labels(c.args[0]) for c in tap.call_args_list],
                                 [['Take delivery photo'], ['Turn on'], ['Use Photo']])
                adb.assert_called_with('shell', 'cmd', 'location', 'is-location-enabled', '--user', '0')
            self.assertEqual(journey.report['pairedEmulatorLocation'], {'choice': 'Turn on', 'deviceLocationEnabled': True})
            with patch.object(journey, 'read_tree', return_value=prompt()), patch.object(journey, 'tap_node') as tap:
                with self.assertRaisesRegex(AssertionError, 'requested Location Accuracy again'):
                    journey.tree()
                for step in ({'name': 'native_login_and_cached_work', 'status': 'running'},
                             {'name': 'paired_multi_bag', 'status': 'failed'}):
                    journey.report['steps'][-1] = step
                    self.assertIsNotNone(native.location_accuracy_turn_on(journey.tree()))
                tap.assert_not_called()
            journey.report['steps'][-1] = {'name': 'paired_multi_bag', 'status': 'running'}
            del journey.report['pairedEmulatorLocation']
            with patch.object(journey, 'read_tree', return_value=prompt()), patch.object(journey, 'tap_node') as tap, \
                 patch.object(journey, 'adb', return_value='0'), self.assertRaisesRegex(AssertionError, 'disposable'):
                journey.tree()
            tap.assert_not_called()
            with patch.object(journey, 'read_tree', side_effect=[prompt(), prompt(), app('Use Photo')]), \
                 patch.object(journey, 'tap_node'), patch.object(journey, 'adb', side_effect=['1', focus, 'false']), \
                 self.assertRaisesRegex(AssertionError, 'remained disabled'):
                journey.tree()

    def test_postfailure_diagnostics_match_original_owner_and_emit_only_safe_transport_facts(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            journey.paired_diagnostic_identity = ('pickup', 'driver', 'action', 'photo', 1)
            upload = {'method': 'POST', 'path': '/api/upload/delivery-photo'}
            state = {'requests': [upload, upload], 'deliveries': [{'_id': 'pickup'}], 'photoReceipts': []}
            item = {'deliveryId': 'pickup', 'operationId': 'action', 'data': {'photo': {'clientId': 'photo'}},
                    'status': 'failed', 'retryable': True, 'error': 'SENSITIVE SERVER DETAIL', 'lastErrorStatus': 503}
            with patch.object(journey, 'api', return_value=state), patch.object(journey, 'adb'), patch.object(
                journey, 'read_paired_outbox', return_value={'accountKey': 'delivery_sync_queue:driver', 'item': item}
            ):
                journey.paired_failure_diagnostics()
                self.assertEqual(journey.report['pairedFailureDiagnostics'], {
                    'photoPosts': 1, 'pickupPosts': 0, 'originalPhotoReceipt': False, 'originalPickupReceipt': False,
                    'originalReviewReceipt': False, 'queueState': 'failed', 'retryable': True, 'uploadUrlSaved': False,
                    'httpStatus': 503, 'errorKind': 'other'})
                self.assertNotIn('SENSITIVE', json.dumps(journey.report))
                item['operationId'] = 'another-owner-action'
                with self.assertRaisesRegex(AssertionError, 'queue identity differs'):
                    journey.paired_failure_diagnostics()
                self.assertNotIn('queueState', journey.report['pairedFailureDiagnostics'])

    def test_incorrect_paired_pickup_stops_before_permission_change_or_ready_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            journey.info = {'successPickup': {'id': 'a' * 24, 'customerName': 'Paired Multi Bag', 'bagIds': ['BAG-00821']}}
            with patch.object(journey, 'adb') as adb, self.assertRaisesRegex(AssertionError, 'exact synthetic'):
                journey.paired_multi_bag()
            adb.assert_not_called()
            self.assertFalse((Path(directory) / 'phone-multibag-ready.json').exists())

    def test_early_setup_failure_retains_stage_and_exit_without_dumping_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = Path(__file__).resolve().parents[1] / '.github/scripts/native-driver-recovery.sh'
            env = {**os.environ, 'NATIVE_RESULTS_DIR': str(root / 'results'), 'NATIVE_BACKEND_DIR': str(root),
                   'NATIVE_ARTIFACT_DIR': str(root), 'ANDROID_SDK_ROOT': str(root / 'missing-sdk'),
                   'SOURCE_SHA': 'a' * 40, 'BACKEND_SHA': 'b' * 40, 'UNRELATED_TEST_SECRET': 'must-never-be-logged'}
            outcome = subprocess.run(['bash', str(script)], env=env, text=True, capture_output=True, timeout=5)
            self.assertNotEqual(outcome.returncode, 0)
            report = json.loads((root / 'results/failure.json').read_text())
            self.assertEqual(report['stage'], 'source_and_sdk_identity')
            self.assertEqual(report['exitCode'], 1)
            self.assertGreater(report['line'], 0)
            self.assertNotIn('must-never-be-logged', outcome.stdout + outcome.stderr + json.dumps(report))

    def test_keyboard_facts_distinguish_visibility_from_request_and_window_focus(self):
        focused = 'mCurrentFocus=Window{a u0 com.matterapp.online.qa/com.matterapp.online.qa.MainActivity}'
        for method, window, expected in [
            ('mInputShown=true mImeWindowVis=0x3', focused, (True, True)),
            ('mInputShown=true mImeWindowVis=3', focused, (True, True)),
            ('mInputShown=false mImeWindowVis=0x3', focused, (True, True)),
            ('mInputShown=false mImeWindowVis=0x0', focused, (False, True)),
            ('mInputShown=true mImeWindowVis=0x1', focused, (False, True)),
            ('mInputShown=true', focused, (None, True)),
            ('mInputShown=true mImeWindowVis=0x3', 'mCurrentFocus=Window{u0 launcher/.Home}', (True, False)),
            ('unrecognized device dump', '', (None, None)),
        ]:
            with self.subTest(method=method, window=window):
                state = native.keyboard_state(method, window)
                self.assertEqual((state['imeWindowVisible'], state['qaWindowFocused']), expected)

    def test_keyboard_sampling_never_sends_keys_and_only_sanitized_state_is_retained(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with patch.object(journey, 'adb', side_effect=[
                'mInputShown=false mImeWindowVis=0x0 editorText=private-test-value',
                'mCurrentFocus=Window{a u0 com.matterapp.online.qa/.MainActivity}',
            ]) as adb:
                journey.read_keyboard_state('login')
            self.assertEqual(adb.call_count, 2)
            report = (Path(directory) / 'journey.json').read_text()
            self.assertNotIn('private-test-value', report)
            self.assertFalse(json.loads(report)['keyboardChecks'][0]['imeWindowVisible'])

    def test_password_text_is_removed_from_retained_ui_xml(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            xml = '<?xml version="1.0"?><hierarchy><node class="android.widget.EditText" password="true" '
            xml += 'text="synthetic-secret-value" content-desc="synthetic-secret-value" /></hierarchy>'
            with patch.object(journey, 'adb', side_effect=['', xml]):
                root = journey.tree()
            self.assertEqual(next(root.iter('node')).get('text'), 'synthetic-secret-value')
            self.assertNotIn('synthetic-secret-value', (Path(directory) / 'last-window.xml').read_text())


class NativeTabBarGeometryGuards(unittest.TestCase):
    def tree(self):
        root = ET.Element('hierarchy')
        app = ET.SubElement(root, 'node', {'package': native.PACKAGE,
            'resource-id': native.PACKAGE + ':id/action_bar_root', 'bounds': '[0,0][500,900]'})
        content = ET.SubElement(app, 'node', {'package': native.PACKAGE,
            'resource-id': 'android:id/content', 'bounds': '[0,0][500,860]'})
        ET.SubElement(content, 'node', {'package': native.PACKAGE, 'class': 'android.widget.TextView',
                                      'text': 'Dashboard', 'bounds': '[10,10][100,30]', 'enabled': 'true'})
        for index, label in enumerate(('Dashboard', 'Delivery', 'Return Bag', 'Route', 'Profile')):
            target = ET.SubElement(content, 'node', {'package': native.PACKAGE, 'content-desc': label,
                'clickable': 'true', 'enabled': 'true', 'bounds': f'[{index * 100},780][{(index + 1) * 100},840]'})
            ET.SubElement(target, 'node', {'package': native.PACKAGE, 'class': 'android.widget.TextView',
                'text': label, 'enabled': 'true', 'bounds': f'[{index * 100 + 5},810][{(index + 1) * 100 - 5},835]'})
        return root

    def tabs(self, root):
        return [node for node in root.iter('node') if node.get('clickable') == 'true']

    def test_five_actual_labels_are_inside_distinct_targets_and_observed_qa_frames(self):
        report = native.tab_bar_geometry(self.tree())
        self.assertEqual(report['status'], 'passed')
        self.assertEqual(len(report['tabs']), 5)
        self.assertEqual(report['errors'], [])
        self.assertFalse(report['navigationRegionObserved'])
        self.assertEqual(report['navigationObservation'], 'not_exposed_in_ui_hierarchy')

    def test_zero_area_text_fails_even_when_all_clickable_targets_are_positive(self):
        root = self.tree()
        for target in self.tabs(root):
            next(iter(target)).set('bounds', '[0,0][0,0]')
        report = native.tab_bar_geometry(root)
        self.assertEqual(report['status'], 'failed')
        self.assertEqual(len([error for error in report['errors'] if 'empty or clipped' in error]), 5)
        self.assertTrue(all(tab['targetBounds'] and tab['labelBounds'] is None for tab in report['tabs']))

    def test_partial_text_clipping_or_target_outside_content_fails(self):
        for rectangle, message in [('[5,830][95,850]', 'outside its target'), ('[5,810][105,835]', 'outside its target')]:
            root = self.tree()
            next(iter(self.tabs(root)[0])).set('bounds', rectangle)
            self.assertTrue(any(message in error for error in native.tab_bar_geometry(root)['errors']))
        root = self.tree()
        self.tabs(root)[0].set('bounds', '[0,780][100,870]')
        self.assertTrue(any('outside the observed QA content/root' in error
                            for error in native.tab_bar_geometry(root)['errors']))

    def test_missing_foreign_disabled_or_duplicate_actual_label_cannot_pass(self):
        for mutation in ('missing', 'foreign', 'disabled', 'duplicate'):
            with self.subTest(mutation=mutation):
                root = self.tree()
                target = self.tabs(root)[2]
                label = next(iter(target))
                if mutation == 'missing':
                    target.remove(label)
                elif mutation == 'foreign':
                    label.set('package', 'com.example.other')
                elif mutation == 'disabled':
                    label.set('enabled', 'false')
                else:
                    target.append(copy.deepcopy(label))
                self.assertEqual(native.tab_bar_geometry(root)['status'], 'failed')

    def test_duplicate_content_wrong_target_or_overlapping_targets_fail(self):
        for mutation in ('duplicate_content', 'wrong_target', 'overlap'):
            with self.subTest(mutation=mutation):
                root = self.tree()
                if mutation == 'duplicate_content':
                    ET.SubElement(root, 'node', {'package': native.PACKAGE, 'resource-id': 'android:id/content',
                                                'bounds': '[0,0][500,860]'})
                elif mutation == 'wrong_target':
                    self.tabs(root)[2].set('content-desc', 'Unrelated action')
                else:
                    self.tabs(root)[1].set('bounds', '[90,780][200,840]')
                self.assertEqual(native.tab_bar_geometry(root)['status'], 'failed')

    def test_only_positive_observed_system_navigation_bounds_are_used(self):
        root = self.tree()
        navigation = ET.SubElement(root, 'node', {'package': 'com.android.systemui',
            'resource-id': 'com.android.systemui:id/navigation_bar_frame', 'bounds': '[0,860][500,900]'})
        report = native.tab_bar_geometry(root)
        self.assertEqual(report['status'], 'passed')
        self.assertTrue(report['navigationRegionObserved'])
        navigation.set('bounds', '[0,825][500,900]')
        self.assertEqual(native.tab_bar_geometry(root)['status'], 'failed')
        navigation.set('bounds', '[0,0][0,0]')
        report = native.tab_bar_geometry(root)
        self.assertEqual(report['status'], 'passed')
        self.assertFalse(report['navigationRegionObserved'])
        self.assertIsNone(report['navigationRegions'][0]['bounds'])

    def test_unknown_or_stale_focus_and_visible_keyboard_refuse_geometry_acceptance(self):
        for state in [
            {'qaWindowFocused': False, 'imeWindowVisible': False, 'sampleDurationMs': 20},
            {'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 20},
            {'qaWindowFocused': None, 'imeWindowVisible': None, 'sampleDurationMs': 20},
            {'qaWindowFocused': True, 'imeWindowVisible': False, 'sampleDurationMs': 3001},
        ]:
            with self.subTest(state=state), tempfile.TemporaryDirectory() as directory:
                journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
                with patch.object(journey, 'read_keyboard_state', return_value=state) as observation, \
                     patch.object(journey, 'tree', return_value=self.tree()) as tree, patch.object(journey, 'adb') as adb:
                    with self.assertRaisesRegex(AssertionError, 'freshly focused'):
                        journey.verify_tab_bar_geometry('test')
                    self.assertEqual(observation.call_count, 3)
                    self.assertEqual(tree.call_count, 3)
                    adb.assert_not_called()
                    self.assertNotIn('tabBarGeometry', journey.report)

    def test_slow_window_reads_recapture_hierarchy_before_a_fresh_final_observation(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            root = self.tree()
            (Path(directory) / 'last-window.xml').write_bytes(ET.tostring(root, encoding='utf-8'))
            events = []
            observations = iter([4100, 4200, 240])

            def tree():
                events.append('tree')
                return root

            def observe(stage):
                events.append('focus')
                return {'qaWindowFocused': True, 'imeWindowVisible': False, 'sampleDurationMs': next(observations)}

            with patch.object(journey, 'read_keyboard_state', side_effect=observe), \
                 patch.object(journey, 'tree', side_effect=tree), patch.object(journey, 'adb', return_value=b'png') as adb:
                journey.verify_tab_bar_geometry('slow-first')
                adb.assert_called_once_with('exec-out', 'screencap', '-p', binary=True)
            self.assertEqual(events, ['tree', 'focus', 'tree', 'focus', 'tree', 'focus'])
            self.assertEqual(journey.report['tabBarGeometry'][0]['status'], 'passed')

    def test_failed_geometry_retains_actual_bounds_xml_and_screenshot_without_input(self):
        root = self.tree()
        next(iter(self.tabs(root)[0])).set('bounds', '[0,0][0,0]')
        with tempfile.TemporaryDirectory() as directory:
            journey = native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            xml = ET.tostring(root, encoding='utf-8')
            (Path(directory) / 'last-window.xml').write_bytes(xml)
            with patch.object(journey, 'read_keyboard_state', return_value={
                'qaWindowFocused': True, 'imeWindowVisible': False, 'sampleDurationMs': 20
            }), patch.object(journey, 'tree', return_value=root), patch.object(journey, 'adb', return_value=b'png') as adb:
                with self.assertRaisesRegex(AssertionError, 'Native tab bar geometry failed'):
                    journey.verify_tab_bar_geometry('observed')
                adb.assert_called_once_with('exec-out', 'screencap', '-p', binary=True)
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(report['tabBarGeometry'][0]['status'], 'failed')
            self.assertEqual((Path(directory) / 'observed-tab-bounds.xml').read_bytes(), xml)
            self.assertEqual((Path(directory) / 'observed-tab-bounds.png').read_bytes(), b'png')


class NativeTextEntryGuards(unittest.TestCase):
    def journey(self, directory):
        return native.Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))

    def node(self, text, focused=True, secret=False):
        return ET.Element('node', {'class': 'android.widget.EditText', 'text': text,
            'focused': str(focused).lower(), 'password': str(secret).lower(), 'bounds': '[10,10][300,100]',
            'package': native.PACKAGE})

    def test_failed_or_timed_out_adb_input_never_echoes_injected_values(self):
        value = 'synthetic-secret-must-stay-private'
        failures = [SimpleNamespace(returncode=1, stdout=b'', stderr=('Rejected input: ' + value).encode()),
                    subprocess.TimeoutExpired(['adb', 'shell', 'input', 'text', value], 20)]
        for failure in failures:
            with self.subTest(failure=type(failure).__name__), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                mock = {'side_effect': failure} if isinstance(failure, Exception) else {'return_value': failure}
                with patch.object(native.subprocess, 'run', **mock), self.assertRaises(RuntimeError) as caught:
                    journey.adb('shell', 'input', 'text', value)
                self.assertNotIn(value, str(caught.exception))
                self.assertIn('[REDACTED]', str(caught.exception))

    def test_ime_death_after_observation_never_turns_into_activity_back(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            visible = {'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 20}
            hidden = {**visible, 'imeWindowVisible': False}
            # The observed hosted failure killed Gboard after a positive IME
            # sample. The only injected key must stay an input submit; no
            # activity navigation key may run even if the keyboard vanished.
            with patch.object(journey, 'read_keyboard_state', side_effect=[visible, hidden]), \
                 patch.object(journey, 'edit_field', side_effect=[self.node('BAG_00523'), self.node('BAG_00523', focused=False)]), \
                 patch.object(journey, 'adb') as adb:
                journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
            adb.assert_called_once_with('shell', 'input', 'keyevent', 'KEYCODE_ENTER')

    def test_input_submit_refuses_changed_unfocused_or_foreign_app_fields(self):
        nodes = [self.node('BAG_0052'), self.node('BAG_00523', focused=False), self.node('BAG_00523')]
        nodes[-1].set('package', 'another.app')
        for field in nodes:
            with self.subTest(field=field.attrib), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                with patch.object(journey, 'read_keyboard_state', return_value={
                    'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 20}), \
                     patch.object(journey, 'edit_field', return_value=field), patch.object(journey, 'adb') as adb:
                    with self.assertRaisesRegex(AssertionError, 'input no longer matches'):
                        journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
                adb.assert_not_called()

    def test_stale_or_unknown_window_prevents_input_submit(self):
        for focus, duration in [(None, 20), (False, 20), (True, 3001)]:
            with self.subTest(focus=focus, duration=duration), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                with patch.object(journey, 'read_keyboard_state', return_value={
                    'qaWindowFocused': focus, 'imeWindowVisible': True, 'sampleDurationMs': duration}) as read_state, \
                     patch.object(journey, 'edit_field', return_value=self.node('BAG_00523')) as read_field, \
                     patch.object(journey, 'adb') as adb:
                    with self.assertRaisesRegex(AssertionError, 'not freshly focused after three observations'):
                        journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
                self.assertEqual(read_state.call_count, 3)
                self.assertEqual(read_field.call_count, 3)
                adb.assert_not_called()

    def test_one_slow_sample_is_replaced_by_fresh_readback_before_one_input_key(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            observations = []
            states = iter([
                {'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 4080},
                {'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 20},
                {'qaWindowFocused': True, 'imeWindowVisible': False, 'sampleDurationMs': 20},
            ])

            def read_field(index):
                observations.append('field')
                return self.node('BAG_00523')

            def read_state(stage):
                observations.append('window')
                return next(states)

            def adb(*args):
                observations.append('key')

            with patch.object(journey, 'read_keyboard_state', side_effect=read_state), \
                 patch.object(journey, 'edit_field', side_effect=read_field), \
                 patch.object(journey, 'adb', side_effect=adb) as input_command:
                journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
            self.assertEqual(observations, ['field', 'window', 'field', 'window', 'key', 'field', 'window'])
            input_command.assert_called_once_with('shell', 'input', 'keyevent', 'KEYCODE_ENTER')

    def test_resampling_rechecks_contents_and_cannot_submit_a_changed_field(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            with patch.object(journey, 'read_keyboard_state', return_value={
                'qaWindowFocused': True, 'imeWindowVisible': True, 'sampleDurationMs': 4080}) as read_state, \
                 patch.object(journey, 'edit_field', side_effect=[self.node('BAG_00523'), self.node('BAG_0052')]), \
                 patch.object(journey, 'adb') as adb:
                with self.assertRaisesRegex(AssertionError, 'input no longer matches'):
                    journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
            self.assertEqual(read_state.call_count, 1)
            adb.assert_not_called()

    def test_visible_or_unknown_ime_cannot_reach_business_submission(self):
        for visibility in [True, None]:
            with self.subTest(visibility=visibility), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                with patch.object(journey, 'read_keyboard_state', return_value={
                    'qaWindowFocused': True, 'imeWindowVisible': visibility, 'sampleDurationMs': 20}) as read_state, \
                     patch.object(journey, 'edit_field', return_value=self.node('BAG_00523')), \
                     patch.object(journey, 'adb') as adb, patch.object(native.time, 'sleep'):
                    with self.assertRaisesRegex(AssertionError, 'submission refused without navigation keys'):
                        journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
                self.assertEqual(read_state.call_count, 9)
                adb.assert_called_once_with('shell', 'input', 'keyevent', 'KEYCODE_ENTER')

    def test_changed_contents_after_input_submit_cannot_reach_business_button(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            with patch.object(journey, 'read_keyboard_state', return_value={
                'qaWindowFocused': True, 'imeWindowVisible': False, 'sampleDurationMs': 20}), \
                 patch.object(journey, 'edit_field', side_effect=[self.node('BAG_00523'), self.node('BAG_0052', focused=False)]), \
                 patch.object(journey, 'adb') as adb:
                with self.assertRaisesRegex(AssertionError, 'Input contents changed'):
                    journey.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
            adb.assert_called_once_with('shell', 'input', 'keyevent', 'KEYCODE_ENTER')

    def login_form(self, driver, focused=False, extra_character=False, wrong_email=False):
        root = ET.Element('hierarchy')
        for node in [self.node('incorrect' if wrong_email else driver['email'], False),
                     self.node('•' * (len(driver['password']) + int(extra_character)), not focused, True)]:
            node.set('package', native.PACKAGE)
            root.append(node)
        ET.SubElement(root, 'node', {'package': native.PACKAGE, 'content-desc': 'Sign in',
            'clickable': 'true', 'focusable': 'true', 'enabled': 'true',
            'focused': str(focused).lower(), 'bounds': '[64,1214][1016,1326]'})
        return root

    def test_keyboard_covered_sign_in_activates_only_the_focused_button_with_rechecked_inputs(self):
        driver = {'email': 'drivera@example.invalid', 'password': 'synthetic-password'}
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            with patch.object(journey, 'tree', side_effect=[self.login_form(driver), self.login_form(driver, True)]), \
                 patch.object(journey, 'adb') as adb, patch.object(journey, 'tap_node') as tap:
                journey.activate_native_sign_in(driver)
                self.assertEqual([c.args[-1] for c in adb.call_args_list], ['KEYCODE_TAB', 'KEYCODE_DPAD_CENTER'])
                tap.assert_not_called()
            for form in (self.login_form(driver, True, extra_character=True), self.login_form(driver, True, wrong_email=True)):
                with patch.object(journey, 'tree', return_value=form), patch.object(journey, 'adb') as adb:
                    with self.assertRaisesRegex(AssertionError, 'inputs changed'):
                        journey.activate_native_sign_in(driver)
                    adb.assert_not_called()
            with patch.object(journey, 'tree', return_value=self.login_form(driver)), patch.object(journey, 'adb') as adb:
                with self.assertRaisesRegex(AssertionError, 'did not acquire keyboard focus'):
                    journey.activate_native_sign_in(driver)
                self.assertEqual([c.args[-1] for c in adb.call_args_list], ['KEYCODE_TAB'] * 4)

    def test_standalone_login_requires_both_new_untagged_login_and_authorized_roster_requests(self):
        driver = {'email': 'drivera@example.invalid', 'password': 'synthetic-password'}
        login = {'method': 'POST', 'path': '/api/auth/login'}
        roster = {'method': 'GET', 'path': '/api/deliveries/driver/today'}
        for fresh, error in (([login, roster], None), ([roster], 'No new native login'), ([login], 'authorized driver roster')):
            with self.subTest(fresh=fresh), tempfile.TemporaryDirectory() as directory:
                journey = self.journey(directory)
                journey.info = {'driverA': driver}
                with patch.dict(os.environ, {'PAIRED_COLLECTIONS_BROWSER': '0'}), \
                     patch.object(journey, 'tree', return_value=self.login_form(driver)), patch.object(journey, 'enter_text'), \
                     patch.object(journey, 'finish_text_entry'), patch.object(journey, 'tap'), patch.object(journey, 'wait_text'), \
                     patch.object(journey, 'verify_tab_bar_geometry'), patch.object(journey, 'collection_list'), patch.object(journey, 'diagnostic'), \
                     patch.object(journey, 'api', side_effect=[{'requests': [login, roster]}, {'requests': [login, roster] + fresh}]):
                    if error:
                        with self.assertRaisesRegex(AssertionError, error):
                            journey.login_and_cache()
                    else:
                        journey.login_and_cache()

    def test_a_previous_driver_login_and_a_new_web_login_do_not_prove_native_sign_in(self):
        previous_driver = {'method': 'POST', 'path': '/api/auth/login', 'syntheticDriverLogin': True}
        web_login = {**previous_driver, 'syntheticDriverLogin': False}
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            journey.info = {'driverA': {'email': 'drivera@example.invalid', 'password': 'synthetic-password'}}
            with patch.object(journey, 'enter_text'), patch.object(journey, 'activate_native_sign_in'), \
                 patch.object(journey, 'api', side_effect=[{'requests': [previous_driver]},
                     {'requests': [previous_driver, web_login]}]), \
                 patch.object(native.time, 'monotonic', side_effect=[0, 1, 46]), patch.object(native.time, 'sleep'), \
                 patch.object(journey, 'wait_text') as wait_text:
                with self.assertRaisesRegex(AssertionError, 'no new driver login POST'):
                    journey.paired_login_and_cache()
                wait_text.assert_not_called()

    def test_exact_readback_rejects_the_observed_dropped_first_character(self):
        self.assertFalse(native.entered_text_matches(self.node('rivera@example.invalid'), 'drivera@example.invalid'))
        self.assertTrue(native.entered_text_matches(self.node('drivera@example.invalid'), 'drivera@example.invalid'))
        self.assertFalse(native.entered_text_matches(self.node('BAG_0052'), 'BAG_00523'))
        self.assertTrue(native.entered_text_matches(self.node('BAG_00523'), 'BAG_00523'))

    def test_secret_readback_checks_observable_length_and_secure_field_without_claiming_plaintext(self):
        expected = 'synthetic-password'
        self.assertTrue(native.entered_text_matches(self.node('•' * len(expected), secret=True), expected, True))
        self.assertFalse(native.entered_text_matches(self.node('•' * (len(expected) - 1), secret=True), expected, True))
        self.assertFalse(native.entered_text_matches(self.node(expected, secret=False), expected, True))

    def test_unfocused_control_never_receives_injected_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            with patch.object(journey, 'edit_field', return_value=self.node('Email', focused=False)), \
                 patch.object(journey, 'tap_node'), patch.object(journey, 'adb') as adb, patch.object(native.time, 'sleep'):
                with self.assertRaisesRegex(AssertionError, 'did not acquire focus'):
                    journey.enter_text(0, 'drivera@example.invalid', 'email', 'Email')
            adb.assert_not_called()

    def exercise_entry(self, *, always_drop=False, secret=False):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        journey = self.journey(temporary.name)
        expected = 'synthetic-password' if secret else 'drivera@example.invalid'
        placeholder = '••••••••' if secret else 'Email'
        state = {'value': '', 'focused': False, 'writes': 0, 'clears': 0, 'tap_bounds': []}
        reads = []

        def field(index):
            reads.append(index)
            value = ('•' * len(state['value']) if secret else state['value']) or placeholder
            node = self.node(value, state['focused'], secret)
            node.set('bounds', f'[10,{10 + len(reads)}][300,{100 + len(reads)}]')
            return node

        def tap(node):
            state['focused'] = True
            state['tap_bounds'].append(node.get('bounds'))

        def adb(*args, **kwargs):
            if args[:3] == ('shell', 'input', 'text'):
                self.assertTrue(state['focused'])
                state['writes'] += 1
                state['value'] = args[3][1:] if always_drop or state['writes'] == 1 else args[3]
            elif args[:4] == ('shell', 'input', 'keyevent', 'KEYCODE_DEL'):
                state['clears'] += 1
                state['value'] = ''
            return ''

        with patch.object(journey, 'edit_field', side_effect=field), patch.object(journey, 'tap_node', side_effect=tap), \
             patch.object(journey, 'adb', side_effect=adb), patch.object(native.time, 'sleep'):
            if always_drop:
                with self.assertRaisesRegex(AssertionError, 'two bounded attempts; submission refused'):
                    journey.enter_text(0, expected, 'password' if secret else 'email', placeholder, secret)
            else:
                journey.enter_text(0, expected, 'password' if secret else 'email', placeholder, secret)
        self.assertEqual(state['writes'], 2)
        self.assertEqual(state['clears'], 2)
        self.assertNotEqual(state['tap_bounds'][0], state['tap_bounds'][1])
        report = (Path(temporary.name) / 'journey.json').read_text()
        self.assertNotIn(expected, report)
        self.assertEqual(json.loads(report)['textEntryChecks'][-1]['matched'], not always_drop)

    def test_missing_character_is_cleared_and_retried_with_current_geometry(self):
        self.exercise_entry()

    def test_a_mismatched_input_cannot_reach_submission_after_two_attempts(self):
        self.exercise_entry(always_drop=True)

    def test_masked_password_length_is_verified_without_retaining_the_password(self):
        self.exercise_entry(secret=True)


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


class NativeKvmHostGuards(unittest.TestCase):
    def run_setup(self, mode):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        tools, results = root / 'bin', root / 'results'
        tools.mkdir()
        results.mkdir()
        (tools / 'sudo').write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
args=sys.argv[1:]
with open(os.environ['KVM_TEST_COMMANDS'],'a') as log: log.write(json.dumps(args)+'\\n')
if args[0]=='tee':
 assert args[1]=='/etc/udev/rules.d/99-kvm4all.rules'
 assert 'MODE="0666"' in sys.stdin.read()
elif args[:2]==['udevadm','settle']:
 assert args[2:]==['--timeout=10']
 if os.environ['KVM_TEST_MODE']=='settle-failure': sys.exit(1)
 pathlib.Path(os.environ['KVM_TEST_SETTLED']).touch()
''')
        (tools / 'emulator').write_text('''#!/usr/bin/env python3
import os, pathlib, sys
assert sys.argv[1:]==['-accel-check']
assert pathlib.Path(os.environ['KVM_TEST_SETTLED']).exists()
print('synthetic KVM acceleration check')
sys.exit(1 if os.environ['KVM_TEST_MODE']=='acceleration-failure' else 0)
''')
        for tool in tools.iterdir():
            tool.chmod(0o755)
        helper = Path(__file__).resolve().parents[1] / '.github/scripts/native-kvm.sh'
        env = {**os.environ, 'PATH': str(tools) + os.pathsep + os.environ['PATH'], 'KVM_TEST_MODE': mode,
               'KVM_TEST_COMMANDS': str(root / 'commands.jsonl'), 'KVM_TEST_SETTLED': str(root / 'settled')}
        # Override only the host observations in this shell fixture. Production
        # always checks the real /dev/kvm and real emulator acceleration.
        script = '''set -euo pipefail
source "$1"
native_kvm_device_exists() { [[ "$KVM_TEST_MODE" != missing ]]; }
native_kvm_device_usable() { [[ "$KVM_TEST_MODE" != permissions && -f "$KVM_TEST_SETTLED" ]]; }
prepare_native_kvm "$2"
'''
        outcome = subprocess.run(['bash', '-c', script, 'kvm-test', str(helper), str(results)],
                                 env=env, text=True, capture_output=True, timeout=5)
        return root, results, outcome

    def test_permissions_are_rechecked_after_udev_settles_before_acceleration(self):
        root, results, outcome = self.run_setup('success')
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        commands = [json.loads(line) for line in (root / 'commands.jsonl').read_text().splitlines()]
        self.assertEqual(commands[-2:], [['udevadm', 'trigger', '--name-match=kvm'], ['udevadm', 'settle', '--timeout=10']])
        self.assertIn('read_write=false', (results / 'kvm-before.txt').read_text())
        self.assertIn('read_write=true', (results / 'kvm-after.txt').read_text())
        self.assertTrue((results / 'acceleration.txt').exists())

    def test_missing_device_stops_before_permission_changes_with_a_precise_reason(self):
        root, results, outcome = self.run_setup('missing')
        self.assertNotEqual(outcome.returncode, 0)
        self.assertIn('no KVM character device', outcome.stderr)
        self.assertIn('character_device=false', (results / 'kvm-before.txt').read_text())
        self.assertFalse((root / 'commands.jsonl').exists())

    def test_failed_settle_or_permissions_cannot_be_treated_as_usable_kvm(self):
        for mode, message in [('settle-failure', 'did not settle'), ('permissions', 'cannot read/write')]:
            with self.subTest(mode=mode):
                _, results, outcome = self.run_setup(mode)
                self.assertNotEqual(outcome.returncode, 0)
                self.assertIn(message, outcome.stderr)
                self.assertTrue((results / 'kvm-after.txt').exists())
                self.assertFalse((results / 'acceleration.txt').exists())

    def test_emulator_acceleration_failure_cannot_be_ignored(self):
        _, results, outcome = self.run_setup('acceleration-failure')
        self.assertNotEqual(outcome.returncode, 0)
        self.assertIn('rejected KVM acceleration', outcome.stderr)
        self.assertTrue((results / 'acceleration.txt').exists())


class NativeAdbRootReadinessGuards(unittest.TestCase):
    def run_setup(self, mode, serial='emulator-5554'):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        tools, results = root / 'bin', root / 'results'
        tools.mkdir()
        results.mkdir()
        (tools / 'adb').write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
args=sys.argv[1:]
root=pathlib.Path(os.environ['ROOT_TEST_STATE'])
mode=os.environ['ROOT_TEST_MODE']
with open(root/'commands.jsonl','a') as log: log.write(json.dumps(args)+'\\n')
if args==['wait-for-device']:
 count=root/'observations'
 number=int(count.read_text())+1 if count.exists() else 1
 count.write_text(str(number))
 sys.exit(1 if mode=='offline' or (mode=='delayed-transport' and number==1) else 0)
elif args==['get-serialno']:
 print('another-device' if mode=='foreign-serial' else 'emulator-5554')
elif args==['shell','getprop','ro.kernel.qemu']:
 print('0' if mode=='not-emulator' else '1')
elif args==['shell','id','-u']:
 if mode=='unknown-uid': print('private-unrecognized-output')
 elif mode=='wrong-uid': print('1000')
 elif mode=='already-root' or ((root/'requested').exists() and mode!='stays-shell'): print('0')
 else: print('2000')
elif args==['root']:
 (root/'requested').touch()
 print('private-unrecognized-output',file=sys.stderr)
 sys.exit(1 if mode in ('closed-then-root','delayed-transport') else 0)
else: raise AssertionError('Unexpected ADB command: '+repr(args))
''')
        (tools / 'sleep').write_text('#!/bin/sh\nexit 0\n')
        for tool in tools.iterdir():
            tool.chmod(0o755)
        helper = Path(__file__).resolve().parents[1] / '.github/scripts/native-adb-root.sh'
        env = {**os.environ, 'PATH': str(tools) + os.pathsep + os.environ['PATH'], 'ANDROID_SERIAL': serial,
               'ROOT_TEST_MODE': mode, 'ROOT_TEST_STATE': str(root)}
        outcome = subprocess.run(['bash', '-c', 'set -Eeuo pipefail; source "$1"; prepare_native_adb_root "$2"',
                                  'root-test', str(helper), str(results)], env=env, text=True, capture_output=True, timeout=8)
        commands = [json.loads(line) for line in (root/'commands.jsonl').read_text().splitlines()] if (root/'commands.jsonl').exists() else []
        diagnostic = (results/'adb-root.txt').read_text()
        self.assertNotIn('private-unrecognized-output', diagnostic + outcome.stdout + outcome.stderr)
        return outcome, commands, diagnostic

    def test_closed_root_response_requires_a_new_verified_root_observation(self):
        outcome, commands, diagnostic = self.run_setup('closed-then-root')
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        self.assertEqual(commands.count(['root']), 1)
        self.assertEqual(commands.count(['wait-for-device']), 2)
        self.assertIn('root_request_exit=1', diagnostic)
        self.assertIn('observation=2', diagnostic)
        self.assertIn('uid=0', diagnostic)
        self.assertIn('verified_root=true', diagnostic)

    def test_transient_unavailable_transport_is_reobserved_without_blind_root_request(self):
        outcome, commands, diagnostic = self.run_setup('delayed-transport')
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        self.assertEqual(commands[:2], [['wait-for-device'], ['wait-for-device']])
        self.assertEqual(commands.count(['root']), 1)
        self.assertIn('observation=1 wait_exit=1', diagnostic)
        self.assertIn('observation=3', diagnostic)

    def test_already_root_still_requires_exact_emulator_identity(self):
        outcome, commands, diagnostic = self.run_setup('already-root')
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        self.assertNotIn(['root'], commands)
        self.assertIn(['get-serialno'], commands)
        self.assertIn(['shell', 'getprop', 'ro.kernel.qemu'], commands)
        self.assertIn('verified_root=true', diagnostic)

    def test_wrong_selected_device_stops_before_any_adb_command(self):
        outcome, commands, _ = self.run_setup('already-root', serial='physical-test-device')
        self.assertNotEqual(outcome.returncode, 0)
        self.assertEqual(commands, [])

    def test_foreign_serial_non_emulator_or_wrong_uid_can_never_request_root(self):
        for mode in ('foreign-serial', 'not-emulator', 'wrong-uid'):
            with self.subTest(mode=mode):
                outcome, commands, diagnostic = self.run_setup(mode)
                self.assertNotEqual(outcome.returncode, 0)
                self.assertNotIn(['root'], commands)
                self.assertNotIn('verified_root=true', diagnostic)

    def test_successful_root_command_never_substitutes_for_actual_root_uid(self):
        outcome, commands, diagnostic = self.run_setup('stays-shell')
        self.assertNotEqual(outcome.returncode, 0)
        self.assertEqual(commands.count(['root']), 3)
        self.assertEqual(commands.count(['wait-for-device']), 4)
        self.assertIn('root_request_exit=0', diagnostic)
        self.assertNotIn('verified_root=true', diagnostic)

    def test_unknown_uid_or_unavailable_device_fail_after_bounded_observations(self):
        for mode in ('unknown-uid', 'offline'):
            with self.subTest(mode=mode):
                outcome, commands, diagnostic = self.run_setup(mode)
                self.assertNotEqual(outcome.returncode, 0)
                self.assertEqual(commands.count(['wait-for-device']), 4)
                self.assertNotIn(['root'], commands)
                self.assertNotIn('verified_root=true', diagnostic)


if __name__ == '__main__':
    unittest.main(verbosity=2)
