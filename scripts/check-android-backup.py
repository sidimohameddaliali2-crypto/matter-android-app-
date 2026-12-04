#!/usr/bin/env python3
"""Check the effective backup exclusions in the actual compiled APK.

Uses Android's aapt2 to resolve compiled manifest references and every resource
configuration. This is packaging evidence, not a physical OEM transfer test.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import zipfile


ANDROID = 'http://schemas.android.com/apk/res/android:'
DOMAINS = frozenset(('root', 'file', 'database', 'sharedpref', 'external',
                     'device_root', 'device_file', 'device_database', 'device_sharedpref'))
RESOURCE_NAMES = {'fullBackupContent': 'xml/matter_backup_rules',
                  'dataExtractionRules': 'xml/matter_data_extraction_rules'}
PACKAGES = {'com.matterapp.online', 'com.matterapp.online.qa'}


def parse_tree(text):
    roots, stack = [], []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('N: '):
            continue
        indent = len(line) - len(line.lstrip(' '))
        element = re.fullmatch(r'\s*E: ([A-Za-z0-9_.:-]+)(?: \(line=\d+\))?', line)
        if element:
            while stack and stack[-1][0] >= indent:
                stack.pop()
            node = {'name': element[1], 'attributes': {}, 'children': []}
            (stack[-1][1]['children'] if stack else roots).append(node)
            stack.append((indent, node))
            continue
        attribute = re.fullmatch(r'\s*A: ([^\s(=]+)(?:\(0x[0-9a-fA-F]+\))?=(.*)', line)
        if not attribute or not stack or indent != stack[-1][0] + 2:
            raise ValueError('Unrecognized or misplaced aapt2 XML content.')
        attributes = stack[-1][1]['attributes']
        if attribute[1] in attributes:
            raise ValueError('Duplicate compiled XML attribute: ' + attribute[1])
        attributes[attribute[1]] = attribute[2]
    if len(roots) != 1:
        raise ValueError('Expected exactly one compiled XML root.')
    return roots[0]


def string_value(value):
    match = re.fullmatch(r'"([^"\\]*)"(?: \(Raw: "\1"\))?', value or '')
    if not match:
        raise ValueError('Expected a literal compiled XML string.')
    return match[1]


def manifest_policy(text):
    root = parse_tree(text)
    if root['name'] != 'manifest':
        raise ValueError('Expected the compiled Android manifest.')
    package = string_value(root['attributes'].get('package'))
    if package not in PACKAGES:
        raise ValueError('Expected a reviewed Matter production or QA package.')
    applications = [item for item in root['children'] if item['name'] == 'application']
    if len(applications) != 1:
        raise ValueError('Expected exactly one compiled application.')
    attrs = applications[0]['attributes']
    problems = []
    if attrs.get(ANDROID + 'allowBackup') != 'false':
        problems.append('The compiled application must explicitly set allowBackup=false.')
    if ANDROID + 'backupAgent' in attrs:
        problems.append('A custom BackupAgent needs a separate review; XML exclusions alone are insufficient.')
    references = {}
    for name in RESOURCE_NAMES:
        value = attrs.get(ANDROID + name, '')
        if not re.fullmatch(r'@0x[0-9a-fA-F]{8}', value):
            problems.append(name + ' must reference the compiled exclusion XML.')
        else:
            references[name] = value[1:].lower()
    if len(set(references.values())) != len(references):
        problems.append('Legacy and current exclusion rules must reference distinct XML resources.')
    return {'package': package, 'allowBackup': attrs.get(ANDROID + 'allowBackup'),
            'references': references}, problems


def resolve_resources(text, references):
    records, active = {}, None
    requested = set(references.values())
    for line in text.splitlines():
        resource = re.fullmatch(r'(\s*)resource (0x[0-9a-fA-F]{8}) (\S+)(?: .*)?', line)
        if resource:
            identifier = resource[2].lower()
            active = None
            if identifier in requested:
                if identifier in records:
                    raise ValueError('Duplicate resource ID in compiled resource table.')
                active = {'id': identifier, 'name': resource[3], 'configurations': []}
                records[identifier] = active
                resource_indent = len(resource[1])
            continue
        if active and line.strip():
            indent = len(line) - len(line.lstrip(' '))
            if indent <= resource_indent:
                active = None
                continue
            value = re.fullmatch(r'\s*\(([^)]*)\) \(file\) (\S+) type=XML', line)
            if not value:
                raise ValueError('A backup rule resource must resolve directly to compiled XML in every configuration.')
            filename = value[2]
            parts = PurePosixPath(filename).parts
            if not filename.startswith('res/') or '..' in parts or not re.fullmatch(r'res/[A-Za-z0-9_./+-]+\.xml', filename):
                raise ValueError('Invalid compiled backup resource path.')
            if any(entry['qualifier'] == value[1] for entry in active['configurations']):
                raise ValueError('Duplicate backup resource configuration.')
            active['configurations'].append({'qualifier': value[1], 'path': filename})
    result = {}
    for attribute, identifier in references.items():
        record = records.get(identifier)
        if not record or record['name'] != RESOURCE_NAMES[attribute]:
            raise ValueError('Missing or unexpected resource for ' + attribute + '.')
        if not any(entry['qualifier'] == '' for entry in record['configurations']):
            raise ValueError('Backup exclusions require a default resource configuration.')
        result[attribute] = record
    return result


def check_exclusions(node):
    if node['attributes']:
        raise ValueError('Unexpected attributes on backup exclusion section.')
    domains = []
    for child in node['children']:
        if child['name'] != 'exclude' or child['children'] or set(child['attributes']) != {'domain', 'path'}:
            raise ValueError('Backup rules must contain only complete directory exclusions.')
        domain = string_value(child['attributes']['domain'])
        if string_value(child['attributes']['path']) not in ('.', './'):
            raise ValueError('Each backup domain must be excluded at its root.')
        domains.append(domain)
    if len(domains) != len(DOMAINS) or set(domains) != DOMAINS:
        raise ValueError('Each backup mode must exclude all nine app-data domains exactly once.')
    return sorted(domains)


def rule_policy(text, attribute):
    root = parse_tree(text)
    if attribute == 'fullBackupContent':
        if root['name'] != 'full-backup-content':
            raise ValueError('The legacy rule must be full-backup-content.')
        return {'legacy': check_exclusions(root)}
    if root['name'] != 'data-extraction-rules' or root['attributes']:
        raise ValueError('The current rule must be data-extraction-rules.')
    names = [item['name'] for item in root['children']]
    if sorted(names) != ['cloud-backup', 'device-transfer']:
        raise ValueError('Require exactly cloud-backup and device-transfer; new transfer protocols need review.')
    return {item['name']: check_exclusions(item) for item in root['children']}


def run_aapt2(tool, *arguments):
    process = subprocess.run([str(tool), *map(str, arguments)], capture_output=True, text=True, timeout=45)
    if process.returncode:
        raise ValueError('aapt2 failed while reading the actual APK: ' + process.stderr.strip()[:800])
    if len(process.stdout) > 32 * 1024 * 1024:
        raise ValueError('aapt2 output exceeded the reviewed parser limit.')
    return process.stdout


def verify(apk, tool):
    with Path(apk).open('rb') as file:
        digest = hashlib.file_digest(file, 'sha256').hexdigest()
    result = {'status': 'failed', 'apk': {'name': Path(apk).name, 'sha256': digest}, 'problems': [],
              'scope': 'Compiled Android cloud-backup and device-transfer exclusions. Pending evidence remains on the original installation; physical OEM transfer behavior is not certified.'}
    try:
        with zipfile.ZipFile(apk) as archive:
            names = archive.namelist()
            if len(names) != len(set(names)):
                raise ValueError('The APK contains duplicate archive entries.')
            if not {'AndroidManifest.xml', 'resources.arsc'}.issubset(names):
                raise ValueError('The APK is missing its compiled manifest or resource table.')
            policy, problems = manifest_policy(run_aapt2(tool, 'dump', 'xmltree', '--file', 'AndroidManifest.xml', apk))
            result['manifest'] = policy
            result['problems'].extend(problems)
            resources = resolve_resources(run_aapt2(tool, 'dump', 'resources', apk), policy['references'])
            result['resources'] = resources
            for attribute, resource in resources.items():
                for entry in resource['configurations']:
                    if entry['path'] not in names or archive.getinfo(entry['path']).file_size > 1024 * 1024:
                        raise ValueError('Referenced backup XML is absent or exceeds the reviewed size limit.')
                    data = archive.read(entry['path'])
                    entry['sha256'] = hashlib.sha256(data).hexdigest()
                    entry['exclusions'] = rule_policy(run_aapt2(tool, 'dump', 'xmltree', '--file', entry['path'], apk), attribute)
    except (OSError, ValueError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        result['problems'].append(str(error))
    result['status'] = 'failed' if result['problems'] else 'passed'
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apk', required=True, type=Path)
    parser.add_argument('--aapt2', required=True, type=Path)
    parser.add_argument('--json-output', required=True, type=Path)
    arguments = parser.parse_args()
    try:
        result = verify(arguments.apk, arguments.aapt2)
    except OSError as error:
        result = {'status': 'failed', 'problems': [str(error)]}
    arguments.json_output.parent.mkdir(parents=True, exist_ok=True)
    arguments.json_output.write_text(json.dumps(result, indent=2) + '\n')
    print('Android backup exclusions: ' + result['status'])
    for problem in result.get('problems', []):
        print('  ' + problem)
    return 0 if result['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
