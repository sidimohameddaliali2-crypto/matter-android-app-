const fs = require('fs/promises');
const path = require('path');
const { withDangerousMod, withProjectBuildGradle } = require('@expo/config-plugins');

const EXPO_VERSION = '58.1.1';
const REACT_NATIVE_VERSION = '0.88.1';
const GRADLE_VERSION = '9.4.1';
// https://services.gradle.org/distributions/gradle-9.4.1-bin.zip.sha256
const GRADLE_SHA256 = '2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb';
// RN 0.88 still requests the 4.x HTTP family. Keep its modules aligned on
// the upstream certificate-blocklist release without replacing TLS hooks.
const OKHTTP_VERSION = '4.12.1';
const START = '// BEGIN Matter Android release verification';
const END = '// END Matter Android release verification';
const RELEASE_CHECKS_GRADLE = `${START}
subprojects { nativeProject ->
    ['com.android.application', 'com.android.library'].each { androidPlugin ->
        nativeProject.plugins.withId(androidPlugin) {
            if (androidPlugin == 'com.android.application') {
                nativeProject.dependencies.add('implementation', nativeProject.dependencies.enforcedPlatform(
                    'com.squareup.okhttp3:okhttp-bom:${OKHTTP_VERSION}'
                ))
                nativeProject.tasks.register('writeMatterReleaseDependencies') {
                    group = 'verification'
                    description = 'Retain the actual selected Android release dependency graph.'
                    doLast {
                        def release = nativeProject.configurations.getByName('releaseRuntimeClasspath')
                        def resolution = release.incoming.resolutionResult
                        def modules = resolution.allComponents.findAll {
                            it.id instanceof org.gradle.api.artifacts.component.ModuleComponentIdentifier
                        }.collect { component ->
                            def selected = component.moduleVersion
                            [group: selected.group, name: selected.name, version: selected.version]
                        }.sort { it.group + ':' + it.name + ':' + it.version }
                        def unresolved = resolution.allDependencies.findAll {
                            it instanceof org.gradle.api.artifacts.result.UnresolvedDependencyResult
                        }.collect { it.requested.displayName }.unique().sort()
                        def evidence = [configuration: release.name, scope: 'selected external modules', expectedOkHttpVersion: '${OKHTTP_VERSION}',
                            modules: modules, unresolved: unresolved]
                        def report = nativeProject.layout.buildDirectory.file('reports/matter/release-runtime-dependencies.json').get().asFile
                        report.parentFile.mkdirs()
                        report.setText(groovy.json.JsonOutput.prettyPrint(groovy.json.JsonOutput.toJson(evidence)) + '\\n', 'UTF-8')
                        if (!unresolved.isEmpty()) throw new GradleException('Release dependencies did not fully resolve. See the retained dependency report.')
                    }
                }
            }
            nativeProject.extensions.getByName('androidComponents').finalizeDsl { androidDsl ->
                // RN 0.88's supported template uses NDK r27. Preserve existing
                // flags and opt every source-built native module into 16 KiB.
                // https://developer.android.com/guide/practices/page-sizes
                def cmakeArgs = androidDsl.defaultConfig.externalNativeBuild.cmake.arguments
                def flexible = '-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON'
                if (!cmakeArgs.contains(flexible)) cmakeArgs.add(flexible)
                def prefix = '-DCMAKE_SHARED_LINKER_FLAGS='
                def existing = cmakeArgs.find { it.startsWith(prefix) }
                def flags = existing == null ? '' : existing.substring(prefix.length())
                if (existing != null) cmakeArgs.remove(existing)
                ['-Wl,-z,max-page-size=16384', '-Wl,-z,common-page-size=16384'].each { flag ->
                    if (!flags.contains(flag)) flags = (flags + ' ' + flag).trim()
                }
                cmakeArgs.add(prefix + flags)
            }
        }
    }
}
${END}`;

