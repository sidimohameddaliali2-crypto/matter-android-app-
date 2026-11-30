package com.matterapp.online;

import android.app.NativeActivity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Looper;
import android.util.Log;

import com.matterapp.online.bridge.CameraBridge;
import com.matterapp.online.bridge.LocationBridge;
import com.matterapp.online.bridge.NotifyBridge;
import com.matterapp.online.bridge.QrBridge;

import java.lang.ref.WeakReference;

/**
 * Host for libmatter_android.so.
 *
 * Slint 1.19.1 feature {@code backend-android-activity-06} enables
 * android-activity's {@code native-activity} glue, not {@code game-activity}.
 * The activity must be {@link NativeActivity} (or a subclass). NativeActivity
 * reads meta-data {@code android.app.lib_name} and dlopens
 * {@code libmatter_android.so}, which exports {@code ANativeActivity_onCreate}.
 * Do not call {@code System.loadLibrary}: GameActivity's JNI entry points are
 * not in this binary, and a second load is not how this backend starts.
 */
public class MatterActivity extends NativeActivity {
    private static final String TAG = "MatterActivity";
    public static final int REQUEST_PERMISSIONS = 41;

    private static WeakReference<MatterActivity> instance = new WeakReference<>(null);

    private final Object permissionLock = new Object();
    private String[] requestedPermissions = new String[0];
    private int[] grantResults = new int[0];

    public static MatterActivity getInstance() {
        return instance.get();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        instance = new WeakReference<>(this);
        LocationBridge.bind(this);
        // Queue a cold-start notification tap before native android_main runs.
        NotifyBridge.captureIntent(getIntent());
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        instance = new WeakReference<>(this);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        NotifyBridge.captureIntent(intent);
    }

    @Override
    protected void onDestroy() {
        // Stop sensors while this activity is still the instance. A permission
        // dialog pauses the activity, so this is onDestroy and not onPause.
        QrBridge.stop();
        CameraBridge.release();
        LocationBridge.stopWatch();
        if (instance.get() == this) {
            instance = new WeakReference<>(null);
        }
        super.onDestroy();
    }

    /** Framework {@code requestPermissions(String[], int)} with request code 41. */
    public void requestPermissions(String[] permissions) {
        if (permissions == null || permissions.length == 0) {
            return;
        }
        if (Looper.getMainLooper().isCurrentThread()) {
            requestOnUiThread(permissions);
        } else {
            runOnUiThread(() -> requestOnUiThread(permissions));
        }
    }

    private void requestOnUiThread(String[] permissions) {
        try {
            requestPermissions(permissions, REQUEST_PERMISSIONS);
        } catch (RuntimeException ex) {
            Log.w(TAG, "requestPermissions", ex);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_PERMISSIONS) {
            return;
        }
        synchronized (permissionLock) {
            requestedPermissions = permissions == null ? new String[0] : permissions.clone();
            this.grantResults = grantResults == null ? new int[0] : grantResults.clone();
        }
    }

    public boolean isGranted(String permission) {
        if (permission == null) {
            return false;
        }
        try {
            return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
        } catch (RuntimeException ex) {
            return false;
        }
    }
}
