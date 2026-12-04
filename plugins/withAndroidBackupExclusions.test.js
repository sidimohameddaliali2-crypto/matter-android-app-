const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { XML } = require('@expo/config-plugins');
const plugin = require('./withAndroidBackupExclusions');

const expectedDomains = ['root', 'file', 'database', 'sharedpref', 'external', 'device_root', 'device_file', 'device_database', 'device_sharedpref'];
const manifest = () => ({ manifest: { $: { package: 'com.matterapp.online' }, application: [{
  $: { 'android:name': '.MainApplication', 'android:allowBackup': 'true', 'android:theme': '@style/AppTheme' },
  activity: [{ $: { 'android:name': '.MainActivity' } }],
}] } });

function checkExclusions(section) {
  expect(Object.keys(section)).toEqual(['exclude']);
  expect(section.exclude).toHaveLength(9);
  expect(section.exclude.map(entry => entry.$.domain).sort()).toEqual([...expectedDomains].sort());
  for (const entry of section.exclude) expect(entry).toEqual({ $: { domain: entry.$.domain, path: '.' } });
}

test('sets backup and transfer references while preserving package, application and activity identity', () => {
  const original = manifest();
  const updated = plugin.applyManifest(original);
  expect(updated.manifest.$.package).toBe('com.matterapp.online');
  expect(updated.manifest.application[0]).toEqual({
    $: { 'android:name': '.MainApplication', 'android:allowBackup': 'false', 'android:theme': '@style/AppTheme',
      'android:fullBackupContent': '@xml/matter_backup_rules', 'android:dataExtractionRules': '@xml/matter_data_extraction_rules' },
    activity: [{ $: { 'android:name': '.MainActivity' } }],
  });
  expect(plugin.applyManifest(updated)).toEqual(updated);
});

test('excludes every credential-protected, device-protected and app-external domain in all applicable modes', async () => {
  const legacy = await XML.parseXMLAsync(plugin.LEGACY_XML);
  const current = await XML.parseXMLAsync(plugin.EXTRACTION_XML);
  checkExclusions(legacy['full-backup-content']);
  const modes = current['data-extraction-rules'];
  expect(Object.keys(modes).sort()).toEqual(['cloud-backup', 'device-transfer']);
  for (const mode of Object.values(modes)) {
    expect(mode).toHaveLength(1);
    checkExclusions(mode[0]);
  }
});

test('rejects default or enabled backup, custom agents and ambiguous application declarations', () => {
  expect(() => plugin({})).toThrow('android.allowBackup');
  expect(() => plugin({ android: { allowBackup: true } })).toThrow('android.allowBackup');
  expect(() => plugin.applyManifest({ manifest: {} })).toThrow('exactly one');
  const duplicate = manifest(); duplicate.manifest.application.push(manifest().manifest.application[0]);
  expect(() => plugin.applyManifest(duplicate)).toThrow('exactly one');
  const custom = manifest(); custom.manifest.application[0].$['android:backupAgent'] = '.CustomAgent';
  expect(() => plugin.applyManifest(custom)).toThrow('custom BackupAgent');
});

test('clean generation writes only the two resource rules and preserves pending evidence through repeated generation', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'matter-backup-plugin-'));
  const pending = path.join(directory, 'retained-pending-evidence.json');
  const evidence = '{"eventId":"original-event","occurredAt":"2026-12-04T06:15:00.000Z"}\n';
  try {
    await fs.writeFile(pending, evidence);
    await plugin.writeRules(directory);
    await plugin.writeRules(directory);
    const xmlDirectory = path.join(directory, 'app/src/main/res/xml');
    expect((await fs.readdir(xmlDirectory)).sort()).toEqual(['matter_backup_rules.xml', 'matter_data_extraction_rules.xml']);
    expect(await fs.readFile(path.join(xmlDirectory, 'matter_backup_rules.xml'), 'utf8')).toBe(plugin.LEGACY_XML);
    expect(await fs.readFile(path.join(xmlDirectory, 'matter_data_extraction_rules.xml'), 'utf8')).toBe(plugin.EXTRACTION_XML);
    expect(await fs.readFile(pending, 'utf8')).toBe(evidence);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('QA and production use the same exclusions without changing package identities or versions', () => {
  const base = require('../app.json').expo;
  expect(base.android.allowBackup).toBe(false);
  expect(base.android.package).toBe('com.matterapp.online');
  expect(base.android.versionCode).toBe(2);
  expect(base.plugins.filter(item => item === './plugins/withAndroidBackupExclusions.js')).toHaveLength(1);
  const environment = { MATTER_TEST_BUILD: process.env.MATTER_TEST_BUILD, EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL };
  try {
    delete process.env.MATTER_TEST_BUILD;
    const configure = require('../app.config');
    expect(configure({ config: base }).android).toEqual(base.android);
    process.env.MATTER_TEST_BUILD = '1';
    process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:4011/api';
    const qa = configure({ config: base });
    expect(qa.android.allowBackup).toBe(false);
    expect(qa.android.package).toBe('com.matterapp.online.qa');
    expect(qa.android.versionCode).toBe(base.android.versionCode);
    expect(qa.plugins.filter(item => item === './plugins/withAndroidBackupExclusions.js')).toHaveLength(1);
  } finally {
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
