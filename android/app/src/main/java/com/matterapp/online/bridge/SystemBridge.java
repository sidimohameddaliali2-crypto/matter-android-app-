package com.matterapp.online.bridge;

import android.os.VibrationEffect;
import android.os.Vibrator;

import com.matterapp.online.MatterActivity;

import java.io.File;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.TimeZone;

public final class SystemBridge {
    private SystemBridge() {
    }

    public static String filesDir() {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return null;
            }
            File dir = activity.getFilesDir();
            return dir == null ? null : dir.getAbsolutePath();
        } catch (Exception ex) {
            return null;
        }
    }

    /** Zero or negative uses a 40ms one-shot. */
    public static void vibrate(long milliseconds) {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return;
            }
            long duration = milliseconds <= 0L ? 40L : milliseconds;
            Vibrator vibrator = activity.getSystemService(Vibrator.class);
            if (vibrator == null || !vibrator.hasVibrator()) {
                return;
            }
            vibrator.vibrate(VibrationEffect.createOneShot(duration, VibrationEffect.DEFAULT_AMPLITUDE));
        } catch (Exception ignored) {
        }
    }

    public static int deviceOffsetMinutes() {
        try {
            int offsetMs = TimeZone.getDefault().getOffset(System.currentTimeMillis());
            return offsetMs / 60000;
        } catch (Exception ex) {
            return 0;
        }
    }

    public static int localHour() {
        try {
            return Calendar.getInstance().get(Calendar.HOUR_OF_DAY);
        } catch (Exception ex) {
            return -1;
        }
    }

    /** Returns true only when every permission is already granted. Missing ones are requested. */
    public static boolean requestPermissions(String[] permissions) {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null || permissions == null || permissions.length == 0) {
                return false;
            }
            ArrayList<String> needed = new ArrayList<>();
            boolean allGranted = true;
            for (String permission : permissions) {
                if (permission == null || permission.isEmpty()) {
                    continue;
                }
                needed.add(permission);
                if (!activity.isGranted(permission)) {
                    allGranted = false;
                }
            }
            if (needed.isEmpty()) {
                return false;
            }
            if (!allGranted) {
                activity.requestPermissions(needed.toArray(new String[0]));
            }
            return allGranted;
        } catch (Exception ex) {
            return false;
        }
    }
}
