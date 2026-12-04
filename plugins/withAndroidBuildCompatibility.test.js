const { patchProjectBuildGradle, patchWrapperProperties, patchDevMenuBuildGradle, patchNativePageCompatibility, patchCameraBarcodeDependency } = require('./withAndroidBuildCompatibility');

test('pins API 36 compatible AGP without changing other build dependencies', () => {
  const source = `buildscript {
    dependencies {
        classpath('com.android.tools.build:gradle')
        classpath('com.facebook.react:react-native-gradle-plugin')
        classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')
    }
}`;
  const expected = source.replace("classpath('com.android.tools.build:gradle')", "classpath('com.android.tools.build:gradle:8.10.1')");
  expect(patchProjectBuildGradle(source)).toBe(expected);
  expect(patchProjectBuildGradle(expected)).toBe(expected);
});

test('updates generated Gradle wrapper with the official checksum and keeps unrelated properties', () => {
  const source = `distributionBase=GRADLE_USER_HOME
distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10.2-all.zip
networkTimeout=10000
validateDistributionUrl=true
`;
  const patched = patchWrapperProperties(source);
  expect(patched).toContain('gradle-8.11.1-bin.zip');
  expect(patched).toContain('distributionSha256Sum=f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6');
  expect(patched).toContain('networkTimeout=10000\nvalidateDistributionUrl=true');
  expect(patchWrapperProperties(patched)).toBe(patched);
});

test('fails clearly instead of silently downgrading an independently upgraded toolchain', () => {
  expect(() => patchProjectBuildGradle("classpath('com.android.tools.build:gradle:9.0.0')")).toThrow('already 9.0.0');
  expect(() => patchWrapperProperties('distributionUrl=https\\://services.gradle.org/distributions/gradle-9.0.0-bin.zip')).toThrow('upgraded');
  expect(() => patchProjectBuildGradle('changed template')).toThrow('declaration changed');
});

test('keeps both dev-menu asset dependencies without eagerly reading AGP variant tasks', () => {
  const source = `task copyAssets(type: Copy) { into 'src/debug/assets' }
project.afterEvaluate {
  packageDebugAssets.dependsOn copyAssets
  packageReleaseWithDevMenuAssets.dependsOn copyAssets
}
dependencies { implementation 'com.facebook.react:react-android' }`;
  const patched = patchDevMenuBuildGradle(source);
  expect(patched).toContain("tasks.matching { it.name in ['packageDebugAssets', 'packageReleaseWithDevMenuAssets'] }.configureEach");
  expect(patched).toContain("dependsOn tasks.named('copyAssets')");
  expect(patched).not.toContain('project.afterEvaluate');
  expect(patched).toContain("dependencies { implementation 'com.facebook.react:react-android' }");
  expect(patchDevMenuBuildGradle(patched)).toBe(patched);
  expect(() => patchDevMenuBuildGradle('new upstream implementation')).toThrow('asset tasks changed');
});

test('configures every source-built Android module before DSL finalization without dropping existing linker flags', () => {
  const source = "apply plugin: 'com.facebook.react.rootproject'\n";
  const patched = patchNativePageCompatibility(source);
  expect(patched).toContain(source.trim());
  expect(patched).toContain("['com.android.application', 'com.android.library']");
  expect(patched).toContain("getByName('androidComponents').finalizeDsl");
  expect(patched).toContain("androidDsl.ndkVersion = '27.1.12297006'");
  expect(patched).toContain('-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON');
  expect(patched).toContain('-Wl,-z,max-page-size=16384');
  expect(patched).toContain('-Wl,-z,common-page-size=16384');
  expect(patched).toContain('existing.substring(prefix.length())');
  expect(patched).toContain("excludes.add('**/libcrsqlite.so')");
  expect(patched).not.toContain('libexpo-sqlite.so');
  expect(patched.indexOf("getByName('androidComponents').finalizeDsl")).toBeLessThan(patched.indexOf(source.trim()));
  expect(patchNativePageCompatibility(patched)).toBe(patched);
  expect(() => patchNativePageCompatibility('// BEGIN Matter Expo 52 / RN 0.77 native page compatibility')).toThrow('block changed');
});

