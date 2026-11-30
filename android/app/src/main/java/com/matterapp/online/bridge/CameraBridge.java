package com.matterapp.online.bridge;

import android.Manifest;
import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageFormat;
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
import android.view.Display;
import android.view.Surface;
import android.view.WindowManager;

import com.matterapp.online.MatterActivity;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * One Camera2 still capture, then the device is closed. JPEG bytes are copied
 * into a reused buffer and written to cache/matter-capture.jpg. No static Bitmap.
 */
public final class CameraBridge {
    private static final String TAG = "CameraBridge";
    private static final long CAPTURE_TIMEOUT_MS = 5000L;
    private static final Object LOCK = new Object();

    private static byte[] jpegBytes = new byte[0];
    private static volatile int jpegLength;
    private static volatile int generation;
    private static volatile boolean torchOn;

    private static CameraDevice device;
    private static CameraCaptureSession session;
    private static ImageReader reader;
    private static HandlerThread cameraThread;

    private CameraBridge() {
    }

    /** Blocks the caller for up to 5s. Rust should call this off the UI thread. */
    public static String captureJpeg() {
        synchronized (LOCK) {
            final int gen = ++generation;
            jpegLength = 0;
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null || !activity.isGranted(Manifest.permission.CAMERA)) {
                return null;
            }
            HandlerThread thread = new HandlerThread("matter-camera");
            thread.start();
            cameraThread = thread;
            try {
                Handler handler = new Handler(thread.getLooper());
                long deadline = SystemClock.elapsedRealtime() + CAPTURE_TIMEOUT_MS;
                CameraManager manager = activity.getSystemService(CameraManager.class);
                if (manager == null) {
                    return null;
                }
                String cameraId = backCameraId(manager);
                if (cameraId == null) {
                    return null;
                }
                CameraCharacteristics characteristics = manager.getCameraCharacteristics(cameraId);
                Size size = jpegSize(characteristics);
                if (size == null) {
                    return null;
                }
                Boolean flash = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                boolean useTorch = torchOn && Boolean.TRUE.equals(flash);
                int orientation = jpegOrientation(activity, characteristics);

                ImageReader localReader = ImageReader.newInstance(
                        size.getWidth(), size.getHeight(), ImageFormat.JPEG, 1);
                reader = localReader;
                CountDownLatch captured = new CountDownLatch(1);
                localReader.setOnImageAvailableListener(imageReader -> {
                    Image image = null;
                    try {
                        if (gen != generation) {
                            return;
                        }
                        image = imageReader.acquireNextImage();
                        if (image == null) {
                            return;
                        }
                        ByteBuffer buffer = image.getPlanes()[0].getBuffer();
                        int length = buffer.remaining();
                        if (length <= 0 || gen != generation) {
                            return;
                        }
                        byte[] local = jpegBytes;
                        if (local.length < length) {
                            local = new byte[length];
                            jpegBytes = local;
                        }
                        buffer.get(local, 0, length);
                        jpegLength = length;
                    } catch (Exception ignored) {
                    } catch (OutOfMemoryError ignored) {
                    } finally {
                        if (image != null) {
                            image.close();
                        }
                        captured.countDown();
                    }
                }, handler);

                CountDownLatch opened = new CountDownLatch(1);
                AtomicReference<CameraDevice> openedDevice = new AtomicReference<>();
                openCamera(manager, cameraId, new CameraDevice.StateCallback() {
                    @Override
                    public void onOpened(CameraDevice camera) {
                        openedDevice.set(camera);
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
                if (!opened.await(remaining(deadline), TimeUnit.MILLISECONDS)) {
                    return null;
                }
                CameraDevice localDevice = openedDevice.get();
                if (localDevice == null || gen != generation) {
                    return null;
                }
                device = localDevice;

                CountDownLatch configured = new CountDownLatch(1);
                AtomicReference<CameraCaptureSession> configuredSession = new AtomicReference<>();
                CameraCaptureSession.StateCallback sessionCallback = new CameraCaptureSession.StateCallback() {
                    @Override
                    public void onConfigured(CameraCaptureSession captureSession) {
                        configuredSession.set(captureSession);
                        configured.countDown();
                    }

                    @Override
                    public void onConfigureFailed(CameraCaptureSession captureSession) {
                        configured.countDown();
                    }
                };
                createSession(localDevice, Collections.singletonList(localReader.getSurface()), sessionCallback, handler);
                if (!configured.await(remaining(deadline), TimeUnit.MILLISECONDS)) {
                    return null;
                }
                CameraCaptureSession localSession = configuredSession.get();
                if (localSession == null) {
                    return null;
                }
                session = localSession;

                CaptureRequest.Builder request = localDevice.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
                request.addTarget(localReader.getSurface());
                request.set(CaptureRequest.JPEG_ORIENTATION, orientation);
                request.set(CaptureRequest.JPEG_QUALITY, (byte) 90);
                if (useTorch) {
                    request.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
                    request.set(CaptureRequest.FLASH_MODE, CameraMetadata.FLASH_MODE_TORCH);
                }
                localSession.capture(request.build(), null, handler);
                if (!captured.await(remaining(deadline), TimeUnit.MILLISECONDS) || jpegLength <= 0 || gen != generation) {
                    return null;
                }
                File out = new File(activity.getCacheDir(), "matter-capture.jpg");
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(jpegBytes, 0, jpegLength);
                }
                return out.getAbsolutePath();
            } catch (Exception ex) {
                Log.w(TAG, "captureJpeg", ex);
                return null;
            } catch (OutOfMemoryError ex) {
                Log.w(TAG, "captureJpeg oom");
                return null;
            } finally {
                releaseLocked();
            }
        }
    }

    /**
     * Decode near {@code maxWidth} via inSampleSize (power of two), scale only if still wider,
     * write JPEG. Returns the file path, never a base64 string.
     */
    public static String compressProof(String source, String destDir, int maxWidth, int quality) {
        Bitmap decoded = null;
        Bitmap scaled = null;
        try {
            if (source == null || destDir == null) {
                return null;
            }
            if (maxWidth <= 0) {
                maxWidth = 1200;
            }
            if (quality < 0 || quality > 100) {
                quality = 75;
            }
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(source, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return null;
            }
            int sample = 1;
            while (sample > 0 && sample <= bounds.outWidth / 2 && bounds.outWidth / (sample * 2) >= maxWidth) {
                sample *= 2;
            }
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sample;
            decoded = BitmapFactory.decodeFile(source, options);
            if (decoded == null) {
                return null;
            }
            Bitmap target = decoded;
            if (decoded.getWidth() > maxWidth) {
                int height = (int) Math.max(1L, (long) decoded.getHeight() * maxWidth / decoded.getWidth());
                scaled = Bitmap.createScaledBitmap(decoded, maxWidth, height, true);
                target = scaled;
            }
            File dir = new File(destDir);
            if (!dir.isDirectory() && !dir.mkdirs()) {
                return null;
            }
            File out = new File(dir, System.currentTimeMillis() + ".jpg");
            try (FileOutputStream fos = new FileOutputStream(out)) {
                if (!target.compress(Bitmap.CompressFormat.JPEG, quality, fos)) {
                    out.delete();
                    return null;
                }
            }
            return out.getAbsolutePath();
        } catch (Exception ex) {
            return null;
        } catch (OutOfMemoryError ex) {
            return null;
        } finally {
            if (scaled != null && scaled != decoded) {
                scaled.recycle();
            }
            if (decoded != null) {
                decoded.recycle();
            }
        }
    }

    /** Remembered for the next still capture. No-op while the camera is closed. */
    public static void setTorch(boolean on) {
        torchOn = on;
    }

    public static void release() {
        synchronized (LOCK) {
            releaseLocked();
        }
    }

    private static void releaseLocked() {
        generation++;
        CameraCaptureSession localSession = session;
        CameraDevice localDevice = device;
        ImageReader localReader = reader;
        HandlerThread thread = cameraThread;
        session = null;
        device = null;
        reader = null;
        cameraThread = null;
        close(localSession);
        close(localDevice);
        if (localReader != null) {
            try {
                localReader.close();
            } catch (Exception ignored) {
            }
        }
        if (thread != null) {
            thread.quitSafely();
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
            java.util.ArrayList<OutputConfiguration> outputs = new java.util.ArrayList<>();
            for (Surface surface : surfaces) {
                outputs.add(new OutputConfiguration(surface));
            }
            SessionConfiguration configuration = new SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR,
                    outputs,
                    command -> handler.post(command),
                    callback);
            camera.createCaptureSession(configuration);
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

    /** Smallest JPEG whose width is at least 1200px, otherwise the smallest size. */
    private static Size jpegSize(CameraCharacteristics characteristics) {
        StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        if (map == null) {
            return null;
        }
        Size[] sizes = map.getOutputSizes(ImageFormat.JPEG);
        if (sizes == null || sizes.length == 0) {
            return null;
        }
        Size modest = null;
        long modestArea = Long.MAX_VALUE;
        Size smallest = null;
        long smallestArea = Long.MAX_VALUE;
        for (Size size : sizes) {
            long area = (long) size.getWidth() * size.getHeight();
            if (area <= 0L) {
                continue;
            }
            if (area < smallestArea) {
                smallest = size;
                smallestArea = area;
            }
            if (size.getWidth() >= 1200 && area < modestArea) {
                modest = size;
                modestArea = area;
            }
        }
        return modest != null ? modest : smallest;
    }

    private static int jpegOrientation(Activity activity, CameraCharacteristics characteristics) {
        Integer sensor = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION);
        int sensorOrientation = sensor == null ? 0 : sensor;
        int deviceDegrees = deviceDegrees(activity);
        Integer facing = characteristics.get(CameraCharacteristics.LENS_FACING);
        if (facing != null && facing == CameraCharacteristics.LENS_FACING_FRONT) {
            return (sensorOrientation + deviceDegrees) % 360;
        }
        return (sensorOrientation - deviceDegrees + 360) % 360;
    }

    private static int deviceDegrees(Activity activity) {
        int rotation = rotation(activity);
        if (rotation == Surface.ROTATION_90) {
            return 90;
        }
        if (rotation == Surface.ROTATION_180) {
            return 180;
        }
        if (rotation == Surface.ROTATION_270) {
            return 270;
        }
        return 0;
    }

    private static long remaining(long deadline) {
        return Math.max(0L, deadline - SystemClock.elapsedRealtime());
    }

    private static int rotation(Activity activity) {
        Display display;
        if (Build.VERSION.SDK_INT >= 30) {
            display = activity.getDisplay();
        } else {
            display = legacyDisplay(activity);
        }
        if (display == null) {
            return Surface.ROTATION_0;
        }
        return display.getRotation();
    }

    @SuppressWarnings("deprecation")
    private static Display legacyDisplay(Activity activity) {
        WindowManager windowManager = activity.getWindowManager();
        return windowManager == null ? null : windowManager.getDefaultDisplay();
    }
}
