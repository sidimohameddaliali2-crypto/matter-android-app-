const { patchReleaseChecks, verifyConfig, verifyWrapper } = require('./withAndroidReleaseChecks');
const source = 'buildscript { dependencies { classpath("com.android.tools.build:gradle") } }\napply plugin: "expo-root-project"\napply plugin: "com.facebook.react.rootproject"\n';
const config = () => ({ sdkVersion: '58.0.0', plugins: [['expo-build-properties', { android: { minSdkVersion: 24, compileSdkVersion: 37, targetSdkVersion: 36 } }]] });

test('keeps the supported native toolchain and registers checks before eager app evaluation', () => {
  const patched = patchReleaseChecks(source);
  expect(patched).toContain('classpath("com.android.tools.build:gradle")');
  expect(patched).toContain('apply plugin: "expo-root-project"');
  expect(patched.indexOf('okhttp-bom:4.12.1')).toBeLessThan(patched.indexOf('apply plugin: "com.facebook.react.rootproject"'));
  expect(patched).not.toContain('8.10.1');
  expect(patched).not.toContain('ndkVersion =');
  expect(patched).not.toContain('libcrsqlite');
  expect(patchReleaseChecks(patched)).toBe(patched);
});

test('retains actual selected external release modules and rejects unresolved dependencies', () => {
  const patched = patchReleaseChecks(source);
  expect(patched).toContain('dependencies.enforcedPlatform(');
  expect(patched).toContain("getByName('releaseRuntimeClasspath')");
  expect(patched).toContain('ModuleComponentIdentifier');
  expect(patched).toContain('UnresolvedDependencyResult');
  expect(patched).toContain("reports/matter/release-runtime-dependencies.json");
  expect(patched).toContain('if (!unresolved.isEmpty()) throw new GradleException');
  expect(patched).not.toContain('sslSocketFactory');
  expect(patched).not.toContain('hostnameVerifier');
});

test('opts all source libraries into flexible page sizes while preserving other linker flags', () => {
  const patched = patchReleaseChecks(source);
  expect(patched).toContain("['com.android.application', 'com.android.library']");
  expect(patched).toContain('finalizeDsl');
  expect(patched).toContain('-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON');
  expect(patched).toContain('existing.substring(prefix.length())');
  expect(patched).toContain('-Wl,-z,max-page-size=16384');
  expect(patched).toContain('-Wl,-z,common-page-size=16384');
});

test('refuses ambiguous generated root hooks or verification markers', () => {
  expect(() => patchReleaseChecks('different native template')).toThrow('declaration changed');
  expect(() => patchReleaseChecks(source + 'apply plugin: "com.facebook.react.rootproject"\n')).toThrow('declaration changed');
  expect(() => patchReleaseChecks(source + '// BEGIN Matter Android release verification')).toThrow('block changed');
});

test('retains the fleet Android floor and target while requiring the supported architecture', () => {
  expect(() => verifyConfig(config())).not.toThrow();
  for (const [field, value] of [['minSdkVersion', 26], ['minSdkVersion', 23], ['targetSdkVersion', 37], ['compileSdkVersion', 36]]) {
    const changed = config(); changed.plugins[0][1].android[field] = value;
    expect(() => verifyConfig(changed)).toThrow('minimum API 24');
  }
  expect(() => verifyConfig({ ...config(), newArchEnabled: false })).toThrow('New Architecture');
  expect(() => verifyConfig({ ...config(), android: { newArchEnabled: false } })).toThrow('New Architecture');
  expect(() => verifyConfig({ ...config(), sdkVersion: '59.0.0' })).toThrow('SDK 58');
});

test('authenticates the supported template wrapper without silently changing its version', () => {
  const wrapper = 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.4.1-bin.zip\nnetworkTimeout=10000\n';
  const checked = verifyWrapper(wrapper);
  expect(checked).toContain('distributionSha256Sum=2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb');
  expect(checked).toContain('networkTimeout=10000');
  expect(verifyWrapper(checked)).toBe(checked);
  expect(() => verifyWrapper(wrapper.replace('9.4.1', '9.4.2'))).toThrow('wrapper changed');
  expect(() => verifyWrapper(wrapper + 'distributionSha256Sum=wrong\n')).toThrow('checksum changed');
});