test('moves an existing late compatibility block before React Native eagerly evaluates the app', () => {
  const rootPlugin = 'apply plugin: "com.facebook.react.rootproject"';
  const base = `buildscript { dependencies { classpath('com.facebook.react:react-native-gradle-plugin') } }\n\n${rootPlugin}\n\nallprojects { repositories { google() } }\n`;
  const initial = patchNativePageCompatibility(base);
  const block = initial.slice(initial.indexOf('// BEGIN'), initial.indexOf('// END') + '// END Matter Expo 52 / RN 0.77 native page compatibility'.length);
  const late = base + '\n' + block + '\n';
  const corrected = patchNativePageCompatibility(late);
  expect(corrected.indexOf("excludes.add('**/libcrsqlite.so')")).toBeLessThan(corrected.indexOf(rootPlugin));
  expect(corrected.match(/BEGIN Matter/g)).toHaveLength(1);
  expect(corrected).toContain("allprojects { repositories { google() } }");
  expect(corrected).toContain("classpath('com.facebook.react:react-native-gradle-plugin')");
  expect(patchNativePageCompatibility(corrected)).toBe(corrected);
});

test('fails closed when the eager root plugin or marker structure changes', () => {
  expect(() => patchNativePageCompatibility('allprojects { repositories { google() } }')).toThrow('root plugin declaration changed');
  const rootPlugin = "apply plugin: 'com.facebook.react.rootproject'\n";
  expect(() => patchNativePageCompatibility(rootPlugin.repeat(2))).toThrow('root plugin declaration changed');
  const patched = patchNativePageCompatibility(rootPlugin);
  expect(() => patchNativePageCompatibility(patched + '// END Matter Expo 52 / RN 0.77 native page compatibility')).toThrow('block changed');
});

test('aligns the app HTTP dependency family and retains the selected release graph before native build', () => {
  const source = 'apply plugin: "com.facebook.react.rootproject"\n';
  const patched = patchNativePageCompatibility(source);
  expect(patched).toContain("dependencies.enforcedPlatform(\n                    'com.squareup.okhttp3:okhttp-bom:4.12.1'");
  expect(patched.indexOf('okhttp-bom:4.12.1')).toBeLessThan(patched.indexOf(source.trim()));
  expect(patched).toContain("if (androidPlugin == 'com.android.application')");
  expect(patched).toContain("tasks.register('writeMatterReleaseDependencies')");
  expect(patched).toContain("getByName('releaseRuntimeClasspath')");
  expect(patched).toContain('resolution.allComponents');
  expect(patched).toContain('org.gradle.api.artifacts.component.ModuleComponentIdentifier');
  expect(patched).toContain('UnresolvedDependencyResult');
  expect(patched).toContain("reports/matter/release-runtime-dependencies.json");
  expect(patched).not.toContain('sslSocketFactory');
  expect(patched).not.toContain('hostnameVerifier');
  expect(patchNativePageCompatibility(patched)).toBe(patched);
});

test('uses the 16 KiB-capable bundled barcode model and fails closed on dependency drift', () => {
  const source = 'implementation "com.google.mlkit:barcode-scanning:17.2.0"\nimplementation "androidx.camera:camera-core:1.4.1"';
  const patched = patchCameraBarcodeDependency(source);
  expect(patched).toBe(source.replace('barcode-scanning:17.2.0', 'barcode-scanning:17.3.0'));
  expect(patched).not.toContain('play-services-mlkit');
  expect(patchCameraBarcodeDependency(patched)).toBe(patched);
  expect(() => patchCameraBarcodeDependency(source.replace('17.2.0', '19.0.0'))).toThrow('dependency changed');
});
