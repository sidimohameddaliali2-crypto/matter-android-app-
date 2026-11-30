package com.matterapp.online.bridge;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import com.matterapp.online.MatterActivity;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Inserts a JPEG through MediaStore. API 29+ uses IS_PENDING and does not
 * request a broad storage permission. API 26–28 may fail without
 * WRITE_EXTERNAL_STORAGE; that permission is not requested.
 */
public final class PhotoBridge {
    private PhotoBridge() {
    }

    public static boolean saveToGallery(String path) {
        Uri uri = null;
        ContentResolver resolver = null;
        try {
            if (path == null) {
                return false;
            }
            MatterActivity activity = MatterActivity.getInstance();
            if (activity == null) {
                return false;
            }
            File source = new File(path);
            if (!source.isFile()) {
                return false;
            }
            resolver = activity.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, "proof-" + System.currentTimeMillis() + ".jpg");
            values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
            if (Build.VERSION.SDK_INT >= 29) {
                values.put(
                        MediaStore.Images.Media.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/Delivery Driver");
                values.put(MediaStore.Images.Media.IS_PENDING, 1);
            }
            uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                return false;
            }
            try (InputStream in = new FileInputStream(source);
                 OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) {
                    resolver.delete(uri, null, null);
                    return false;
                }
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) >= 0) {
                    if (read > 0) {
                        out.write(buffer, 0, read);
                    }
                }
            }
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Images.Media.IS_PENDING, 0);
                resolver.update(uri, done, null, null);
            }
            return true;
        } catch (Exception ex) {
            if (uri != null && resolver != null) {
                try {
                    resolver.delete(uri, null, null);
                } catch (Exception ignored) {
                }
            }
            return false;
        }
    }
}
