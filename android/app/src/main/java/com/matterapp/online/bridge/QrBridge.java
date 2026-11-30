package com.matterapp.online.bridge;

import android.Manifest;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Log;
import android.util.Size;
import android.view.Surface;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.matterapp.online.MatterActivity;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.EnumSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Camera2 YUV frames near 640x480, at most two decodes a second.
 * The old expo-camera path boxed every plane into {@code List<Byte>} and leaked.
 * This copies the Y plane once into a reused {@code byte[]} and does not decode
 * a full-resolution analysis stream.
 */
public final class QrBridge {
    private static final String TAG = "QrBridge";
    private static final long OPEN_TIMEOUT_MS = 4000L;
    private static final long DECODE_INTERVAL_MS = 500L;
    private static final Object GATE = new Object();
    private static final Object CODE = new Object();

    private static final MultiFormatReader READER = new MultiFormatReader();

    static {
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, EnumSet.of(BarcodeFormat.QR_CODE));
        READER.setHints(hints);
    }

    private static byte[] yBuffer = new byte[0];
    private static String pending;
    private static String lastDelivered;
    private static long lastDecodeMs;
    private static volatile boolean torchOn;
    private static volatile boolean run;
    private static int openGeneration;
    private static boolean flashUnit;

    private static volatile CameraDevice device;
    private static volatile CameraCaptureSession session;
    private static volatile ImageReader reader;
    private static volatile Surface preview;
    private static SurfaceTexture texture;
    private static HandlerThread cameraThread;
    private static volatile Handler cameraHandler;

    private QrBridge() {
    }

    /** Opens the back camera. May block until the session is up or the timeout hits. */
    public static boolean start() {
        synchronized (GATE) {
            releaseCamera();
            synchronized (CODE) {
                lastDelivered = null;
                pending = null;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null || !activity.isGranted(Manifest.permission.CAMERA)) {
                return false;
            }
            run = true;
            final int generation = openGeneration;
            HandlerThread thread = new HandlerThread("matter-qr");
            thread.start();
            cameraThread = thread;
            cameraHandler = new Handler(thread.getLooper());
            try {
                if (!openAndStream(activity, cameraHandler, generation)) {
                    releaseCamera();
                    return false;
                }
                return run;
            } catch (Exception ex) {
                Log.w(TAG, "start", ex);
                releaseCamera();
                return false;
            }
        }
    }

    public static void stop() {
        synchronized (GATE) {
            releaseCamera();
        }
    }

    /** The last new code once, then null. The same code is not repeated. */
    public static String pollCode() {
        try {
            synchronized (CODE) {
                String code = pending;
                pending = null;
                return code;
            }
        } catch (Exception ex) {
            return null;
        }
    }

    /** Best-effort. No-op when the session is closed; the flag applies on the next start. */
    public static void setTorch(boolean on) {
        torchOn = on;
        Handler handler = cameraHandler;
        if (handler != null) {
            handler.post(QrBridge::applyTorch);
        }
    }

    private static boolean openAndStream(MatterActivity activity, Handler handler, int generation)
            throws Exception {
        CameraManager manager = activity.getSystemService(CameraManager.class);
        if (manager == null) {
            return false;
        }
        String cameraId = backCameraId(manager);
        if (cameraId == null) {
            return false;
        }
        CameraCharacteristics characteristics = manager.getCameraCharacteristics(cameraId);
        Boolean flash = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
        flashUnit = Boolean.TRUE.equals(flash);
        Size size = analysisSize(characteristics);
        if (size == null) {
            return false;
        }
        ImageReader localReader = ImageReader.newInstance(
                size.getWidth(), size.getHeight(), ImageFormat.YUV_420_888, 2);
        reader = localReader;
        localReader.setOnImageAvailableListener(imageReader -> onFrame(imageReader), handler);

        // Off-screen target. Some HALs do not deliver YUV unless a preview surface is configured.
        SurfaceTexture localTexture = new SurfaceTexture(false);
        localTexture.setDefaultBufferSize(size.getWidth(), size.getHeight());
        texture = localTexture;
        preview = new Surface(localTexture);

        long deadline = SystemClock.elapsedRealtime() + OPEN_TIMEOUT_MS;
        CountDownLatch opened = new CountDownLatch(1);
        openCamera(manager, cameraId, new CameraDevice.StateCallback() {
            @Override
            public void onOpened(CameraDevice camera) {
                if (!run || generation != openGeneration) {
                    camera.close();
                    opened.countDown();
                    return;
                }
                device = camera;
                opened.countDown();
            }

            @Override
            public void onDisconnected(CameraDevice camera) {
                camera.close();
                opened.countDown();
            }

            @Override
            public void onError(CameraDevice camera, int error) {
                camera.close();
                opened.countDown();
            }
        }, handler);
        if (!opened.await(remaining(deadline), TimeUnit.MILLISECONDS) || device == null || !run) {
            return false;
        }

        CountDownLatch configured = new CountDownLatch(1);
        CameraCaptureSession.StateCallback callback = new CameraCaptureSession.StateCallback() {
            @Override
            public void onConfigured(CameraCaptureSession captureSession) {
                session = captureSession;
                try {
                    captureSession.setRepeatingRequest(previewRequest(), null, handler);
                } catch (Exception ex) {
                    session = null;
                    Log.w(TAG, "repeating request", ex);
                }
                configured.countDown();
            }

            @Override
            public void onConfigureFailed(CameraCaptureSession captureSession) {
                configured.countDown();
            }
        };
        List<Surface> surfaces = new ArrayList<>();
        surfaces.add(preview);
        surfaces.add(localReader.getSurface());
        createSession(device, surfaces, callback, handler);
        return configured.await(remaining(deadline), TimeUnit.MILLISECONDS) && session != null && run;
    }

    private static void onFrame(ImageReader imageReader) {
        Image image = null;
        try {
            image = imageReader.acquireLatestImage();
            if (image == null || !run) {
                return;
            }
            long now = SystemClock.elapsedRealtime();
            if (now - lastDecodeMs < DECODE_INTERVAL_MS) {
                return;
            }
            lastDecodeMs = now;
            int width = image.getWidth();
            int height = image.getHeight();
            byte[] luma = copyY(image);
            image.close();
            image = null;
            if (luma == null) {
                return;
            }
            decode(luma, width, height);
        } catch (Exception ignored) {
        } finally {
            if (image != null) {
                image.close();
            }
        }
    }

    /** One reused buffer. U and V are not copied. */
    private static byte[] copyY(Image image) {
        if (image.getPlanes().length == 0) {
            return null;
        }
        Image.Plane plane = image.getPlanes()[0];
        ByteBuffer y = plane.getBuffer().duplicate();
        int width = image.getWidth();
        int height = image.getHeight();
        int need = width * height;
        if (need <= 0) {
            return null;
        }
        if (yBuffer.length < need) {
            yBuffer = new byte[need];
        }
        int rowStride = plane.getRowStride();
        int pixelStride = plane.getPixelStride();
        if (pixelStride == 1 && rowStride == width) {
            if (y.remaining() < need) {
                return null;
            }
            y.get(yBuffer, 0, need);
            return yBuffer;
        }
        int pos = 0;
        int limit = y.limit();
        for (int row = 0; row < height; row++) {
            int rowStart = row * rowStride;
            for (int col = 0; col < width; col++) {
                int index = rowStart + col * pixelStride;
                if (index >= limit) {
                    return null;
                }
                yBuffer[pos++] = y.get(index);
            }
        }
        return yBuffer;
    }

    private static void decode(byte[] luma, int width, int height) {
        try {
            PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(
                    luma, width, height, 0, 0, width, height, false);
            Result result = READER.decodeWithState(new BinaryBitmap(new HybridBinarizer(source)));
            if (result == null || result.getText() == null || result.getText().isEmpty()) {
                return;
            }
            String text = result.getText();
            synchronized (CODE) {
                if (text.equals(lastDelivered)) {
                    return;
                }
                lastDelivered = text;
                pending = text;
            }
        } catch (ReaderException ignored) {
        } catch (Exception ignored) {
        } finally {
            READER.reset();
        }
    }

    private static void applyTorch() {
        try {
            CameraCaptureSession localSession = session;
            if (localSession == null || device == null) {
                return;
            }
            localSession.setRepeatingRequest(previewRequest(), null, cameraHandler);
        } catch (Exception ignored) {
        }
    }

    private static CaptureRequest previewRequest() throws CameraAccessException {
        CameraDevice localDevice = device;
        ImageReader localReader = reader;
        if (localDevice == null || localReader == null) {
            throw new CameraAccessException(CameraAccessException.CAMERA_ERROR, "camera closed");
        }
        CaptureRequest.Builder builder = localDevice.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
        builder.addTarget(localReader.getSurface());
        Surface localPreview = preview;
        if (localPreview != null && localPreview.isValid()) {
            builder.addTarget(localPreview);
        }
        builder.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
        builder.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
        if (torchOn && flashUnit) {
            builder.set(CaptureRequest.FLASH_MODE, CameraMetadata.FLASH_MODE_TORCH);
        } else {
            builder.set(CaptureRequest.FLASH_MODE, CameraMetadata.FLASH_MODE_OFF);
        }
        return builder.build();
    }

    private static void releaseCamera() {
        run = false;
        openGeneration++;
        CameraCaptureSession localSession = session;
        CameraDevice localDevice = device;
        ImageReader localReader = reader;
        Surface localPreview = preview;
        SurfaceTexture localTexture = texture;
        HandlerThread thread = cameraThread;
        session = null;
        device = null;
        reader = null;
        preview = null;
        texture = null;
        cameraThread = null;
        cameraHandler = null;
        close(localSession);
        close(localDevice);
        if (localReader != null) {
            try {
                localReader.close();
            } catch (Exception ignored) {
            }
        }
        if (localPreview != null) {
            localPreview.release();
        }
        if (localTexture != null) {
            localTexture.release();
        }
        if (thread != null) {
            thread.quitSafely();
            try {
                thread.join(500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static void close(CameraCaptureSession value) {
        if (value == null) {
            return;
        }
        try {
            value.close();
        } catch (Exception ignored) {
        }
    }

    private static void close(CameraDevice value) {
        if (value == null) {
            return;
        }
        try {
            value.close();
        } catch (Exception ignored) {
        }
    }

    private static void openCamera(
            CameraManager manager,
            String cameraId,
            CameraDevice.StateCallback callback,
            Handler handler) throws CameraAccessException {
        if (Build.VERSION.SDK_INT >= 28) {
            manager.openCamera(cameraId, command -> handler.post(command), callback);
        } else {
            openCameraLegacy(manager, cameraId, callback, handler);
        }
    }

    @SuppressWarnings("deprecation")
    private static void openCameraLegacy(
            CameraManager manager,
            String cameraId,
            CameraDevice.StateCallback callback,
            Handler handler) throws CameraAccessException {
        manager.openCamera(cameraId, callback, handler);
    }

    private static void createSession(
            CameraDevice camera,
            List<Surface> surfaces,
            CameraCaptureSession.StateCallback callback,
            Handler handler) throws CameraAccessException {
        if (Build.VERSION.SDK_INT >= 28) {
            ArrayList<OutputConfiguration> outputs = new ArrayList<>();
            for (Surface surface : surfaces) {
                outputs.add(new OutputConfiguration(surface));
            }
            camera.createCaptureSession(new SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR,
                    outputs,
                    command -> handler.post(command),
                    callback));
        } else {
            createSessionLegacy(camera, surfaces, callback, handler);
        }
    }

    @SuppressWarnings("deprecation")
    private static void createSessionLegacy(
            CameraDevice camera,
            List<Surface> surfaces,
            CameraCaptureSession.StateCallback callback,
            Handler handler) throws CameraAccessException {
        camera.createCaptureSession(surfaces, callback, handler);
    }

    private static String backCameraId(CameraManager manager) throws CameraAccessException {
        String fallback = null;
        for (String id : manager.getCameraIdList()) {
            if (fallback == null) {
                fallback = id;
            }
            Integer facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
            if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                return id;
            }
        }
        return fallback;
    }

    /** Closest YUV size to 640x480, so analysis is not a full-resolution frame. */
    private static Size analysisSize(CameraCharacteristics characteristics) {
        StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        if (map == null) {
            return null;
        }
        Size[] sizes = map.getOutputSizes(ImageFormat.YUV_420_888);
        if (sizes == null || sizes.length == 0) {
            return null;
        }
        Size best = null;
        long bestScore = Long.MAX_VALUE;
        long bestArea = Long.MAX_VALUE;
        for (Size size : sizes) {
            long score = Math.abs(size.getWidth() - 640L) + Math.abs(size.getHeight() - 480L);
            long area = (long) size.getWidth() * size.getHeight();
            if (score < bestScore || (score == bestScore && area < bestArea)) {
                best = size;
                bestScore = score;
                bestArea = area;
            }
        }
        return best;
    }

    private static long remaining(long deadline) {
        return Math.max(0L, deadline - SystemClock.elapsedRealtime());
    }
}
