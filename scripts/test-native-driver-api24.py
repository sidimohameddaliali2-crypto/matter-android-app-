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
from unittest.mock import Mock, call, patch
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('api24_recovery', Path(__file__).with_name('native-driver-api24.py'))
api24 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api24)


def auxiliary_vector(page_size=4096, entry_format='<QQ'):
    return b''.join(struct.pack(entry_format, *entry) for entry in ((16, 123), (6, page_size), (11, 0), (0, 0)))


def keyboard_package_dump(granted=None, flags='', uid='10053'):
    record = '' if granted is None else '        android.permission.READ_CONTACTS: granted=' + str(granted).lower()
    if record and flags:
        record += ', flags=[ ' + flags + ' ]'
    return ('Packages:\n  Package [com.android.inputmethod.latin] (abc123):\n    userId=' + uid
            + '\n    requested permissions:\n      android.permission.READ_CONTACTS\n'
              '    User 0: installed=true hidden=false\n      runtime permissions:\n' + record + '\n')


def keyboard_settings_tree(checked=False):
    return ET.fromstring('<hierarchy><node package="com.android.inputmethod.latin"><node>'
        '<node resource-id="android:id/title" text="Suggest Contact names" package="com.android.inputmethod.latin" enabled="true" bounds="[50,300][600,400]"/>'
        '<node class="android.widget.Switch" package="com.android.inputmethod.latin" enabled="true" checkable="true"'
        ' checked="' + str(checked).lower() + '" bounds="[750,300][950,400]"/>'
        '</node></node></hierarchy>')


def keyboard_permission_tree(checkbox=None):
    root = ET.fromstring('<hierarchy><node package="com.google.android.packageinstaller">'
        '<node resource-id="com.android.packageinstaller:id/permission_message"'
        ' text="Allow Android Keyboard (AOSP) to access your contacts?" package="com.google.android.packageinstaller"'
        ' enabled="true" bounds="[244,841][916,942]"/>'
        '<node resource-id="com.android.packageinstaller:id/permission_deny_button" text="DENY"'
        ' package="com.google.android.packageinstaller" enabled="true" clickable="true" bounds="[648,950][776,1058]"/>'
        '<node resource-id="com.android.packageinstaller:id/permission_allow_button" text="ALLOW"'
        ' package="com.google.android.packageinstaller" enabled="true" clickable="true" bounds="[776,950][916,1058]"/>'
        '</node></hierarchy>')
    if checkbox is not None:
        ET.SubElement(root.find('node'), 'node', {'resource-id': api24.PERMISSION_RESOURCE_PREFIX + 'do_not_ask_checkbox',
            'package': api24.PERMISSION_UI_PACKAGE, 'class': 'android.widget.CheckBox', 'enabled': 'true',
            'clickable': 'true', 'checkable': 'true', 'checked': str(checkbox).lower(), 'bounds': '[172,900][916,940]'})
    return root


def firewall_readbacks(uid='10078'):
    ipv4 = ('-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT\n-N MATTER_QA\n'
        '-A OUTPUT -m owner --uid-owner ' + uid + ' -j MATTER_QA\n-A OUTPUT -j oem_out\n'
        '-A MATTER_QA -d 127.0.0.1/32 -p tcp -m tcp --dport 4011 -j ACCEPT\n'
        '-A MATTER_QA -j REJECT --reject-with icmp-port-unreachable\n')
    ipv6 = ('-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT\n'
        '-A OUTPUT -m owner --uid-owner ' + uid + ' -j REJECT --reject-with icmp6-port-unreachable\n'
        '-A OUTPUT -j oem_out\n')
    return ipv4, ipv6


