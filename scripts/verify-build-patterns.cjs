#!/usr/bin/env node
// Exercise the real Expo/Sentry callers of the narrowly overridden build
// dependencies. These checks perform no uploads and use only temporary files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const projectRequire = createRequire(path.resolve(__dirname, '../package.json'));
const fingerprintManifest = projectRequire.resolve('@expo/fingerprint/package.json');
const sentryManifest = projectRequire.resolve('@sentry/bundler-plugins/package.json');
const fingerprintRequire = createRequire(fingerprintManifest);
const sentryRequire = createRequire(sentryManifest);
const globManifest = sentryRequire.resolve('glob/package.json');
const globRequire = createRequire(globManifest);
const fingerprint = require(path.join(path.dirname(fingerprintManifest), 'build/utils/Path.js'));
const { DEFAULT_IGNORE_PATHS } = require(path.join(path.dirname(fingerprintManifest), 'build/Options.js'));
const { globFiles } = require(path.join(path.dirname(sentryManifest), 'build/cjs/core/glob.js'));
const minimatch = fingerprintRequire('minimatch');

test('the actual parent packages resolve the reviewed compatible patches', () => {
  assert.equal(require(fingerprintManifest).version, '0.22.0', 'Review the fingerprint caller before changing its version');
  assert.equal(require(sentryManifest).version, '10.75.2', 'Review the Sentry caller before changing its version');
  assert.equal(fingerprintRequire('minimatch/package.json').version, '11.0.8');
  assert.equal(require(globManifest).version, '14.0.6');
  assert.equal(globRequire('minimatch/package.json').version, '11.0.8');
});

test('Expo still excludes generated native files and retains native source', () => {
  for (const [file, expected] of [
    ['android/app/build/outputs/app.apk', true],
    ['../node_modules/example/android/build/generated/thing.java', true],
    ['android/app/src/main/AndroidManifest.xml', false],
    ['android/gradlew.bat', true],
    ['ios/Pods/Example/file.m', true],
    ['ios/AppDelegate.swift', false],
    ['app.json', true],
    ['src/App.tsx', false],
  ]) assert.equal(fingerprint.isIgnoredPath(file, DEFAULT_IGNORE_PATHS), expected, file);
});

test('Expo keeps negated paths, appended ignores and directory traversal rules', () => {
  const objects = fingerprint.buildPathMatchObjects(['build/**/*', '!build/keep.js', 'assets/**']);
  assert.equal(fingerprint.isIgnoredPathWithMatchObjects('build/out.js', objects), true);
  assert.equal(fingerprint.isIgnoredPathWithMatchObjects('build/keep.js', objects), false);
  assert.equal(fingerprint.isIgnoredPathWithMatchObjects('src/App.tsx', objects), false);
  const directories = fingerprint.buildDirMatchObjects(objects);
  assert.equal(directories.some(item => item.pattern === 'build'), false, 'A directory containing a retained file must remain traversable');
  assert.equal(directories.some(item => item.pattern === 'assets'), true);
  fingerprint.appendIgnorePath(objects, '**/.private.*');
  assert.equal(fingerprint.isIgnoredPathWithMatchObjects('src/.private.ts', objects), true);
  assert.equal(fingerprint.isIgnoredPath('src/nested/a.test.js', ['src/**/*.test.js']), true);
  assert.equal(fingerprint.isIgnoredPath('src/nested/a.tsx', ['src/**/*.{js,tsx}']), true);
});

test('Sentry finds absolute source-map files while honoring ignores and hidden files', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'matter-sentry-glob-'));
  const names = ['bundle.js', 'bundle.js.map', 'keep.js', 'nested/chunk.js', 'nested/chunk.js.map',
    'nested/ignore.js', 'with space.js', '[literal].js', '!literal.js', '#literal.js', '.hidden.js'];
  try {
    for (const name of names) {
      const file = path.join(directory, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'synthetic build fixture\n');
    }
    const expected = selected => selected.map(name => path.join(directory, name)).sort();
    const all = await globFiles('**/*.{js,map}', { cwd: directory });
    assert.deepEqual(all.sort(), expected(names.filter(name => !name.startsWith('.'))));
    const filtered = await globFiles(['**/*.js', '**/*.map'], { cwd: directory, ignore: ['**/*.map', '**/ignore.js'] });
    assert.deepEqual(filtered.sort(), expected(names.filter(name => !name.startsWith('.') && !name.endsWith('.map') && !name.endsWith('ignore.js'))));
    const hidden = await globFiles('**/*.js', { cwd: directory, dot: true });
    assert.deepEqual(hidden.sort(), expected(names.filter(name => name.endsWith('.js'))));
    assert(all.every(file => path.isAbsolute(file) && fs.statSync(file).isFile()));
    // This previously amplified before the ignore-pattern limit was applied.
    const payload = Array.from({ length: 14 }, (_, index) => `**/../x${index}/y${index}`).join('/');
    await assert.rejects(() => globFiles('*', { cwd: directory, ignore: [payload] }), /too many patterns/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the patched escape API matches literal names without widening the match', () => {
  for (const literal of ['!secret.txt', '#notes.md', 'x\\*{,}', 'x{a,b}']) {
    const escaped = minimatch.escape(literal, { magicalBraces: true });
    assert.equal(minimatch.minimatch(literal, escaped), true, literal);
    assert.equal(minimatch.minimatch('unrelated', escaped), false, literal);
  }
});
