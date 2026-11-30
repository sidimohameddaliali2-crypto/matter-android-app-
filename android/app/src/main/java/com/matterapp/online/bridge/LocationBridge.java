package com.matterapp.online.bridge;

import android.Manifest;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;

import com.matterapp.online.MatterActivity;

/**
 * GPS and network fixes from {@link LocationManager}. Play Services (and its
 * fused provider) is intentionally absent, so this shell does not link GMS.
 * One listener is reused. Each returned fix is a single {@code double[3]}.
 */
public final class LocationBridge {
    private static final String[] PROVIDERS = {
            LocationManager.GPS_PROVIDER,
            LocationManager.NETWORK_PROVIDER
    };

    private static final Object STATE = new Object();
    private static Context appContext;
    private static HandlerThread watchThread;
    private static Handler watchHandler;
    private static Location latest;
    private static int generation;
    private static int deliveredGeneration;
    private static boolean watching;
    private static long watchIntervalMs;
    private static float watchMinDistanceM;

    // API 26's LocationListener has no default methods. Implement all four or
    // older devices throw AbstractMethodError when the provider status changes.
    private static final LocationListener LISTENER = new LocationListener() {
        @Override
        public void onLocationChanged(Location location) {
            if (location == null) {
                return;
            }
            synchronized (STATE) {
                latest = location;
                generation++;
                STATE.notifyAll();
            }
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onStatusChanged(String provider, int status, Bundle extras) {
        }

        @Override
        public void onProviderEnabled(String provider) {
        }

        @Override
        public void onProviderDisabled(String provider) {
        }
    };

    private LocationBridge() {
    }

    /** Keeps a context so stopWatch can unregister after the activity is gone. */
    public static void bind(Context context) {
        if (context != null) {
            appContext = context.getApplicationContext();
        }
    }

    /** Asks for fine (and coarse) location. Returns whether fine is already granted. */
    public static boolean requestPermission() {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            boolean fine = activity.isGranted(Manifest.permission.ACCESS_FINE_LOCATION);
            if (!fine) {
                activity.requestPermissions(new String[]{
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                });
            }
            return fine;
        } catch (Exception ex) {
            return false;
        }
    }

