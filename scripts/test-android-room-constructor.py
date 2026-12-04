#!/usr/bin/env python3
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib


SCRIPT = Path(__file__).with_name('check-android-room-constructor.py')
spec = importlib.util.spec_from_file_location('room_constructor_check', SCRIPT)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


def uleb(value):
    result = bytearray()
    while True:
        byte = value & 127
        value >>= 7
        result.append(byte | (128 if value else 0))
        if not value:
            return bytes(result)


def seal(data):
    struct.pack_into('<I', data, 32, len(data))
    data[12:32] = hashlib.sha1(data[32:]).digest()
    struct.pack_into('<I', data, 8, zlib.adler32(data[12:]) & 0xffffffff)
    return bytes(data)


def class_fixture(name, **overrides):
    return {'name': name, 'flags': 0x11, 'methods': [{'name': '<init>', 'flags': 0x10001,
             'params': (), 'return': 'V', 'code': True, 'category': 'direct'}], **overrides}


def dex_fixture(classes, extra_strings=()):
    methods = [dict(method, owner=cls['name']) for cls in classes for method in cls['methods']]
    types = sorted({cls['name'] for cls in classes} | {'Ljava/lang/Object;', 'V'} |
                   {value for method in methods for value in (*method['params'], method['return'])})
    prototypes = sorted({(method['return'], tuple(method['params'])) for method in methods})
    shorty = lambda proto: proto[0] + ''.join(value if len(value) == 1 else 'L' for value in proto[1])
    strings = sorted(set(types) | {method['name'] for method in methods} |
                     {shorty(proto) for proto in prototypes} | set(extra_strings))
    methods.sort(key=lambda method: (types.index(method['owner']), strings.index(method['name']),
                                    prototypes.index((method['return'], tuple(method['params'])))))
    offsets = {}
    cursor = 112
    for label, count, width in (('strings', len(strings), 4), ('types', len(types), 4),
                                ('protos', len(prototypes), 12), ('methods', len(methods), 8),
                                ('classes', len(classes), 32)):
        offsets[label] = cursor
        cursor += count * width
    data_start = cursor
    data = bytearray(cursor)
    data[:8] = b'dex\n039\0'
    struct.pack_into('<II', data, 36, 112, 0x12345678)
    for label, header, count in (('strings', 56, len(strings)), ('types', 64, len(types)),
                                  ('protos', 72, len(prototypes)), ('methods', 88, len(methods)),
                                  ('classes', 96, len(classes))):
        struct.pack_into('<II', data, header, count, offsets[label])
    for index, value in enumerate(strings):
        struct.pack_into('<I', data, offsets['strings'] + index * 4, len(data))
        data.extend(uleb(len(value)) + value.encode('ascii') + b'\0')
    for index, value in enumerate(types):
        struct.pack_into('<I', data, offsets['types'] + index * 4, strings.index(value))
    def align():
        data.extend(b'\0' * ((-len(data)) % 4))
    for index, proto in enumerate(prototypes):
        params = 0
        if proto[1]:
            align()
            params = len(data)
            data.extend(struct.pack('<I', len(proto[1])))
            data.extend(b''.join(struct.pack('<H', types.index(value)) for value in proto[1]))
        struct.pack_into('<III', data, offsets['protos'] + index * 12,
                         strings.index(shorty(proto)), types.index(proto[0]), params)
    for index, method in enumerate(methods):
        struct.pack_into('<HHI', data, offsets['methods'] + index * 8, types.index(method['owner']),
                         prototypes.index((method['return'], tuple(method['params']))), strings.index(method['name']))
        method['index'] = index
        method['code_offset'] = 0
        if method['code']:
            align()
            method['code_offset'] = len(data)
            inputs = method.get('inputs', 1 + sum(2 if value in ('J', 'D') else 1 for value in method['params']))
            data.extend(struct.pack('<HHHHIIH', max(1, inputs), inputs, 0, 0, 0, 1, 0x000e))
    for index, cls in enumerate(sorted(classes, key=lambda value: types.index(value['name']))):
        members = [method for method in methods if method['owner'] == cls['name']]
        direct = [method for method in members if method['category'] == 'direct']
        virtual = [method for method in members if method['category'] == 'virtual']
        class_data = 0
        if members:
            class_data = len(data)
            data.extend(uleb(0) + uleb(0) + uleb(len(direct)) + uleb(len(virtual)))
            for group in (direct, virtual):
                previous = 0
                for method in group:
                    data.extend(uleb(method['index'] - previous) + uleb(method['flags']) + uleb(method['code_offset']))
                    previous = method['index']
        struct.pack_into('<8I', data, offsets['classes'] + index * 32, types.index(cls['name']), cls['flags'],
                         types.index('Ljava/lang/Object;'), 0, 0xffffffff, 0, class_data, 0)
    struct.pack_into('<II', data, 104, len(data) - data_start, data_start)
    return seal(data)


class FinalApkConstructorGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.apk = Path(self.temp.name) / 'fixture.apk'
        self.classes = [class_fixture(name) for name in checker.REQUIRED_CLASSES]

    def inspect(self, classes=None, dexes=None):
        with zipfile.ZipFile(self.apk, 'w') as archive:
            for index, data in enumerate(dexes or [dex_fixture(classes if classes is not None else self.classes)]):
                archive.writestr('classes' + (str(index + 1) if index else '') + '.dex', data)
        return checker.inspect_apk(self.apk)

    def test_exact_classes_and_implemented_public_no_arg_constructors_pass(self):
        report = self.inspect()
        self.assertEqual(report['status'], 'passed')
        self.assertEqual(report['apkSha256'], hashlib.sha256(self.apk.read_bytes()).hexdigest())
        self.assertEqual(len(report['classes']), 3)
        self.assertTrue(all(row['publicNoArgInstanceConstructors'] == 1 for row in report['classes']))
        self.assertFalse(report['nativeStartupAcceptance'])

    def test_required_classes_can_be_split_across_actual_dex_entries(self):
        report = self.inspect(dexes=[dex_fixture([cls]) for cls in self.classes])
        self.assertEqual(report['status'], 'passed')
        self.assertEqual({row['dex'] for row in report['classes']}, {'classes.dex', 'classes2.dex', 'classes3.dex'})

    def test_class_names_in_strings_are_not_class_definition_evidence(self):
        report = self.inspect(dexes=[dex_fixture([class_fixture('Lsynthetic/Other;')], checker.REQUIRED_CLASSES)])
        self.assertEqual(report['status'], 'failed')
        self.assertEqual(len(report['failures']), 3)

    def test_missing_or_duplicate_target_definitions_fail(self):
        self.assertEqual(self.inspect(self.classes[:-1])['status'], 'failed')
        self.assertEqual(self.inspect(dexes=[dex_fixture(self.classes), dex_fixture([self.classes[0]])])['status'], 'failed')

    def test_nonpublic_abstract_or_interface_classes_fail(self):
        for flags in (0x10, 0x401, 0x201, 0x13):
            with self.subTest(flags=flags):
                self.classes[0]['flags'] = flags
                self.assertEqual(self.inspect()['status'], 'failed')

    def test_removed_constructor_matches_the_observed_r8_failure(self):
        self.classes[0]['methods'] = []
        report = self.inspect()
        row = next(row for row in report['classes'] if row['descriptor'] == checker.REQUIRED_CLASSES[0])
        self.assertEqual(report['status'], 'failed')
        self.assertTrue(row['public'] and row['concrete'])
        self.assertEqual(row['constructors'], [])

    def test_private_static_native_abstract_or_unmarked_constructor_fails(self):
        for flags in (0x10002, 0x10009, 0x10101, 0x10401, 1, 0x10003):
            with self.subTest(flags=flags):
                self.classes[0]['methods'][0]['flags'] = flags
                self.assertEqual(self.inspect()['status'], 'failed')

    def test_argument_constructor_does_not_satisfy_no_arg_reflection(self):
        self.classes[0]['methods'][0]['params'] = ('I',)
        self.assertEqual(self.inspect()['status'], 'failed')

    def test_void_instance_constructor_must_have_real_code_and_one_input_register(self):
        for changes in ({'code': False}, {'inputs': 0}, {'inputs': 2}, {'return': 'I'}, {'category': 'virtual'}):
            with self.subTest(changes=changes):
                self.classes = [class_fixture(name) for name in checker.REQUIRED_CLASSES]
                self.classes[0]['methods'][0].update(changes)
                self.assertEqual(self.inspect()['status'], 'failed')

    def test_duplicate_no_arg_constructor_is_ambiguous(self):
        self.classes[0]['methods'].append(dict(self.classes[0]['methods'][0]))
        self.assertEqual(self.inspect()['status'], 'failed')

    def test_method_reference_cannot_borrow_another_class_constructor(self):
        data = bytearray(dex_fixture(self.classes))
        method_offset = struct.unpack_from('<I', data, 92)[0]
        owner = struct.unpack_from('<H', data, method_offset)[0]
        struct.pack_into('<H', data, method_offset, owner + 1)
        report = self.inspect(dexes=[seal(data)])
        self.assertEqual(report['status'], 'failed')
        self.assertTrue(any('another class' in failure for failure in report['failures']))

    def test_truncated_corrupt_or_unsupported_dex_fails_closed(self):
        original = dex_fixture(self.classes)
        corrupt = bytearray(original); corrupt[-1] ^= 1
        unsupported = bytearray(original); unsupported[4:7] = b'041'
        beyond = bytearray(original); struct.pack_into('<I', beyond, 100, len(beyond) + 1)
        for data in (b'dex', original[:-1], bytes(corrupt), seal(unsupported), seal(beyond)):
            with self.subTest(length=len(data)):
                self.assertEqual(self.inspect(dexes=[data])['status'], 'failed')

    def test_missing_primary_dex_and_invalid_zip_fail(self):
        with zipfile.ZipFile(self.apk, 'w') as archive:
            archive.writestr('assets/names.txt', '\n'.join(checker.REQUIRED_CLASSES))
        self.assertEqual(checker.inspect_apk(self.apk)['status'], 'failed')
        self.apk.write_bytes(b'not an APK')
        self.assertEqual(checker.inspect_apk(self.apk)['status'], 'failed')

    def test_cli_retains_hash_and_failure_receipt_with_nonzero_exit(self):
        self.classes[0]['methods'] = []
        self.inspect()
        destination = Path(self.temp.name) / 'report.json'
        result = subprocess.run([sys.executable, '-B', str(SCRIPT), '--apk', str(self.apk),
                                 '--json-output', str(destination)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        report = json.loads(destination.read_text())
        self.assertEqual(report['status'], 'failed')
        self.assertEqual(report['apkSha256'], hashlib.sha256(self.apk.read_bytes()).hexdigest())
        self.assertFalse(report['nativeStartupAcceptance'])


if __name__ == '__main__':
    unittest.main()
