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

    def setup(self):
        self.report.update(validate_api24_device(self.adb))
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
