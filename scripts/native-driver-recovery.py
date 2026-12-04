#!/usr/bin/env python3
"""Drive the actual QA APK, not a mocked screen, on a disposable Android emulator.

Only Python's standard library and the official Android SDK are required. The
host fixture uses real routes/Mongo transactions and synthetic identities. No
physical-camera, locked-background-GPS, battery or fleet performance claim is
made by this bounded startup/offline/process-restart journey.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone

PACKAGE = 'com.matterapp.online.qa'
FIXTURE = 'http://127.0.0.1:4011'
API = FIXTURE + '/api'
SERIAL = 'emulator-5554'
PENDING_TEXT = 'Saved on this phone. Waiting for server confirmation.'
CONFIRMED_TEXT = 'Server confirmed the no-bag report. No pickup was recorded.'
MANUAL_PENDING_TEXT = 'Saved collections are waiting for server confirmation.'


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def millis(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000


def validate_apk(apk, badging):
    require(re.search(r"^package: name='" + re.escape(PACKAGE) + "'", badging, re.M),
            'Only the isolated com.matterapp.online.qa package is allowed.')
    with zipfile.ZipFile(apk) as archive:
        require(any(name.startswith('lib/x86_64/') and name.endswith('.so') for name in archive.namelist()),
                'The APK must contain x86_64 native libraries for this emulator.')
        config = json.loads(archive.read('assets/app.config'))
    require(config.get('android', {}).get('package') == PACKAGE, 'Expo package does not match the QA package.')
    require(config.get('extra', {}).get('testBuild') is True, 'APK was not generated as MATTER_TEST_BUILD=1.')
    require(config.get('extra', {}).get('apiUrl') == API, 'APK must use only the disposable loopback API.')
    return config


def bounds(node):
    values = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.get('bounds', ''))
    if not values:
        return None
    left, top, right, bottom = map(int, values.groups())
    if right <= left or bottom <= top:
        return None
    return left, top, right, bottom


def labels(node):
    return [value for value in (node.get('text', ''), node.get('content-desc', '')) if value]


def find_node(root, text, *, exact=False):
    matches = []
    for node in root.iter('node'):
        if node.get('enabled') == 'false' or not bounds(node):
            continue
        for label in labels(node):
            if (label == text) if exact else (text in label):
                matches.append((len(label), node))
    return min(matches, key=lambda item: item[0])[1] if matches else None


def tab_bar_geometry(root):
    expected = ('Dashboard', 'Delivery', 'Return Bag', 'Route', 'Profile')
    parents = {child: node for node in root.iter() for child in node}
    errors = []

    def within(inner, outer):
        return (inner is not None and outer is not None and outer[0] <= inner[0] < inner[2] <= outer[2]
                and outer[1] <= inner[1] < inner[3] <= outer[3])

    def intersects(first, second):
        return (first is not None and second is not None and max(first[0], second[0]) < min(first[2], second[2])
                and max(first[1], second[1]) < min(first[3], second[3]))

    def unique_frame(resource):
        nodes = [node for node in root.iter('node')
                 if node.get('package') == PACKAGE and node.get('resource-id') == resource]
        if len(nodes) != 1 or bounds(nodes[0]) is None:
            errors.append('Expected one positive QA frame: ' + resource)
            return None, None
        return nodes[0], bounds(nodes[0])

    content, content_bounds = unique_frame('android:id/content')
    qa_root, qa_bounds = unique_frame(PACKAGE + ':id/action_bar_root')
    if not within(content_bounds, qa_bounds):
        errors.append('QA content lies outside its observed application root.')
    navigation_nodes = [node for node in root.iter('node')
        if node.get('package') in (PACKAGE, 'android', 'com.android.systemui')
        and node.get('resource-id') in ('android:id/navigationBarBackground',
                                      'com.android.systemui:id/navigation_bar_frame',
                                      'com.android.systemui:id/navigation_bar_view')]
    navigation_regions = [{'resourceId': node.get('resource-id'), 'bounds': bounds(node)} for node in navigation_nodes]
    observed_regions = [region['bounds'] for region in navigation_regions if region['bounds'] is not None]
    tabs = []
    targets = []
    for label in expected:
        matches = []
        for node in root.iter('node'):
            if (node.get('package') != PACKAGE or node.get('class') != 'android.widget.TextView'
                    or node.get('text') != label):
                continue
            ancestor = parents.get(node)
            target = None
            belongs_to_content = False
            while ancestor is not None:
                if ancestor is content:
                    belongs_to_content = True
                description = ancestor.get('content-desc', '')
                if (target is None and ancestor.get('package') == PACKAGE and ancestor.get('clickable') == 'true'
                        and (description == label or description.startswith(label + ', '))):
                    target = ancestor
                ancestor = parents.get(ancestor)
            if target is not None and belongs_to_content:
                matches.append((node, target))
        if len(matches) != 1:
            errors.append('Expected one actual text label inside its own clickable QA tab: ' + label)
            tabs.append({'label': label, 'matches': len(matches), 'labelBounds': None, 'targetBounds': None})
            continue
        node, target = matches[0]
        label_bounds, target_bounds = bounds(node), bounds(target)
        tabs.append({'label': label, 'matches': 1, 'labelBounds': label_bounds, 'targetBounds': target_bounds})
        if node.get('enabled') != 'true' or target.get('enabled') != 'true':
            errors.append('Tab label or target is disabled: ' + label)
        if not within(label_bounds, target_bounds):
            errors.append('Tab label has empty or clipped bounds outside its target: ' + label)
        if not within(target_bounds, content_bounds) or not within(target_bounds, qa_bounds):
            errors.append('Tab target lies outside the observed QA content/root: ' + label)
        if any(intersects(target_bounds, region) for region in observed_regions):
            errors.append('Tab target intersects an observed system navigation region: ' + label)
        if any(target is prior or intersects(target_bounds, bounds(prior)) for prior in targets):
            errors.append('Tab targets are duplicated or overlapping: ' + label)
        targets.append(target)
    return {'status': 'failed' if errors else 'passed', 'qaContentBounds': content_bounds, 'qaRootBounds': qa_bounds,
            'navigationRegionObserved': bool(observed_regions), 'navigationRegions': navigation_regions,
            'navigationObservation': 'positive_ui_hierarchy_bounds' if observed_regions else 'not_exposed_in_ui_hierarchy',
            'tabs': tabs, 'errors': errors}


def keyboard_state(input_method, windows):
    # InputMethodService.IME_VISIBLE is bit 0x2. These are diagnostics and
    # readiness facts, never permission to send activity navigation keys:
    # the IME can die after even a fresh visible-window observation.
    shown = re.search(r'\bmInputShown=(true|false)\b', input_method)
    visible = re.search(r'\bmImeWindowVis=(0x[0-9a-fA-F]+|\d+)\b', input_method)
    focus = re.search(r'^\s*mCurrentFocus=(.*)$', windows, re.M)
    window_bits = None if visible is None else int(visible.group(1), 16 if visible.group(1).startswith('0x') else 10)
    state = {'inputShown': None if shown is None else shown.group(1) == 'true',
             'imeWindowVisible': None if window_bits is None else bool(window_bits & 0x2),
             'qaWindowFocused': None if focus is None else PACKAGE + '/' in focus.group(1)}
    return state


def entered_text_matches(node, expected, secret=False, *, require_focus=True):
    if require_focus and node.get('focused') != 'true':
        return False
    observed = node.get('text', '')
    return (node.get('password') == 'true' and len(observed) == len(expected)) if secret else observed == expected


def collection_from(state, info):
    found = [record for record in state['deliveries'] if str(record['_id']) == info['collection']['id']]
    require(len(found) == 1, 'Expected exactly one seeded collection.')
    return found[0]


def collection_requests(state, info):
    path = '/api/deliveries/' + info['collection']['id']
    return [request for request in state['requests']
            if request['method'] in ('POST', 'PATCH', 'PUT', 'DELETE')
            and (request['path'] == path or request['path'].startswith(path + '/'))]


def bag_custody(state):
    return [{key: bag.get(key) for key in ('_id', 'bagId', 'lifecycleState', 'location', 'status',
                                         'custodyVersion', 'assignedTo', 'history')}
            for bag in state['bags']]


def assert_unsubmitted(state, info, original_bags):
    collection = collection_from(state, info)
    require(collection['status'] == 'assigned', 'Offline action unexpectedly changed the server collection.')
    require(not collection.get('collectionDetails', {}).get('completionReceipt'), 'Receipt existed before reconnect.')
    require(not collection_requests(state, info), 'A collection write reached the backend while the API was disconnected.')
    require(bag_custody(state) == original_bags, 'Offline no-bag report changed physical bag custody.')


def assert_receipt(state, info, original_bags, attempt_start, saved_at, reconnect_at, native_pending=None):
    collection = collection_from(state, info)
    details = collection.get('collectionDetails', {})
    receipt = details.get('completionReceipt') or {}
    require(collection['status'] == 'completed' and details.get('noBagsAvailable') is True,
            'Expected a completed no-bag attempt, not a bag pickup.')
    require(details.get('collectedAt') is None, 'A no-bag attempt must not invent a pickup time.')
    require(receipt.get('actor') == info['driverA']['id'] and receipt.get('noBagsAvailable') is True,
            'The original driver and no-bag result must survive replay.')
    require(re.fullmatch(r'[a-zA-Z0-9:_-]{8,180}', receipt.get('eventId', '')), 'Missing stable completion event ID.')
    occurred = millis(receipt['occurredAt'])
    received = millis(receipt['receivedAt'])
    # Emulator/host clocks are checked before the journey. Five seconds allows
    # command and display delay, but cannot substitute reconnect time for the
    # original persisted attempt, which is checked against saved_at as well.
    require(millis(attempt_start) - 5000 <= occurred <= millis(saved_at) + 5000,
            'Original attempt time was not preserved across restart.')
    require(occurred < millis(reconnect_at), 'Replay replaced the attempt clock with the reconnect clock.')
    require(received >= millis(reconnect_at) - 2000 and received >= occurred,
            'Receipt time must describe server receipt after reconnect.')
    require(details.get('attemptedAt') == receipt['occurredAt'], 'Attempt and completion receipt clocks disagree.')
    require(collection.get('completedAt') == receipt['occurredAt'], 'Completion must preserve the observed attempt clock.')
    if native_pending is not None:
        require(receipt['eventId'] == native_pending['eventId'] and receipt['occurredAt'] == native_pending['occurredAt'],
                'The server receipt does not match the exact event ID/time saved in native SQLite before restart.')
    timeline = [event for event in collection.get('timeline', []) if event.get('operationId') == receipt['eventId']]
    require(len(timeline) == 1, 'Restart/replay created duplicate collection timeline receipts.')
    require(timeline[0].get('newValues', {}).get('noBagsAvailable') is True, 'Timeline lost the no-bag result.')
    require(bag_custody(state) == original_bags, 'A no-bag report changed bag custody/history.')
    require(not state['reviews'] and not state['photoReceipts'] and state['uploadedObjects'] == 0,
            'The no-bag flow invented bag exceptions or photo evidence.')
    require(any(request['method'] == 'POST' and request['path'] == '/api/deliveries/' + info['collection']['id'] + '/collect'
                for request in collection_requests(state, info)), 'The canonical native collection request was not observed.')
    return {'eventId': receipt['eventId'], 'occurredAt': receipt['occurredAt'], 'receivedAt': receipt['receivedAt'],
            'timelineCount': len(timeline), 'collectionWriteRequests': len(collection_requests(state, info)),
            'bagCustodyUnchanged': True}


def manual_return_requests(state, info):
    return [request for request in state['requests'] if request['method'] in ('POST', 'PATCH', 'PUT', 'DELETE')
            and request['path'] == '/api/bags/' + info['bagId'] + '/return']


def assert_manual_unsubmitted(state, info, original_bags, original_collection):
    require(bag_custody(state) == original_bags, 'A manual bag movement reached the server while disconnected.')
    require(not manual_return_requests(state, info), 'A manual return write reached the backend while disconnected.')
    require(collection_from(state, info) == original_collection, 'Standalone entry changed the earlier collection report.')


def assert_manual_receipt(state, info, original_bags, original_collection, entry_start, entry_saved, reconnect_at, native_pending):
    found = [bag for bag in state['bags'] if bag.get('bagId') == info['bagId']]
    original = [bag for bag in original_bags if bag.get('bagId') == info['bagId']]
    require(len(found) == 1 and len(original) == 1, 'Expected one exact registered manual bag identity.')
    bag = found[0]
    require(bag.get('lifecycleState') == 'collected' and bag.get('location') == 'driver'
            and bag.get('assignedTo', {}).get('driver') == info['driverA']['id'],
            'Manual collection did not record custody with the original driver.')
    require(bag.get('custodyVersion') == original[0]['custodyVersion'] + 1, 'Expected exactly one bag custody version change.')
    history = bag.get('history', [])
    require(len(history) == 1 and history[0].get('eventType') == 'collect', 'Expected exactly one collect event, without warehouse receipt.')
    event = history[0]
    require(event.get('eventId') == native_pending['eventId'] and event.get('occurredAt') == native_pending['occurredAt'],
            'The collect receipt does not match the exact manual event ID/time saved in native SQLite.')
    require(event.get('occurredAtSource') == native_pending['occurredAtSource'] == 'manual_entry',
            'The original manual entry clock source was lost or replaced.')
    require(event.get('acquisition') == 'manual' and event.get('physicalScan') is False and not event.get('scannedAt'),
            'Manual entry must not fabricate a physical camera scan.')
    require(event.get('assignedBy', {}).get('user') == info['driverA']['id'], 'Manual receipt changed the original recording actor.')
    occurred = millis(event['occurredAt'])
    received = millis(event['timestamp'])
    require(millis(entry_start) - 5000 <= occurred <= millis(entry_saved) + 5000 and occurred < millis(reconnect_at),
            'Manual entry time was replaced after the draft or queue restart.')
    require(received >= millis(reconnect_at) - 2000 and received >= occurred,
            'Manual server receipt must describe the later reconnect, separately from entry time.')
    require(not bag.get('returnedAt') and not bag.get('returnedBy'), 'A driver collection invented a warehouse return receipt.')
    require(collection_from(state, info) == original_collection, 'Standalone collection changed the earlier stop, warehouse receipt or refund.')
    require(not state['reviews'] and not state['photoReceipts'] and state['uploadedObjects'] == 0,
            'Manual collection invented review or photo evidence.')
    writes = manual_return_requests(state, info)
    require(writes and all(request['method'] == 'PATCH' for request in writes), 'The actual native return route was not observed.')
    return {'eventId': event['eventId'], 'occurredAt': event['occurredAt'], 'occurredAtSource': event['occurredAtSource'],
            'receivedAt': event['timestamp'], 'historyCount': len(history), 'custodyVersion': bag['custodyVersion'],
            'manualWriteRequests': len(writes), 'acquisition': 'manual', 'warehouseReceiptCreated': False,
            'collectionAndRefundUnchanged': True}


class Journey:
    def __init__(self, options):
        self.options = options
        self.results = Path(options.results)
        self.results.mkdir(parents=True, exist_ok=True)
        self.report = {'status': 'running', 'skipped': 0, 'startedAt': utc_now(), 'steps': [],
                       'sourceSha': options.source_sha, 'backendSha': options.backend_sha,
                       'package': PACKAGE, 'device': SERIAL, 'api': API,
                       'scope': 'API 36 16 KiB emulator: offline cached work, no-bag and denied-camera manual collection recovery'}
        self.component = None

    def save_report(self):
        (self.results / 'journey.json').write_text(json.dumps(self.report, indent=2) + '\n')

    def adb(self, *args, timeout=20, check=True, binary=False):
        secret_input = args[:3] == ('shell', 'input', 'text')
        try:
            result = subprocess.run(['adb', '-s', SERIAL, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            if secret_input:
                raise RuntimeError('adb shell input text [REDACTED] timed out; input values withheld.') from None
            raise
        if check and result.returncode:
            if secret_input:
                # Native-tool errors may echo their argv in stderr too. Retain
                # only the operation and status, including for synthetic input.
                raise RuntimeError(f'adb shell input text [REDACTED] failed (exit {result.returncode}); input values withheld.')
            raise RuntimeError('adb ' + ' '.join(args[:4]) + ': ' + result.stderr.decode(errors='replace')[-600:])
        return result.stdout if binary else result.stdout.decode(errors='replace').strip()

    def api(self, path):
        require(path in ('/__fixture__/info', '/__fixture__/state'), 'Only read-only synthetic fixture endpoints are allowed.')
        # Fixed loopback URL; bypass proxies rather than inheriting HTTP_PROXY.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(FIXTURE + path, timeout=5) as response:
            return json.load(response)

    def tree(self):
        self.adb('shell', 'uiautomator', 'dump', '/sdcard/matter-qa-window.xml', timeout=15)
        xml = self.adb('exec-out', 'cat', '/sdcard/matter-qa-window.xml')
        require(xml.lstrip().startswith('<?xml'), 'Android did not produce a UI hierarchy.')
        root = ET.fromstring(xml)
        safe = ET.fromstring(xml)
        for node in safe.iter('node'):
            if node.get('password') == 'true':
                node.set('text', '•' * len(node.get('text', '')))
                if node.get('content-desc'):
                    node.set('content-desc', 'Password input')
        (self.results / 'last-window.xml').write_text(ET.tostring(safe, encoding='unicode', xml_declaration=True))
        return root

    def wait_text(self, text, timeout=60, exact=False):
        deadline = time.monotonic() + timeout
        last_error = None
        while time.monotonic() < deadline:
            try:
                node = find_node(self.tree(), text, exact=exact)
                if node is not None:
                    return node
            except (RuntimeError, ET.ParseError, AssertionError, subprocess.TimeoutExpired) as error:
                last_error = error
            time.sleep(1)
        raise AssertionError(f'Timed out waiting for native UI text {text!r}; last error: {last_error}')

    def tap_node(self, node):
        left, top, right, bottom = bounds(node)
        self.adb('shell', 'input', 'tap', str((left + right) // 2), str((top + bottom) // 2))

    def tap(self, text, timeout=60, exact=False):
        self.tap_node(self.wait_text(text, timeout=timeout, exact=exact))

    def scroll_to(self, text):
        for _ in range(8):
            node = find_node(self.tree(), text)
            if node is not None:
                return node
            self.adb('shell', 'input', 'swipe', '540', '1500', '540', '620', '400')
            time.sleep(0.5)
        raise AssertionError(f'Could not find native button {text!r} after bounded scrolling.')

    def read_keyboard_state(self, stage):
        started = time.monotonic()
        try:
            state = keyboard_state(self.adb('shell', 'dumpsys', 'input_method', timeout=5),
                                   self.adb('shell', 'dumpsys', 'window', timeout=5))
        except (RuntimeError, subprocess.TimeoutExpired):
            state = keyboard_state('', '')
        state['sampleDurationMs'] = round((time.monotonic() - started) * 1000)
        # Keep only derived visibility/focus facts. Raw dumps can include
        # editor contents and are unnecessary to diagnose a dismissal choice.
        self.report.setdefault('keyboardChecks', []).append({'stage': stage, 'at': utc_now(), **state})
        self.save_report()
        return state

    def finish_text_entry(self, index, value, stage, secret=False):
        # Both reviewed RN native implementations (0.77 Java and 0.88 Kotlin)
        # consume single-line ENTER and hide the keyboard. These two actual
        # fields have no business onSubmitEditing handler. Unlike BACK, ENTER
        # cannot close MainActivity if Android kills the IME after observation.
        for attempt in range(1, 4):
            # The first hosted boot can make one dumpsys sample slow even
            # while the correct input remains focused. Retry observations,
            # never the key, and retain the same three-second freshness bound.
            # Read the field first so a UI hierarchy dump cannot age an
            # otherwise fresh window sample before input submission.
            field = self.edit_field(index)
            require(field.get('package') == PACKAGE and entered_text_matches(field, value, secret),
                    'The focused QA input no longer matches; input submission refused.')
            state = self.read_keyboard_state(stage + '-before-input-submit-' + str(attempt))
            if state['qaWindowFocused'] is True and state['sampleDurationMs'] <= 3000:
                break
        else:
            raise AssertionError('The QA window is not freshly focused after three observations; input submission refused.')
        self.adb('shell', 'input', 'keyevent', 'KEYCODE_ENTER')
        for observation in range(8):
            field = self.edit_field(index)
            require(field.get('package') == PACKAGE
                    and entered_text_matches(field, value, secret, require_focus=False),
                    'Input contents changed while finishing entry; business submission refused.')
            state = self.read_keyboard_state(stage + '-after-input-submit')
            if (state['qaWindowFocused'] is True and state['imeWindowVisible'] is False
                    and state['sampleDurationMs'] <= 3000):
                return
            time.sleep(0.2)
        raise AssertionError('Keyboard readiness was not observed; business submission refused without navigation keys.')

    def edit_field(self, index):
        fields = [node for node in self.tree().iter('node') if node.get('class') == 'android.widget.EditText' and bounds(node)]
        require(index < len(fields), 'The expected native text input is missing.')
        return fields[index]

    def enter_text(self, index, value, label, placeholder, secret=False):
        require(re.fullmatch(r'[a-zA-Z0-9@._-]{1,160}', value), 'Synthetic input must contain only the expected safe characters.')
        for attempt in range(1, 3):
            # Every tap uses current geometry, including after the keyboard
            # changes the form layout. Wait for observed native focus before
            # injecting keys; a completed adb tap alone did not guarantee it.
            self.tap_node(self.edit_field(index))
            focused = None
            for _ in range(6):
                field = self.edit_field(index)
                if field.get('focused') == 'true':
                    focused = field
                    break
                time.sleep(0.2)
            require(focused is not None, f'Native {label} field did not acquire focus; submission refused.')
            delete_count = min(192, max(len(focused.get('text', '')), len(value)) + 4)
            self.adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END')
            self.adb('shell', 'input', 'keyevent', *(['KEYCODE_DEL'] * delete_count))
            cleared = False
            for _ in range(4):
                field = self.edit_field(index)
                if field.get('focused') == 'true' and field.get('text', '') in ('', placeholder):
                    cleared = True
                    break
                time.sleep(0.2)
            matched = False
            if cleared:
                self.adb('shell', 'input', 'text', value)
                for _ in range(4):
                    field = self.edit_field(index)
                    if entered_text_matches(field, value, secret):
                        matched = True
                        break
                    time.sleep(0.2)
            # No input values are retained. The server login verifies the
            # hidden password; this read-back can verify its observable length.
            self.report.setdefault('textEntryChecks', []).append({'field': label, 'attempt': attempt,
                'cleared': cleared, 'matched': matched, 'verification': 'masked_length' if secret else 'exact_text',
                'observedLength': len(field.get('text', ''))})
            self.save_report()
            if matched:
                return
        raise AssertionError(f'Native {label} input did not match after two bounded attempts; submission refused.')

    def diagnostic(self, name):
        try:
            (self.results / (name + '.png')).write_bytes(self.adb('exec-out', 'screencap', '-p', binary=True))
            self.tree()
            (self.results / (name + '.xml')).write_bytes((self.results / 'last-window.xml').read_bytes())
        except Exception as error:
            (self.results / (name + '-capture-error.txt')).write_text(str(error))
        try:
            (self.results / (name + '-meminfo.txt')).write_text(self.adb('shell', 'dumpsys', 'meminfo', PACKAGE, check=False))
        except Exception as error:
            # Diagnostics must not replace the original failing journey step.
            (self.results / (name + '-meminfo-error.txt')).write_text(str(error))

    def verify_tab_bar_geometry(self, stage):
        for attempt in range(1, 4):
            root = self.tree()
            state = self.read_keyboard_state(stage + '-tab-bounds-' + str(attempt))
            if (state['qaWindowFocused'] is True and state['imeWindowVisible'] is False
                    and state['sampleDurationMs'] <= 3000):
                break
        else:
            raise AssertionError('Tab bounds require a freshly focused QA window with the keyboard hidden after three observations.')
        geometry = tab_bar_geometry(root)
        geometry.update(stage=stage, observedAt=utc_now())
        self.report.setdefault('tabBarGeometry', []).append(geometry)
        self.save_report()
        (self.results / (stage + '-tab-bounds.xml')).write_bytes((self.results / 'last-window.xml').read_bytes())
        (self.results / (stage + '-tab-bounds.png')).write_bytes(self.adb('exec-out', 'screencap', '-p', binary=True))
        require(geometry['status'] == 'passed', 'Native tab bar geometry failed: ' + '; '.join(geometry['errors']))

    def step(self, name, work):
        entry = {'name': name, 'startedAt': utc_now(), 'status': 'running'}
        self.report['steps'].append(entry)
        self.save_report()
        print('Native journey: ' + name, flush=True)
        try:
            work()
            entry['status'] = 'passed'
        except Exception as error:
            entry.update(status='failed', error=str(error))
            self.diagnostic(f'{len(self.report["steps"]):02d}-failed')
            raise
        finally:
            entry['finishedAt'] = utc_now()
            self.save_report()

    def restart(self, capture_pending=False):
        previous = self.adb('shell', 'pidof', PACKAGE, check=False)
        self.adb('shell', 'am', 'force-stop', PACKAGE)
        require(not self.adb('shell', 'pidof', PACKAGE, check=False), 'The native process did not stop.')
        if capture_pending == 'manual':
            self.capture_manual_pending_sqlite()
        elif capture_pending:
            self.capture_pending_sqlite()
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            current = self.adb('shell', 'pidof', PACKAGE, check=False)
            if current:
                require(current != previous, 'Expected a new native process, with its saved data intact.')
                self.report.setdefault('processRestarts', []).append({'before': previous, 'after': current, 'at': utc_now()})
                return
            time.sleep(1)
        raise AssertionError('The QA process did not restart.')

    def capture_pending_sqlite(self):
        # The process is stopped, so pulling main/WAL/SHM is a stable read of
        # actual native storage. Nothing is written back to the device.
        app_root = '/data/data/' + PACKAGE + '/files'
        found = self.adb('shell', 'find', app_root, '-type', 'f', '-name', 'matter-offline.db').splitlines()
        require(len(found) == 1 and found[0].startswith(app_root + '/'), 'Expected one actual QA SQLite database.')
        destination = self.results / 'native-sqlite-before-restart'
        destination.mkdir()
        for suffix in ('', '-wal', '-shm'):
            remote = found[0] + suffix
            if suffix and not self.adb('shell', 'ls', remote, check=False):
                continue
            self.adb('pull', remote, str(destination / ('matter-offline.db' + suffix)))
        with sqlite3.connect((destination / 'matter-offline.db').resolve().as_uri() + '?mode=ro', uri=True) as db:
            rows = db.execute('SELECT payload FROM outbox WHERE resource_id = ? AND kind IN (?, ?)',
                              (self.info['collection']['id'], 'completeDelivery', 'completeDeliveryWithPhoto')).fetchall()
        require(len(rows) == 1, 'Expected one durable native collection action before restart.')
        payload = json.loads(rows[0][0])
        item = payload['item']
        data = item['data']
        require(payload['accountKey'] == 'delivery_sync_queue:' + self.info['driverA']['id'],
                'Durable native action belongs to a different account.')
        require(data['stopType'] == 'Collection' and data['noBagsAvailable'] is True, 'Native storage lost the no-bag attempt.')
        require(item['status'] in ('pending', 'syncing', 'failed'), 'Offline evidence was incorrectly marked acknowledged.')
        self.report['nativePending'] = {'eventId': item.get('operationId') or item['id'],
            'occurredAt': data.get('occurredAt') or data.get('proof', {}).get('timestamp') or item['timestamp'],
            'status': item['status'], 'noBagsAvailable': True}

    def capture_manual_pending_sqlite(self):
        # Stopped-process native storage is evidence. Do not mutate it or
        # assume a successful UI message alone proves a durable queue write.
        app_root = '/data/data/' + PACKAGE + '/files'
        found = self.adb('shell', 'find', app_root, '-type', 'f', '-name', 'matter-offline.db').splitlines()
        require(len(found) == 1 and found[0].startswith(app_root + '/'), 'Expected one actual QA SQLite database.')
        destination = self.results / 'native-sqlite-manual-before-restart'
        destination.mkdir()
        for suffix in ('', '-wal', '-shm'):
            remote = found[0] + suffix
            if suffix and not self.adb('shell', 'ls', remote, check=False):
                continue
            self.adb('pull', remote, str(destination / ('matter-offline.db' + suffix)))
        with sqlite3.connect((destination / 'matter-offline.db').resolve().as_uri() + '?mode=ro', uri=True) as db:
            rows = db.execute('SELECT payload FROM outbox WHERE resource_id = ? AND kind = ?',
                              (self.info['bagId'], 'returnBag')).fetchall()
        require(len(rows) == 1, 'Expected one durable native standalone bag action before restart.')
        payload = json.loads(rows[0][0])
        item, data = payload['item'], payload['item']['data']
        require(payload['accountKey'] == 'delivery_sync_queue:' + self.info['driverA']['id'],
                'The manual queue action belongs to a different account.')
        require(data['bagId'] == self.info['bagId'] and data.get('acquisition') == {'method': 'manual'},
                'Native storage lost the original manual bag identity or fabricated a scan.')
        require(data.get('occurredAtSource') == 'manual_entry' and data.get('occurredAt') and data.get('eventId'),
                'The first manual entry clock and event ID were not durably saved.')
        require(item['status'] in ('pending', 'syncing', 'failed'), 'The offline manual event was incorrectly acknowledged.')
        self.report['nativeManualPending'] = {'eventId': data['eventId'], 'occurredAt': data['occurredAt'],
            'occurredAtSource': data['occurredAtSource'], 'queuedAt': item['timestamp'], 'status': item['status']}

    def collection_list(self):
        # The bottom navigation label is singular; the list heading is plural.
        self.open_deliveries()
        self.tap('Collection ·')
        self.wait_text('Synthetic Customer')

    def open_deliveries(self):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            root = self.tree()
            node = find_node(root, 'Delivery', exact=True)
            if node is None:
                # Android may append the accessibility tab role/position to
                # content-desc while hiding the nested RN Text node.
                node = next((item for item in root.iter('node') if bounds(item)
                             and any(label.startswith('Delivery, ') for label in labels(item))), None)
            if node is not None:
                self.tap_node(node)
                return
            time.sleep(1)
        raise AssertionError('The native Delivery navigation tab is missing.')

    def setup(self):
        require(os.environ.get('ANDROID_SERIAL') == SERIAL, 'Only the dedicated disposable emulator may be used.')
        require(self.adb('shell', 'getprop', 'ro.kernel.qemu') == '1', 'Physical devices are not allowed.')
        require(self.adb('shell', 'getprop', 'ro.build.version.sdk') == '36', 'This journey requires the reviewed API 36 image.')
        require(self.adb('shell', 'id', '-u') == '0', 'A rooted disposable image is needed for the app network fence.')
        self.report['androidPageSizeBytes'] = int(self.adb('shell', 'getconf', 'PAGE_SIZE'))
        require(self.report['androidPageSizeBytes'] == 16384, 'The native journey requires a true 16 KiB system image.')
        require(self.adb('shell', 'getprop', 'bionic.linker.16kb.app_compat.enabled') == 'false'
                and self.adb('shell', 'getprop', 'pm.16kb.app_compat.disabled') == 'true',
                'Android compatibility mode must not mask incompatible native libraries.')
        self.report['pageSizeCompatibilityMode'] = False
        self.report['androidImageFingerprint'] = self.adb('shell', 'getprop', 'ro.build.fingerprint')
        apks = sorted(Path(self.options.apk_dir).glob('*.apk'))
        require(len(apks) == 1, 'Expected exactly one APK from the same-run build artifact.')
        badging = subprocess.check_output([self.options.aapt, 'dump', 'badging', str(apks[0])], text=True, timeout=30)
        validate_apk(apks[0], badging)
        with apks[0].open('rb') as file:
            self.report['apkSha256'] = hashlib.file_digest(file, 'sha256').hexdigest()
        self.report['apkName'] = apks[0].name
        (self.results / 'apk-badging.txt').write_text(badging)
        require('Success' in self.adb('install', '-g', str(apks[0]), timeout=90), 'QA APK installation did not succeed.')
        package_info = self.adb('shell', 'pm', 'list', 'packages', '-U', PACKAGE)
        match = re.fullmatch(r'package:' + re.escape(PACKAGE) + r' uid:(\d+)', package_info)
        require(match is not None, 'Could not identify the isolated QA UID.')
        uid = match.group(1)
        self.adb('shell', 'iptables', '-N', 'MATTER_QA')
        self.adb('shell', 'iptables', '-A', 'MATTER_QA', '-p', 'tcp', '-d', '127.0.0.1', '--dport', '4011', '-j', 'ACCEPT')
        self.adb('shell', 'iptables', '-A', 'MATTER_QA', '-j', 'REJECT')
        self.adb('shell', 'iptables', '-I', 'OUTPUT', '-m', 'owner', '--uid-owner', uid, '-j', 'MATTER_QA')
        self.adb('shell', 'ip6tables', '-I', 'OUTPUT', '-m', 'owner', '--uid-owner', uid, '-j', 'REJECT')
        (self.results / 'app-network-fence.txt').write_text(self.adb('shell', 'iptables', '-S') + '\n' + self.adb('shell', 'ip6tables', '-S'))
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
        self.diagnostic('01-native-sign-in')

    def login_and_cache(self):
        fields = [node for node in self.tree().iter('node') if node.get('class') == 'android.widget.EditText' and bounds(node)]
        require(len(fields) == 2, 'Expected the actual email and password login controls.')
        self.enter_text(0, self.info['driverA']['email'], 'email', 'driver@matter.com')
        self.enter_text(1, self.info['driverA']['password'], 'password', '••••••••', secret=True)
        self.finish_text_entry(1, self.info['driverA']['password'], 'login', secret=True)
        self.tap('Sign in', exact=True)
        self.wait_text('Dashboard', timeout=75)
        self.verify_tab_bar_geometry('02-online')
        self.collection_list()
        state = self.api('/__fixture__/state')
        require(any(request['method'] == 'POST' and request['path'] == '/api/auth/login' for request in state['requests']),
                'The native login never reached the real auth route.')
        self.diagnostic('02-online-cached-work')

    def offline_cold_start(self):
        self.adb('reverse', '--remove', 'tcp:4011')
        self.adb('shell', 'svc', 'wifi', 'disable')
        self.adb('shell', 'svc', 'data', 'disable')
        require('tcp:4011' not in self.adb('reverse', '--list'), 'Offline step still exposes the host API to the app.')
        self.restart()
        self.wait_text('Dashboard')
        self.collection_list()
        self.wait_text('Saved ', timeout=60)
        assert_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags)
        self.diagnostic('03-offline-cold-start')

    def save_no_bags(self):
        self.tap('Synthetic Customer')
        self.tap_node(self.scroll_to('No bags available'))
        self.wait_text('No bags available?')
        self.report['attemptStartedAt'] = utc_now()
        # Android may uppercase native Alert button labels.
        root = self.tree()
        confirm = next((node for node in root.iter('node')
                        if any(label.casefold() == 'confirm no bags' for label in labels(node)) and bounds(node)), None)
        require(confirm is not None, 'The explicit no-bags confirmation is missing.')
        self.tap_node(confirm)
        self.wait_text('No-bag report saved')
        self.wait_text(PENDING_TEXT)
        self.report['savedAt'] = utc_now()
        state = self.api('/__fixture__/state')
        assert_unsubmitted(state, self.info, self.original_bags)
        (self.results / 'offline-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('04-saved-offline')

    def pending_after_restart(self):
        self.restart(capture_pending=True)
        self.wait_text('Dashboard')
        self.collection_list()
        self.tap('Synthetic Customer')
        self.wait_text('No-bag report saved')
        self.wait_text(PENDING_TEXT)
        self.verify_tab_bar_geometry('05-pending-after-restart')
        assert_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags)
        self.diagnostic('05-pending-after-restart')

    def reconnect(self):
        self.report['reconnectedAt'] = utc_now()
        self.adb('reverse', 'tcp:4011', 'tcp:4011')
        self.adb('shell', 'svc', 'wifi', 'enable')
        self.adb('shell', 'svc', 'data', 'enable')
        self.adb('shell', 'input', 'keyevent', '3')
        time.sleep(1)
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            state = self.api('/__fixture__/state')
            if collection_from(state, self.info).get('collectionDetails', {}).get('completionReceipt'):
                self.report['receipt'] = assert_receipt(state, self.info, self.original_bags,
                    self.report['attemptStartedAt'], self.report['savedAt'], self.report['reconnectedAt'], self.report['nativePending'])
                return
            time.sleep(2)
        raise AssertionError('No collection receipt reached the real backend after reconnect.')

    def server_confirmation(self):
        self.wait_text(CONFIRMED_TEXT, timeout=90)
        self.diagnostic('07-server-confirmation')
        self.writes_after_ack = len(collection_requests(self.api('/__fixture__/state'), self.info))

    def acknowledged_restart(self):
        self.restart()
        self.wait_text('Dashboard')
        self.open_deliveries()
        self.tap('Collection ·')
        self.wait_text('No collection deliveries', timeout=60)
        self.diagnostic('08-acknowledged-restart')

    def repeated_resume(self):
        self.adb('shell', 'input', 'keyevent', '3')
        time.sleep(1)
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        self.wait_text('No collection deliveries')
        # Give the foreground scheduler time to attempt an erroneous replay.
        time.sleep(5)
        require(len(collection_requests(self.api('/__fixture__/state'), self.info)) == self.writes_after_ack,
                'An acknowledged action was sent again after a cold restart/resume.')

    def final_assertions(self):
        state = self.api('/__fixture__/state')
        receipt = assert_receipt(state, self.info, self.original_bags,
            self.report['attemptStartedAt'], self.report['savedAt'], self.report['reconnectedAt'], self.report['nativePending'])
        require(receipt == self.report['receipt'], 'The stored receipt changed after native restart.')
        require(len(self.report.get('processRestarts', [])) == 3, 'The complete restart journey did not run.')
        self.original_collection = collection_from(state, self.info)
        (self.results / 'final-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('10-final')

    def open_bag_returns(self):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            root = self.tree()
            node = find_node(root, 'Return Bag', exact=True)
            if node is None:
                node = next((item for item in root.iter('node') if bounds(item)
                             and any(label.startswith('Return Bag, ') for label in labels(item))), None)
            if node is not None:
                self.tap_node(node)
                self.wait_text('Return Bags', exact=True)
                return
            time.sleep(1)
        raise AssertionError('The native Return Bag navigation tab is missing.')

    def manual_entry_without_camera_offline(self):
        # This is an actual denied-camera fallback, not a fake scan or an
        # attempt to open a disabled emulator camera. The package/emulator
        # identity gates already passed before these permission mutations.
        require(self.info['bagId'] == 'BAG-00523', 'Only the fixed synthetic bag may be entered.')
        self.adb('reverse', '--remove', 'tcp:4011')
        self.adb('shell', 'svc', 'wifi', 'disable')
        self.adb('shell', 'svc', 'data', 'disable')
        require('tcp:4011' not in self.adb('reverse', '--list'), 'Manual offline step still exposes the fixture API.')
        self.adb('shell', 'pm', 'revoke', PACKAGE, 'android.permission.CAMERA')
        self.adb('shell', 'pm', 'set-permission-flags', PACKAGE, 'android.permission.CAMERA', 'user-set', 'user-fixed')
        permission = self.adb('shell', 'dumpsys', 'package', PACKAGE)
        require(re.search(r'android\.permission\.CAMERA: granted=false[^\n]*USER_FIXED', permission),
                'The real QA camera permission was not denied and fixed.')
        (self.results / 'manual-camera-permission.txt').write_text('\n'.join(
            line for line in permission.splitlines() if 'android.permission.CAMERA:' in line) + '\n')
        self.report['manualCameraPermissionDenied'] = True
        self.restart()
        self.wait_text('Dashboard')
        self.open_bag_returns()
        self.tap('Scan Bag QR Code')
        self.wait_text('Camera permission is required for scanning.')
        self.enter_text(0, 'BAG_00523', 'printed_bag_id', 'Printed bag ID')
        self.finish_text_entry(0, 'BAG_00523', 'manual-bag-entry')
        self.report['manualEntryStartedAt'] = utc_now()
        self.tap('Add Bag ID')
        self.tap('Done Scanning')
        self.wait_text('Bags to collect (1)')
        self.wait_text('BAG-00523')
        self.wait_text('Entered manually')
        self.report['manualEntrySavedAt'] = utc_now()
        assert_manual_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags, self.original_collection)
        self.diagnostic('11-manual-draft-camera-denied')

    def manual_draft_restart_and_save(self):
        self.restart()
        self.wait_text('Dashboard')
        self.open_bag_returns()
        self.wait_text('Bags to collect (1)')
        self.wait_text('BAG-00523')
        self.wait_text('Entered manually')
        self.tap('Done - Return 1 Bag')
        self.wait_text('Saved on this phone', exact=True)
        self.tap('OK', exact=True)
        self.wait_text(MANUAL_PENDING_TEXT)
        self.report['manualQueueSavedAt'] = utc_now()
        assert_manual_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags, self.original_collection)
        self.diagnostic('12-manual-queue-saved-offline')

    def manual_pending_after_restart(self):
        self.restart(capture_pending='manual')
        self.wait_text('Dashboard')
        self.open_bag_returns()
        self.wait_text(MANUAL_PENDING_TEXT)
        self.wait_text('Bags to collect (0)')
        assert_manual_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags, self.original_collection)
        self.diagnostic('13-manual-queue-after-restart')

    def manual_reconnect(self):
        self.report['manualReconnectedAt'] = utc_now()
        self.adb('reverse', 'tcp:4011', 'tcp:4011')
        self.adb('shell', 'svc', 'wifi', 'enable')
        self.adb('shell', 'svc', 'data', 'enable')
        self.adb('shell', 'input', 'keyevent', '3')
        time.sleep(1)
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            state = self.api('/__fixture__/state')
            if any(bag.get('history') for bag in state['bags']):
                self.report['manualReceipt'] = assert_manual_receipt(state, self.info, self.original_bags,
                    self.original_collection, self.report['manualEntryStartedAt'], self.report['manualEntrySavedAt'],
                    self.report['manualReconnectedAt'], self.report['nativeManualPending'])
                return
            time.sleep(2)
        raise AssertionError('The offline manual bag never reached the real server after reconnect.')

    def manual_acknowledged_restart(self):
        # Wait for the app acknowledgement too, rather than restarting during
        # an in-flight response and requiring zero transport retries by luck.
        self.wait_text('Return Bags', exact=True)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if find_node(self.tree(), MANUAL_PENDING_TEXT) is None:
                break
            time.sleep(1)
        require(find_node(self.tree(), MANUAL_PENDING_TEXT) is None, 'Manual collection is still shown as unacknowledged.')
        self.manual_writes_after_ack = len(manual_return_requests(self.api('/__fixture__/state'), self.info))
        self.restart()
        self.wait_text('Dashboard')
        self.open_bag_returns()
        self.wait_text('Bags to collect (0)')
        require(find_node(self.tree(), MANUAL_PENDING_TEXT) is None, 'Acknowledged manual action returned as pending after restart.')
        time.sleep(5)
        state = self.api('/__fixture__/state')
        receipt = assert_manual_receipt(state, self.info, self.original_bags, self.original_collection,
            self.report['manualEntryStartedAt'], self.report['manualEntrySavedAt'], self.report['manualReconnectedAt'],
            self.report['nativeManualPending'])
        require(receipt == self.report['manualReceipt'], 'The manual receipt changed after acknowledgement and restart.')
        require(len(manual_return_requests(state, self.info)) == self.manual_writes_after_ack,
                'The acknowledged manual action was sent again after native restart.')
        require(len(self.report.get('processRestarts', [])) == 7, 'Both native restart journeys must complete.')
        (self.results / 'manual-final-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('15-manual-final-confirmed')

    def run(self):
        steps = [('validate_qa_apk_and_emulator', self.setup), ('native_login_and_cached_work', self.login_and_cache),
                 ('offline_cold_start', self.offline_cold_start), ('explicit_no_bags_saved_offline', self.save_no_bags),
                 ('pending_action_survives_process_restart', self.pending_after_restart), ('reconnect_real_backend_receipt', self.reconnect),
                 ('native_server_confirmation', self.server_confirmation), ('acknowledged_action_survives_restart', self.acknowledged_restart),
                 ('no_replay_after_foreground_resume', self.repeated_resume), ('unchanged_custody_and_original_clocks', self.final_assertions),
                 ('denied_camera_manual_entry_offline', self.manual_entry_without_camera_offline),
                 ('manual_draft_survives_restart_and_saves_offline', self.manual_draft_restart_and_save),
                 ('manual_queue_survives_process_restart', self.manual_pending_after_restart),
                 ('manual_reconnect_records_one_custody_event', self.manual_reconnect),
                 ('manual_acknowledgement_survives_restart', self.manual_acknowledged_restart)]
        try:
            for name, work in steps:
                self.step(name, work)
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
        Journey(args).run()
    except Exception as error:
        print(f'Native recovery FAILED: {error}', file=sys.stderr, flush=True)
        sys.exit(1)
