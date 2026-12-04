#!/usr/bin/env python3
"""Verify an in-place QA framework upgrade preserves pending native evidence.

The old APK creates a real offline collection action and manual bag draft. A
clearly synthetic JPEG and historical GPS point are seeded only into the
stopped disposable QA app, then the old runtime must read them. The replacement
APK is installed with -r and must recover/replay the same original evidence.
This is not physical camera, real GPS acquisition, phone RAM or battery proof.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('native_recovery', Path(__file__).with_name('native-driver-recovery.py'))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)
require = native.require

BASELINE = {
    'sourceSha': '79ee45872c472972b7df5fe02e87e4a76626cb0b',
    'mergeSha': 'dc60da76de6ccc37595039631d8f5028284ebd46',
    'runId': 47318195476,
    'artifactId': 15831733746,
    'artifactName': 'matter-qa-apk-dc60da76de6ccc37595039631d8f5028284ebd46',
    'apkSha256': 'affed7e3bd75e097595ce754c54c0f7d66bb360d5b9d3f4a498ac66af82be387',
}
PHOTO_NAME = 'native-upgrade-synthetic-proof.jpg'
PHOTO_ID = 'native-upgrade:synthetic-photo-v1'
PHOTO_HASH = '728c1ed1c7049bac51b1774b8b2c7f367847497dcad96cc21b6a79aabdd7e170'
GPS_ID = 'native-upgrade:synthetic-gps-v1'
GPS_RUN = 'native-upgrade:synthetic-run-v1'
STEP_COUNT = 14
QA_DATA_DIRS = ('/data/data/' + native.PACKAGE, '/data/user/0/' + native.PACKAGE)


def digest(path):
    with Path(path).open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def compact(value):
    return json.dumps(value, separators=(',', ':'))


def signer_digest(output):
    values = re.findall(r'^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F]{64})\s*$', output, re.M)
    require(len(values) == 1, 'Expected exactly one verified QA signer certificate.')
    return values[0].lower()


def version_code(badging):
    match = re.search(r"^package: name='" + re.escape(native.PACKAGE) + r"' versionCode='(\d+)'", badging, re.M)
    require(match is not None, 'The QA versionCode is missing.')
    return int(match.group(1))


def validate_upgrade_identity(baseline_hash, candidate_hash, baseline_signer, candidate_signer, old_version, new_version):
    require(baseline_hash == BASELINE['apkSha256'], 'The retained baseline APK does not match its fixed checksum.')
    require(re.fullmatch(r'[0-9a-f]{64}', candidate_hash) and candidate_hash != baseline_hash,
            'Expected a distinct, identified replacement APK.')
    require(re.fullmatch(r'[0-9a-f]{64}', baseline_signer) and baseline_signer == candidate_signer,
            'QA APK signer certificates differ; an in-place upgrade cannot be claimed.')
    require(old_version == 2 and new_version >= old_version, 'The candidate cannot downgrade the retained QA versionCode.')


def draft_key(actor):
    return 'bag_return_draft:v1:' + compact(actor)


def selection_key(actor, order):
    return 'delivery_photo_selection:' + compact([actor, order])


ACTION_RETRY_FIELDS = frozenset(('status', 'retries', 'revision', 'error', 'lastAttempt',
                                'retryable', 'nextAttemptAt', 'lastErrorStatus'))
GPS_RETRY_FIELDS = frozenset(('attempts', 'nextAttemptAt', 'blocked', 'message'))


def immutable_action(item):
    # Preserve every other key, including future evidence fields. Queue revision
    # advances on each status write; it is not the identity of the original act.
    return {key: value for key, value in item.items() if key not in ACTION_RETRY_FIELDS}


def retry_counter(value):
    require(type(value) is int and 0 <= value <= 2**53 - 1, 'Retry bookkeeping has an invalid numeric counter.')
    return value


def retry_clock(value):
    if value is None:
        return None
    require(isinstance(value, str) and value.endswith('Z'), 'Retry bookkeeping has an invalid UTC clock.')
    try:
        return native.millis(value)
    except (ValueError, OverflowError):
        raise AssertionError('Retry bookkeeping has an invalid UTC clock.') from None


def assert_action_retry_progress(before, after):
    old_revision = retry_counter(before.get('revision', 0))
    revision = retry_counter(after.get('revision', 0))
    old_retries = retry_counter(before.get('retries', 0))
    retries = retry_counter(after.get('retries', 0))
    require(revision >= old_revision and retries >= old_retries and revision - old_revision >= retries - old_retries,
            'Retry revision or count regressed or advanced without a status write.')
    old_attempt, attempt = retry_clock(before.get('lastAttempt')), retry_clock(after.get('lastAttempt'))
    retry_clock(before.get('nextAttemptAt'))
    next_attempt = retry_clock(after.get('nextAttemptAt'))
    require(old_attempt is None or (attempt is not None and attempt >= old_attempt), 'Retry attempt clock regressed or disappeared.')
    require(attempt is None or attempt >= native.millis(after['timestamp']), 'Retry attempt predates the original submission.')
    changed = any((key in before, before.get(key)) != (key in after, after.get(key)) for key in ACTION_RETRY_FIELDS)
    require(not changed or (revision > old_revision and attempt is not None), 'Changed retry state lacks a new revision and attempt clock.')
    require(after.get('retryable', True) is True and after.get('lastErrorStatus') is None,
            'An unreachable fixture cannot acknowledge or permanently reject pending work.')
    require(after.get('error') is None or isinstance(after['error'], str), 'Retry error state is malformed.')
    if after['status'] == 'failed':
        require(attempt is not None and next_attempt is not None and next_attempt > attempt,
                'A failed retry must retain its attempt and future retry clock.')
    # An interrupted syncing state can retain the previous retry deadline. That
    # deadline is a scheduling decision, never a replacement occurrence clock.


def assert_gps_retry_progress(before, after):
    old, new = before.get('gpsHistoryState'), after.get('gpsHistoryState')
    require((old is None or isinstance(old, dict)) and (new is None or isinstance(new, dict)), 'GPS retry metadata is malformed.')
    old, new = old or {}, new or {}
    require({key: value for key, value in old.items() if key not in GPS_RETRY_FIELDS}
            == {key: value for key, value in new.items() if key not in GPS_RETRY_FIELDS}, 'GPS retry metadata changed an unknown evidence field.')
    old_attempts, attempts = retry_counter(old.get('attempts', 0)), retry_counter(new.get('attempts', 0))
    old_next, next_attempt = retry_counter(old.get('nextAttemptAt', 0)), retry_counter(new.get('nextAttemptAt', 0))
    require(attempts >= old_attempts and next_attempt >= old_next, 'GPS retry count or clock regressed.')
    require(old == new or (attempts > old_attempts and next_attempt > old_next), 'Changed GPS retry state lacks monotonic attempt progress.')
    require(new.get('blocked', False) is False and (new.get('message') is None or isinstance(new['message'], str)),
            'Offline GPS retry state is malformed or unexpectedly blocked.')
    require(attempts == 0 or next_attempt > native.millis(after['gps']['recorded_at']), 'GPS retry deadline predates its retained point.')


def action_for(snapshot, order):
    found = [item for item in snapshot['actions'] if item['deliveryId'] == order
             and item['action'] in ('completeDelivery', 'completeDeliveryWithPhoto')]
    require(len(found) == 1, 'Expected one pending native action for each synthetic stop.')
    return found[0]


def assert_pending_retention(before, after):
    require({key: value for key, value in before.items() if key not in ('actions', 'gpsHistoryState')}
            == {key: value for key, value in after.items() if key not in ('actions', 'gpsHistoryState')},
            'Upgrade changed retained native evidence outside retry bookkeeping.')
    for key in ('actorId', 'sqlitePath', 'asyncStoragePath', 'photoPath', 'photoSha256', 'photoBytes', 'draft', 'gps'):
        require(before[key] == after[key], 'Upgrade changed pending evidence: ' + key)
    require(before['photoSha256'] == PHOTO_HASH and before['photoBytes'] == 6485, 'Pending synthetic JPEG bytes changed.')
    require(before['sqliteVersion'] == after['sqliteVersion'] == 3, 'Unexpected offline database migration version.')
    require(before['gps']['synced'] == after['gps']['synced'] == 0, 'Offline GPS was acknowledged without a receipt.')
    require(len(before['actions']) == len(after['actions']) == 2, 'A pending native action was lost or duplicated.')
    first = sorted((immutable_action(item) for item in before['actions']), key=lambda item: item['id'])
    second = sorted((immutable_action(item) for item in after['actions']), key=lambda item: item['id'])
    require(first == second, 'Upgrade changed original action identities, payloads or submission clocks.')
    require(all(item['status'] in ('pending', 'syncing', 'failed') for item in after['actions']),
            'Offline pending work was incorrectly acknowledged or put under review.')
    for old, new in zip(sorted(before['actions'], key=lambda item: item['id']), sorted(after['actions'], key=lambda item: item['id'])):
        assert_action_retry_progress(old, new)
    assert_gps_retry_progress(before, after)


def assert_stopped_install_retention(before, after):
    require(before == after, 'Stopped APK installation changed native storage, evidence or retry bookkeeping.')
    assert_pending_retention(before, after)


def seed_databases(offline_path, async_path, actor, order, photo_bytes, recorded_at):
    """Modify only the explicit fixture rows in copies of stopped QA databases."""
    with sqlite3.connect(async_path) as db:
        auth = db.execute('SELECT value FROM catalystLocalStorage WHERE key = ?', ('authSession',)).fetchone()
        session = json.loads(auth[0]) if auth else {}
        user = session.get('user', {})
        require((user.get('id') or user.get('_id')) == actor, 'The native session does not belong to the synthetic fixture driver.')
        key = selection_key(actor, order)
        require(db.execute('SELECT COUNT(*) FROM catalystLocalStorage WHERE key = ?', (key,)).fetchone()[0] == 0,
                'A pre-existing proof selection cannot be replaced by synthetic seed data.')
        selection = {'version': 1, 'actorId': actor, 'orderId': order, 'fileName': PHOTO_NAME,
                     'clientId': PHOTO_ID, 'bytes': photo_bytes, 'evidence': {}}
        db.execute('INSERT INTO catalystLocalStorage(key,value) VALUES (?,?)', (key, compact(selection)))
        db.commit()
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    with sqlite3.connect(offline_path) as db:
        require(db.execute('PRAGMA user_version').fetchone()[0] == 3, 'The old app did not initialize its actual native SQLite schema.')
        require(db.execute('SELECT COUNT(*) FROM gps_points WHERE client_id = ?', (GPS_ID,)).fetchone()[0] == 0,
                'The synthetic GPS identity already exists.')
        db.execute('INSERT INTO gps_points(client_id,owner_key,run_id,lat,lng,accuracy,speed,heading,recorded_at,synced) '
                   'VALUES (?,?,?,?,?,?,?,?,?,0)', (GPS_ID, compact([actor, actor]), GPS_RUN, 25.2, 55.3, 20, None, None, recorded_at))
        db.commit()
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')


def assert_upgrade_receipts(state, info, before, manual, reconnect_at):
    actor = info['driverA']['id']
    collection = native.collection_from(state, info)
    action = action_for(before, info['collection']['id'])
    data = action['data']
    event_id = action.get('operationId') or action['id']
    occurred = data.get('occurredAt') or data.get('proof', {}).get('timestamp') or action['timestamp']
    details = collection.get('collectionDetails', {})
    receipt = details.get('completionReceipt') or {}
    require(collection['status'] == 'completed' and details.get('noBagsAvailable') is True and not details.get('collectedAt'),
            'The retained no-bag action lost its meaning or invented a pickup.')
    require(receipt.get('eventId') == event_id and receipt.get('occurredAt') == occurred and receipt.get('actor') == actor
            and receipt.get('noBagsAvailable') is True and details.get('attemptedAt') == occurred
            and collection.get('completedAt') == occurred,
            'No-bag replay changed the original native action identity, actor or time.')
    require(native.millis(occurred) < native.millis(reconnect_at) <= native.millis(receipt['receivedAt']) + 2000,
            'No-bag occurrence and later server receipt were not kept separate.')
    timeline = [entry for entry in collection.get('timeline', []) if entry.get('operationId') == event_id]
    require(len(timeline) == 1 and not collection.get('bagReturnReceipts'), 'The no-bag action duplicated or invented custody receipts.')
    photo_action = action_for(before, info['meal']['id'])
    meal = next((record for record in state['deliveries'] if str(record['_id']) == info['meal']['id']), None)
    require(meal and meal['status'] == 'delivered', 'The retained native photo action was not delivered.')
    proof = meal.get('proof') or {}
    # This explicitly seeded JPEG has no camera attestation. The legacy
    # backend records its receipt time; retain the original native submission
    # clock separately and never relabel receipt as physical capture time.
    submitted_at = photo_action['data']['proof']['timestamp']
    require(native.millis(submitted_at) < native.millis(reconnect_at)
            and proof.get('timestamp') == proof.get('receivedAt')
            and native.millis(proof['receivedAt']) >= native.millis(reconnect_at) - 2000
            and proof.get('qrSkipped') is True and proof.get('verified') is False,
            'Photo submission/receipt clocks are inconsistent or QR verification was fabricated.')
    require(not proof.get('cameraBinding') and not proof.get('photoCapturedAt') and not proof.get('handsetFix'),
            'The seeded JPEG must not be described as a physical camera capture or GPS observation.')
    photos = state['photoReceipts']
    require(len(photos) == 1 and state['uploadedObjects'] == 1, 'Photo replay lost or duplicated the stored upload.')
    photo = photos[0]
    require(str(photo.get('actor')) == actor and str(photo.get('orderId')) == info['meal']['id']
            and photo.get('clientId') == PHOTO_ID and photo.get('contentHash') == PHOTO_HASH
            and photo.get('size') == before['photoBytes'] and photo.get('confirmedAt'),
            'The upload receipt does not bind the exact original file, driver, delivery and client ID.')
    require(proof.get('photoUrl') == photo.get('url'), 'The completed meal does not reference the acknowledged original photo.')
    meal_operation = 'complete:' + hashlib.sha256(compact([actor, photo_action.get('operationId') or photo_action['id']]).encode()).hexdigest()
    require(len([entry for entry in meal.get('timeline', []) if entry.get('operationId') == meal_operation]) == 1,
            'The original photo action did not produce exactly one completion timeline entry.')
    gps = state['locations']
    point = before['gps']
    require(len(gps) == 1 and gps[0].get('clientId') == GPS_ID and gps[0].get('runId') == GPS_RUN
            and str(gps[0].get('driver')) == actor and gps[0].get('recordedAt') == point['recorded_at']
            and gps[0].get('latitude') == point['lat'] and gps[0].get('longitude') == point['lng'],
            'Historical GPS replay changed or duplicated the retained synthetic point.')
    require(native.millis(gps[0]['receivedAt']) >= native.millis(reconnect_at) - 2000,
            'GPS received time does not describe the later upload.')
    require(len(state['bags']) == 1 and not state['reviews'], 'Unexpected bag identity or review record.')
    bag = state['bags'][0]
    history = bag.get('history', [])
    require(bag.get('bagId') == info['bagId'] and bag.get('custodyVersion') == 2
            and bag.get('lifecycleState') == 'collected' and bag.get('location') == 'driver'
            and str(bag.get('assignedTo', {}).get('driver')) == actor,
            'The retained manual draft did not produce exactly one driver custody change.')
    require(len(history) == 1 and history[0].get('eventType') == 'collect'
            and history[0].get('eventId') == manual['eventId'] and history[0].get('occurredAt') == manual['occurredAt']
            and history[0].get('occurredAtSource') == 'manual_entry' and history[0].get('acquisition') == 'manual'
            and history[0].get('physicalScan') is False and not history[0].get('scannedAt')
            and str(history[0].get('assignedBy', {}).get('user')) == actor,
            'The draft identity/time was lost or manual entry became a claimed camera scan.')
    require(not bag.get('returnedAt') and not bag.get('returnedBy'), 'A driver collection invented a warehouse receipt.')
    require(not collection.get('collectionRefund', {}).get('history'), 'The upgrade journey invented a refund.')
    return {'noBagEventId': event_id, 'noBagOccurredAt': occurred, 'noBagReceivedAt': receipt['receivedAt'],
            'noBagTimelineCount': 1, 'photoClientId': PHOTO_ID, 'photoSha256': PHOTO_HASH, 'photoReceiptCount': 1,
            'nativePhotoSubmissionAt': submitted_at, 'photoReceivedAt': proof['receivedAt'],
            'photoCaptureTimeKnown': False, 'gpsClientId': GPS_ID, 'gpsRecordedAt': gps[0]['recordedAt'],
            'gpsReceivedAt': gps[0]['receivedAt'], 'gpsReceiptCount': 1,
            'manualEventId': manual['eventId'], 'manualOccurredAt': manual['occurredAt'],
            'manualHistoryCount': 1, 'custodyVersion': 2, 'warehouseReceiptCreated': False, 'refundCreated': False}


class UpgradeJourney(native.Journey):
    def __init__(self, options):
        super().__init__(options)
        self.report.update(scope='In-place QA framework upgrade on API36/16KiB; real UI actions with explicitly seeded JPEG/GPS fixtures',
                           emulatorMemoryMiB=4096, baseline=dict(BASELINE),
                           fixtureEvidence={'photo': 'Synthetic JPEG, not camera capture',
                                            'gps': 'Seeded historical coordinate, not observed handset fix'})
        self.temp = tempfile.TemporaryDirectory(prefix='matter-upgrade-private-', dir=os.environ.get('RUNNER_TEMP'))
        self.private = Path(self.temp.name)
        self.candidate_dir = options.apk_dir

    def stop(self):
        self.adb('shell', 'am', 'force-stop', native.PACKAGE)
        require(not self.adb('shell', 'pidof', native.PACKAGE, check=False), 'QA process must be stopped before storage inspection.')

    def verify_installed_apk(self, expected_hash):
        installed = self.adb('shell', 'pm', 'path', native.PACKAGE)
        match = re.fullmatch(r'package:(/data/app/[A-Za-z0-9_./~+=-]+/base\.apk)', installed)
        require(match is not None, 'Expected one installed QA base APK, without substituted split packages.')
        require(self.adb('shell', 'sha256sum', match.group(1)).split()[0] == expected_hash,
                'Installed QA package bytes do not match the identified APK artifact.')

    def start(self, label):
        started = time.monotonic()
        self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
        self.wait_text('Dashboard')
        self.report.setdefault('launchDiagnostics', []).append({'stage': label, 'seconds': round(time.monotonic() - started, 3),
                                                               'at': native.utc_now()})
        self.diagnostic(label)
        (self.results / (label + '-system-meminfo.txt')).write_text(self.adb('shell', 'cat', '/proc/meminfo'))

    def find_database(self, name):
        require(name in ('matter-offline.db', 'RKStorage'), 'Only the known QA storage files are allowed.')
        root = '/data/data/' + native.PACKAGE
        found = self.adb('shell', 'find', root, '-type', 'f', '-name', name).splitlines()
        require(len(found) == 1 and found[0].startswith(root + '/'), 'Expected one actual QA database: ' + name)
        return found[0]

    def pull_database(self, remote, label):
        require(not self.adb('shell', 'pidof', native.PACKAGE, check=False), 'Native storage copy requires a stopped QA process.')
        directory = self.private / label
        directory.mkdir()
        local = directory / PurePosixPath(remote).name
        for suffix in ('', '-wal', '-shm'):
            size = self.adb('shell', 'stat', '-c', '%s', remote + suffix, check=False)
            if suffix and not size.isdigit():
                continue
            require(size.isdigit() and int(size) <= 16 * 1024 * 1024, 'Unexpected synthetic database file size.')
            self.adb('pull', remote + suffix, str(local) + suffix)
        with sqlite3.connect(local) as db:
            require(db.execute('PRAGMA quick_check').fetchone()[0] == 'ok', 'The actual stopped QA database failed integrity checks.')
        return local

    def app_file_context(self, remote):
        labels = re.findall(r'(?:^|\s)(u:object_r:app_data_file:s0(?::c\d+(?:,c\d+)*)?)(?=\s|$)',
                            self.adb('shell', 'ls', '-Zd', remote))
        require(len(labels) == 1, 'The native QA file does not have an identifiable app-data SELinux context.')
        return labels[0]

    def restore_app_file_context(self, remote, original):
        # Root adb push can create the correct Unix owner with the wrong
        # SELinux category. Restore the package-derived label while stopped,
        # then verify it equals the original app label before any launch.
        self.adb('shell', 'restorecon', '-F', remote)
        actual = self.app_file_context(remote)
        require(actual == original, 'The seeded native file lost its original app-data SELinux context.')
        self.report.setdefault('storageContexts', []).append({'path': remote, 'context': actual})

    def qa_document_directory(self, stage):
        # Android can expose these two exact user-0 paths through a bind mount,
        # so readlink spelling alone does not establish directory identity.
        # Keep the package-declared path used by the actual app and require
        # both aliases to resolve to the same device/inode and application UID.
        package_info = self.adb('shell', 'pm', 'list', 'packages', '-U', native.PACKAGE)
        package_dump = self.adb('shell', 'dumpsys', 'package', native.PACKAGE)
        match = re.fullmatch(r'package:' + re.escape(native.PACKAGE) + r' uid:(\d+)', package_info)
        data_dirs = sorted(set(re.findall(r'^\s*dataDir=(\S+)\s*$', package_dump, re.M)))
        receipt = {'stage': stage, 'package': native.PACKAGE,
                   'packageUid': match.group(1) if match else None,
                   'declaredDataDirs': data_dirs, 'aliases': []}
        self.report.setdefault('storagePathChecks', []).append(receipt)
        self.save_report()
        require(match is not None and int(match.group(1)) >= 10000 and package_info == self.original_uid,
                'The QA package UID changed before document storage validation.')
        require(len(data_dirs) == 1 and data_dirs[0] in QA_DATA_DIRS,
                'The package-declared QA data directory is missing or outside the two exact allowed paths.')
        allowed = tuple(directory + '/files' for directory in QA_DATA_DIRS)
        identities = []
        for path in allowed:
            canonical = self.adb('shell', 'readlink', '-f', path)
            observation = {'path': path, 'canonical': canonical}
            receipt['aliases'].append(observation)
            self.save_report()
            require(canonical in allowed, 'Unexpected canonical QA document path; observed result is retained.')
            metadata = self.adb('shell', 'stat', '-L', '-c', '%d:%i:%u:%g:%a', path)
            observation['deviceInodeOwnerMode'] = metadata
            self.save_report()
            require(re.fullmatch(r'\d+:\d+:\d+:\d+:[0-7]{3,4}', metadata),
                    'The QA document directory identity could not be measured.')
            identity = tuple(metadata.split(':'))
            require(int(identity[1]) > 0 and identity[2] == match.group(1),
                    'The QA document directory is not owned by the installed application UID.')
            identities.append(identity)
        require(identities[0] == identities[1], 'The two QA document aliases do not identify the same device, inode, owner and mode.')
        if hasattr(self, 'document_identity'):
            require(identities[0] == self.document_identity, 'The app update replaced or changed the original QA document directory.')
        declared = data_dirs[0] + '/files'
        if hasattr(self, 'document_declared_path'):
            require(declared == self.document_declared_path, 'The app update changed the original package-declared document path.')
        self.document_identity = identities[0]
        self.document_declared_path = declared
        receipt.update(declaredFilesPath=declared, validated=True)
        self.save_report()
        return declared

    def replace_seed_database(self, remote, local):
        require(not self.adb('shell', 'pidof', native.PACKAGE, check=False), 'Synthetic seed must not race a running app.')
        require(remote in (self.sqlite_path, self.async_path), 'Only discovered QA fixture databases may be seeded.')
        metadata = self.adb('shell', 'stat', '-c', '%u:%g:%a', remote)
        require(re.fullmatch(r'\d+:\d+:[0-7]{3,4}', metadata), 'Could not preserve native database ownership/mode.')
        original_context = self.app_file_context(remote)
        uid, group, mode = metadata.split(':')
        staged = remote + '.upgrade-seed'
        self.adb('push', str(local), staged)
        require(self.adb('shell', 'sha256sum', staged).split()[0] == digest(local), 'The complete seeded database was not copied.')
        self.adb('shell', 'chown', uid + ':' + group, staged)
        self.adb('shell', 'chmod', mode, staged)
        require(not self.adb('shell', 'pidof', native.PACKAGE, check=False), 'QA app restarted before synthetic seed commit.')
        self.adb('shell', 'rm', '-f', remote + '-wal', remote + '-shm')
        self.adb('shell', 'mv', staged, remote)
        self.restore_app_file_context(remote, original_context)

    def snapshot(self, label):
        offline = self.pull_database(self.sqlite_path, label + '-offline')
        legacy = self.pull_database(self.async_path, label + '-async')
        actor = self.info['driverA']['id']
        with sqlite3.connect(offline) as db:
            db.row_factory = sqlite3.Row
            actions = []
            for row in db.execute('SELECT payload FROM outbox'):
                payload = json.loads(row['payload'])
                require(payload.get('accountKey') == 'delivery_sync_queue:' + actor, 'Unexpected account in the synthetic outbox.')
                actions.append(payload['item'])
            points = [dict(row) for row in db.execute('SELECT * FROM gps_points WHERE client_id=?', (GPS_ID,))]
            require(len(points) == 1, 'Retained synthetic GPS point is missing or duplicated.')
            history = db.execute('SELECT value FROM app_meta WHERE key=?', ('gps_history:' + compact([actor, actor]),)).fetchone()
            schema = db.execute('PRAGMA user_version').fetchone()[0]
        with sqlite3.connect(legacy) as db:
            raw = db.execute('SELECT value FROM catalystLocalStorage WHERE key=?', (draft_key(actor),)).fetchone()
            draft = json.loads(raw[0]) if raw else []
            auth = db.execute('SELECT value FROM catalystLocalStorage WHERE key=?', ('authSession',)).fetchone()
            user = json.loads(auth[0]).get('user', {}) if auth else {}
            require((user.get('id') or user.get('_id')) == actor, 'Native upgrade lost or changed the signed-in synthetic driver.')
        photo = self.adb('exec-out', 'cat', self.photo_path, binary=True)
        snapshot = {'actorId': actor, 'sqlitePath': self.sqlite_path, 'asyncStoragePath': self.async_path,
                    'sqliteVersion': schema, 'photoPath': self.photo_path, 'photoSha256': hashlib.sha256(photo).hexdigest(),
                    'photoBytes': len(photo), 'draft': draft, 'actions': actions, 'gps': points[0],
                    'gpsHistoryState': json.loads(history[0]) if history else None}
        # No authSession/token database is uploaded. Only selected synthetic
        # evidence and immutable IDs/clocks are retained outside the temp area.
        (self.results / (label + '.json')).write_text(json.dumps(snapshot, indent=2))
        return snapshot

    def setup(self):
        baseline = sorted(Path(self.options.baseline_dir).glob('*.apk'))
        candidate = sorted(Path(self.candidate_dir).glob('*.apk'))
        require(len(baseline) == len(candidate) == 1, 'Expected exactly one identified APK in each artifact.')
        identities = []
        for label, apk in [('baseline', baseline[0]), ('candidate', candidate[0])]:
            badging = subprocess.check_output([self.options.aapt, 'dump', 'badging', str(apk)], text=True, timeout=30)
            config = native.validate_apk(apk, badging)
            require("sdkVersion:'24'" in badging and "targetSdkVersion:'36'" in badging,
                    'Upgrade APK changed the accepted Android24 minimum or Android36 target.')
            signed = subprocess.check_output([self.options.apksigner, 'verify', '--print-certs', str(apk)], text=True, timeout=45)
            item = {'apkSha256': digest(apk), 'signerSha256': signer_digest(signed), 'versionCode': version_code(badging),
                    'sdkVersion': config.get('sdkVersion'), 'package': native.PACKAGE}
            (self.results / (label + '-badging.txt')).write_text(badging)
            (self.results / (label + '-signing.txt')).write_text(signed)
            identities.append(item)
        old, new = identities
        validate_upgrade_identity(old['apkSha256'], new['apkSha256'], old['signerSha256'], new['signerSha256'], old['versionCode'], new['versionCode'])
        self.report['baseline'].update(old)
        self.report['candidate'] = {**new, 'sourceSha': self.options.source_sha}
        self.candidate_apk = candidate[0]
        self.options.apk_dir = self.options.baseline_dir
        # Keep the existing explicit API36/16384/compat-off/root/network checks.
        super().setup()
        self.options.apk_dir = self.candidate_dir
        self.verify_installed_apk(old['apkSha256'])
        self.report.pop('apkSha256', None)
        self.report.pop('apkName', None)
        self.report['activeApkSha256'] = old['apkSha256']
        self.original_uid = self.adb('shell', 'pm', 'list', 'packages', '-U', native.PACKAGE)

    def manual_draft(self):
        self.restart()
        self.wait_text('Dashboard')
        self.stop()
        for permission in ('CAMERA', 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION'):
            full = 'android.permission.' + permission
            self.adb('shell', 'pm', 'revoke', native.PACKAGE, full)
            self.adb('shell', 'pm', 'set-permission-flags', native.PACKAGE, full, 'user-set', 'user-fixed')
        self.start('baseline-before-draft')
        self.open_bag_returns()
        self.tap('Scan Bag QR Code')
        self.wait_text('Camera permission is required for scanning.')
        self.enter_text(0, 'BAG_00523', 'printed_bag_id', 'Printed bag ID')
        self.finish_text_entry(0, 'BAG_00523', 'upgrade-manual-draft')
        self.tap('Add Bag ID')
        self.tap('Done Scanning')
        self.wait_text('Bags to collect (1)')
        self.wait_text('Entered manually')
        self.diagnostic('baseline-pending-draft')

    def seed_fixtures(self):
        self.stop()
        # Validate and retain the actual paths before changing any seed rows
        # or native files. The filename-only selection lets the baseline app
        # produce its own original URI from this package-declared directory.
        documents = self.qa_document_directory('before-seed')
        self.documents_path = documents
        self.sqlite_path = self.find_database('matter-offline.db')
        self.async_path = self.find_database('RKStorage')
        offline = self.pull_database(self.sqlite_path, 'seed-offline')
        legacy = self.pull_database(self.async_path, 'seed-async')
        actor = self.info['driverA']['id']
        photo = Path(__file__).parent / 'fixtures/native-upgrade-proof.jpg'
        require(digest(photo) == PHOTO_HASH, 'The explicit synthetic JPEG fixture changed.')
        recorded_at = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        seed_databases(offline, legacy, actor, self.info['meal']['id'], photo.stat().st_size, recorded_at)
        self.replace_seed_database(self.sqlite_path, offline)
        self.replace_seed_database(self.async_path, legacy)
        directory = documents + '/delivery-photos'
        self.photo_path = directory + '/' + PHOTO_NAME
        app_context = self.app_file_context(documents)
        self.adb('shell', 'mkdir', '-p', directory)
        self.adb('push', str(photo), self.photo_path)
        owner = self.adb('shell', 'stat', '-c', '%u:%g', documents)
        require(re.fullmatch(r'\d+:\d+', owner), 'Could not identify the QA document owner.')
        self.adb('shell', 'chown', owner, directory, self.photo_path)
        self.adb('shell', 'chmod', '700', directory)
        self.adb('shell', 'chmod', '600', self.photo_path)
        self.restore_app_file_context(directory, app_context)
        self.restore_app_file_context(self.photo_path, app_context)
        self.report['fixtureEvidence']['gpsRecordedAt'] = recorded_at
        self.report['fixtureEvidence']['photoCapturedAt'] = None
        self.report['fixtureEvidence']['photoSha256'] = PHOTO_HASH
        self.start('baseline-fixture-recovery')

    def save_no_bags(self):
        self.tap('Synthetic Customer')
        self.tap_node(self.scroll_to('No bags available'))
        self.wait_text('No bags available?')
        self.report['attemptStartedAt'] = native.utc_now()
        self.tap_alert_confirmation('Confirm no bags')
        self.wait_text('No-bag report saved')
        self.wait_text(native.PENDING_TEXT)
        self.report['savedAt'] = native.utc_now()
        state = self.api('/__fixture__/state')
        native.assert_unsubmitted(state, self.info, self.original_bags)
        (self.results / 'offline-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('04-saved-offline')

    def open_meal(self):
        self.open_deliveries()
        self.tap('Pending ·')
        if native.find_node(self.tree(), 'Synthetic Meal Customer') is None:
            self.tap('Delivered ·')
        self.tap('Synthetic Meal Customer')

    def baseline_read_and_queue_photo(self):
        self.open_meal()
        self.scroll_to('Continue to QR scan and submit delivery proof')
        # This text is only rendered after restoreProofPhoto reads the actual
        # native private file. No mocked FileSystem or JS test hook is loaded.
        self.report['baselineReadSyntheticPhoto'] = True
        self.tap_node(self.scroll_to('Complete Delivery'))
        self.wait_text('Continue with photo only')
        self.tap('Continue with photo only')
        self.wait_text('Delivery saved')
        self.wait_text(native.PENDING_TEXT)
        self.diagnostic('baseline-photo-queued-offline')

    def capture_before_upgrade(self):
        # A failed offline native GPS history dispatch creates this backoff
        # record. Its presence proves the old runtime read the seeded row.
        for attempt in range(3):
            self.stop()
            snapshot = self.snapshot('before-upgrade-' + str(attempt))
            history = snapshot.get('gpsHistoryState') or {}
            if history.get('attempts', 0) > 0:
                break
            require(attempt < 2, 'The baseline runtime never read the retained synthetic GPS point.')
            self.start('baseline-awaiting-gps-read-' + str(attempt))
            time.sleep(10)
        self.before = snapshot
        require(len(snapshot['draft']) == 1 and snapshot['draft'][0].get('id') == self.info['bagId']
                and snapshot['draft'][0].get('acquisition') == {'method': 'manual'}
                and snapshot['draft'][0].get('occurredAtSource') == 'manual_entry', 'Expected the original UI-created manual draft.')
        self.original_manual = snapshot['draft'][0]
        assert_pending_retention(snapshot, snapshot)
        require(action_for(snapshot, self.info['meal']['id'])['data']['photo']['clientId'] == PHOTO_ID,
                'The old runtime did not queue the original synthetic photo identity.')
        native.assert_unsubmitted(self.api('/__fixture__/state'), self.info, self.original_bags)
        self.report['baselineReadSyntheticGps'] = True
        self.report['pendingBeforeUpgrade'] = {'actionCount': 2, 'draftCount': 1, 'gpsCount': 1,
                                              'photoSha256': snapshot['photoSha256']}
        # Compare both APKs after a cold start with the same two pending
        # actions, manual draft, JPEG and GPS row on this same emulator.
        self.start('baseline-matched-pending-launch')
        self.open_bag_returns()
        self.wait_text('Bags to collect (1)')
        self.diagnostic('baseline-pending-ui')
        self.stop()
        latest = self.snapshot('before-upgrade-final')
        assert_pending_retention(self.before, latest)
        self.before = latest

    def install_replacement(self):
        require(not self.adb('shell', 'pidof', native.PACKAGE, check=False), 'The old app must be stopped before replacement.')
        require('tcp:4011' not in self.adb('reverse', '--list'), 'The upgrade must remain offline.')
        self.report['upgradeStartedAt'] = native.utc_now()
        require('Success' in self.adb('install', '-r', str(self.candidate_apk), timeout=90), 'In-place QA installation failed.')
        self.verify_installed_apk(self.report['candidate']['apkSha256'])
        self.report['activeApkSha256'] = self.report['candidate']['apkSha256']
        require(self.adb('shell', 'pm', 'list', 'packages', '-U', native.PACKAGE) == self.original_uid,
                'An in-place upgrade must retain the exact application UID.')
        self.stop()
        require(self.qa_document_directory('after-upgrade') == self.documents_path,
                'The replacement package changed the original document path.')
        require(self.find_database('matter-offline.db') == self.sqlite_path and self.find_database('RKStorage') == self.async_path,
                'The replacement package moved or duplicated native storage.')
        self.after_install = self.snapshot('after-install-before-launch')
        assert_stopped_install_retention(self.before, self.after_install)
        self.report['installMode'] = 'adb install -r; no uninstall or data clear'
        self.report['sameApplicationUid'] = True
        self.start('candidate-fixture-recovery')

    def candidate_restore(self):
        self.collection_list()
        self.tap('Synthetic Customer')
        self.wait_text('No-bag report saved')
        self.wait_text(native.PENDING_TEXT)
        self.tap('Back to deliveries')
        self.open_meal()
        self.wait_text('Delivery saved')
        self.wait_text(native.PENDING_TEXT)
        self.open_bag_returns()
        self.wait_text('Bags to collect (1)')
        self.wait_text('BAG-00523')
        self.wait_text('Entered manually')
        self.diagnostic('candidate-pending-ui')
        self.stop()
        after = self.snapshot('after-candidate-offline-recovery')
        assert_pending_retention(self.before, after)
        self.report['candidateRecoveredPendingEvidence'] = True
        self.start('candidate-before-draft-submit')

    def queue_retained_draft(self):
        self.open_bag_returns()
        self.wait_text('Bags to collect (1)')
        self.tap('Done - Return 1 Bag')
        self.wait_text('Saved on this phone')
        self.tap('OK', exact=True)
        self.wait_text(native.MANUAL_PENDING_TEXT)
        self.stop()
        self.capture_manual_pending_sqlite()
        manual = self.report['nativeManualPending']
        require(manual['eventId'] == self.original_manual['eventId']
                and manual['occurredAt'] == self.original_manual['occurredAt'], 'Candidate replaced the original manual draft ID/time.')
        self.start('candidate-draft-queued-offline')
        self.open_bag_returns()
        self.wait_text(native.MANUAL_PENDING_TEXT)

    def reconnect_all(self):
        self.report['reconnectedAt'] = native.utc_now()
        state = None
        try:
            self.adb('reverse', 'tcp:4011', 'tcp:4011')
            self.adb('shell', 'svc', 'wifi', 'enable')
            self.adb('shell', 'svc', 'data', 'enable')
            self.adb('shell', 'input', 'keyevent', '3')
            self.adb('shell', 'am', 'start', '-W', '-n', self.component, timeout=30)
            deadline = time.monotonic() + 180
            last_error = None
            while time.monotonic() < deadline:
                state = self.api('/__fixture__/state')
                try:
                    receipt = assert_upgrade_receipts(state, self.info, self.before, self.report['nativeManualPending'], self.report['reconnectedAt'])
                    self.report['receipt'] = receipt
                    (self.results / 'upgrade-acknowledged-server-state.json').write_text(json.dumps(state, indent=2))
                    self.writes_after_ack = [r for r in state['requests'] if r['method'] in ('POST', 'PATCH', 'PUT', 'DELETE')]
                    return
                except AssertionError as error:
                    last_error = error
                time.sleep(2)
            raise AssertionError('The replacement app did not acknowledge all original evidence: ' + str(last_error))
        except Exception:
            # Preserve the actual stopped queue error and last synthetic server
            # state, without exporting the auth database or changing the result.
            try:
                self.capture_failed_reconnect(state)
            except Exception as diagnostic_error:
                self.report.setdefault('failedReconnectDiagnostics', {})['captureErrorType'] = type(diagnostic_error).__name__
            raise

    def capture_failed_reconnect(self, state):
        receipt = self.report.setdefault('failedReconnectDiagnostics', {'at': native.utc_now()})
        if state is None:
            try:
                state = self.api('/__fixture__/state')
            except Exception as error:
                receipt['serverReadErrorType'] = type(error).__name__
        if state is not None:
            (self.results / 'upgrade-failed-server-state.json').write_text(json.dumps(state, indent=2))
            receipt['lastServerStateSaved'] = True
        try:
            self.diagnostic('upgrade-failed-before-stop')
        except Exception as error:
            receipt['screenErrorType'] = type(error).__name__
        self.stop()
        offline = self.pull_database(self.sqlite_path, 'failed-reconnect-offline')
        actor = self.info['driverA']['id']
        with sqlite3.connect(offline) as db:
            db.row_factory = sqlite3.Row
            actions = []
            for row in db.execute('SELECT payload FROM outbox'):
                payload = json.loads(row['payload'])
                require(payload.get('accountKey') == 'delivery_sync_queue:' + actor,
                        'Failure diagnostics cannot expose another account queue.')
                actions.append(payload['item'])
            points = [dict(row) for row in db.execute('SELECT * FROM gps_points WHERE client_id=?', (GPS_ID,))]
            history = db.execute('SELECT value FROM app_meta WHERE key=?', ('gps_history:' + compact([actor, actor]),)).fetchone()
            data = {'actorId': actor, 'sqlitePath': self.sqlite_path, 'sqliteVersion': db.execute('PRAGMA user_version').fetchone()[0],
                    'actions': actions, 'gps': points, 'gpsHistoryState': json.loads(history[0]) if history else None,
                    'photoPath': self.photo_path}
        # Write the queue first so an unreadable/missing photo cannot hide the
        # recorded upload failure. No RKStorage/authSession copy is retained.
        output = self.results / 'upgrade-failed-native-state.json'
        output.write_text(json.dumps(data, indent=2))
        receipt['stoppedNativeQueueSaved'] = True
        try:
            size = self.adb('shell', 'stat', '-c', '%s', self.photo_path, check=False)
            data['photoExists'] = True if size.isdigit() else None
            if size.isdigit():
                data['photoBytes'] = int(size)
                sha = self.adb('shell', 'sha256sum', self.photo_path).split()[0]
                require(re.fullmatch(r'[0-9a-f]{64}', sha), 'The failed photo checksum is unavailable.')
                data['photoSha256'] = sha
                data['photoOwnerMode'] = self.adb('shell', 'stat', '-c', '%u:%g:%a', self.photo_path)
                data['photoContext'] = self.app_file_context(self.photo_path)
        except Exception as error:
            data['photoDiagnosticErrorType'] = type(error).__name__
        output.write_text(json.dumps(data, indent=2))

    def acknowledged_restart(self):
        self.wait_text('Bags to collect (0)')
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline and native.find_node(self.tree(), native.MANUAL_PENDING_TEXT) is not None:
            time.sleep(1)
        require(native.find_node(self.tree(), native.MANUAL_PENDING_TEXT) is None, 'Candidate still displays the acknowledged draft as pending.')
        self.stop()
        offline = self.pull_database(self.sqlite_path, 'acknowledged-offline')
        with sqlite3.connect(offline) as db:
            require(db.execute('SELECT synced FROM gps_points WHERE client_id=?', (GPS_ID,)).fetchone()[0] == 1,
                    'Native GPS state did not record its per-ID acknowledgement.')
            for raw, in db.execute('SELECT payload FROM outbox'):
                require(json.loads(raw)['item']['status'] == 'synced', 'An acknowledged native action is still pending.')
        self.start('candidate-after-acknowledged-restart')
        self.open_bag_returns()
        self.wait_text('Bags to collect (0)')
        require(native.find_node(self.tree(), native.MANUAL_PENDING_TEXT) is None, 'Pending status returned after acknowledged restart.')

    def final_assertions(self):
        # Give the foreground scheduler one opportunity, then prove exact
        # receipts and no repeat mutation request after acknowledged restart.
        time.sleep(5)
        state = self.api('/__fixture__/state')
        receipt = assert_upgrade_receipts(state, self.info, self.before, self.report['nativeManualPending'], self.report['reconnectedAt'])
        require(receipt == self.report['receipt'], 'An original receipt changed after restart.')
        writes = [r for r in state['requests'] if r['method'] in ('POST', 'PATCH', 'PUT', 'DELETE')]
        require(writes == self.writes_after_ack, 'Already acknowledged evidence was sent again after upgrade restart.')
        (self.results / 'upgrade-final-server-state.json').write_text(json.dumps(state, indent=2))
        self.diagnostic('candidate-upgrade-final')

    def run(self):
        steps = [('validate_both_apks_and_install_retained_baseline', self.setup),
                 ('baseline_login_and_cached_work', self.login_and_cache),
                 ('baseline_offline_cold_start', self.offline_cold_start),
                 ('baseline_ui_saves_no_bag_action', self.save_no_bags),
                 ('baseline_ui_creates_manual_draft', self.manual_draft),
                 ('seed_explicit_synthetic_jpeg_and_historical_gps', self.seed_fixtures),
                 ('baseline_runtime_reads_and_queues_photo', self.baseline_read_and_queue_photo),
                 ('capture_pending_native_evidence_and_gps_read', self.capture_before_upgrade),
                 ('install_candidate_in_place_without_reset', self.install_replacement),
                 ('candidate_recovers_original_pending_evidence_offline', self.candidate_restore),
                 ('candidate_submits_original_manual_draft_offline', self.queue_retained_draft),
                 ('reconnect_records_exact_original_receipts', self.reconnect_all),
                 ('candidate_acknowledgements_survive_restart', self.acknowledged_restart),
                 ('no_duplicate_receipts_or_mutations', self.final_assertions)]
        require(len(steps) == STEP_COUNT, 'Required upgrade steps changed without updating the receipt gate.')
        try:
            for name, work in steps:
                self.step(name, work)
            self.report['status'] = 'passed'
        except Exception as error:
            self.report.update(status='failed', error=str(error))
            raise
        finally:
            self.report['finishedAt'] = native.utc_now()
            self.save_report()
            self.temp.cleanup()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('apk-dir', 'baseline-dir', 'results', 'aapt', 'apksigner', 'source-sha', 'backend-sha'):
        parser.add_argument('--' + name, required=True)
    try:
        UpgradeJourney(parser.parse_args()).run()
    except Exception as error:
        print('Native upgrade retention FAILED: ' + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
