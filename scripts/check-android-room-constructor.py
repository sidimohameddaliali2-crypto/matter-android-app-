#!/usr/bin/env python3
import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import sys
import zipfile
import zlib


REQUIRED_CLASSES = (
    'Landroidx/work/impl/WorkDatabase_Impl;',
    'Landroidx/work/ArrayCreatingInputMerger;',
    'Landroidx/work/OverwritingInputMerger;',
)
DEX_NAME = re.compile(r'classes(?:[2-9]|[1-9][0-9]+)?\.dex\Z')


def require(condition, message):
    if not condition:
        raise ValueError(message)


class Dex:
    def __init__(self, data, name):
        self.data, self.name = data, name
        require(len(data) >= 112, f'{name}: truncated DEX header')
        require(data[:4] == b'dex\n' and data[7] == 0 and data[4:7] in
                (b'035', b'037', b'038', b'039', b'040'), f'{name}: unsupported DEX version')
        require(self.u32(32) == len(data) and self.u32(36) == 112, f'{name}: inconsistent DEX size')
        require(self.u32(40) == 0x12345678, f'{name}: unsupported DEX byte order')
        require(self.u32(8) == zlib.adler32(data[12:]) & 0xffffffff, f'{name}: DEX checksum mismatch')
        require(data[12:32] == hashlib.sha1(data[32:]).digest(), f'{name}: DEX signature mismatch')
        self.tables = {}
        for label, header, width in (('strings', 56, 4), ('types', 64, 4), ('protos', 72, 12),
                                     ('fields', 80, 8), ('methods', 88, 8), ('classes', 96, 32)):
            count, offset = struct.unpack_from('<II', data, header)
            require(not count or offset >= 112, f'{name}: invalid {label} table offset')
            self.bounds(offset, count * width)
            self.tables[label] = (count, offset)
        self.strings = []
        count, offset = self.tables['strings']
        for index in range(count):
            start = self.u32(offset + index * 4)
            units, start = self.uleb(start)
            end = data.find(b'\0', start)
            require(end >= start and units <= end - start, f'{name}: invalid string data')
            self.strings.append(data[start:end])
        count, offset = self.tables['types']
        self.types = [self.string(self.u32(offset + index * 4)) for index in range(count)]

    def bounds(self, offset, size):
        require(0 <= offset <= len(self.data) and 0 <= size <= len(self.data) - offset,
                f'{self.name}: DEX offset or size exceeds file')

    def u32(self, offset):
        self.bounds(offset, 4)
        return struct.unpack_from('<I', self.data, offset)[0]

    def uleb(self, offset):
        value = 0
        for shift in range(0, 35, 7):
            self.bounds(offset, 1)
            byte = self.data[offset]
            offset += 1
            value |= (byte & 127) << shift
            if not byte & 128:
                require(value <= 0xffffffff, f'{self.name}: invalid ULEB128 value')
                return value, offset
        raise ValueError(f'{self.name}: unterminated ULEB128 value')

    def string(self, index):
        require(index < len(self.strings), f'{self.name}: invalid string index')
        return self.strings[index].decode('ascii', 'replace')

    def type(self, index):
        require(index < len(self.types), f'{self.name}: invalid type index')
        return self.types[index]

    def method(self, index, owner):
        count, offset = self.tables['methods']
        require(index < count, f'{self.name}: invalid method index')
        cls, proto, name = struct.unpack_from('<HHI', self.data, offset + index * 8)
        require(cls == owner, f'{self.name}: encoded method belongs to another class')
        proto_count, proto_offset = self.tables['protos']
        require(proto < proto_count, f'{self.name}: invalid prototype index')
        _, result, params = struct.unpack_from('<III', self.data, proto_offset + proto * 12)
        arguments = []
        if params:
            size = self.u32(params)
            self.bounds(params + 4, size * 2)
            arguments = [self.type(struct.unpack_from('<H', self.data, params + 4 + n * 2)[0])
                         for n in range(size)]
        return {'name': self.string(name), 'parameters': arguments, 'returnType': self.type(result)}

    def code_present(self, offset, parameters):
        if not offset:
            return False
        require(offset % 4 == 0, f'{self.name}: unaligned code item')
        self.bounds(offset, 16)
        registers, inputs, _, _, _, size = struct.unpack_from('<HHHHII', self.data, offset)
        self.bounds(offset + 16, size * 2)
        expected_inputs = 1 + sum(2 if parameter in ('J', 'D') else 1 for parameter in parameters)
        return size > 0 and registers >= inputs == expected_inputs

    def targets(self):
        count, table = self.tables['classes']
        seen = set()
        found = []
        for index in range(count):
            cls, flags, parent, _, _, _, offset, _ = struct.unpack_from('<8I', self.data, table + index * 32)
            name = self.type(cls)
            require(name not in seen, f'{self.name}: duplicate class definition {name}')
            seen.add(name)
            if name not in REQUIRED_CLASSES:
                continue
            record = {'dex': self.name, 'descriptor': name, 'accessFlags': flags,
                      'public': flags & 7 == 1, 'concrete': not bool(flags & (0x400 | 0x200)),
                      'superclass': None if parent == 0xffffffff else self.type(parent), 'constructors': []}
            if offset:
                sizes = []
                for _ in range(4):
                    value, offset = self.uleb(offset)
                    sizes.append(value)
                require(sum(sizes[:2]) <= self.tables['fields'][0]
                        and sum(sizes[2:]) <= self.tables['methods'][0], f'{self.name}: invalid encoded member counts')
                for _ in range(sizes[0] + sizes[1]):
                    _, offset = self.uleb(offset)
                    _, offset = self.uleb(offset)
                for category, size in zip(('direct', 'virtual'), sizes[2:]):
                    method_index = 0
                    for _ in range(size):
                        delta, offset = self.uleb(offset)
                        method_index += delta
                        method_flags, offset = self.uleb(offset)
                        code, offset = self.uleb(offset)
                        method = self.method(method_index, cls)
                        if method['name'] == '<init>':
                            method.update({'accessFlags': method_flags, 'category': category, 'codeOffset': code,
                                           'public': method_flags & 7 == 1, 'instance': not bool(method_flags & 8),
                                           'constructorFlag': bool(method_flags & 0x10000),
                                           'implemented': not bool(method_flags & (0x400 | 0x100)) and self.code_present(code, method['parameters'])})
                            record['constructors'].append(method)
            record['publicNoArgInstanceConstructors'] = sum(
                method['public'] and method['instance'] and method['constructorFlag'] and method['implemented']
                and method['category'] == 'direct' and method['parameters'] == [] and method['returnType'] == 'V'
                for method in record['constructors'])
            found.append(record)
        return found