class Api24NetworkFenceGuards(unittest.TestCase):
    def journey(self, directory):
        return api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))

    def test_actual_canonical_readbacks_require_the_exact_uid_and_both_protocols(self):
        ipv4, ipv6 = firewall_readbacks()
        result = api24.validate_api24_network_fence(ipv4, ipv6, '10078')
        self.assertEqual((result['status'], result['uid'], result['allowedIpv4'], result['ipv6']),
                         ('passed', 10078, '127.0.0.1:4011', 'rejected'))
        self.assertEqual(len(result['ipv4ReadbackSha256']), 64)
        self.assertEqual(len(result['ipv6ReadbackSha256']), 64)
        invalid = [('', ipv6), (ipv4, ''), (ipv4.replace('10078', '10079'), ipv6),
                   (ipv4, ipv6.replace('10078', '10079')),
                   (ipv4.replace('127.0.0.1/32', '0.0.0.0/0'), ipv6),
                   (ipv4.replace('4011', '443'), ipv6), (ipv4.replace('-p tcp', '-p udp'), ipv6),
                   (ipv4.replace('-A MATTER_QA -j REJECT', '-A MATTER_QA -j ACCEPT'), ipv6),
                   (ipv4.replace('-N MATTER_QA\n', ''), ipv6),
                   (ipv4 + '-A MATTER_QA -j ACCEPT\n', ipv6),
                   (ipv4.replace('-A OUTPUT -m owner', '-A OUTPUT -j ACCEPT\n-A OUTPUT -m owner'), ipv6),
                   (ipv4, ipv6.replace('-A OUTPUT -m owner', '-A OUTPUT -j ACCEPT\n-A OUTPUT -m owner')),
                   (ipv4, ipv6.replace('-j REJECT', '-j ACCEPT')),
                   (ipv4, ipv6.replace('--uid-owner 10078', '! --uid-owner 10078'))]
        for values in invalid:
            with self.subTest(values=values), self.assertRaises(AssertionError):
                api24.validate_api24_network_fence(*values, '10078')
        for uid in ('0', '9999', '10078-10079', '10078;id', '100000'):
            with self.subTest(uid=uid), self.assertRaises(AssertionError):
                api24.validate_api24_network_fence(ipv4, ipv6, uid)

    def test_one_failed_read_retains_native_stdout_then_verifies_without_reinserting(self):
        ipv4, ipv6 = firewall_readbacks()
        outcomes = [subprocess.CompletedProcess([], 0, ipv4.encode(), b''),
                    subprocess.CompletedProcess([], 4, b'observed native failure\x1b\x00\n', b''),
                    subprocess.CompletedProcess([], 0, ipv6.encode(), b'')]
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.subprocess, 'run', side_effect=outcomes) as run, \
                patch.object(api24.time, 'sleep') as sleep:
            journey = self.journey(directory)
            journey.verify_network_fence('10078')
            self.assertEqual([call.args[0] for call in run.call_args_list], [
                ['adb', '-s', api24.SERIAL, 'shell', 'iptables', '-S'],
                ['adb', '-s', api24.SERIAL, 'shell', 'ip6tables', '-S'],
                ['adb', '-s', api24.SERIAL, 'shell', 'ip6tables', '-S']])
            self.assertTrue(all(call.kwargs['timeout'] == 10 and call.kwargs['check'] is False for call in run.call_args_list))
            sleep.assert_called_once_with(0.5)
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual([item['returnCode'] for item in report['networkFenceReads']], [0, 4, 0])
            self.assertEqual(report['networkFenceReads'][1]['stdout'], 'observed native failure??\n')
            self.assertEqual(report['networkFenceReads'][1]['stderr'], '')
            self.assertEqual(report['networkFenceVerification']['status'], 'passed')
            self.assertIn('-j REJECT', (Path(directory) / 'app-network-fence.txt').read_text())

    def test_persistent_unknown_failure_retains_three_reads_and_cannot_verify(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(api24.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, b'unknown failure', b'native diagnostic')) as run, \
                patch.object(api24.time, 'sleep'):
            journey = self.journey(directory)
            with self.assertRaisesRegex(RuntimeError, 'three bounded read-only attempts') as error:
                journey.verify_network_fence('10078')
            self.assertNotIn('lock', str(error.exception))
            self.assertEqual(run.call_count, 3)
            self.assertNotIn('networkFenceVerification', journey.report)
            self.assertFalse((Path(directory) / 'app-network-fence.txt').exists())
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual([item['attempt'] for item in report['networkFenceReads']], [1, 2, 3])
            self.assertTrue(all(item['returnCode'] == 1 and item['stdout'] == 'unknown failure'
                                and item['stderr'] == 'native diagnostic' for item in report['networkFenceReads']))

    def test_timed_out_read_is_bounded_and_partial_native_diagnostics_survive(self):
        error = subprocess.TimeoutExpired(['adb'], 10, output=b'partial output', stderr=b'partial error')
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.subprocess, 'run', side_effect=error) as run, \
                patch.object(api24.time, 'sleep'):
            journey = self.journey(directory)
            with self.assertRaises(RuntimeError):
                journey.read_network_fence('ip6tables')
            self.assertEqual(run.call_count, 3)
            self.assertTrue(all(item['timedOut'] and item['returnCode'] is None
                                and item['stdout'] == 'partial output' and item['stderr'] == 'partial error'
                                for item in journey.report['networkFenceReads']))
            with self.assertRaises(AssertionError):
                journey.read_network_fence('iptables -I OUTPUT')
            self.assertEqual(run.call_count, 3)

    def test_successful_query_with_incomplete_fence_is_not_retried_or_accepted(self):
        ipv4, ipv6 = firewall_readbacks()
        outcomes = [subprocess.CompletedProcess([], 0, ipv4.encode(), b''),
                    subprocess.CompletedProcess([], 0, ipv6.replace('-j REJECT', '-j ACCEPT').encode(), b'')]
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.subprocess, 'run', side_effect=outcomes) as run:
            journey = self.journey(directory)
            with self.assertRaisesRegex(AssertionError, 'IPv6 OUTPUT'):
                journey.verify_network_fence('10078')
            self.assertEqual(run.call_count, 2)
            self.assertNotIn('networkFenceVerification', journey.report)

    def test_fence_read_failure_stops_setup_before_qa_launch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'test.apk').write_bytes(b'synthetic')
            journey = api24.Api24Journey(SimpleNamespace(results=directory, apk_dir=directory, aapt='aapt',
                                                       source_sha='a' * 40, backend_sha='b' * 40))
            journey.prepare_keyboard_contacts_denial = Mock()
            journey.verify_network_fence = Mock(side_effect=RuntimeError('readback failed'))
            def adb(*args, **kwargs):
                if args[0] == 'install':
                    return 'Success'
                if args[:3] == ('shell', 'dumpsys', 'package'):
                    return '  Package [com.matterapp.online.qa] (abc):\n    userId=10078\n'
                if args[:2] == ('shell', 'stat'):
                    return '10078'
                return ''
            journey.adb = Mock(side_effect=adb)
            with patch.object(api24, 'validate_api24_device', return_value={}), \
                    patch.object(api24, 'validate_apk'), patch.object(api24, 'validate_api24_badging'), \
                    patch.object(api24.subprocess, 'check_output', return_value='synthetic'), \
                    self.assertRaisesRegex(RuntimeError, 'readback failed'):
                journey.setup()
            commands = [call.args for call in journey.adb.call_args_list]
            self.assertEqual(len([command for command in commands if command[:2] == ('shell', 'iptables')]), 4)
            self.assertEqual(len([command for command in commands if command[:2] == ('shell', 'ip6tables')]), 1)
            self.assertFalse(any(command[:2] == ('shell', 'am') or command[0] == 'reverse' for command in commands))
            journey.verify_network_fence.assert_called_once_with('10078')


