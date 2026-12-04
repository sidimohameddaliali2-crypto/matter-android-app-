#!/usr/bin/env python3
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile


SCRIPT = Path(__file__).with_name('check-android-backup.py')
spec = importlib.util.spec_from_file_location('backup_check', SCRIPT)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

DOMAINS = ('root', 'file', 'database', 'sharedpref', 'external',
           'device_root', 'device_file', 'device_database', 'device_sharedpref')
MANIFEST = '''N: android=http://schemas.android.com/apk/res/android
  E: manifest (line=1)
    A: package="com.matterapp.online.qa" (Raw: "com.matterapp.online.qa")
      E: application (line=3)
        A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false
        A: http://schemas.android.com/apk/res/android:fullBackupContent(0x010104eb)=@0x7f130001
        A: http://schemas.android.com/apk/res/android:dataExtractionRules(0x0101063e)=@0x7f130002
'''
RESOURCES = '''Package name=com.matterapp.online.qa id=7f
  type xml id=13 entryCount=3
    resource 0x7f130000 xml/unrelated
      () (file) res/other.xml type=XML
    resource 0x7f130001 xml/matter_backup_rules
      () (file) res/AA.xml type=XML
    resource 0x7f130002 xml/matter_data_extraction_rules
      () (file) res/BB.xml type=XML
'''


def section(name, indent=0, domains=DOMAINS):
    prefix = ' ' * indent
    lines = [prefix + 'E: ' + name + ' (line=1)']
    for domain in domains:
        lines.extend([prefix + '    E: exclude (line=2)',
                      prefix + f'      A: domain="{domain}" (Raw: "{domain}")',
                      prefix + '      A: path="." (Raw: ".")'])
    return '\n'.join(lines) + '\n'


LEGACY = section('full-backup-content')
CURRENT = 'E: data-extraction-rules (line=1)\n' + section('cloud-backup', 4) + section('device-transfer', 4)


