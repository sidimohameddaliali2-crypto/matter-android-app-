#!/usr/bin/env python3
"""Actual same-run QA APK smoke on a dedicated API 24 / 4 KiB emulator.

This separate entry point inherits the reviewed real-driver no-bags journey.
It does not change or parameterize the API 36 / 16 KiB recovery gate. No
production package, account, API or physical device is permitted.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import struct
import subprocess
import sys
import time

_spec = importlib.util.spec_from_file_location('matter_native_recovery', Path(__file__).with_name('native-driver-recovery.py'))
native = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(native)
PACKAGE, SERIAL = native.PACKAGE, native.SERIAL
require, utc_now = native.require, native.utc_now
validate_apk, bag_custody = native.validate_apk, native.bag_custody
KEYBOARD_PACKAGE = 'com.android.inputmethod.latin'
KEYBOARD_IME = KEYBOARD_PACKAGE + '/.LatinIME'
CONTACTS_PERMISSION = 'android.permission.READ_CONTACTS'
PERMISSION_UI_PACKAGE = 'com.google.android.packageinstaller'
PERMISSION_RESOURCE_PREFIX = 'com.android.packageinstaller:id/'
API24_IDENTITY_READS = frozenset((
    ('shell', 'getprop', 'ro.kernel.qemu'),
    ('shell', 'getprop', 'ro.build.version.sdk'),
    ('shell', 'getprop', 'ro.product.cpu.abi'),
    ('shell', 'id', '-u'),
    ('shell', 'am', 'get-current-user'),
    ('exec-out', 'cat', '/proc/self/auxv'),
    ('shell', 'getprop', 'ro.build.fingerprint'),
))
API24_FENCE_READS = frozenset((('shell', 'iptables', '-S'), ('shell', 'ip6tables', '-S')))

API24_STEPS = (
    ('validate_api24_qa_apk_and_emulator', 'setup'),
    ('native_login_and_cached_work', 'login_and_cache'),
    ('offline_cold_start', 'offline_cold_start'),
    ('explicit_no_bags_saved_offline', 'save_no_bags'),
    ('pending_action_survives_process_restart', 'pending_after_restart'),
    ('reconnect_real_backend_receipt', 'reconnect'),
    ('native_server_confirmation', 'server_confirmation'),
    ('acknowledged_action_survives_restart', 'acknowledged_restart'),
    ('no_replay_after_foreground_resume', 'repeated_resume'),
    ('unchanged_custody_and_original_clocks', 'final_assertions'),
)


def parse_api24_auxv_page_size(raw):
    require(isinstance(raw, bytes) and 0 < len(raw) <= 65536,
            'The API 24 kernel auxiliary vector is missing or invalid.')
    candidates = []
    for entry_format in ('<II', '<QQ'):
        entry_size = struct.calcsize(entry_format)
        if len(raw) % entry_size:
            continue
        entries = list(struct.iter_unpack(entry_format, raw))
        terminator = next((index for index, entry in enumerate(entries) if entry[0] == 0), None)
        if terminator is None or any(entry != (0, 0) for entry in entries[terminator:]):
            continue
        pages = [value for kind, value in entries[:terminator] if kind == 6]
        if len(pages) == 1 and 1024 <= pages[0] <= 1048576 and pages[0] & (pages[0] - 1) == 0:
            candidates.append(pages[0])
    require(len(candidates) == 1, 'The kernel auxiliary vector has no unambiguous AT_PAGESZ value.')
    return candidates[0]


def validate_api24_device(adb, environment=None):
    environment = os.environ if environment is None else environment
    require(environment.get('ANDROID_SERIAL') == SERIAL, 'Only the dedicated disposable emulator may be used.')
    require(adb('shell', 'getprop', 'ro.kernel.qemu') == '1', 'Physical devices are not allowed.')
    require(adb('shell', 'getprop', 'ro.build.version.sdk') == '24', 'This smoke requires the reviewed API 24 image.')
    require(adb('shell', 'getprop', 'ro.product.cpu.abi') == 'x86_64', 'The API 24 smoke requires the x86_64 image.')
    require(adb('shell', 'id', '-u') == '0', 'A rooted disposable image is needed for the app network fence.')
    require(adb('shell', 'am', 'get-current-user') == '0', 'Only the fresh emulator owner profile is allowed.')
    page_size = parse_api24_auxv_page_size(adb('exec-out', 'cat', '/proc/self/auxv', binary=True))
    require(page_size == 4096, 'The API 24 companion must report its actual 4 KiB page size.')
    return {'androidApi': 24, 'androidPageSizeBytes': page_size,
            'androidAbi': 'x86_64', 'native16KiBValidation': False,
            'androidPageSizeSource': '/proc/self/auxv:AT_PAGESZ',
            'androidImageFingerprint': adb('shell', 'getprop', 'ro.build.fingerprint')}


def validate_api24_badging(badging):
    require("sdkVersion:'24'" in badging.splitlines(), 'The actual QA APK must retain minimum API 24.')
    require("targetSdkVersion:'36'" in badging.splitlines(), 'The actual QA APK must retain reviewed target API 36.')


def parse_api24_uid(package_info, data_owner):
    header = r'^\s*Package \[' + re.escape(PACKAGE) + r'\]\s*\([^\n]*\):\s*$'
    require(re.search(header, package_info, re.M) is not None, 'The exact QA package dump is missing.')
    matches = re.findall(r'^\s*userId=(\d+)\s*$', package_info, re.M)
    require(len(matches) == 1 and 10000 <= int(matches[0]) < 100000,
            'Could not identify one installed QA UID in the owner profile.')
    require(data_owner.strip() == matches[0], 'QA data ownership does not match the package UID; no firewall was applied.')
    return matches[0]


def validate_api24_network_fence(ipv4, ipv6, uid):
    require(re.fullmatch(r'[0-9]{5}', str(uid)) is not None and 10000 <= int(uid) < 100000,
            'The network fence requires the verified QA owner UID.')
    require(all(isinstance(value, str) and 0 < len(value) <= 65536 for value in (ipv4, ipv6)),
            'The network fence readback is missing or too large.')
    rows4 = [shlex.split(line) for line in ipv4.splitlines() if line.strip()]
    rows6 = [shlex.split(line) for line in ipv6.splitlines() if line.strip()]
    expected4 = ['-A', 'OUTPUT', '-m', 'owner', '--uid-owner', str(uid), '-j', 'MATTER_QA']
    expected6 = ['-A', 'OUTPUT', '-m', 'owner', '--uid-owner', str(uid), '-j', 'REJECT',
                 '--reject-with', 'icmp6-port-unreachable']
    output4 = [row for row in rows4 if row[:2] == ['-A', 'OUTPUT']]
    output6 = [row for row in rows6 if row[:2] == ['-A', 'OUTPUT']]
    require(output4 and output4[0] == expected4 and output4.count(expected4) == 1,
            'The exact QA UID must reach the IPv4 fence before any other OUTPUT rule.')
    require(output6 and output6[0] == expected6 and output6.count(expected6) == 1,
            'The exact QA UID must be rejected before any other IPv6 OUTPUT rule.')
    require(rows4.count(['-N', 'MATTER_QA']) == 1, 'The isolated QA firewall chain is missing or ambiguous.')
    require([row for row in rows4 if row[:2] == ['-A', 'MATTER_QA']] == [
        ['-A', 'MATTER_QA', '-d', '127.0.0.1/32', '-p', 'tcp', '-m', 'tcp', '--dport', '4011', '-j', 'ACCEPT'],
        ['-A', 'MATTER_QA', '-j', 'REJECT', '--reject-with', 'icmp-port-unreachable']],
        'The QA chain must permit only loopback TCP 4011 and reject every remaining packet.')
    return {'status': 'passed', 'uid': int(uid), 'allowedIpv4': '127.0.0.1:4011', 'ipv6': 'rejected',
            'ipv4ReadbackSha256': hashlib.sha256(ipv4.encode()).hexdigest(),
            'ipv6ReadbackSha256': hashlib.sha256(ipv6.encode()).hexdigest()}


def sanitize_api24_read_output(value):
    text = value.decode(errors='replace') if isinstance(value, bytes) else str(value or '')
    text = ''.join(char if char in '\n\t' or 32 <= ord(char) <= 126 else '?' for char in text)
    return text[:16384] + ('\n[truncated]' if len(text) > 16384 else '')


def validate_api24_keyboard_ime(value):
    require(value in (KEYBOARD_IME, KEYBOARD_PACKAGE + '/' + KEYBOARD_PACKAGE + '.LatinIME'),
            'Only the observed API 24 AOSP keyboard may receive the contacts-denial preflight.')
    return KEYBOARD_IME


def api24_dump_section(text, header, optional=False):
    matches = list(re.finditer(header, text, re.M))
    require(len(matches) == 1 or (optional and not matches), 'The expected keyboard permission dump section is missing or ambiguous.')
    if not matches:
        return ''
    match = matches[0]
    indentation = len(match.group()) - len(match.group().lstrip())
    lines = []
    for line in text[match.end():].splitlines():
        if line.strip() and len(line) - len(line.lstrip()) <= indentation:
            break
        lines.append(line)
    return '\n'.join(lines)


def parse_api24_keyboard_permission(package_info, require_record=True):
    header = r'^[ \t]*Package \[' + re.escape(KEYBOARD_PACKAGE) + r'\][ \t]*\([^\n]*\):[ \t]*$'
    package = api24_dump_section(package_info, header)
    uids = re.findall(r'^[ \t]*userId=(\d+)[ \t]*$', package, re.M)
    require(len(uids) == 1 and 10000 <= int(uids[0]) < 100000, 'The AOSP keyboard owner UID is ambiguous.')
    requested = api24_dump_section(package, r'^[ \t]*requested permissions:[ \t]*$')
    require(re.search(r'^[ \t]*' + re.escape(CONTACTS_PERMISSION) + r'[ \t]*$', requested, re.M),
            'The AOSP keyboard does not declare the observed READ_CONTACTS permission.')
    users = re.findall(r'^[ \t]*User (\d+):[^\n]*$', package, re.M)
    require(users == ['0'], 'Only the fresh owner-profile keyboard permission state is allowed.')
    owner = api24_dump_section(package, r'^[ \t]*User 0:[^\n]*$')
    runtime = api24_dump_section(owner, r'^[ \t]*runtime permissions:[ \t]*$', optional=not require_record)
    records = re.findall(r'^[ \t]*' + re.escape(CONTACTS_PERMISSION)
                         + r': granted=(true|false)(?:, flags=\[([^\]\n]*)\])?[ \t]*$', runtime, re.M)
    require(len(records) <= 1 and (bool(records) or not require_record),
            'The explicit owner READ_CONTACTS permission state is missing or ambiguous.')
    granted, raw_flags = records[0] if records else (None, '')
    flags = set(filter(None, re.split(r'[|\s]+', raw_flags)))
    require(not flags.intersection({'SYSTEM_FIXED', 'POLICY_FIXED'}), 'A policy-fixed keyboard permission cannot be changed.')
    return {'package': KEYBOARD_PACKAGE, 'uid': int(uids[0]), 'permission': CONTACTS_PERMISSION,
            'granted': None if granted is None else granted == 'true',
            'userSet': 'USER_SET' in flags, 'userFixed': 'USER_FIXED' in flags}


def api24_contacts_preference(root):
    titles = [node for node in root.iter('node') if node.get('package') == KEYBOARD_PACKAGE
              and node.get('resource-id') == 'android:id/title' and node.get('enabled') == 'true'
              and node.get('text') == 'Suggest Contact names' and native.bounds(node)]
    require(len(titles) == 1, 'The exact AOSP Suggest Contact names preference is missing or ambiguous.')
    rows = []
    for node in root.iter('node'):
        children = list(node.iter('node'))
        switches = [child for child in children if child.get('package') == KEYBOARD_PACKAGE
                    and child.get('class') == 'android.widget.Switch' and child.get('enabled') == 'true'
                    and child.get('checkable') == 'true' and native.bounds(child)]
        if titles[0] in children and len(switches) == 1 and sum(child.get('resource-id') == 'android:id/title' for child in children) == 1:
            rows.append((len(children), switches[0]))
    require(rows, 'The contacts preference has no unambiguous native switch.')
    switch = min(rows, key=lambda row: row[0])[1]
    require(switch.get('checked') == 'false', 'The denied contacts preference must be OFF before requesting denial.')
    return titles[0]


def api24_contacts_dialog(root, require_checkbox=False):
    def one(resource, optional=False):
        matches = [node for node in root.iter('node') if node.get('resource-id') == PERMISSION_RESOURCE_PREFIX + resource]
        require(len(matches) == 1 or (optional and not matches), 'The expected contacts permission control is missing or ambiguous.')
        if not matches:
            return None
        node = matches[0]
        require(node.get('package') == PERMISSION_UI_PACKAGE and node.get('enabled') == 'true'
                and native.bounds(node), 'A permission control belongs to an unexpected window or is unavailable.')
        return node
    message = one('permission_message')
    require(message.get('text') == 'Allow Android Keyboard (AOSP) to access your contacts?',
            'Refusing to interact with a permission request for any other app or permission.')
    deny, checkbox = one('permission_deny_button'), one('do_not_ask_checkbox', optional=not require_checkbox)
    require(deny.get('text') == 'DENY' and deny.get('clickable') == 'true', 'The exact DENY control is unavailable.')
    if checkbox is not None:
        require(checkbox.get('class') == 'android.widget.CheckBox' and checkbox.get('checkable') == 'true'
                and checkbox.get('clickable') == 'true', 'The native do-not-ask control is unavailable.')
    return deny, checkbox


def optional_location_decline(root):
    package = 'com.google.android.gms'
    nodes = list(root.iter('node'))
    message = 'For a better experience, turn on device location, which uses Google’s location service.'
    prompts = [node for node in nodes if node.get('package') == package and
               node.get('resource-id') == package + ':id/message' and node.get('text', '').strip() == message]
    if not prompts:
        return None
    require(len(prompts) == 1 and all(node.get('package') == package for node in nodes),
            'Ambiguous API 24 location dialog.')
    buttons = [node for node in nodes if node.get('class') == 'android.widget.Button']
    choices = {(node.get('resource-id'), node.get('text')): node for node in buttons}
    require(len(buttons) == 2 and set(choices) == {('android:id/button2', 'NO THANKS'), ('android:id/button1', 'OK')}
            and all(node.get('enabled') == 'true' and node.get('clickable') == 'true' and native.bounds(node)
                    for node in buttons), 'Unexpected API 24 location dialog choices.')
    return choices[('android:id/button2', 'NO THANKS')]


def api24_keyboard_state(input_method, windows):
    state = native.keyboard_state(input_method, windows)
    methods = re.findall(r'^[ \t]*mCurMethodId=([^\r\n]*)$', input_method, re.M)
    allowed_methods = (KEYBOARD_IME, KEYBOARD_PACKAGE + '/' + KEYBOARD_PACKAGE + '.LatinIME')
    identity_verified = len(methods) == 1 and methods[0].strip() in allowed_methods
    values = re.findall(r'^[ \t]*mImeWindowVis=([^\r\n]*)$', input_method, re.M)
    value = values[0].strip() if len(values) == 1 else None
    recognized = value in ('', 'Active', 'Visible', 'Active|Visible')
    state['imeWindowVisible'] = ('Visible' in value) if recognized and identity_verified else None
    state['imeWindowStatus'] = value if recognized else None
    state['imeVisibilityEncoding'] = 'android7-symbolic'
    state['imeIdentityVerified'] = identity_verified
    if not identity_verified:
        state['qaWindowFocused'] = None
    return state


def validate_finished_report(report, source_sha, backend_sha):
    require(report.get('sourceSha') == source_sha and report.get('backendSha') == backend_sha,
            'The API 24 receipt belongs to different source revisions.')
    require(report.get('status') == 'passed' and report.get('skipped') == 0,
            'The API 24 journey did not finish every required step.')
    require(report.get('androidApi') == 24 and report.get('androidPageSizeBytes') == 4096
            and report.get('androidAbi') == 'x86_64' and report.get('native16KiBValidation') is False,
            'The receipt is not the separate API 24 / 4 KiB smoke.')
    require(report.get('androidPageSizeSource') == '/proc/self/auxv:AT_PAGESZ',
            'The API 24 page size must come from the device kernel auxiliary vector.')
    fence = report.get('networkFenceVerification', {})
    require(fence.get('status') == 'passed' and isinstance(fence.get('uid'), int)
            and 10000 <= fence['uid'] < 100000 and fence.get('allowedIpv4') == '127.0.0.1:4011'
            and fence.get('ipv6') == 'rejected',
            'The API 24 receipt must include verified QA-only IPv4 and IPv6 isolation.')
    keyboard = report.get('keyboardContactsPreflight', {})
    require(keyboard.get('ime') == KEYBOARD_IME and keyboard.get('package') == KEYBOARD_PACKAGE
            and keyboard.get('permission') == CONTACTS_PERMISSION and keyboard.get('granted') is False
            and keyboard.get('userFixed') is True and keyboard.get('contactsSuggestionsEnabled') is False
            and keyboard.get('verifiedAfterQaLaunch') is True,
            'The API 24 keyboard must retain verified, fixed contacts denial.')
    steps = report.get('steps', [])
    require([step.get('name') for step in steps] == [name for name, _ in API24_STEPS]
            and all(step.get('status') == 'passed' for step in steps),
            'The API 24 receipt is missing or reordered a required native step.')
    require(report.get('receipt', {}).get('timelineCount') == 1,
            'The API 24 smoke must retain exactly one collection receipt.')
    require(len(report.get('processRestarts', [])) == 3,
            'All three API 24 process restarts must finish.')


class Api24Journey(native.Journey):
    def __init__(self, options):
        super().__init__(options)
        self.report['scope'] = 'API 24 / 4 KiB emulator: real login, offline no-bags queue and restart recovery'

    def tree(self):
        root = self.read_tree()
        steps = self.report['steps']
        if (self.report.get('androidApi') != 24 or not steps or
                steps[-1]['name'] != 'explicit_no_bags_saved_offline' or steps[-1]['status'] != 'running'):
            return root
        if optional_location_decline(root) is None:
            return root
        focus = self.adb('shell', 'dumpsys', 'window', timeout=5)
        if not re.search(r'^\s*mCurrentFocus=Window\{[^}]* u0 com\.google\.android\.gms/'
                         r'com\.google\.android\.location\.settings\.LocationSettingsCheckerActivity\}', focus, re.M):
            return root
        fresh = self.read_tree()
        decline = optional_location_decline(fresh)
        if decline is None:
            return fresh
        require('optionalLocationChoice' not in self.report, 'The optional location request returned after NO THANKS.')
        self.report['optionalLocationChoice'] = 'NO THANKS'
        self.save_report()
        self.tap_node(decline)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fresh = self.read_tree()
            if optional_location_decline(fresh) is None:
                return fresh
            time.sleep(0.2)
        raise AssertionError('The optional location dialog remained after NO THANKS.')

    def read_fixed_query(self, *args, binary=False):
        require(args in API24_IDENTITY_READS or args in API24_FENCE_READS,
                'Only the fixed API 24 identity and firewall reads may be retried.')
        require(binary is (args == ('exec-out', 'cat', '/proc/self/auxv')),
                'Only the kernel auxiliary vector uses the unchanged binary reader.')
        command = ['adb', '-s', SERIAL, *args]
        record_key = 'networkFenceReads' if args in API24_FENCE_READS else 'deviceIdentityReads'
        for attempt in range(1, 4):
            record = {'query': list(args), 'attempt': attempt, 'at': utc_now(), 'timeoutSeconds': 10}
            if args in API24_FENCE_READS:
                record.update(binary=args[1], operation='-S')
            try:
                result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        timeout=10, check=False)
                stdout = result.stdout
                record.update(returnCode=result.returncode, timedOut=False,
                              stdout=sanitize_api24_read_output(result.stdout),
                              stderr=sanitize_api24_read_output(result.stderr))
            except subprocess.TimeoutExpired as error:
                stdout = error.stdout or b''
                record.update(returnCode=None, timedOut=True,
                              stdout=sanitize_api24_read_output(error.stdout),
                              stderr=sanitize_api24_read_output(error.stderr))
            except OSError as error:
                stdout = b''
                record.update(returnCode=None, timedOut=False, spawnError=True,
                              stdout='', stderr=sanitize_api24_read_output(str(error)))
            if binary:
                record.update(stdoutBytes=len(stdout), stdoutSha256=hashlib.sha256(stdout).hexdigest())
            self.report.setdefault(record_key, []).append(record)
            self.save_report()
            if record['returnCode'] == 0 and not record['timedOut']:
                return stdout if binary else stdout.decode(errors='replace').strip()
            if attempt < 3:
                time.sleep(0.5)
        raise RuntimeError(f'API 24 {" ".join(args)} failed after three bounded read-only attempts; '
                           'return code and sanitized stdout/stderr are retained in journey.json.')

    def read_device_identity(self, *args, binary=False):
        require(args in API24_IDENTITY_READS, 'Only the fixed device preflight reads are allowed here.')
        return self.read_fixed_query(*args, binary=binary)

    def read_network_fence(self, binary):
        require(binary in ('iptables', 'ip6tables'), 'Only the two read-only firewall queries are allowed.')
        return self.read_fixed_query('shell', binary, '-S')

    def verify_network_fence(self, uid):
        ipv4 = self.read_network_fence('iptables')
        ipv6 = self.read_network_fence('ip6tables')
        verified = validate_api24_network_fence(ipv4, ipv6, uid)
        (self.results / 'app-network-fence.txt').write_text(ipv4 + '\n' + ipv6 + '\n')
        self.report['networkFenceVerification'] = verified
        self.save_report()

    def enter_text(self, index, value, label, placeholder, secret=False):
        super().enter_text(index, value, label, placeholder, secret=secret)
        if index == 0 and label == 'email' and placeholder == 'driver@matter.com' and not secret:
            self.finish_text_entry(index, value, 'api24-email', secret=False)

    def read_keyboard_state(self, stage):
        started = time.monotonic()
        try:
            state = api24_keyboard_state(self.adb('shell', 'dumpsys', 'input_method', timeout=5),
                                         self.adb('shell', 'dumpsys', 'window', timeout=5))
        except (RuntimeError, subprocess.TimeoutExpired):
            state = api24_keyboard_state('', '')
        state['sampleDurationMs'] = round((time.monotonic() - started) * 1000)
        self.report.setdefault('keyboardChecks', []).append({'stage': stage, 'at': utc_now(), **state})
        self.save_report()
        return state

    def wait_keyboard_contacts_preference(self):
        for _ in range(12):
            root = self.tree()
            packages = {node.get('package') for node in root.iter('node') if node.get('package')}
            require(packages <= {KEYBOARD_PACKAGE, PERMISSION_UI_PACKAGE}, 'An unrelated window blocked the keyboard preflight.')
            if PERMISSION_UI_PACKAGE in packages:
                api24_contacts_dialog(root)
            elif any(node.get('text') == 'Suggest Contact names' for node in root.iter('node')):
                try:
                    return api24_contacts_preference(root)
                except AssertionError:
                    pass
            time.sleep(0.25)
        raise AssertionError('The public keyboard contacts preference did not become ready and OFF.')

    def prepare_keyboard_contacts_denial(self):
        ime = validate_api24_keyboard_ime(self.adb('shell', 'settings', 'get', 'secure', 'default_input_method'))
        before_dump = self.adb('shell', 'dumpsys', 'package', KEYBOARD_PACKAGE)
        (self.results / 'api24-keyboard-permissions-before.txt').write_text(before_dump)
        before = parse_api24_keyboard_permission(before_dump, require_record=False)
        require(before['granted'] is not True, 'The fresh AOSP keyboard unexpectedly has contacts access.')
        self.adb('shell', 'pm', 'revoke', '--user', '0', KEYBOARD_PACKAGE, CONTACTS_PERMISSION)
        self.adb('shell', 'am', 'start', '-W', '-n', KEYBOARD_PACKAGE + '/.settings.SettingsActivity',
                 '--es', ':android:show_fragment', KEYBOARD_PACKAGE + '.settings.CorrectionSettingsFragment', timeout=30)
        current = before
        for attempt in range(1, 3):
            preference = self.wait_keyboard_contacts_preference()
            if current['userFixed'] and current['granted'] is False:
                break
            self.tap_node(preference)
            dialog = None
            for _ in range(12):
                root = self.tree()
                packages = {node.get('package') for node in root.iter('node') if node.get('package')}
                require(packages <= {KEYBOARD_PACKAGE, PERMISSION_UI_PACKAGE}, 'An unrelated permission window blocked the preflight.')
                if any(node.get('resource-id') == PERMISSION_RESOURCE_PREFIX + 'permission_message' for node in root.iter('node')):
                    dialog = root
                    break
                time.sleep(0.25)
            require(dialog is not None, 'The exact keyboard contacts request did not appear.')
            deny, checkbox = api24_contacts_dialog(dialog, require_checkbox=current['userSet'])
            self.diagnostic(f'api24-keyboard-denial-{attempt}-before')
            deny, checkbox = api24_contacts_dialog(self.tree(), require_checkbox=current['userSet'])
            if checkbox is not None and checkbox.get('checked') != 'true':
                self.tap_node(checkbox)
                deny, checkbox = api24_contacts_dialog(self.tree(), require_checkbox=True)
                require(checkbox.get('checked') == 'true', 'The native do-not-ask choice was not applied.')
            self.tap_node(deny)
            current = None
            for _ in range(8):
                after_dump = self.adb('shell', 'dumpsys', 'package', KEYBOARD_PACKAGE)
                state = parse_api24_keyboard_permission(after_dump, require_record=False)
                require(state['uid'] == before['uid'] and state['granted'] is not True,
                        'Keyboard identity or contacts denial changed unexpectedly.')
                if state['granted'] is False and (state['userFixed'] if checkbox is not None else state['userSet']):
                    current = state
                    break
                time.sleep(0.25)
            require(current is not None, 'Android did not persist the observed contacts denial.')
            self.report.setdefault('keyboardContactsDenials', []).append({'attempt': attempt, **current})
            self.save_report()
        final_dump = self.adb('shell', 'dumpsys', 'package', KEYBOARD_PACKAGE)
        (self.results / 'api24-keyboard-permissions-after.txt').write_text(final_dump)
        final = parse_api24_keyboard_permission(final_dump)
        require(final['uid'] == before['uid'] and final['granted'] is False and final['userFixed'] is True,
                'The keyboard contacts permission was not denied and user-fixed after two bounded attempts.')
        validate_api24_keyboard_ime(self.adb('shell', 'settings', 'get', 'secure', 'default_input_method'))
        self.wait_keyboard_contacts_preference()
        self.report['keyboardContactsPreflight'] = {'ime': ime, **final, 'contactsSuggestionsEnabled': False}
        self.save_report()
        self.diagnostic('api24-keyboard-denial-complete')
        self.adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')

    def setup(self):
        self.report.update(validate_api24_device(self.read_device_identity))
        self.prepare_keyboard_contacts_denial()
        apks = sorted(Path(self.options.apk_dir).glob('*.apk'))
        require(len(apks) == 1, 'Expected exactly one APK from the same-run build artifact.')
        badging = subprocess.check_output([self.options.aapt, 'dump', 'badging', str(apks[0])], text=True, timeout=30)
        validate_api24_badging(badging)
        validate_apk(apks[0], badging)
        with apks[0].open('rb') as file:
            self.report['apkSha256'] = hashlib.file_digest(file, 'sha256').hexdigest()
        self.report['apkName'] = apks[0].name
        (self.results / 'apk-badging.txt').write_text(badging)
        require('Success' in self.adb('install', '-g', str(apks[0]), timeout=90), 'QA APK installation did not succeed.')
        # Android 7's package shell has no `pm list packages -U` option.
        package_info = self.adb('shell', 'dumpsys', 'package', PACKAGE)
        data_owner = self.adb('shell', 'stat', '-c', '%u', '/data/user/0/' + PACKAGE)
        uid = parse_api24_uid(package_info, data_owner)
        self.adb('shell', 'iptables', '-N', 'MATTER_QA')
        self.adb('shell', 'iptables', '-A', 'MATTER_QA', '-p', 'tcp', '-d', '127.0.0.1', '--dport', '4011', '-j', 'ACCEPT')
        self.adb('shell', 'iptables', '-A', 'MATTER_QA', '-j', 'REJECT')
        self.adb('shell', 'iptables', '-I', 'OUTPUT', '-m', 'owner', '--uid-owner', uid, '-j', 'MATTER_QA')
        self.adb('shell', 'ip6tables', '-I', 'OUTPUT', '-m', 'owner', '--uid-owner', uid, '-j', 'REJECT')
        self.verify_network_fence(uid)
        self.adb('reverse', 'tcp:4011', 'tcp:4011')
        self.adb('logcat', '-c')
        resolved = self.adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', PACKAGE)
        self.component = next((line.strip() for line in resolved.splitlines() if line.startswith(PACKAGE + '/')), None)
        require(self.component is not None, 'The QA launcher activity could not be resolved.')
        self.info = self.api('/__fixture__/info')
        require(self.info['driverA']['email'] == 'drivera@example.invalid', 'Fixture identity must be synthetic.')
        self.original_bags = bag_custody(self.api('/__fixture__/state'))
        device_ms = int(self.adb('shell', 'date', '+%s')) * 1000
        require(abs(device_ms - time.time() * 1000) < 5000, 'Emulator and host clocks differ too much to verify attempt time.')
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        self.wait_text('Sign in')
        keyboard = parse_api24_keyboard_permission(self.adb('shell', 'dumpsys', 'package', KEYBOARD_PACKAGE))
        require(keyboard['uid'] == self.report['keyboardContactsPreflight']['uid']
                and keyboard['granted'] is False and keyboard['userFixed'] is True,
                'The keyboard contacts denial did not persist through QA startup.')
        validate_api24_keyboard_ime(self.adb('shell', 'settings', 'get', 'secure', 'default_input_method'))
        self.report['keyboardContactsPreflight']['verifiedAfterQaLaunch'] = True
        self.diagnostic('01-native-sign-in')

    def run(self):
        try:
            for name, method in API24_STEPS:
                self.step(name, getattr(self, method))
            self.report['status'] = 'passed'
        except Exception as error:
            self.report.update(status='failed', error=str(error))
            raise
        finally:
            self.report['finishedAt'] = utc_now()
            self.save_report()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apk-dir', required=True)
    parser.add_argument('--results', required=True)
    parser.add_argument('--aapt', required=True)
    parser.add_argument('--source-sha', required=True)
    parser.add_argument('--backend-sha', required=True)
    args = parser.parse_args()
    try:
        Api24Journey(args).run()
    except Exception as error:
        print(f'Native API 24 smoke FAILED: {error}', file=sys.stderr, flush=True)
        sys.exit(1)
