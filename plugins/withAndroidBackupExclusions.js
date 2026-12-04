const fs = require('fs/promises');
const path = require('path');
const { withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');

const DOMAINS = Object.freeze([
  'root', 'file', 'database', 'sharedpref', 'external',
  'device_root', 'device_file', 'device_database', 'device_sharedpref',
]);
const LEGACY_NAME = 'matter_backup_rules';
const EXTRACTION_NAME = 'matter_data_extraction_rules';
const exclusions = indent => DOMAINS.map(domain => `${indent}<exclude domain="${domain}" path="." />`).join('\n');
const LEGACY_XML = `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
${exclusions('  ')}
</full-backup-content>
`;
const EXTRACTION_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${exclusions('    ')}
  </cloud-backup>
  <device-transfer>
${exclusions('    ')}
  </device-transfer>
</data-extraction-rules>
`;

function applyManifest(manifest) {
  const applications = manifest?.manifest?.application;
  if (!Array.isArray(applications) || applications.length !== 1 || !applications[0].$) {
    throw new Error('Backup exclusions require exactly one Android application.');
  }
  const attributes = applications[0].$;
  if (attributes['android:backupAgent']) {
    throw new Error('Review the custom BackupAgent before changing Matter backup exclusions.');
  }
  attributes['android:allowBackup'] = 'false';
  attributes['android:fullBackupContent'] = `@xml/${LEGACY_NAME}`;
  attributes['android:dataExtractionRules'] = `@xml/${EXTRACTION_NAME}`;
  return manifest;
}

async function writeRules(platformProjectRoot) {
  const directory = path.join(platformProjectRoot, 'app/src/main/res/xml');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${LEGACY_NAME}.xml`), LEGACY_XML, 'utf8');
  await fs.writeFile(path.join(directory, `${EXTRACTION_NAME}.xml`), EXTRACTION_XML, 'utf8');
}

module.exports = config => {
  if (config.android?.allowBackup !== false) {
    throw new Error('Matter must explicitly set android.allowBackup to false.');
  }
  config = withAndroidManifest(config, mod => {
    mod.modResults = applyManifest(mod.modResults);
    return mod;
  });
  return withDangerousMod(config, ['android', async mod => {
    await writeRules(mod.modRequest.platformProjectRoot);
    return mod;
  }]);
};
Object.assign(module.exports, { DOMAINS, LEGACY_NAME, EXTRACTION_NAME, LEGACY_XML, EXTRACTION_XML, applyManifest, writeRules });
