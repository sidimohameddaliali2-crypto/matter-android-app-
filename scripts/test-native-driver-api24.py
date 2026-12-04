#!/usr/bin/env python3
"""API 24 harness guard tests. These do not claim Android runtime acceptance."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('api24_recovery', Path(__file__).with_name('native-driver-api24.py'))
api24 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api24)


def auxiliary_vector(page_size=4096, entry_format='<QQ'):
    return b''.join(struct.pack(entry_format, *entry) for entry in ((16, 123), (6, page_size), (11, 0), (0, 0)))


class Api24DeviceGuards(unittest.TestCase):
    def setUp(self):
        self.values = {
            ('shell', 'getprop', 'ro.kernel.qemu'): '1',
            ('shell', 'getprop', 'ro.build.version.sdk'): '24',
            ('shell', 'getprop', 'ro.product.cpu.abi'): 'x86_64',
            ('shell', 'id', '-u'): '0',
            ('shell', 'am', 'get-current-user'): '0',
            ('exec-out', 'cat', '/proc/self/auxv'): auxiliary_vector(),
            ('shell', 'getprop', 'ro.build.fingerprint'): 'synthetic-api24-image',
        }
        self.adb = Mock(side_effect=lambda *args, **kwargs: self.values[args])
        self.environment = {'ANDROID_SERIAL': api24.SERIAL}

    def test_only_exact_disposable_api24_device_passes(self):
        report = api24.validate_api24_device(self.adb, self.environment)
        self.assertEqual(report, {'androidApi': 24, 'androidPageSizeBytes': 4096,
            'androidAbi': 'x86_64', 'native16KiBValidation': False,
            'androidPageSizeSource': '/proc/self/auxv:AT_PAGESZ',
            'androidImageFingerprint': 'synthetic-api24-image'})
        self.adb.assert_any_call('exec-out', 'cat', '/proc/self/auxv', binary=True)
        self.assertFalse(any('getconf' in call.args for call in self.adb.call_args_list))

    def test_kernel_auxiliary_vector_decodes_both_android_reader_word_widths(self):
        for entry_format in ('<II', '<QQ'):
            for size in (4096, 16384, 65536):
                with self.subTest(entry_format=entry_format, size=size):
                    self.assertEqual(api24.parse_api24_auxv_page_size(auxiliary_vector(size, entry_format)), size)

    def test_missing_duplicate_truncated_or_invalid_kernel_page_size_is_rejected(self):
        cases = [b'', b'4096', auxiliary_vector()[:-1], auxiliary_vector()[:-16],
                 auxiliary_vector(0), auxiliary_vector(4097), auxiliary_vector(1 << 30),
                 struct.pack('<QQQQ', 0, 0, 6, 4096),
                 struct.pack('<QQQQQQ', 6, 4096, 6, 4096, 0, 0),
                 struct.pack('<QQQQ', 11, 4096, 0, 0),
                 struct.pack('>QQQQ', 6, 4096, 0, 0)]
        for raw in cases:
            with self.subTest(raw=raw), self.assertRaises(AssertionError):
                api24.parse_api24_auxv_page_size(raw)

    def test_binary_reader_matches_the_real_linux_kernel_page_size(self):
        self.assertEqual(api24.parse_api24_auxv_page_size(Path('/proc/self/auxv').read_bytes()), os.sysconf('SC_PAGE_SIZE'))

    def test_wrong_serial_fails_before_device_access(self):
        for serial in ('', 'physical-device', 'emulator-5556'):
            with self.subTest(serial=serial), self.assertRaisesRegex(AssertionError, 'dedicated disposable'):
                api24.validate_api24_device(self.adb, {'ANDROID_SERIAL': serial})
        self.adb.assert_not_called()

    def test_device_page_size_api_arch_root_and_profile_are_not_optional(self):
        replacements = [
            (('shell', 'getprop', 'ro.kernel.qemu'), '0', 'Physical'),
            (('shell', 'getprop', 'ro.build.version.sdk'), '36', 'API 24'),
            (('shell', 'getprop', 'ro.product.cpu.abi'), 'arm64-v8a', 'x86_64'),
            (('shell', 'id', '-u'), '2000', 'rooted'),
            (('shell', 'am', 'get-current-user'), '10', 'owner profile'),
            (('exec-out', 'cat', '/proc/self/auxv'), auxiliary_vector(16384), '4 KiB'),
        ]
        for key, value, message in replacements:
            with self.subTest(key=key), patch.dict(self.values, {key: value}), \
                 self.assertRaisesRegex(AssertionError, message):
                api24.validate_api24_device(self.adb, self.environment)

    def test_actual_apk_must_keep_reviewed_minimum_and_target(self):
        api24.validate_api24_badging("package: name='com.matterapp.online.qa'\nsdkVersion:'24'\ntargetSdkVersion:'36'\n")
        for badging in ("sdkVersion:'25'\ntargetSdkVersion:'36'", "sdkVersion:'24'\ntargetSdkVersion:'37'",
                        "label:'sdkVersion:\'24\''\ntargetSdkVersion:'36'"):
            with self.subTest(badging=badging), self.assertRaises(AssertionError):
                api24.validate_api24_badging(badging)

    def test_android7_uid_uses_exact_package_and_data_owner(self):
        package_info = 'Packages:\n  Package [com.matterapp.online.qa] (abc123):\n    userId=10077\n    pkg=Package{abc123 com.matterapp.online.qa}\n'
        self.assertEqual(api24.parse_api24_uid(package_info, '10077\n'), '10077')

    def test_ambiguous_system_or_mismatched_uid_cannot_receive_firewall(self):
        package_info = '  Package [com.matterapp.online.qa] (abc123):\n    userId=10077\n'
        cases = [(package_info.replace('.qa]', ']'), '10077'),
                 (package_info + '    userId=10088\n', '10077'),
                 (package_info.replace('10077', '1000'), '1000'),
                 (package_info.replace('10077', '110077'), '110077'),
                 (package_info, '10088')]
        for dump, owner in cases:
            with self.subTest(dump=dump, owner=owner), self.assertRaises(AssertionError):
                api24.parse_api24_uid(dump, owner)


class Api24JourneyGuards(unittest.TestCase):
    def journey(self, directory):
        return api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))

    def receipt(self):
        return {'sourceSha': 'a' * 40, 'backendSha': 'b' * 40, 'status': 'passed', 'skipped': 0,
                'androidApi': 24, 'androidPageSizeBytes': 4096, 'androidAbi': 'x86_64',
                'androidPageSizeSource': '/proc/self/auxv:AT_PAGESZ',
                'native16KiBValidation': False, 'steps': [{'name': name, 'status': 'passed'}
                    for name, _ in api24.API24_STEPS], 'receipt': {'timelineCount': 1},
                'processRestarts': [{'before': str(i), 'after': str(i + 1)} for i in range(3)]}

    def test_reuses_actual_no_bags_journey_without_overriding_business_assertions(self):
        methods = [method for _, method in api24.API24_STEPS if method != 'setup']
        self.assertEqual(methods, ['login_and_cache', 'offline_cold_start', 'save_no_bags', 'pending_after_restart',
            'reconnect', 'server_confirmation', 'acknowledged_restart', 'repeated_resume', 'final_assertions'])
        for method in methods + ['capture_pending_sqlite', 'restart']:
            self.assertIs(getattr(api24.Api24Journey, method), getattr(api24.native.Journey, method))

    def test_all_ten_required_steps_run_in_order_without_skips(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            calls = []
            for _, method in api24.API24_STEPS:
                setattr(journey, method, lambda current=method: calls.append(current))
            journey.run()
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(calls, [method for _, method in api24.API24_STEPS])
            self.assertEqual([step['name'] for step in report['steps']], [name for name, _ in api24.API24_STEPS])
            self.assertEqual((report['status'], report['skipped']), ('passed', 0))
            self.assertTrue(all(step['status'] == 'passed' for step in report['steps']))
            self.assertIn('API 24 / 4 KiB', report['scope'])

    def test_failed_native_step_is_saved_and_stops_the_journey(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            methods = {}
            for _, method in api24.API24_STEPS:
                methods[method] = Mock()
                setattr(journey, method, methods[method])
            methods['pending_after_restart'].side_effect = AssertionError('missing actual native queue')
            with patch.object(journey, 'diagnostic'), self.assertRaisesRegex(AssertionError, 'native queue'):
                journey.run()
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual((report['status'], report['skipped']), ('failed', 0))
            self.assertEqual(report['steps'][-1]['status'], 'failed')
            self.assertEqual(report['steps'][-1]['name'], 'pending_action_survives_process_restart')
            self.assertEqual(len(report['steps']), 5)
            methods['reconnect'].assert_not_called()
            self.assertIn('finishedAt', report)

    def test_completed_receipt_requires_provenance_platform_steps_and_one_receipt(self):
        report = self.receipt()
        api24.validate_finished_report(report, 'a' * 40, 'b' * 40)
        changes = [
            {'sourceSha': 'c' * 40}, {'backendSha': 'c' * 40}, {'status': 'running'}, {'skipped': 1},
            {'androidApi': 36}, {'androidPageSizeBytes': 16384}, {'androidAbi': 'arm64-v8a'},
            {'androidPageSizeSource': 'assumed'},
            {'native16KiBValidation': True}, {'steps': report['steps'][:-1]},
            {'steps': list(reversed(report['steps']))}, {'steps': [report['steps'][0]] * 10},
            {'receipt': {'timelineCount': 2}}, {'processRestarts': [{}, {}]},
        ]
        for change in changes:
            with self.subTest(change=change), self.assertRaises(AssertionError):
                api24.validate_finished_report({**copy.deepcopy(report), **change}, 'a' * 40, 'b' * 40)
        report['steps'][3]['status'] = 'failed'
        with self.assertRaises(AssertionError):
            api24.validate_finished_report(report, 'a' * 40, 'b' * 40)

    def test_shell_early_failure_retains_stage_without_environment_values(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = Path(__file__).resolve().parents[1] / '.github/scripts/native-driver-api24.sh'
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


if __name__ == '__main__':
    unittest.main()
