const fs = require('fs');
const path = require('path');
const { patchCameraLifecycle, CAMERA_VERSION } = require('./withCameraLifecycle');

const source = `    cameraProvider.unbindAll()
    camera = cameraProvider.bindToLifecycle(currentActivity, cameraSelector, useCases)
  private fun observeCameraState(cameraInfo: CameraInfo) {
    cameraInfo.cameraState.observe(currentActivity) { }
  }
  @OptIn(ExperimentalCamera2Interop::class)
  fun pausePreview() {
    previewPaused = true
    cameraProvider?.unbindAll()
  }
  fun cleanupCamera() {
    orientationEventListener.disable()
    cancelCoroutineScope()
    cameraProvider?.unbindAll()
    releaseBarcodeAnalyzer()
    glSurfaceTexture?.release()
  }`;

test('recreate, pause and cleanup release only the use cases owned by this view', () => {
  const patched = patchCameraLifecycle(source);
  expect(patched.match(/unbind\(\*ownedUseCases.toTypedArray\(\)\)/g)).toHaveLength(3);
  expect(patched).not.toContain('unbindAll');
  expect(patched).toContain('ownedUseCases = useCases.useCases.toList()');
  expect(patched).toContain('cameraState?.removeObserver(it)');
  expect(patched.indexOf('detachCameraObserver()', patched.indexOf('cancelCoroutineScope()')))
    .toBeLessThan(patched.indexOf('releaseBarcodeAnalyzer()'));
  expect(patched).toContain('imageAnalysisUseCase = null');
  expect(patched).toContain('imageCaptureUseCase = null');
  expect(patched).toContain('camera = null');
  expect(patched).toContain('glSurfaceTexture?.release()');
  expect(patchCameraLifecycle(patched)).toBe(patched);
});

test('refuses drift in either cleanup or the number of global unbinds', () => {
  expect(() => patchCameraLifecycle(source.replace('cancelCoroutineScope()', 'differentCleanup()'))).toThrow('lifecycle changed');
  expect(() => patchCameraLifecycle(source.replace('cameraProvider.unbindAll()', 'differentBinding()'))).toThrow('lifecycle changed');
});

test('the installed SDK supplies bounded byte copying and the bundled offline barcode model', () => {
  const cameraRoot = path.dirname(require.resolve('expo-camera/package.json'));
  const manifest = JSON.parse(fs.readFileSync(path.join(cameraRoot, 'package.json'), 'utf8'));
  expect(manifest.version).toBe(CAMERA_VERSION);
  const analyzer = fs.readFileSync(path.join(cameraRoot, 'android/src/main/java/expo/modules/camera/analyzers/BarcodeAnalyzer.kt'), 'utf8');
  expect(analyzer).toContain('ByteArray(totalSize)');
  expect(analyzer).toContain('buffer.get(result, offset, size)');
  expect(analyzer).not.toContain('mutableListOf<Byte>');
  const gradle = fs.readFileSync(path.join(cameraRoot, 'android/build.gradle'), 'utf8');
  expect(gradle).toContain('com.google.mlkit:barcode-scanning:17.3.0');
});