class BackupChecks(unittest.TestCase):
    def test_compiled_manifest_references_resolve_obfuscated_resource_paths(self):
        policy, problems = checker.manifest_policy(MANIFEST)
        self.assertEqual(problems, [])
        self.assertEqual(policy['allowBackup'], 'false')
        records = checker.resolve_resources(RESOURCES, policy['references'])
        self.assertEqual(records['fullBackupContent']['configurations'], [{'qualifier': '', 'path': 'res/AA.xml'}])
        self.assertEqual(records['dataExtractionRules']['name'], 'xml/matter_data_extraction_rules')

    def test_backup_must_be_false_on_application_and_both_rules_must_be_referenced(self):
        for changed in (MANIFEST.replace('=false', '=true'),
                        MANIFEST.replace(':allowBackup', ':unrelatedFlag'),
                        MANIFEST.replace('=@0x7f130001', '=false'),
                        MANIFEST.replace('=@0x7f130002', '=@0x7f130001')):
            with self.subTest(manifest=changed):
                self.assertTrue(checker.manifest_policy(changed)[1])

    def test_custom_agent_and_wrong_package_cannot_reuse_the_gate(self):
        custom = MANIFEST + '        A: http://schemas.android.com/apk/res/android:backupAgent=".CustomAgent"\n'
        self.assertIn('custom BackupAgent', ' '.join(checker.manifest_policy(custom)[1]))
        with self.assertRaisesRegex(ValueError, 'Matter production or QA'):
            checker.manifest_policy(MANIFEST.replace('com.matterapp.online.qa', 'com.other.app'))

    def test_missing_ambiguous_or_malformed_compiled_xml_is_rejected(self):
        for text in ('', MANIFEST + '  E: manifest (line=99)\n',
                     MANIFEST + '        A: http://schemas.android.com/apk/res/android:allowBackup=false\n',
                     MANIFEST + 'invalid dump text\n',
                     MANIFEST + '      E: application (line=99)\n'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                checker.manifest_policy(text)

    def test_literal_strings_do_not_accept_references_or_inconsistent_raw_values(self):
        self.assertEqual(checker.string_value('"root" (Raw: "root")'), 'root')
        for value in ('@0x7f000001', '"root" (Raw: "file")', 'root', '"root" garbage'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                checker.string_value(value)

    def test_every_mode_excludes_all_nine_domains(self):
        self.assertEqual(checker.rule_policy(LEGACY, 'fullBackupContent'), {'legacy': sorted(DOMAINS)})
        self.assertEqual(checker.rule_policy(CURRENT, 'dataExtractionRules'),
                         {'cloud-backup': sorted(DOMAINS), 'device-transfer': sorted(DOMAINS)})
        for text in (section('full-backup-content', domains=DOMAINS[:-1]),
                     section('full-backup-content', domains=DOMAINS + ('root',)),
                     LEGACY.replace('E: exclude', 'E: include', 1),
                     LEGACY.replace('path="." (Raw: ".")', 'path="RKStorage" (Raw: "RKStorage")', 1),
                     LEGACY.replace('domain="root" (Raw: "root")', 'domain="unknown" (Raw: "unknown")', 1)):
            with self.subTest(text=text), self.assertRaises(ValueError):
                checker.rule_policy(text, 'fullBackupContent')

    def test_omitted_duplicate_or_new_transfer_protocol_needs_review(self):
        for text in ('E: data-extraction-rules (line=1)\n' + section('cloud-backup', 4),
                     CURRENT + section('device-transfer', 4),
                     CURRENT + section('cross-platform-transfer', 4),
                     CURRENT.replace('E: data-extraction-rules', 'E: full-backup-content')):
            with self.subTest(text=text), self.assertRaises(ValueError):
                checker.rule_policy(text, 'dataExtractionRules')

    def test_rules_resolve_directly_and_require_one_default_per_resource(self):
        refs = checker.manifest_policy(MANIFEST)[0]['references']
        for text in (RESOURCES.replace('xml/matter_backup_rules', 'xml/not_reviewed'),
                     RESOURCES.replace('() (file) res/AA.xml type=XML', '() @0x7f130000'),
                     RESOURCES.replace('res/AA.xml', '../AA.xml'),
                     RESOURCES.replace('res/AA.xml', 'res/../AA.xml'),
                     RESOURCES.replace('() (file) res/AA.xml', '(v24) (file) res/AA.xml'),
                     RESOURCES + '    resource 0x7f130001 xml/matter_backup_rules\n      () (file) res/AA.xml type=XML\n',
                     RESOURCES.replace('() (file) res/AA.xml type=XML', '() (file) res/AA.xml type=XML\n      () (file) res/CC.xml type=XML')):
            with self.subTest(text=text), self.assertRaises(ValueError):
                checker.resolve_resources(text, refs)

    def fixture(self, directory, extra=()):
        apk = Path(directory) / 'fixture.apk'
        with zipfile.ZipFile(apk, 'w') as archive:
            for name in ('AndroidManifest.xml', 'resources.arsc', 'res/AA.xml', 'res/BB.xml', *extra):
                archive.writestr(name, ('compiled fixture ' + name).encode())
        return apk

    def dump(self, resources=RESOURCES, overrides=None):
        trees = {'AndroidManifest.xml': MANIFEST, 'res/AA.xml': LEGACY, 'res/BB.xml': CURRENT, **(overrides or {})}
        def result(tool, *arguments):
            self.assertEqual(tool, Path('/reviewed/aapt2'))
            self.assertEqual(arguments[0], 'dump')
            if arguments[1] == 'resources':
                return resources
            self.assertEqual(arguments[1:3], ('xmltree', '--file'))
            return trees[arguments[3]]
        return result

    def test_artifact_receipt_binds_actual_bytes_and_referenced_resource_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = self.fixture(directory)
            with patch.object(checker, 'run_aapt2', side_effect=self.dump()) as tool:
                result = checker.verify(apk, Path('/reviewed/aapt2'))
            self.assertEqual(result['status'], 'passed', result)
            self.assertEqual(result['apk']['sha256'], hashlib.sha256(apk.read_bytes()).hexdigest())
            self.assertEqual(tool.call_count, 4)
            resource = result['resources']['fullBackupContent']['configurations'][0]
            self.assertEqual(resource['sha256'], hashlib.sha256(b'compiled fixture res/AA.xml').hexdigest())
            self.assertEqual(resource['exclusions']['legacy'], sorted(DOMAINS))

    def test_insecure_version_specific_rules_fail_even_when_default_is_safe(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = self.fixture(directory, ('res/CC.xml',))
            table = RESOURCES + '      (v31) (file) res/CC.xml type=XML\n'
            with patch.object(checker, 'run_aapt2', side_effect=self.dump(table, {'res/CC.xml': 'E: data-extraction-rules (line=1)\n' + section('cloud-backup', 4)})):
                result = checker.verify(apk, Path('/reviewed/aapt2'))
            self.assertEqual(result['status'], 'failed')
            self.assertIn('exactly cloud-backup and device-transfer', ' '.join(result['problems']))

    def test_missing_referenced_file_or_extra_unreferenced_safe_file_cannot_pass(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = self.fixture(directory, ('res/safe_unused.xml',))
            for table, trees in ((RESOURCES.replace('res/AA.xml', 'res/missing.xml'), {}),
                                 (RESOURCES, {'res/AA.xml': section('full-backup-content', domains=())})):
                with self.subTest(table=table), patch.object(checker, 'run_aapt2', side_effect=self.dump(table, trees)):
                    self.assertEqual(checker.verify(apk, Path('/reviewed/aapt2'))['status'], 'failed')

    def test_duplicate_zip_entries_or_failed_tool_are_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            with warnings.catch_warnings():
                warnings.simplefilter('ignore', UserWarning)
                apk = self.fixture(directory, ('AndroidManifest.xml',))
            result = checker.verify(apk, Path('/reviewed/aapt2'))
            self.assertEqual(result['status'], 'failed')
            self.assertIn('duplicate archive entries', ' '.join(result['problems']))
            apk = self.fixture(directory)
            with patch.object(checker, 'run_aapt2', side_effect=ValueError('tool failed')):
                result = checker.verify(apk, Path('/reviewed/aapt2'))
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['problems'], ['tool failed'])


if __name__ == '__main__':
    unittest.main()
