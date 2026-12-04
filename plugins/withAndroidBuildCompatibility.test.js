const { patchProjectBuildGradle, patchWrapperProperties, patchDevMenuBuildGradle } = require('./withAndroidBuildCompatibility');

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
