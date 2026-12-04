#!/usr/bin/env python3
"""Verify the selected release HTTP modules and the version in the actual APK.

The upstream 4.12.1 release contains the CVE-2026-111943 certificate blocklist:
https://lysine.dev/okhttp/changelogs/changelog_4x/
This checks packaging/resolution; it does not substitute for native TLS testing.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile


OKHTTP_VERSION = '4.12.1'
HTTP_GROUP = 'com.squareup.okhttp3'
OKIO_GROUP = 'com.squareup.okio'


def check_resolution(report):
    problems = []
    if report.get('configuration') != 'releaseRuntimeClasspath':
        problems.append('Expected the actual releaseRuntimeClasspath configuration.')
    if report.get('expectedOkHttpVersion') != OKHTTP_VERSION:
        problems.append('The native build plugin and HTTP dependency gate disagree on the reviewed version.')
    if report.get('unresolved') != []:
        problems.append('The release dependency graph is incomplete or has unresolved dependencies.')
    modules = report.get('modules')
    if not isinstance(modules, list) or not modules:
        return [], [], problems + ['No resolved release modules were recorded.']
    valid = [module for module in modules if isinstance(module, dict)
             and all(isinstance(module.get(key), str) and module[key] for key in ('group', 'name', 'version'))]
    if len(valid) != len(modules):
        problems.append('The release dependency report contains malformed module identities.')
    http = [module for module in valid if module['group'] == HTTP_GROUP]
    okio = [module for module in valid if module['group'] == OKIO_GROUP]
    for name in ('okhttp-bom', 'okhttp', 'okhttp-urlconnection'):
        matches = [module for module in http if module['name'] == name]
        if len(matches) != 1:
            problems.append(f'Expected exactly one resolved {HTTP_GROUP}:{name}.')
    # This also checks logging-interceptor, SSE, or other OkHttp modules when
    # present, rather than permitting an older transitive companion module.
    for module in http:
        if module['version'] != OKHTTP_VERSION:
            problems.append(f"{module['group']}:{module['name']} selected {module['version']}, expected {OKHTTP_VERSION}.")
    core_okio = [module for module in okio if module['name'] in ('okio', 'okio-jvm')]
    if not core_okio:
        problems.append('The release graph is missing the Okio runtime dependency.')
    for module in core_okio:
        match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', module['version'])
        if not match or tuple(map(int, match.groups())) < (3, 6, 0):
            problems.append(f"{module['name']} selected {module['version']}; OkHttp 4.12.1 requires the normal Okio 3.6.0-or-newer runtime.")
    return http, okio, problems


def inspect_apk(apk):
    versions = {}
    with zipfile.ZipFile(apk) as archive:
        for name in archive.namelist():
            if re.fullmatch(r'classes\d*\.dex', name):
                data = archive.read(name)
                found = sorted({item.decode('ascii') for item in re.findall(
                    rb'okhttp/[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-a-zA-Z0-9.]*)?', data)})
                if found:
                    versions[name] = found
    with Path(apk).open('rb') as file:
        digest = hashlib.file_digest(file, 'sha256').hexdigest()
    return {'name': Path(apk).name, 'sha256': digest, 'dexUserAgents': versions}


def verify(report, apk):
    http, okio, problems = check_resolution(report)
    evidence = inspect_apk(apk)
    versions = {version for found in evidence['dexUserAgents'].values() for version in found}
    if versions != {'okhttp/' + OKHTTP_VERSION}:
        problems.append('The actual APK must contain only the reviewed OkHttp user-agent version; found ' + repr(sorted(versions)) + '.')
    return {'status': 'failed' if problems else 'passed', 'configuration': report.get('configuration'),
            'expectedOkHttpVersion': OKHTTP_VERSION, 'selectedHttpModules': http, 'selectedOkioModules': okio,
            'apk': evidence, 'problems': problems,
            'scope': 'Actual release dependency selection and packaged native HTTP version; device/provider TLS acceptance remains required.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dependencies', required=True, type=Path)
    parser.add_argument('--apk', required=True, type=Path)
    parser.add_argument('--json-output', required=True, type=Path)
    options = parser.parse_args()
    try:
        report = json.loads(options.dependencies.read_text())
        if not isinstance(report, dict):
            raise ValueError('Release dependency evidence must be an object.')
        result = verify(report, options.apk)
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        result = {'status': 'failed', 'problems': [str(error)]}
    options.json_output.parent.mkdir(parents=True, exist_ok=True)
    options.json_output.write_text(json.dumps(result, indent=2) + '\n')
    print('Android release HTTP dependencies: ' + result['status'])
    for problem in result.get('problems', []):
        print('  ' + problem)
    return 0 if result['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
