#!/usr/bin/env python3
"""Fail an APK with incompatible 64-bit ELF or ZIP native-library alignment.

Implements Android's documented LOAD, RELRO and uncompressed ZIP checks:
https://developer.android.com/guide/practices/page-sizes
The report proves binary layout, not execution on a 16 KiB device.
Only Python's standard library is needed; CI also supplies official zipalign.
"""
import argparse
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
import zipfile

PAGE_SIZE = 16384
MACHINES = {'arm64-v8a': 183, 'x86_64': 62}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def inspect_elf(data, abi):
    require(len(data) >= 64 and data[:4] == b'\x7fELF', 'Not a complete ELF header')
    require(data[4] == 2 and data[5] in (1, 2), 'Expected a supported 64-bit ELF')
    order = '<' if data[5] == 1 else '>'
    require(struct.unpack_from(order + 'H', data, 18)[0] == MACHINES[abi], 'ELF machine does not match APK ABI')
    offset = struct.unpack_from(order + 'Q', data, 32)[0]
    size, count = struct.unpack_from(order + 'HH', data, 54)
    require(size == 56 and 0 < count < 65535 and offset + size * count <= len(data),
            'Missing, truncated or unsupported ELF program headers')
    segments = []
    for index in range(count):
        values = struct.unpack_from(order + 'IIQQQQQQ', data, offset + index * size)
        kind, flags, file_offset, address, _, file_size, memory_size, alignment = values
        if kind in (1, 0x6474e552):
            require(file_size <= memory_size and file_offset + file_size <= len(data), 'Invalid ELF segment bounds')
            segments.append({'type': kind, 'flags': flags, 'fileOffset': file_offset, 'address': address,
                             'fileSize': file_size, 'memorySize': memory_size, 'alignment': alignment})
    loads = [segment for segment in segments if segment['type'] == 1]
    require(loads, 'ELF contains no LOAD segments')
    problems = []
    for index, segment in enumerate(loads):
        alignment = segment['alignment']
        if alignment < PAGE_SIZE or alignment & (alignment - 1):
            problems.append(f'LOAD {index}: alignment {alignment} is not a power of two of at least {PAGE_SIZE}')
        if (segment['address'] - segment['fileOffset']) % PAGE_SIZE:
            problems.append(f'LOAD {index}: virtual address and file offset are not congruent modulo {PAGE_SIZE}')
    relro = []
    for segment in (item for item in segments if item['type'] == 0x6474e552):
        end = segment['address'] + segment['memorySize']
        containers = [item for item in loads if item['address'] <= segment['address'] <
                      item['address'] + item['memorySize']]
        require(containers, 'RELRO is not contained in a LOAD segment')
        # A nonaligned RELRO end is safe when no writable data follows it in
        # its LOAD segment. Linkers may include trailing page padding in RELRO
        # beyond LOAD's actual memory extent; that adds no writable data.
        writable_after = any(item['flags'] & 2 and item['address'] + item['memorySize'] > end for item in containers)
        safe = end % PAGE_SIZE == 0 or not writable_after
        relro.append({'endAddress': end, 'safe': safe, 'writableDataFollows': writable_after})
        if not safe:
            problems.append(f'RELRO ends at {hex(end)} before writable data on the same {PAGE_SIZE}-byte page')
    return {'loadSegments': loads, 'relroSegments': relro, 'problems': problems}


def inspect_apk(apk, required_abis=()):
    apk = Path(apk)
    report = {'apk': apk.name, 'pageSizeBytes': PAGE_SIZE, 'status': 'failed', 'libraries': [], 'problems': [],
              'scope': '64-bit ELF LOAD/RELRO and native ZIP layout; runtime testing remains required'}
    with apk.open('rb') as raw:
        report['sha256'] = hashlib.file_digest(raw, 'sha256').hexdigest()
        with zipfile.ZipFile(apk) as archive:
            seen = set()
            for info in archive.infolist():
                parts = info.filename.split('/')
                if len(parts) != 3 or parts[0] != 'lib' or parts[1] not in MACHINES or not parts[2].endswith('.so'):
                    continue
                require(info.filename not in seen, 'APK contains a duplicate native library path')
                seen.add(info.filename)
                require(info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), 'Unsupported native ZIP compression')
                raw.seek(info.header_offset)
                header = raw.read(30)
                require(len(header) == 30 and header[:4] == b'PK\x03\x04', 'Invalid native ZIP local header')
                name_length, extra_length = struct.unpack_from('<HH', header, 26)
                data_offset = info.header_offset + 30 + name_length + extra_length
                try:
                    layout = inspect_elf(archive.read(info), parts[1])
                except (ValueError, struct.error) as error:
                    layout = {'problems': [str(error)]}
                row = {'library': info.filename, 'abi': parts[1], 'compressed': info.compress_type != zipfile.ZIP_STORED,
                       'zipDataOffset': data_offset, **layout}
                if not row['compressed'] and data_offset % PAGE_SIZE:
                    row['problems'].append(f'Uncompressed ZIP data offset {data_offset} is not {PAGE_SIZE}-byte aligned')
                report['libraries'].append(row)
                report['problems'].extend(f"{info.filename}: {problem}" for problem in row['problems'])
    present = {row['abi'] for row in report['libraries']}
    if not present:
        report['problems'].append('APK contains no supported 64-bit native libraries')
    for abi in required_abis:
        if abi not in present:
            report['problems'].append(f'Missing required native ABI: {abi}')
    report['nativeLibraryCount'] = len(report['libraries'])
    report['status'] = 'failed' if report['problems'] else 'passed'
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk')
    parser.add_argument('--require-abi', choices=tuple(MACHINES), action='append', default=[])
    parser.add_argument('--json-output', required=True)
    parser.add_argument('--zipalign', help='Official Android build-tools zipalign executable; required by CI')
    args = parser.parse_args()
    try:
        report = inspect_apk(args.apk, args.require_abi)
        if args.zipalign:
            result = subprocess.run([args.zipalign, '-c', '-P', '16', '-v', '4', args.apk],
                                    capture_output=True, text=True, timeout=90, check=False)
            report['zipalign'] = {'status': 'passed' if result.returncode == 0 else 'failed',
                                  'exitCode': result.returncode, 'output': result.stdout + result.stderr}
            if result.returncode:
                report['problems'].append('Official zipalign -c -P 16 -v 4 verification failed')
        else:
            report['zipalign'] = {'status': 'not_run', 'reason': 'No build-tools executable supplied'}
        report['status'] = 'failed' if report['problems'] else 'passed'
    except (ValueError, OSError, struct.error, zipfile.BadZipFile, subprocess.TimeoutExpired) as error:
        report = {'apk': Path(args.apk).name, 'status': 'failed', 'problems': [str(error)]}
    output = Path(args.json_output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + '\n')
    print(f"16 KiB APK layout: {report['status']}; inspected {report.get('nativeLibraryCount', 0)} native libraries")
    for problem in report['problems']:
        print(problem)
    return 0 if report['status'] == 'passed' else 1


if __name__ == '__main__':
    sys.exit(main())
