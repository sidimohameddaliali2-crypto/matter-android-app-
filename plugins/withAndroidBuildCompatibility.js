const fs = require('fs/promises');
const path = require('path');
const { withDangerousMod, withProjectBuildGradle } = require('@expo/config-plugins');

// Expo 52 / RN 0.76 otherwise resolve AGP 8.6, which supports API 35.
// The app already targets API 36. Keep that target and use its compatible
// build toolchain; do not hide the mismatch with suppressUnsupportedCompileSdk.
// https://developer.android.com/build/releases/agp-8-10-0-release-notes
const AGP_VERSION = '8.10.1';
const GRADLE_VERSION = '8.11.1';
// Official binary distribution checksum: https://gradle.org/release-checksums/
const GRADLE_SHA256 = 'f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6';

function patchProjectBuildGradle(source) {
  const declaration = /classpath\((['"])com\.android\.tools\.build:gradle(?::([^'"]+))?\1\)/g;
  const matches = [...source.matchAll(declaration)];
  if (matches.length !== 1) throw new Error('Android Gradle plugin declaration changed. Review the API 36 compatibility plugin before building.');
  const previous = matches[0][2];
  if (previous && previous !== '8.6.0' && previous !== AGP_VERSION) {
    throw new Error(`Android Gradle plugin is already ${previous}. Review and remove the Expo 52 compatibility plugin before upgrading.`);
  }
  return source.replace(declaration, `classpath('com.android.tools.build:gradle:${AGP_VERSION}')`);
}

function patchWrapperProperties(source) {
  const lines = source.split(/\r?\n/);
  const distributions = lines.filter(line => line.startsWith('distributionUrl='));
  if (distributions.length !== 1) throw new Error('Gradle wrapper distribution declaration changed. Review the API 36 compatibility plugin before building.');
  const previous = distributions[0].match(/gradle-([\d.]+)-(?:all|bin)\.zip$/)?.[1];
  if (!['8.10.2', GRADLE_VERSION].includes(previous)) {
    throw new Error('Gradle wrapper was upgraded outside the Expo 52 compatibility plugin. Review the native toolchain before building.');
  }
  const updated = lines.filter(line => !line.startsWith('distributionSha256Sum=')).map(line =>
    line.startsWith('distributionUrl=')
      ? `distributionUrl=https\\://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip\ndistributionSha256Sum=${GRADLE_SHA256}`
      : line
  );
  return updated.join('\n');
}

module.exports = config => {
  if (config.sdkVersion && !config.sdkVersion.startsWith('52.')) {
    throw new Error('Remove the Expo 52 Android build compatibility plugin when upgrading Expo, then verify the new native toolchain.');
  }
  config = withProjectBuildGradle(config, mod => {
    if (mod.modResults.language !== 'groovy') throw new Error('Review Android build compatibility for the new Gradle script format.');
    mod.modResults.contents = patchProjectBuildGradle(mod.modResults.contents);
    return mod;
  });
  return withDangerousMod(config, ['android', async mod => {
    const file = path.join(mod.modRequest.platformProjectRoot, 'gradle/wrapper/gradle-wrapper.properties');
    const source = await fs.readFile(file, 'utf8');
    const updated = patchWrapperProperties(source);
    if (source !== updated) await fs.writeFile(file, updated);
    return mod;
  }]);
};
module.exports.patchProjectBuildGradle = patchProjectBuildGradle;
module.exports.patchWrapperProperties = patchWrapperProperties;
module.exports.AGP_VERSION = AGP_VERSION;
module.exports.GRADLE_VERSION = GRADLE_VERSION;

