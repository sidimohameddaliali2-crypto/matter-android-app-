#!/usr/bin/env python3
"""Focused fixtures for the HTTP dependency and packaged-version release gate."""
import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location('http_gate', Path(__file__).with_name('check-android-http-dependencies.py'))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


def resolved():
    return {'configuration': 'releaseRuntimeClasspath', 'expectedOkHttpVersion': '4.12.1', 'unresolved': [],
            'modules': [{'group': 'com.squareup.okhttp3', 'name': name, 'version': '4.12.1'}
                        for name in ('okhttp-bom', 'okhttp', 'okhttp-urlconnection', 'logging-interceptor')]
                       + [{'group': 'com.squareup.okio', 'name': name, 'version': '3.6.0'}
                          for name in ('okio', 'okio-jvm')]}


def apk(path, agents):
    with zipfile.ZipFile(path, 'w') as archive:
        archive.writestr('classes.dex', b'dex\n035\0' + b'\0'.join(agent.encode() for agent in agents) + b'\0')


class HttpDependencyGateTests(unittest.TestCase):
    def test_aligned_release_and_packaged_version_pass_with_actual_okio_recorded(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'app.apk'
            apk(path, ['okhttp/4.12.1'])
            result = gate.verify(resolved(), path)
            self.assertEqual(result['status'], 'passed')
            self.assertEqual({item['version'] for item in result['selectedOkioModules']}, {'3.6.0'})
            self.assertEqual(len(result['apk']['sha256']), 64)

    def test_old_or_mixed_companion_versions_fail_even_when_core_is_patched(self):
        for name in ('okhttp', 'okhttp-urlconnection', 'logging-interceptor', 'okhttp-bom'):
            report = resolved()
            next(item for item in report['modules'] if item['name'] == name)['version'] = '4.9.2'
            self.assertTrue(gate.check_resolution(report)[2], name)

    def test_old_or_mixed_actual_dex_cannot_pass_a_good_resolution_report(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'app.apk'
            for agents in (['okhttp/4.9.2'], ['okhttp/4.12.1', 'okhttp/4.9.2'], []):
                apk(path, agents)
                self.assertEqual(gate.verify(resolved(), path)['status'], 'failed')

    def test_unresolved_missing_or_debug_graph_cannot_pass(self):
        for field, value in (('configuration', 'debugRuntimeClasspath'), ('unresolved', ['missing:module:1']),
                             ('unresolved', None), ('modules', []), ('expectedOkHttpVersion', '4.9.2')):
            report = resolved()
            report[field] = value
            self.assertTrue(gate.check_resolution(report)[2], field)
        for name in ('okhttp', 'okhttp-urlconnection', 'okhttp-bom'):
            report = resolved()
            report['modules'] = [item for item in report['modules'] if item['name'] != name]
            self.assertTrue(gate.check_resolution(report)[2], name)

    def test_missing_or_old_okio_is_rejected_without_forcing_a_transitive_pin(self):
        report = resolved()
        report['modules'] = [item for item in report['modules'] if item['group'] != 'com.squareup.okio']
        self.assertTrue(gate.check_resolution(report)[2])
        for version in ('2.9.0', '3.5.0', 'unknown'):
            report = resolved()
            for item in report['modules']:
                if item['group'] == 'com.squareup.okio':
                    item['version'] = version
            self.assertTrue(gate.check_resolution(report)[2], version)
        report = resolved()
        for item in report['modules']:
            if item['group'] == 'com.squareup.okio':
                item['version'] = '3.9.1'
        self.assertEqual(gate.check_resolution(report)[2], [])

    def test_duplicate_required_or_malformed_identities_fail(self):
        report = resolved()
        report['modules'].append(copy.deepcopy(report['modules'][1]))
        self.assertTrue(gate.check_resolution(report)[2])
        report = resolved()
        report['modules'].append({'group': 'com.squareup.okhttp3', 'name': 'other'})
        self.assertTrue(gate.check_resolution(report)[2])


if __name__ == '__main__':
    unittest.main()
