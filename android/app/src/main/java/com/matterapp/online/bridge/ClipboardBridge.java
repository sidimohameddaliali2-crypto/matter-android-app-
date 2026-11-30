package com.matterapp.online.bridge;

import android.content.ClipData;
import android.content.ClipboardManager;

import com.matterapp.online.MatterActivity;

public final class ClipboardBridge {
    private ClipboardBridge() {
    }

    public static boolean copy(String text) {
        try {
            if (text == null) {
                return false;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            ClipboardManager clipboard = activity.getSystemService(ClipboardManager.class);
            if (clipboard == null) {
                return false;
            }
            clipboard.setPrimaryClip(ClipData.newPlainText("text", text));
            return true;
        } catch (Exception ex) {
            return false;
        }
    }
}
