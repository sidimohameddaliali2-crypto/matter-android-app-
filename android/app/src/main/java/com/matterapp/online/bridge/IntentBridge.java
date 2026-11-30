package com.matterapp.online.bridge;

import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import com.matterapp.online.MatterActivity;

/**
 * ACTION_VIEW for https links. Maps uses
 * {@code https://www.google.com/maps/search/?api=1&query=lat,lng}.
 * 2GIS uses {@code https://2gis.ae/search/...}. Rust builds the URL.
 */
public final class IntentBridge {
    private IntentBridge() {
    }

    public static boolean canOpen(String url) {
        try {
            Intent intent = viewIntent(url);
            if (intent == null) {
                return false;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            return resolves(activity.getPackageManager(), intent);
        } catch (Exception ex) {
            return false;
        }
    }

    public static boolean open(String url) {
        try {
            Intent intent = viewIntent(url);
            if (intent == null) {
                return false;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            if (!resolves(activity.getPackageManager(), intent)) {
                return false;
            }
            activity.startActivity(intent);
            return true;
        } catch (Exception ex) {
            return false;
        }
    }

    private static Intent viewIntent(String url) {
        if (url == null || url.isEmpty()) {
            return null;
        }
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        if (scheme == null) {
            return null;
        }
        if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) {
            return null;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return intent;
    }

    private static boolean resolves(PackageManager manager, Intent intent) {
        if (Build.VERSION.SDK_INT >= 33) {
            return manager.resolveActivity(
                    intent,
                    PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY)) != null;
        }
        return resolvesLegacy(manager, intent);
    }

    @SuppressWarnings("deprecation")
    private static boolean resolvesLegacy(PackageManager manager, Intent intent) {
        return manager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null;
    }
}