class Api24KeyboardGuards(unittest.TestCase):
    def test_android7_symbolic_visibility_uses_visible_bit_and_exact_ime(self):
        focus = '  mCurrentFocus=Window{123 u0 com.matterapp.online.qa/com.matterapp.online.MainActivity}'
        for value, visible in [('', False), ('Active', False), ('Visible', True), ('Active|Visible', True)]:
            dump = '  mCurMethodId=' + api24.KEYBOARD_IME + '\n  mImeWindowVis=' + value + '\n  mInputShown=false\n'
            with self.subTest(value=value):
                state = api24.api24_keyboard_state(dump, focus)
                self.assertEqual(state['imeWindowVisible'], visible)
                self.assertEqual(state['imeWindowStatus'], value)
                self.assertTrue(state['imeIdentityVerified'])
                self.assertTrue(state['qaWindowFocused'])
                self.assertEqual(state['imeVisibilityEncoding'], 'android7-symbolic')
                self.assertIsNone(api24.native.keyboard_state(dump, focus)['imeWindowVisible'])

    def test_missing_duplicate_or_unrecognized_visibility_never_becomes_hidden(self):
        identity = '  mCurMethodId=' + api24.KEYBOARD_IME + '\n'
        variants = ['', '  mImeWindowVis=0\n', '  mImeWindowVis=Invisible\n',
                    '  mImeWindowVis=Visible|Active\n', '  mImeWindowVis=Active|Unknown\n',
                    '  mImeWindowVis=\n  mImeWindowVis=\n', '  mImeWindowVis=Visible\n  mImeWindowVis=\n']
        for dump in variants:
            with self.subTest(dump=dump):
                self.assertIsNone(api24.api24_keyboard_state(identity + dump, '')['imeWindowVisible'])
        for identity in ['', '  mCurMethodId=foreign.keyboard/.IME\n', identity + identity]:
            state = api24.api24_keyboard_state(identity + '  mImeWindowVis=\n',
                '  mCurrentFocus=Window{123 u0 com.matterapp.online.qa/com.matterapp.online.MainActivity}')
            self.assertIsNone(state['imeWindowVisible'])
            self.assertIsNone(state['qaWindowFocused'])
            self.assertFalse(state['imeIdentityVerified'])

    def test_api24_reader_retains_only_sanitized_observed_state(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            journey.adb = Mock(side_effect=[
                '  mCurMethodId=' + api24.KEYBOARD_IME + '\n  mImeWindowVis=\n  mInputShown=false\nprivateEditor=must-not-retain',
                '  mCurrentFocus=Window{123 u0 com.matterapp.online.qa/com.matterapp.online.MainActivity}\nprivateWindow=must-not-retain'])
            state = journey.read_keyboard_state('api24-email-after-input-submit')
            self.assertFalse(state['imeWindowVisible'])
            self.assertTrue(state['qaWindowFocused'])
            stored = (Path(directory) / 'journey.json').read_text()
            self.assertNotIn('must-not-retain', stored)
            self.assertIn('android7-symbolic', stored)
            self.assertEqual(journey.report['keyboardChecks'][0]['imeWindowStatus'], '')

    def test_inherited_enter_readiness_accepts_only_observed_hidden_api24_window(self):
        for final_visibility, succeeds in [('', True), ('Active', True), ('Visible', False), ('Unknown', False)]:
            with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'), self.subTest(final=final_visibility):
                journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
                field = ET.fromstring('<node package="com.matterapp.online.qa" text="drivera@example.invalid" focused="true"/>')
                journey.edit_field = Mock(return_value=field)
                entered = []
                def adb(*args, **kwargs):
                    if args == ('shell', 'dumpsys', 'input_method'):
                        value = final_visibility if entered else 'Active|Visible'
                        return '  mCurMethodId=' + api24.KEYBOARD_IME + '\n  mImeWindowVis=' + value + '\n  mInputShown=false\n'
                    if args == ('shell', 'dumpsys', 'window'):
                        return '  mCurrentFocus=Window{123 u0 com.matterapp.online.qa/com.matterapp.online.MainActivity}'
                    self.assertEqual(args, ('shell', 'input', 'keyevent', 'KEYCODE_ENTER'))
                    entered.append(True)
                    return ''
                journey.adb = Mock(side_effect=adb)
                if succeeds:
                    journey.finish_text_entry(0, 'drivera@example.invalid', 'api24-email')
                else:
                    with self.assertRaisesRegex(AssertionError, 'Keyboard readiness was not observed'):
                        journey.finish_text_entry(0, 'drivera@example.invalid', 'api24-email')
                self.assertEqual(entered, [True])

    def test_only_observed_aosp_ime_components_are_accepted(self):
        for component in (api24.KEYBOARD_IME, api24.KEYBOARD_PACKAGE + '/' + api24.KEYBOARD_PACKAGE + '.LatinIME'):
            self.assertEqual(api24.validate_api24_keyboard_ime(component), api24.KEYBOARD_IME)
        for component in ('null', 'com.google.android.inputmethod.latin/.LatinIME',
                          api24.KEYBOARD_PACKAGE + '/.settings.SettingsActivity', api24.KEYBOARD_IME + '\nother'):
            with self.subTest(component=component), self.assertRaises(AssertionError):
                api24.validate_api24_keyboard_ime(component)

    def test_actual_android7_denied_flags_and_missing_initial_record(self):
        initial = api24.parse_api24_keyboard_permission(keyboard_package_dump(), require_record=False)
        self.assertIsNone(initial['granted'])
        self.assertFalse(api24.parse_api24_keyboard_permission(keyboard_package_dump(False))['granted'])
        first = api24.parse_api24_keyboard_permission(keyboard_package_dump(False, 'USER_SET'))
        self.assertEqual((first['granted'], first['userSet'], first['userFixed']), (False, True, False))
        final = api24.parse_api24_keyboard_permission(keyboard_package_dump(False, 'USER_FIXED'))
        self.assertEqual((final['granted'], final['userSet'], final['userFixed']), (False, False, True))
        self.assertEqual((final['uid'], final['permission']), (10053, 'android.permission.READ_CONTACTS'))

    def test_wrong_package_profile_permission_uid_or_policy_state_is_rejected(self):
        dump = keyboard_package_dump(False, 'USER_FIXED')
        variants = [dump.replace('[com.android.inputmethod.latin]', '[com.matterapp.online.qa]'),
                    dump.replace('User 0:', 'User 10:'), dump.replace('userId=10053', 'userId=1000'),
                    dump.replace('READ_CONTACTS', 'READ_CALENDAR'), dump.replace('USER_FIXED', 'SYSTEM_FIXED'),
                    dump.replace('USER_FIXED', 'USER_FIXED|POLICY_FIXED'), dump + '    userId=10055\n',
                    dump + '        android.permission.READ_CONTACTS: granted=true, flags=[ USER_SET ]\n',
                    dump.replace('runtime permissions:', 'install permissions:'),
                    dump.replace('    User 0:', '    User 10:') + '    User 0: installed=true\n',
                    keyboard_package_dump()]
        for value in variants:
            with self.subTest(value=value), self.assertRaises(AssertionError):
                api24.parse_api24_keyboard_permission(value)

    def test_dialog_requires_exact_app_permission_resources_and_native_checkbox(self):
        deny, checkbox = api24.api24_contacts_dialog(keyboard_permission_tree())
        self.assertEqual(deny.get('text'), 'DENY')
        self.assertIsNone(checkbox)
        with self.assertRaises(AssertionError):
            api24.api24_contacts_dialog(keyboard_permission_tree(), require_checkbox=True)
        _, checkbox = api24.api24_contacts_dialog(keyboard_permission_tree(False), require_checkbox=True)
        self.assertEqual(checkbox.get('checked'), 'false')
        variants = [('permission_message', 'text', 'Allow Matter to access your contacts?'),
                    ('permission_message', 'text', 'Allow Android Keyboard (AOSP) to access your location?'),
                    ('permission_message', 'package', 'unrelated.app'),
                    ('permission_deny_button', 'enabled', 'false'),
                    ('permission_deny_button', 'text', 'ALLOW'),
                    ('permission_deny_button', 'bounds', '[0,0][0,0]'),
                    ('do_not_ask_checkbox', 'class', 'android.widget.Button')]
        for resource, key, value in variants:
            root = keyboard_permission_tree(False)
            node = next(node for node in root.iter('node') if node.get('resource-id') == api24.PERMISSION_RESOURCE_PREFIX + resource)
            node.set(key, value)
            with self.subTest(resource=resource, key=key), self.assertRaises(AssertionError):
                api24.api24_contacts_dialog(root, require_checkbox=True)

    def test_only_the_exact_off_contacts_switch_can_start_the_request(self):
        self.assertEqual(api24.api24_contacts_preference(keyboard_settings_tree()).get('text'), 'Suggest Contact names')
        variants = [keyboard_settings_tree(True), ET.fromstring('<hierarchy/>'), keyboard_settings_tree()]
        variants[-1].find('.//node[@text]').set('package', 'unrelated.app')
        for root in variants:
            with self.subTest(xml=ET.tostring(root)), self.assertRaises(AssertionError):
                api24.api24_contacts_preference(root)

    def preflight(self, directory, persist_fixed=True, default_ime=api24.KEYBOARD_IME, initial_granted=None):
        journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
        state = {'screen': 'settings', 'flags': '', 'granted': initial_granted, 'checked': None, 'denials': 0}
        def adb(*args, **kwargs):
            if args == ('shell', 'settings', 'get', 'secure', 'default_input_method'):
                return default_ime
            if args == ('shell', 'dumpsys', 'package', api24.KEYBOARD_PACKAGE):
                return keyboard_package_dump(state['granted'], state['flags'])
            if args == ('shell', 'pm', 'revoke', '--user', '0', api24.KEYBOARD_PACKAGE, api24.CONTACTS_PERMISSION):
                state['granted'] = False
                return ''
            if args == ('shell', 'am', 'start', '-W', '-n', api24.KEYBOARD_PACKAGE + '/.settings.SettingsActivity',
                        '--es', ':android:show_fragment', api24.KEYBOARD_PACKAGE + '.settings.CorrectionSettingsFragment'):
                return 'Status: ok'
            if args == ('shell', 'input', 'keyevent', 'KEYCODE_HOME'):
                return ''
            raise AssertionError('Unexpected fixture action: ' + str(args))
        def tree():
            return keyboard_settings_tree() if state['screen'] == 'settings' else keyboard_permission_tree(state['checked'])
        def tap(node):
            resource = node.get('resource-id')
            if node.get('text') == 'Suggest Contact names':
                state.update(screen='permission', checked=False if state['flags'] == 'USER_SET' else None)
            elif resource == api24.PERMISSION_RESOURCE_PREFIX + 'do_not_ask_checkbox':
                state['checked'] = True
            elif resource == api24.PERMISSION_RESOURCE_PREFIX + 'permission_deny_button':
                state.update(screen='settings', granted=False,
                             flags='USER_FIXED' if state['checked'] and persist_fixed else 'USER_SET',
                             denials=state['denials'] + 1)
            else:
                raise AssertionError('The preflight attempted an unauthorized control.')
        journey.adb, journey.tree, journey.tap_node, journey.diagnostic = Mock(side_effect=adb), Mock(side_effect=tree), Mock(side_effect=tap), Mock()
        return journey, state

    def test_two_legitimate_denials_persist_fixed_state_without_any_contacts_grant(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'):
            journey, state = self.preflight(directory)
            journey.prepare_keyboard_contacts_denial()
            report = json.loads((Path(directory) / 'journey.json').read_text())
            self.assertEqual(state['denials'], 2)
            self.assertEqual(report['keyboardContactsPreflight'], {'ime': api24.KEYBOARD_IME,
                'package': api24.KEYBOARD_PACKAGE, 'uid': 10053, 'permission': api24.CONTACTS_PERMISSION,
                'granted': False, 'userSet': False, 'userFixed': True, 'contactsSuggestionsEnabled': False})
            self.assertEqual([item['userFixed'] for item in report['keyboardContactsDenials']], [False, True])
            self.assertTrue((Path(directory) / 'api24-keyboard-permissions-before.txt').exists())
            self.assertIn('USER_FIXED', (Path(directory) / 'api24-keyboard-permissions-after.txt').read_text())
            calls = [call.args for call in journey.adb.call_args_list]
            self.assertFalse(any('grant' in call or 'set-permission-flags' in call or api24.PACKAGE in call for call in calls))
            self.assertFalse(any('PermissionsActivity' in value for call in calls for value in call))
            self.assertEqual([node.args[0].get('text') for node in journey.tap_node.call_args_list if node.args[0].get('text') == 'ALLOW'], [])

    def test_wrong_ime_or_preexisting_grant_stops_before_any_mutation(self):
        for values in ({'default_ime': 'foreign.keyboard/.IME'}, {'initial_granted': True}):
            with tempfile.TemporaryDirectory() as directory, self.subTest(values=values):
                journey, _ = self.preflight(directory, **values)
                with self.assertRaises(AssertionError):
                    journey.prepare_keyboard_contacts_denial()
                journey.tap_node.assert_not_called()
                self.assertFalse(any(call.args[:3] in (('shell', 'pm', 'revoke'), ('shell', 'am', 'start'))
                                     for call in journey.adb.call_args_list))

    def test_failed_fixed_denial_never_proceeds_to_qa_or_reports_success(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'):
            journey, state = self.preflight(directory, persist_fixed=False)
            with self.assertRaisesRegex(AssertionError, 'persist'):
                journey.prepare_keyboard_contacts_denial()
            self.assertEqual(state['denials'], 2)
            self.assertNotIn('keyboardContactsPreflight', journey.report)
            self.assertFalse(any(call.args[-1:] == ('KEYCODE_HOME',) for call in journey.adb.call_args_list))

    def test_an_unrelated_window_never_receives_a_preflight_tap(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'):
            journey, _ = self.preflight(directory)
            journey.tree = Mock(return_value=ET.fromstring('<hierarchy><node package="unrelated.app"/></hierarchy>'))
            with self.assertRaisesRegex(AssertionError, 'unrelated window'):
                journey.prepare_keyboard_contacts_denial()
            journey.tap_node.assert_not_called()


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

    def test_failed_fingerprint_read_requires_a_new_success_and_preserves_both_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep') as sleep:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            fingerprint_reads = []
            def run(command, **kwargs):
                self.assertEqual(command[:3], ['adb', '-s', api24.SERIAL])
                self.assertEqual(kwargs['timeout'], 10)
                args = tuple(command[3:])
                self.assertIn(args, api24.API24_IDENTITY_READS)
                if args == ('shell', 'getprop', 'ro.build.fingerprint'):
                    fingerprint_reads.append(True)
                    if len(fingerprint_reads) == 1:
                        return subprocess.CompletedProcess(command, 1, b'old-value\x1b\x00', b'native failure')
                    return subprocess.CompletedProcess(command, 0, b'fresh-api24-image\n', b'')
                value = self.values[args]
                return subprocess.CompletedProcess(command, 0, value if isinstance(value, bytes) else value.encode(), b'')
            with patch.object(api24.subprocess, 'run', side_effect=run) as mocked:
                report = api24.validate_api24_device(journey.read_device_identity, self.environment)
            self.assertEqual(report['androidImageFingerprint'], 'fresh-api24-image')
            self.assertEqual(mocked.call_count, 8)
            sleep.assert_called_once_with(0.5)
            saved = json.loads((Path(directory) / 'journey.json').read_text())
            reads = saved['deviceIdentityReads']
            self.assertEqual([item['returnCode'] for item in reads[-2:]], [1, 0])
            self.assertEqual(reads[-2]['stdout'], 'old-value??')
            self.assertEqual(reads[-2]['stderr'], 'native failure')
            self.assertEqual(reads[-1]['stdout'], 'fresh-api24-image\n')
            kernel = next(item for item in reads if item['query'][0] == 'exec-out')
            self.assertEqual(kernel['stdoutBytes'], len(auxiliary_vector()))
            self.assertEqual(kernel['stdoutSha256'], api24.hashlib.sha256(auxiliary_vector()).hexdigest())

    def test_three_failed_identity_reads_never_accept_even_expected_output(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'), \
                patch.object(api24.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, b'1\n', b'')) as run:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with self.assertRaisesRegex(RuntimeError, 'three bounded read-only attempts'):
                api24.validate_api24_device(journey.read_device_identity, self.environment)
            self.assertEqual(run.call_count, 3)
            self.assertEqual([item['attempt'] for item in journey.report['deviceIdentityReads']], [1, 2, 3])
            self.assertTrue(all(item['returnCode'] == 1 for item in journey.report['deviceIdentityReads']))
            self.assertNotIn('androidApi', journey.report)

    def test_successful_wrong_device_identity_fails_without_retry_or_fallback(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(api24.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, b'0\n', b'')) as run, \
                patch.object(api24.time, 'sleep') as sleep:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with self.assertRaisesRegex(AssertionError, 'Physical devices'):
                api24.validate_api24_device(journey.read_device_identity, self.environment)
            self.assertEqual(run.call_count, 1)
            sleep.assert_not_called()

    def test_only_whitelisted_identity_reads_and_unmodified_binary_output_are_allowed(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(api24.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, auxiliary_vector(), b'')) as run:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            self.assertEqual(journey.read_device_identity('exec-out', 'cat', '/proc/self/auxv', binary=True), auxiliary_vector())
            invalid = [('root',), ('shell', 'setprop', 'ro.kernel.qemu', '1'),
                       ('shell', 'input', 'tap', '50', '50'), ('shell', 'input', 'text', 'unrelated-secret'),
                       ('shell', 'am', 'start', api24.PACKAGE), ('shell', 'settings', 'put', 'global', 'x', '1'),
                       ('shell', 'getprop'), ('shell', 'getprop', 'unreviewed.property'),
                       ('shell', 'iptables', '-I', 'OUTPUT'), ('shell', 'dumpsys', 'input_method')]
            for args in invalid:
                with self.subTest(args=args), self.assertRaises(AssertionError):
                    journey.read_fixed_query(*args)
            with self.assertRaises(AssertionError):
                journey.read_device_identity('shell', 'iptables', '-S')
            with self.assertRaises(AssertionError):
                journey.read_device_identity('exec-out', 'cat', '/proc/self/auxv')
            with self.assertRaises(AssertionError):
                journey.read_device_identity('shell', 'id', '-u', binary=True)
            self.assertEqual(run.call_count, 1)
            stored = (Path(directory) / 'journey.json').read_text()
            self.assertNotIn('unrelated-secret', stored)

    def test_host_command_error_is_recorded_and_cannot_substitute_for_native_identity(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(api24.time, 'sleep'), \
                patch.object(api24.subprocess, 'run', side_effect=OSError('native tool unavailable')) as run:
            journey = api24.Api24Journey(SimpleNamespace(results=directory, source_sha='a' * 40, backend_sha='b' * 40))
            with self.assertRaises(RuntimeError):
                journey.read_device_identity('shell', 'getprop', 'ro.build.fingerprint')
            self.assertEqual(run.call_count, 3)
            self.assertTrue(all(item['spawnError'] and item['returnCode'] is None
                and item['stderr'] == 'native tool unavailable' for item in journey.report['deviceIdentityReads']))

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

    def test_door_camera_declines_only_focused_optional_location_request(self):
        prompt = ET.fromstring('<hierarchy><node package="com.google.android.gms" resource-id="com.google.android.gms:id/message" '
                               'text="For a better experience, turn on device location, which uses Google’s location service. " /></hierarchy>')
        for resource, caption in [('button2', 'NO THANKS'), ('button1', 'OK')]:
            ET.SubElement(prompt, 'node', {'package': 'com.google.android.gms', 'resource-id': 'android:id/' + resource,
                          'text': caption, 'class': 'android.widget.Button', 'enabled': 'true', 'clickable': 'true',
                          'bounds': '[100,100][200,200]'})
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            journey.report['androidApi'] = 24
            with patch.object(journey, 'read_tree', return_value=prompt), patch.object(journey, 'adb') as adb:
                self.assertIs(journey.tree(), prompt)
                adb.assert_not_called()
            journey.report['steps'] = [{'name': 'explicit_no_bags_saved_offline', 'status': 'running'}]
            camera = ET.Element('hierarchy')
            focus = 'mCurrentFocus=Window{abc u0 com.google.android.gms/com.google.android.location.settings.LocationSettingsCheckerActivity}'
            with patch.object(journey, 'read_tree', side_effect=[prompt, prompt, prompt, camera]), \
                 patch.object(journey, 'adb', side_effect=['mCurrentFocus=null', focus]), patch.object(journey, 'tap_node') as tap:
                self.assertIs(journey.tree(), prompt)
                tap.assert_not_called()
                self.assertIs(journey.tree(), camera)
                tap.assert_called_once_with(prompt[1])
                self.assertEqual(journey.report['optionalLocationChoice'], 'NO THANKS')
            for key, value in [('text', 'ALLOW'), ('package', 'other.package'), ('enabled', 'false')]:
                wrong = copy.deepcopy(prompt)
                wrong[1].set(key, value)
                with self.subTest(key=key), self.assertRaises(AssertionError):
                    api24.optional_location_decline(wrong)
            unrelated = copy.deepcopy(prompt)
            unrelated[0].set('text', 'Some other prompt')
            self.assertIsNone(api24.optional_location_decline(unrelated))

    def receipt(self):
        return {'sourceSha': 'a' * 40, 'backendSha': 'b' * 40, 'status': 'passed', 'skipped': 0,
                'androidApi': 24, 'androidPageSizeBytes': 4096, 'androidAbi': 'x86_64',
                'androidPageSizeSource': '/proc/self/auxv:AT_PAGESZ',
                'networkFenceVerification': {'status': 'passed', 'uid': 10078,
                    'allowedIpv4': '127.0.0.1:4011', 'ipv6': 'rejected'},
                'keyboardContactsPreflight': {'ime': api24.KEYBOARD_IME, 'package': api24.KEYBOARD_PACKAGE,
                    'permission': api24.CONTACTS_PERMISSION, 'granted': False, 'userFixed': True,
                    'contactsSuggestionsEnabled': False, 'verifiedAfterQaLaunch': True},
                'native16KiBValidation': False, 'steps': [{'name': name, 'status': 'passed'}
                    for name, _ in api24.API24_STEPS], 'receipt': {'timelineCount': 1},
                'processRestarts': [{'before': str(i), 'after': str(i + 1)} for i in range(3)]}

    def test_reuses_actual_no_bags_journey_without_overriding_business_assertions(self):
        methods = [method for _, method in api24.API24_STEPS if method != 'setup']
        self.assertEqual(methods, ['login_and_cache', 'offline_cold_start', 'save_no_bags', 'pending_after_restart',
            'reconnect', 'server_confirmation', 'acknowledged_restart', 'repeated_resume', 'final_assertions'])
        for method in methods + ['capture_pending_sqlite', 'restart', 'finish_text_entry', 'verify_tab_bar_geometry', 'adb']:
            self.assertIs(getattr(api24.Api24Journey, method), getattr(api24.native.Journey, method))

    def test_inherited_login_finishes_email_before_fresh_password_entry_and_keeps_server_assertion(self):
        with tempfile.TemporaryDirectory() as directory:
            journey = self.journey(directory)
            journey.info = {'driverA': {'email': 'drivera@example.invalid', 'password': 'synthetic-password'}}
            journey.tree = Mock(return_value=ET.fromstring('<hierarchy>'
                '<node class="android.widget.EditText" bounds="[10,10][100,40]"/>'
                '<node class="android.widget.EditText" bounds="[10,50][100,80]"/></hierarchy>'))
            events = []
            journey.tap = Mock(side_effect=lambda *args, **kwargs: events.append(('tap', args[0])))
            journey.wait_text, journey.collection_list, journey.diagnostic = Mock(), Mock(), Mock()
            login = {'method': 'POST', 'path': '/api/auth/login'}
            roster = {'method': 'GET', 'path': '/api/deliveries/driver/today'}
            baseline = {'requests': [login, roster]}
            journey.api = Mock(side_effect=[baseline, {'requests': baseline['requests'] + [login, roster]}])
            journey.verify_tab_bar_geometry = Mock(side_effect=lambda stage: events.append(('tab_bounds', stage)))
            with patch.object(api24.native.Journey, 'enter_text',
                              side_effect=lambda index, value, label, placeholder, secret=False: events.append(('enter', label, secret))), \
                 patch.object(api24.native.Journey, 'finish_text_entry',
                              side_effect=lambda index, value, stage, secret=False: events.append(('finish', stage, secret))):
                journey.login_and_cache()
                self.assertEqual(events, [('enter', 'email', False), ('finish', 'api24-email', False),
                    ('enter', 'password', True), ('finish', 'login', True), ('tap', 'Sign in'), ('tab_bounds', '02-online')])
                journey.verify_tab_bar_geometry.assert_called_once_with('02-online')
                self.assertEqual(journey.api.call_args_list, [call('/__fixture__/state'), call('/__fixture__/state')])
                for fresh, error in (([roster], 'No new native login POST'), ([login], 'authorized driver roster')):
                    with self.subTest(fresh=fresh):
                        journey.api.side_effect = [baseline, {'requests': baseline['requests'] + fresh}]
                        with self.assertRaisesRegex(AssertionError, error):
                            journey.login_and_cache()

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
            {'networkFenceVerification': {}},
            {'networkFenceVerification': {**report['networkFenceVerification'], 'uid': 0}},
            {'networkFenceVerification': {**report['networkFenceVerification'], 'allowedIpv4': '0.0.0.0:4011'}},
            {'networkFenceVerification': {**report['networkFenceVerification'], 'ipv6': 'allowed'}},
            {'keyboardContactsPreflight': {}},
            {'keyboardContactsPreflight': {**report['keyboardContactsPreflight'], 'userFixed': False}},
            {'keyboardContactsPreflight': {**report['keyboardContactsPreflight'], 'granted': True}},
            {'keyboardContactsPreflight': {**report['keyboardContactsPreflight'], 'verifiedAfterQaLaunch': False}},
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