    public static boolean hasPermission() {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            return activity.isGranted(Manifest.permission.ACCESS_FINE_LOCATION)
                    || activity.isGranted(Manifest.permission.ACCESS_COARSE_LOCATION);
        } catch (Exception ex) {
            return false;
        }
    }

    /**
     * Fresh last-known fix (age &lt;= timeoutMs), else one update.
     * On the main looper this returns the newest last-known fix of any age, or null, and does not wait.
     * A background caller may block up to timeoutMs. Null means no fix.
     */
    public static double[] currentFix(long timeoutMs) {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null || !hasPermission()) {
                return null;
            }
            LocationManager manager = activity.getSystemService(LocationManager.class);
            if (manager == null) {
                return null;
            }
            if (Looper.getMainLooper().isCurrentThread()) {
                return toFix(lastKnown(manager));
            }
            Location known = lastKnown(manager);
            if (isFresh(known, timeoutMs)) {
                return toFix(known);
            }
            if (timeoutMs <= 0L || !anyProviderEnabled(manager)) {
                return null;
            }
            return awaitOneFix(manager, timeoutMs);
        } catch (Exception ex) {
            return null;
        }
    }

    public static boolean startWatch(long intervalMs, float minDistanceM) {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null || !hasPermission()) {
                return false;
            }
            LocationManager manager = activity.getSystemService(LocationManager.class);
            if (manager == null) {
                return false;
            }
            if (intervalMs < 0L) {
                intervalMs = 0L;
            }
            if (minDistanceM < 0f) {
                minDistanceM = 0f;
            }
            stopWatch();
            HandlerThread thread = new HandlerThread("matter-location");
            thread.start();
            Handler handler = new Handler(thread.getLooper());
            synchronized (STATE) {
                watchThread = thread;
                watchHandler = handler;
                watchIntervalMs = intervalMs;
                watchMinDistanceM = minDistanceM;
                watching = true;
            }
            if (request(manager, handler.getLooper(), intervalMs, minDistanceM) == 0) {
                stopWatch();
                return false;
            }
            return true;
        } catch (Exception ex) {
            stopWatch();
            return false;
        }
    }

    public static void stopWatch() {
        HandlerThread thread;
        synchronized (STATE) {
            watching = false;
            deliveredGeneration = generation;
            thread = watchThread;
            watchThread = null;
            watchHandler = null;
        }
        Context context = MatterActivity.getInstance();
        if (context == null) {
            context = appContext;
        }
        if (context != null) {
            LocationManager manager = context.getSystemService(LocationManager.class);
            removeUpdates(manager);
        }
        if (thread != null) {
            thread.quitSafely();
        }
    }

    /** Latest watch fix, or null. Bearing is negative when the provider omitted it. */
    public static double[] pollFix() {
        try {
            Location location;
            synchronized (STATE) {
                if (latest == null || generation == deliveredGeneration) {
                    return null;
                }
                deliveredGeneration = generation;
                location = latest;
            }
            return toFix(location);
        } catch (Exception ex) {
            return null;
        }
    }

    private static double[] awaitOneFix(LocationManager manager, long timeoutMs) {
        int startGen;
        Looper looper;
        HandlerThread temp = null;
        synchronized (STATE) {
            startGen = generation;
            looper = watchHandler == null ? null : watchHandler.getLooper();
        }
        if (looper == null) {
            temp = new HandlerThread("matter-location-once");
            temp.start();
            looper = temp.getLooper();
        }
        try {
            if (request(manager, looper, 0L, 0f) == 0) {
                return null;
            }
            synchronized (STATE) {
                long deadline = SystemClock.elapsedRealtime() + timeoutMs;
                while (generation == startGen) {
                    long remaining = deadline - SystemClock.elapsedRealtime();
                    if (remaining <= 0L) {
                        break;
                    }
                    STATE.wait(remaining);
                }
                if (generation == startGen || latest == null) {
                    return null;
                }
                return toFix(latest);
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            return null;
        } finally {
            try {
                boolean stillWatching;
                Handler handler;
                long interval;
                float distance;
                synchronized (STATE) {
                    stillWatching = watching;
                    handler = watchHandler;
                    interval = watchIntervalMs;
                    distance = watchMinDistanceM;
                }
                if (stillWatching && handler != null) {
                    request(manager, handler.getLooper(), interval, distance);
                } else if (!stillWatching) {
                    removeUpdates(manager);
                }
            } catch (Exception ignored) {
            }
            if (temp != null) {
                temp.quitSafely();
            }
        }
    }

    private static int request(LocationManager manager, Looper looper, long intervalMs, float minDistanceM) {
        if (manager == null || looper == null) {
            return 0;
        }
        int registered = 0;
        for (String provider : PROVIDERS) {
            if (!enabled(manager, provider)) {
                continue;
            }
            try {
                manager.requestLocationUpdates(provider, intervalMs, minDistanceM, LISTENER, looper);
                registered++;
            } catch (Exception ignored) {
            }
        }
        return registered;
    }

    private static void removeUpdates(LocationManager manager) {
        if (manager == null) {
            return;
        }
        try {
            manager.removeUpdates(LISTENER);
        } catch (Exception ignored) {
        }
    }

    private static Location lastKnown(LocationManager manager) {
        Location best = null;
        for (String provider : PROVIDERS) {
            try {
                best = newer(best, manager.getLastKnownLocation(provider));
            } catch (Exception ignored) {
            }
        }
        synchronized (STATE) {
            best = newer(best, latest);
        }
        return best;
    }

    private static boolean anyProviderEnabled(LocationManager manager) {
        for (String provider : PROVIDERS) {
            if (enabled(manager, provider)) {
                return true;
            }
        }
        return false;
    }

    private static boolean enabled(LocationManager manager, String provider) {
        try {
            return manager.isProviderEnabled(provider);
        } catch (Exception ex) {
            return false;
        }
    }

    private static boolean isFresh(Location location, long timeoutMs) {
        if (location == null || timeoutMs < 0L) {
            return false;
        }
        long age = ageMs(location);
        return age <= timeoutMs;
    }

    private static long ageMs(Location location) {
        long elapsed = location.getElapsedRealtimeNanos();
        if (elapsed > 0L) {
            return (SystemClock.elapsedRealtimeNanos() - elapsed) / 1000000L;
        }
        return System.currentTimeMillis() - location.getTime();
    }

    private static Location newer(Location a, Location b) {
        if (a == null) {
            return b;
        }
        if (b == null) {
            return a;
        }
        return a.getTime() >= b.getTime() ? a : b;
    }

    private static double[] toFix(Location location) {
        if (location == null) {
            return null;
        }
        double bearing = location.hasBearing() ? location.getBearing() : -1d;
        return new double[]{location.getLatitude(), location.getLongitude(), bearing};
    }
}