function patchReleaseChecks(source) {
  const start = source.indexOf(START);
  const end = source.indexOf(END);
  let without = source;
  if (start !== -1 || end !== -1) {
    if (start === -1 || end < start || source.indexOf(START, start + 1) !== -1 || source.indexOf(END, end + 1) !== -1) {
      throw new Error('Android release verification block changed. Review the generated Gradle project.');
    }
    without = source.slice(0, start) + source.slice(end + END.length);
  }
  const rootPlugin = /^[ \t]*apply plugin:[ \t]*(['"])com\.facebook\.react\.rootproject\1[ \t]*$/gm;
  const roots = [...without.matchAll(rootPlugin)];
  if (roots.length !== 1) throw new Error('React Native root plugin declaration changed. Review release checks before building.');
  if (start !== -1 && start < source.indexOf(roots[0][0])) {
    return source.slice(0, start) + RELEASE_CHECKS_GRADLE + source.slice(end + END.length);
  }
  // RN evaluates the app eagerly. Register checks before that evaluation.
  return without.trimEnd().replace(rootPlugin, `${RELEASE_CHECKS_GRADLE}\n\n$&`) + '\n';
}

function verifyConfig(config) {
  if (config.sdkVersion && !config.sdkVersion.startsWith('58.')) throw new Error('Review the SDK 58 native release checks before upgrading Expo.');
  const properties = config.plugins?.find(plugin => Array.isArray(plugin) && plugin[0] === 'expo-build-properties')?.[1]?.android;
  if (properties?.minSdkVersion !== 24 || properties?.targetSdkVersion !== 36 || properties?.compileSdkVersion !== 37) {
    throw new Error('Keep Android minimum API 24, target 36 and compile 37 for this reviewed stack.');
  }
  if (config.newArchEnabled === false || config.android?.newArchEnabled === false) {
    throw new Error('SDK 58 requires the New Architecture; an opt-out cannot be carried forward.');
  }
}

function verifyWrapper(source) {
  const expected = `distributionUrl=https\\://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip`;
  const urls = source.split(/\r?\n/).filter(line => line.startsWith('distributionUrl='));
  if (urls.length !== 1 || urls[0] !== expected) throw new Error('The SDK 58 Gradle wrapper changed. Review its official distribution checksum before building.');
  const sums = source.split(/\r?\n/).filter(line => line.startsWith('distributionSha256Sum='));
  if (sums.some(line => line !== `distributionSha256Sum=${GRADLE_SHA256}`)) throw new Error('The Gradle wrapper checksum changed. Review the distribution before building.');
  return source.split(/\r?\n/).filter(line => !line.startsWith('distributionSha256Sum=')).join('\n').trimEnd() + `\ndistributionSha256Sum=${GRADLE_SHA256}\n`;
}

module.exports = config => {
  verifyConfig(config);
  config = withProjectBuildGradle(config, mod => {
    if (mod.modResults.language !== 'groovy') throw new Error('Review Android release verification for the new Gradle script format.');
    mod.modResults.contents = patchReleaseChecks(mod.modResults.contents);
    return mod;
  });
  return withDangerousMod(config, ['android', async mod => {
    for (const [name, expected] of [['expo', EXPO_VERSION], ['react-native', REACT_NATIVE_VERSION]]) {
      const file = require.resolve(name + '/package.json', { paths: [mod.modRequest.projectRoot] });
      const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
      if (manifest.version !== expected) throw new Error(`Native release checks were reviewed with ${name} ${expected}. Review them before changing it.`);
    }
    const wrapper = path.join(mod.modRequest.platformProjectRoot, 'gradle/wrapper/gradle-wrapper.properties');
    const original = await fs.readFile(wrapper, 'utf8');
    const checked = verifyWrapper(original);
    if (checked !== original) await fs.writeFile(wrapper, checked);
    return mod;
  }]);
};
module.exports.patchReleaseChecks = patchReleaseChecks;
module.exports.verifyConfig = verifyConfig;
module.exports.verifyWrapper = verifyWrapper;
module.exports.OKHTTP_VERSION = OKHTTP_VERSION;
