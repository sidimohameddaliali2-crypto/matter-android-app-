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


class Journey:
    def __init__(self, options):
        self.options = options
        self.results = Path(options.results)
        self.results.mkdir(parents=True, exist_ok=True)
        self.report = {'status': 'running', 'skipped': 0, 'startedAt': utc_now(), 'steps': [],
                       'sourceSha': options.source_sha, 'backendSha': options.backend_sha,
                       'package': PACKAGE, 'device': SERIAL, 'api': API,
                       'scope': 'API 36 16 KiB emulator startup, offline cached work and no-bag restart recovery'}
        self.component = None

    def save_report(self):
        (self.results / 'journey.json').write_text(json.dumps(self.report, indent=2) + '\n')

    def adb(self, *args, timeout=20, check=True, binary=False):
        result = subprocess.run(['adb', '-s', SERIAL, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=timeout, check=False)
        if check and result.returncode:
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
        (self.results / 'last-window.xml').write_text(xml)
        return ET.fromstring(xml)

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
        if capture_pending:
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

    def login_and_cache(self):
        fields = [node for node in self.tree().iter('node') if node.get('class') == 'android.widget.EditText' and bounds(node)]
        require(len(fields) == 2, 'Expected the actual email and password login controls.')
        for field, value in zip(fields, (self.info['driverA']['email'], self.info['driverA']['password'])):
            require(re.fullmatch(r'[a-zA-Z0-9@._-]+', value), 'Synthetic input must not contain shell metacharacters.')
            self.tap_node(field)
            self.adb('shell', 'input', 'text', value)
        self.adb('shell', 'input', 'keyevent', '4')
        self.tap('Sign in', exact=True)
        self.wait_text('Dashboard', timeout=75)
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
        (self.results / 'final-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('10-final')

    def run(self):
        steps = [('validate_qa_apk_and_emulator', self.setup), ('native_login_and_cached_work', self.login_and_cache),
                 ('offline_cold_start', self.offline_cold_start), ('explicit_no_bags_saved_offline', self.save_no_bags),
                 ('pending_action_survives_process_restart', self.pending_after_restart), ('reconnect_real_backend_receipt', self.reconnect),
                 ('native_server_confirmation', self.server_confirmation), ('acknowledged_action_survives_restart', self.acknowledged_restart),
                 ('no_replay_after_foreground_resume', self.repeated_resume), ('unchanged_custody_and_original_clocks', self.final_assertions)]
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
