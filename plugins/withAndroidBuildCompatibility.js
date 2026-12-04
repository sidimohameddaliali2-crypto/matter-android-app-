const fs = require('fs/promises');
const path = require('path');
const { withDangerousMod, withProjectBuildGradle } = require('@expo/config-plugins');

// Expo 52's template otherwise resolves an AGP version intended for API 35.
// The app already targets API 36. Keep that target and use its compatible
// build toolchain; do not hide the mismatch with suppressUnsupportedCompileSdk.
// https://developer.android.com/build/releases/agp-8-10-0-release-notes
const AGP_VERSION = '8.10.1';
const GRADLE_VERSION = '8.11.1';
// Official binary distribution checksum: https://gradle.org/release-checksums/
const GRADLE_SHA256 = 'f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6';
const NDK_VERSION = '27.1.12297006';
const OKHTTP_VERSION = '4.12.1';
const PAGE_SIZE_START = '// BEGIN Matter Expo 52 / RN 0.77 native page compatibility';
const PAGE_SIZE_END = '// END Matter Expo 52 / RN 0.77 native page compatibility';

// RN 0.77 supplies aligned RN/Hermes/Fresco/fbjni prebuilts. Source-built
// Expo/Reanimated/screens libraries still need r27's opt-in linker settings.
// https://developer.android.com/guide/practices/page-sizes
const PAGE_SIZE_GRADLE = `${PAGE_SIZE_START}
subprojects { nativeProject ->
    ['com.android.application', 'com.android.library'].each { androidPlugin ->
        nativeProject.plugins.withId(androidPlugin) {
            if (androidPlugin == 'com.android.application') {
                // Keep the RN 0.77 HTTP modules aligned on the upstream
                // CVE-2026-111943 certificate blocklist release. No custom
                // trust manager or hostname verification override is used.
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
                // Match Expo's official ReactNative77CompatPlugin toolchain.
                androidDsl.ndkVersion = '${NDK_VERSION}'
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
                if (androidPlugin == 'com.android.application') {
                    // The app uses ordinary SQLite only, never enableCRSQLite.
                    // Remove the unused deprecated 4 KiB extension, not SQLite.
                    androidDsl.packaging.jniLibs.excludes.add('**/libcrsqlite.so')
                }
            }
        }
    }
}
${PAGE_SIZE_END}`;

