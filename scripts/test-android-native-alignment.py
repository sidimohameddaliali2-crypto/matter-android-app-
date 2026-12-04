#!/usr/bin/env python3
"""Small binary fixtures catch false passes in the APK compatibility gate."""
import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location('alignment', Path(__file__).with_name('check-android-native-alignment.py'))
alignment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alignment)


def elf(*, page=16384, address=0, relro_end=None, memory_end=16384, order='<', machine=183):
    segments = [(1, 6, 0, address, 0, 256, memory_end, page)]
    if relro_end is not None:
        segments.append((0x6474e552, 4, 0, address, 0, 0, relro_end, 1))
    data = bytearray(256)
    data[:7] = b'\x7fELF\x02' + bytes([1 if order == '<' else 2]) + b'\x01'
    struct.pack_into(order + 'H', data, 18, machine)
    struct.pack_into(order + 'Q', data, 32, 64)
    struct.pack_into(order + 'HH', data, 54, 56, len(segments))
    for index, segment in enumerate(segments):
        struct.pack_into(order + 'IIQQQQQQ', data, 64 + index * 56, *segment)
    return bytes(data)


def make_apk(path, library, *, aligned_zip=True, compressed=False):
    with zipfile.ZipFile(path, 'w') as archive:
        info = zipfile.ZipInfo('lib/arm64-v8a/libfixture.so')
        info.compress_type = zipfile.ZIP_DEFLATED if compressed else zipfile.ZIP_STORED
        if aligned_zip:
            length = (-30 - len(info.filename.encode())) % 16384
            info.extra = struct.pack('<HH', 0x1234, length - 4) + bytes(length - 4)
        archive.writestr(info, library)


class AlignmentTests(unittest.TestCase):
    def test_aligned_libraries_pass_in_both_elf_byte_orders(self):
        for order in ('<', '>'):
            self.assertEqual(alignment.inspect_elf(elf(order=order), 'arm64-v8a')['problems'], [])

    def test_actual_4k_pattern_is_rejected_even_with_aligned_zip(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / 'bad.apk'
            make_apk(apk, elf(page=4096))
            result = alignment.inspect_apk(apk)
            self.assertEqual(result['status'], 'failed')
            self.assertTrue(any('LOAD' in problem for problem in result['problems']))
            self.assertFalse(any('ZIP data' in problem for problem in result['problems']))

    def test_aligned_elf_does_not_hide_unaligned_zip(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / 'bad.apk'
            make_apk(apk, elf(), aligned_zip=False)
            self.assertTrue(any('ZIP data' in problem for problem in alignment.inspect_apk(apk)['problems']))

    def test_compressed_library_does_not_need_zip_page_padding(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / 'compressed.apk'
            make_apk(apk, elf(), aligned_zip=False, compressed=True)
            self.assertEqual(alignment.inspect_apk(apk)['status'], 'passed')

    def test_relro_documented_exceptions_and_writable_tail(self):
        for end, memory in ((None, 16384), (16384, 32768), (8192, 8192), (12288, 8192)):
            self.assertEqual(alignment.inspect_elf(elf(relro_end=end, memory_end=memory), 'arm64-v8a')['problems'], [])
        result = alignment.inspect_elf(elf(relro_end=8192, memory_end=16384), 'arm64-v8a')
        self.assertTrue(any('RELRO' in problem for problem in result['problems']))

    def test_aligned_flag_cannot_hide_incongruent_mapping(self):
        self.assertTrue(any('congruent' in problem for problem in alignment.inspect_elf(elf(address=4096), 'arm64-v8a')['problems']))

    def test_bad_elf_or_wrong_machine_is_rejected(self):
        for data in (b'not ELF', elf()[:100], elf(machine=62)):
            with self.assertRaises(ValueError):
                alignment.inspect_elf(data, 'arm64-v8a')

    def test_required_abis_and_empty_apks_cannot_pass(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / 'fixture.apk'
            make_apk(apk, elf())
            result = alignment.inspect_apk(apk, ['arm64-v8a', 'x86_64'])
            self.assertIn('Missing required native ABI: x86_64', result['problems'])
            with zipfile.ZipFile(apk, 'w') as archive:
                archive.writestr('assets/only.txt', 'not a native build')
            self.assertEqual(alignment.inspect_apk(apk)['status'], 'failed')


if __name__ == '__main__':
    unittest.main()
