const fs = require('fs');
const path = require('path');
const { withDangerousMod } = require('@expo/config-plugins');

const CAMERA_VERSION = '58.0.14';
const marker = '// Matter: release only this view and detach its camera observer.';

// SDK 58 already copies camera bytes without boxing and closes the barcode
// analyzer. Retain only the view-ownership safeguard still missing upstream.
function patchCameraLifecycle(source) {
  if (source.includes(marker)) return source;
  const observerStart = source.indexOf('  private fun observeCameraState(cameraInfo: CameraInfo) {');
  const observerEnd = source.indexOf('  @OptIn(ExperimentalCamera2Interop::class)', observerStart);
  const bind = 'camera = cameraProvider.bindToLifecycle(currentActivity, cameraSelector, useCases)';
  const unbind = /^([ \t]*)cameraProvider(\?)?\.unbindAll\(\)$/gm;
  const unbinds = [...source.matchAll(unbind)];
  const cleanup = '    cancelCoroutineScope()\n    cameraProvider?.unbindAll()\n    releaseBarcodeAnalyzer()';
  if (observerStart < 0 || observerEnd < 0 || source.split(bind).length !== 2 ||
      unbinds.length !== 3 || !source.includes(cleanup)) {
    throw new Error('Expo camera lifecycle changed. Review the SDK 58 ownership patch before building.');
  }
  source = source.slice(0, observerStart) + `  ${marker}
  private var ownedUseCases = emptyList<androidx.camera.core.UseCase>()
  private var observedCameraInfo: CameraInfo? = null
  private var cameraStateObserver: androidx.lifecycle.Observer<CameraState>? = null

  private fun detachCameraObserver() {
    cameraStateObserver?.let { observedCameraInfo?.cameraState?.removeObserver(it) }
    cameraStateObserver = null
    observedCameraInfo = null
  }

  private fun observeCameraState(cameraInfo: CameraInfo) {
    detachCameraObserver()
    val observer = androidx.lifecycle.Observer<CameraState> {
      if (it.type == CameraState.Type.OPEN) {
        onCameraReady(Unit)
        setTorchEnabled(enableTorch)
      }
    }
    observedCameraInfo = cameraInfo
    cameraStateObserver = observer
    cameraInfo.cameraState.observe(currentActivity, observer)
  }

` + source.slice(observerEnd);
  source = source.replace(unbind, (_match, indent, optional) =>
    `${indent}detachCameraObserver()\n${indent}cameraProvider${optional || ''}.unbind(*ownedUseCases.toTypedArray())\n${indent}ownedUseCases = emptyList()`
  );
  source = source.replace(bind, `${bind}\n    ownedUseCases = useCases.useCases.toList()`);
  return source.replace('    releaseBarcodeAnalyzer()\n    glSurfaceTexture?.release()',
    '    releaseBarcodeAnalyzer()\n    imageAnalysisUseCase = null\n    imageCaptureUseCase = null\n    camera = null\n    glSurfaceTexture?.release()');
}

function applyCameraPatch(projectRoot) {
  const manifestPath = require.resolve('expo-camera/package.json', { paths: [projectRoot] });
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.version !== CAMERA_VERSION) {
    throw new Error(`Camera ownership patch was reviewed with expo-camera ${CAMERA_VERSION}. Review it before changing the package.`);
  }
  const file = path.join(path.dirname(manifestPath), 'android/src/main/java/expo/modules/camera/ExpoCameraView.kt');
  const source = fs.readFileSync(file, 'utf8');
  const patched = patchCameraLifecycle(source);
  if (patched !== source) fs.writeFileSync(file, patched);
}

module.exports = config => withDangerousMod(config, ['android', async config => {
  applyCameraPatch(config.modRequest.projectRoot);
  return config;
}]);
module.exports.patchCameraLifecycle = patchCameraLifecycle;
module.exports.applyCameraPatch = applyCameraPatch;
module.exports.CAMERA_VERSION = CAMERA_VERSION;
if (require.main === module) applyCameraPatch(path.resolve(__dirname, '..'));