function patchNativePageCompatibility(source) {
  const start = source.indexOf(PAGE_SIZE_START);
  const end = source.indexOf(PAGE_SIZE_END);
  let withoutPreviousBlock = source;
  if (start !== -1 || end !== -1) {
    if (start === -1 || end < start || source.indexOf(PAGE_SIZE_START, start + 1) !== -1 || source.indexOf(PAGE_SIZE_END, end + 1) !== -1) {
      throw new Error('Native page compatibility block changed. Review the Expo 52 build plugin.');
    }
    withoutPreviousBlock = source.slice(0, start) + source.slice(end + PAGE_SIZE_END.length);
  }
  const rootPlugin = /^[ \t]*apply plugin:[ \t]*(['"])com\.facebook\.react\.rootproject\1[ \t]*$/gm;
  const roots = [...withoutPreviousBlock.matchAll(rootPlugin)];
  if (roots.length !== 1) {
    throw new Error('React Native root plugin declaration changed. Review native page compatibility before building.');
  }
  const originalRootIndex = source.indexOf(roots[0][0]);
  if (start !== -1 && start < originalRootIndex) {
    return source.slice(0, start) + PAGE_SIZE_GRADLE + source.slice(end + PAGE_SIZE_END.length);
  }
  // RN's rootproject plugin uses evaluationDependsOn(':app'), which evaluates
  // the app immediately. Register all finalizeDsl hooks BEFORE applying it;
  // an appended hook silently misses the app's packaging configuration.
  return withoutPreviousBlock.trimEnd().replace(rootPlugin, `${PAGE_SIZE_GRADLE}\n\n$&`) + '\n';
}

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

function patchDevMenuBuildGradle(source) {
  const original = `project.afterEvaluate {
  packageDebugAssets.dependsOn copyAssets
  packageReleaseWithDevMenuAssets.dependsOn copyAssets
}`;
  const replacement = `// Matter Expo 52: AGP registers variant tasks lazily. Preserve both asset dependencies.
tasks.matching { it.name in ['packageDebugAssets', 'packageReleaseWithDevMenuAssets'] }.configureEach {
  dependsOn tasks.named('copyAssets')
}`;
  if (source.includes(replacement)) return source;
  if (source.split(original).length !== 2) {
    throw new Error('Expo dev-menu asset tasks changed. Review the Expo 52 build compatibility patch.');
  }
  return source.replace(original, replacement);
}

function patchCameraBarcodeDependency(source) {
  const dependency = /com\.google\.mlkit:barcode-scanning:([\d.]+)/g;
  const matches = [...source.matchAll(dependency)];
  if (matches.length !== 1 || !['17.2.0', '17.3.0'].includes(matches[0][1])) {
    throw new Error('Expo camera barcode dependency changed. Review its bundled 16 KiB library before building.');
  }
  // Keep the bundled barcode model available offline. The thin Play Services
  // dependency is not a replacement. ML Kit 17.3.0 adds 16 KiB native support.
  // https://developers.google.com/ml-kit/release-notes#august_7_2024
  return source.replace(dependency, 'com.google.mlkit:barcode-scanning:17.3.0');
}

module.exports = config => {
  if (config.sdkVersion && !config.sdkVersion.startsWith('52.')) {
    throw new Error('Remove the Expo 52 Android build compatibility plugin when upgrading Expo, then verify the new native toolchain.');
  }
  config = withProjectBuildGradle(config, mod => {
    if (mod.modResults.language !== 'groovy') throw new Error('Review Android build compatibility for the new Gradle script format.');
    mod.modResults.contents = patchNativePageCompatibility(patchProjectBuildGradle(mod.modResults.contents));
    return mod;
  });
  return withDangerousMod(config, ['android', async mod => {
    const rnManifest = require.resolve('react-native/package.json', { paths: [mod.modRequest.projectRoot] });
    const reactNative = JSON.parse(await fs.readFile(rnManifest, 'utf8'));
    if (reactNative.version !== '0.77.3') throw new Error('Native page compatibility was verified with React Native 0.77.3. Review this plugin before changing React Native.');
    const file = path.join(mod.modRequest.platformProjectRoot, 'gradle/wrapper/gradle-wrapper.properties');
    const source = await fs.readFile(file, 'utf8');
    const updated = patchWrapperProperties(source);
    if (source !== updated) await fs.writeFile(file, updated);
    // Expo 52 dev-menu eagerly reads variant tasks in afterEvaluate. AGP 8.10
    // creates them later, so retain the exact dependencies through lazy task
    // configuration. Fail on a package upgrade rather than patch unknown code.
    const manifest = require.resolve('expo-dev-menu/package.json', { paths: [mod.modRequest.projectRoot] });
    const devMenu = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (devMenu.version !== '6.0.25') throw new Error('Expo dev-menu version changed. Review the Expo 52 build compatibility patch.');
    const devMenuGradle = path.join(path.dirname(manifest), 'android/build.gradle');
    const devMenuSource = await fs.readFile(devMenuGradle, 'utf8');
    const devMenuUpdated = patchDevMenuBuildGradle(devMenuSource);
    if (devMenuSource !== devMenuUpdated) await fs.writeFile(devMenuGradle, devMenuUpdated);
    const cameraManifest = require.resolve('expo-camera/package.json', { paths: [mod.modRequest.projectRoot] });
    const camera = JSON.parse(await fs.readFile(cameraManifest, 'utf8'));
    if (camera.version !== '16.0.18') throw new Error('Expo camera changed. Review the bundled barcode compatibility patch.');
    const cameraGradle = path.join(path.dirname(cameraManifest), 'android/build.gradle');
    const cameraSource = await fs.readFile(cameraGradle, 'utf8');
    const cameraUpdated = patchCameraBarcodeDependency(cameraSource);
    if (cameraSource !== cameraUpdated) await fs.writeFile(cameraGradle, cameraUpdated);
    return mod;
  }]);
};
module.exports.patchProjectBuildGradle = patchProjectBuildGradle;
module.exports.patchWrapperProperties = patchWrapperProperties;
module.exports.patchDevMenuBuildGradle = patchDevMenuBuildGradle;
module.exports.patchNativePageCompatibility = patchNativePageCompatibility;
module.exports.patchCameraBarcodeDependency = patchCameraBarcodeDependency;
module.exports.AGP_VERSION = AGP_VERSION;
module.exports.GRADLE_VERSION = GRADLE_VERSION;
module.exports.NDK_VERSION = NDK_VERSION;
module.exports.OKHTTP_VERSION = OKHTTP_VERSION;

