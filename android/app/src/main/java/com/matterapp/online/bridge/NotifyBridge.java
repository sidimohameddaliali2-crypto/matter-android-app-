package com.matterapp.online.bridge;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;

import com.matterapp.online.MatterActivity;
import com.matterapp.online.R;

import org.json.JSONObject;

import java.util.ArrayDeque;

/**
 * Local notifications only. There is no Firebase Cloud Messaging in this
 * project: the old app used Expo push tokens, and google-services.json is not
 * in the repo. {@link #currentToken()} stays empty until {@link #setToken}
 * is called. FCM is a known gap.
 */
public final class NotifyBridge {
    public static final String CHANNEL_ID = "deliveries";
    public static final String ACTION_TAP = "com.matterapp.online.NOTIFICATION_TAP";
    public static final String EXTRA_ID = "id";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String EXTRA_TYPE = "type";
    public static final String EXTRA_DELIVERY_ID = "deliveryId";
    public static final String EXTRA_COUNT = "count";

    private static final int NOTIFICATION_ID = 1001;
    private static final int PENDING_REQUEST = 1001;
    private static final int MAX_TAPS = 8;
    private static final long[] VIBRATION = {0L, 250L, 250L, 250L};
    private static final int ACCENT = 0xFF050F2B;

    private static final Object TAP_LOCK = new Object();
    private static final ArrayDeque<String> TAPS = new ArrayDeque<>();
    private static volatile String token = "";

    private NotifyBridge() {
    }

    public static void ensureChannel() {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return;
            }
            NotificationManager manager = activity.getSystemService(NotificationManager.class);
            if (manager == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Delivery Assignments",
                    NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("New delivery assignments");
            channel.enableVibration(true);
            channel.setVibrationPattern(VIBRATION);
            AudioAttributes audio = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            channel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), audio);
            manager.createNotificationChannel(channel);
        } catch (Exception ignored) {
        }
    }

    /** POST_NOTIFICATIONS on API 33+. Older releases return true. */
    public static boolean requestPermission() {
        try {
            ensureChannel();
            if (Build.VERSION.SDK_INT < 33) {
                return true;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            boolean granted = activity.isGranted(Manifest.permission.POST_NOTIFICATIONS);
            if (!granted) {
                activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS});
            }
            return granted;
        } catch (Exception ex) {
            return false;
        }
    }

    /**
     * Posts a local notification. {@code deliveryId} in the tap payload is empty.
     * Tap extras: id, title, body, type, deliveryId, count.
     */
    public static boolean showLocal(String title, String body, String type, int count) {
        try {
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            if (Build.VERSION.SDK_INT >= 33
                    && !activity.isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
                return false;
            }
            ensureChannel();
            NotificationManager manager = activity.getSystemService(NotificationManager.class);
            if (manager == null) {
                return false;
            }
            String safeTitle = title == null ? "" : title;
            String safeBody = body == null ? "" : body;
            String safeType = type == null ? "" : type;
            String id = Long.toString(System.currentTimeMillis());
            Intent intent = new Intent(activity, MatterActivity.class);
            intent.setAction(ACTION_TAP);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            intent.putExtra(EXTRA_ID, id);
            intent.putExtra(EXTRA_TITLE, safeTitle);
            intent.putExtra(EXTRA_BODY, safeBody);
            intent.putExtra(EXTRA_TYPE, safeType);
            intent.putExtra(EXTRA_DELIVERY_ID, "");
            intent.putExtra(EXTRA_COUNT, count);
            PendingIntent pending = PendingIntent.getActivity(
                    activity,
                    PENDING_REQUEST,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification notification = new Notification.Builder(activity, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_matter)
                    .setContentTitle(safeTitle)
                    .setContentText(safeBody)
                    .setColor(ACCENT)
                    .setAutoCancel(true)
                    .setCategory(Notification.CATEGORY_STATUS)
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setNumber(count)
                    .setContentIntent(pending)
                    .build();
            manager.notify(NOTIFICATION_ID, notification);
            return true;
        } catch (Exception ex) {
            return false;
        }
    }

    public static void captureIntent(Intent intent) {
        try {
            if (intent == null) {
                return;
            }
            if (!ACTION_TAP.equals(intent.getAction()) && !intent.hasExtra(EXTRA_TYPE)) {
                return;
            }
            JSONObject json = new JSONObject();
            json.put(EXTRA_ID, extra(intent, EXTRA_ID));
            json.put(EXTRA_TITLE, extra(intent, EXTRA_TITLE));
            json.put(EXTRA_BODY, extra(intent, EXTRA_BODY));
            json.put(EXTRA_TYPE, extra(intent, EXTRA_TYPE));
            json.put(EXTRA_DELIVERY_ID, extra(intent, EXTRA_DELIVERY_ID));
            json.put(EXTRA_COUNT, intent.getIntExtra(EXTRA_COUNT, 0));
            intent.setAction(null);
            intent.removeExtra(EXTRA_ID);
            intent.removeExtra(EXTRA_TITLE);
            intent.removeExtra(EXTRA_BODY);
            intent.removeExtra(EXTRA_TYPE);
            intent.removeExtra(EXTRA_DELIVERY_ID);
            intent.removeExtra(EXTRA_COUNT);
            synchronized (TAP_LOCK) {
                TAPS.addLast(json.toString());
                while (TAPS.size() > MAX_TAPS) {
                    TAPS.removeFirst();
                }
            }
        } catch (Exception ignored) {
        }
    }

    /** One pending tap JSON, or null. */
    public static String pollTap() {
        try {
            synchronized (TAP_LOCK) {
                return TAPS.pollFirst();
            }
        } catch (Exception ex) {
            return null;
        }
    }

    public static String currentToken() {
        String value = token;
        return value == null ? "" : value;
    }

    public static void setToken(String value) {
        token = value == null ? "" : value;
    }

    private static String extra(Intent intent, String key) {
        String value = intent.getStringExtra(key);
        return value == null ? "" : value;
    }
}