def inspect_apk(path):
    report = {'status': 'failed', 'apk': str(path), 'apkSha256': None,
              'requiredClasses': list(REQUIRED_CLASSES), 'classes': [], 'failures': [],
              'nativeStartupAcceptance': False}
    try:
        digest = hashlib.sha256()
        with open(path, 'rb') as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(chunk)
        report['apkSha256'] = digest.hexdigest()
        with zipfile.ZipFile(path) as archive:
            files = [entry for entry in archive.infolist() if DEX_NAME.fullmatch(entry.filename)]
            require(files and any(entry.filename == 'classes.dex' for entry in files), 'APK has no primary DEX')
            require(len(files) <= 32 and len({entry.filename for entry in files}) == len(files), 'APK has excessive or duplicate DEX entries')
            for entry in files:
                require(entry.file_size <= 128 * 1024 * 1024, 'DEX exceeds the bounded inspection size')
                report['classes'].extend(Dex(archive.read(entry), entry.filename).targets())
        for name in REQUIRED_CLASSES:
            matches = [record for record in report['classes'] if record['descriptor'] == name]
            if len(matches) != 1:
                report['failures'].append(f'{name}: expected one DEX class definition, found {len(matches)}')
                continue
            record = matches[0]
            if not record['public'] or not record['concrete']:
                report['failures'].append(f'{name}: class must be public and concrete')
            if record['publicNoArgInstanceConstructors'] != 1:
                report['failures'].append(f'{name}: expected one implemented public no-arg instance constructor')
        if not report['failures']:
            report['status'] = 'passed'
    except (OSError, ValueError, struct.error, zipfile.BadZipFile, RuntimeError) as error:
        report['failures'].append(str(error))
    return report


def main():
    parser = argparse.ArgumentParser(description='Check exact reflective WorkManager constructors in the final APK; native startup remains required.')
    parser.add_argument('--apk', required=True, type=Path)
    parser.add_argument('--json-output', required=True, type=Path)
    args = parser.parse_args()
    report = inspect_apk(args.apk)
    args.json_output.parent.mkdir(parents=True, exist_ok=True)
    args.json_output.write_text(json.dumps(report, indent=2) + '\n')
    print(f"APK reflection constructors: {report['status']} ({report['apkSha256']})")
    for failure in report['failures']:
        print(failure, file=sys.stderr)
    return 0 if report['status'] == 'passed' else 1


if __name__ == '__main__':
    sys.exit(main())
