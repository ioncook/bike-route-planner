package com.bikerouteplanner.app;

import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.annotation.AttrRes;
import androidx.annotation.ColorInt;
import com.getcapacitor.BridgeActivity;
import com.google.android.material.color.DynamicColors;
import com.google.android.material.color.MaterialColors;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static String pendingOpenFileJson = null;
    private static String pendingLocationJson = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        setTheme(R.style.AppTheme_NoActionBar);
        DynamicColors.applyIfAvailable(this);
        super.onCreate(savedInstanceState);

        if (getResources().getConfiguration().smallestScreenWidthDp < 600) {
            setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
        }

        if (Build.VERSION.SDK_INT < 35) {
            int surfaceColor = MaterialColors.getColor(
                this,
                com.google.android.material.R.attr.colorSurface,
                0xFF1E1E1E
            );
            getWindow().setStatusBarColor(surfaceColor);
            getWindow().setNavigationBarColor(surfaceColor);
        }
        int nightModeFlags = getResources().getConfiguration().uiMode
            & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
        boolean isNight = (nightModeFlags == android.content.res.Configuration.UI_MODE_NIGHT_YES);
        androidx.core.view.WindowInsetsControllerCompat insetsController =
            androidx.core.view.WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (insetsController != null) {
            insetsController.setAppearanceLightStatusBars(!isNight);
            insetsController.setAppearanceLightNavigationBars(!isNight);
        }

        // Request POST_NOTIFICATIONS runtime permission on Android 13+ (API 33+)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1001);
            }
        }

        handleIncomingIntent(getIntent());

        WebView webView = getBridge().getWebView();
        webView.addJavascriptInterface(new MaterialThemeBridge(this), "AndroidMaterialTheme");
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(android.content.Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (android.content.Intent.ACTION_VIEW.equals(action) || android.content.Intent.ACTION_SEND.equals(action)) {
            android.net.Uri uri = intent.getData();
            if (uri == null && intent.hasExtra(android.content.Intent.EXTRA_STREAM)) {
                uri = intent.getParcelableExtra(android.content.Intent.EXTRA_STREAM);
            }
            if (uri != null) {
                try {
                    String scheme = uri.getScheme();
                    if ("geo".equalsIgnoreCase(scheme)) {
                        handleGeoUri(uri);
                        return;
                    }

                    if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                        String host = uri.getHost();
                        if (host != null && (host.contains("maps.google") || host.contains("google.com") || host.contains("goo.gl") || host.contains("openstreetmap"))) {
                            handleMapUrl(uri);
                            return;
                        }
                    }

                    if ("file".equalsIgnoreCase(scheme) || "content".equalsIgnoreCase(scheme)) {
                        String fileName = resolveFileName(uri);
                        byte[] bytes = readUriBytes(uri);
                        if (bytes != null && bytes.length > 0) {
                            String base64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP);
                            JSONObject fileObj = new JSONObject();
                            fileObj.put("name", fileName != null ? fileName : "imported_route.gpx");
                            fileObj.put("base64", base64);
                            pendingOpenFileJson = fileObj.toString();

                            // If WebView is already active, notify immediately via JS event
                            runOnUiThread(() -> {
                                try {
                                    if (getBridge() != null && getBridge().getWebView() != null) {
                                        getBridge().getWebView().evaluateJavascript(
                                            "window.dispatchEvent(new CustomEvent('incomingRouteFile', { detail: " + pendingOpenFileJson + " }));",
                                            null
                                        );
                                    }
                                } catch (Exception ignored) {}
                            });
                        }
                    }
                } catch (Exception e) {
                    android.util.Log.e("BikePlannerIntent", "Failed to process incoming intent", e);
                }
            }
        }
    }

    private void handleGeoUri(android.net.Uri uri) {
        try {
            String ssp = uri.getSchemeSpecificPart();
            // Formats:
            // geo:lat,lng
            // geo:lat,lng?z=zoom
            // geo:0,0?q=lat,lng(label)
            // geo:0,0?q=address
            Double lat = null;
            Double lng = null;
            String query = null;

            if (ssp != null && ssp.contains("?")) {
                int qIdx = ssp.indexOf("?");
                String queryString = ssp.substring(qIdx + 1);
                String[] params = queryString.split("&");
                for (String param : params) {
                    String[] kv = param.split("=");
                    if (kv.length >= 2 && "q".equalsIgnoreCase(kv[0])) {
                        try {
                            query = java.net.URLDecoder.decode(kv[1], "UTF-8");
                        } catch (Exception e) {
                            query = kv[1];
                        }
                    }
                }
            }

            if (query != null && !query.isEmpty()) {
                // Check if query starts with lat,lng
                java.util.regex.Pattern coordPattern = java.util.regex.Pattern.compile("(-?\\d+\\.?\\d*)\\s*,\\s*(-?\\d+\\.?\\d*)");
                java.util.regex.Matcher m = coordPattern.matcher(query);
                if (m.find()) {
                    lat = Double.parseDouble(m.group(1));
                    lng = Double.parseDouble(m.group(2));
                }
            }

            if (lat == null && ssp != null) {
                String mainPart = ssp.split("\\?")[0];
                String[] parts = mainPart.split(",");
                if (parts.length >= 2) {
                    try {
                        double parsedLat = Double.parseDouble(parts[0].trim());
                        double parsedLng = Double.parseDouble(parts[1].trim());
                        if (parsedLat != 0.0 || parsedLng != 0.0) {
                            lat = parsedLat;
                            lng = parsedLng;
                        }
                    } catch (Exception ignored) {}
                }
            }

            dispatchLocationEvent(lat, lng, query);
        } catch (Exception e) {
            android.util.Log.e("BikePlannerGeo", "Error parsing geo URI: " + uri, e);
        }
    }

    private void handleMapUrl(android.net.Uri uri) {
        try {
            Double lat = null;
            Double lng = null;
            String query = uri.getQueryParameter("q");
            String ll = uri.getQueryParameter("ll");

            if (ll != null) {
                String[] parts = ll.split(",");
                if (parts.length >= 2) {
                    lat = Double.parseDouble(parts[0].trim());
                    lng = Double.parseDouble(parts[1].trim());
                }
            }

            if (lat == null && query != null) {
                java.util.regex.Pattern coordPattern = java.util.regex.Pattern.compile("(-?\\d+\\.?\\d*)\\s*,\\s*(-?\\d+\\.?\\d*)");
                java.util.regex.Matcher m = coordPattern.matcher(query);
                if (m.find()) {
                    lat = Double.parseDouble(m.group(1));
                    lng = Double.parseDouble(m.group(2));
                }
            }

            // Path pattern matching like /maps/place/lat,lng or @lat,lng,zoom
            if (lat == null) {
                String fullUrl = uri.toString();
                java.util.regex.Pattern atPattern = java.util.regex.Pattern.compile("@(-?\\d+\\.\\d+),(-?\\d+\\.\\d+)");
                java.util.regex.Matcher atMatcher = atPattern.matcher(fullUrl);
                if (atMatcher.find()) {
                    lat = Double.parseDouble(atMatcher.group(1));
                    lng = Double.parseDouble(atMatcher.group(2));
                }
            }

            dispatchLocationEvent(lat, lng, query);
        } catch (Exception e) {
            android.util.Log.e("BikePlannerMapUrl", "Error parsing map URL: " + uri, e);
        }
    }

    private void dispatchLocationEvent(Double lat, Double lng, String label) {
        try {
            JSONObject locObj = new JSONObject();
            if (lat != null && lng != null) {
                locObj.put("lat", lat);
                locObj.put("lng", lng);
            }
            if (label != null) {
                locObj.put("query", label);
            }
            pendingLocationJson = locObj.toString();

            runOnUiThread(() -> {
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('incomingLocationIntent', { detail: " + pendingLocationJson + " }));",
                            null
                        );
                    }
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private String resolveFileName(android.net.Uri uri) {
        String result = null;
        if ("content".equalsIgnoreCase(uri.getScheme())) {
            try (android.database.Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIndex = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME);
                    if (nameIndex >= 0) {
                        result = cursor.getString(nameIndex);
                    }
                }
            } catch (Exception ignored) {}
        }
        if (result == null) {
            String path = uri.getPath();
            if (path != null) {
                int cut = path.lastIndexOf('/');
                if (cut != -1) {
                    result = path.substring(cut + 1);
                }
            }
        }
        return result;
    }

    private byte[] readUriBytes(android.net.Uri uri) {
        try (java.io.InputStream is = getContentResolver().openInputStream(uri);
             java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream()) {
            if (is == null) return null;
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            return baos.toByteArray();
        } catch (Exception e) {
            android.util.Log.e("BikePlannerFileOpen", "Error reading Uri bytes: " + uri, e);
            return null;
        }
    }

    public static class MaterialThemeBridge {
        private final Context context;

        public MaterialThemeBridge(Context context) {
            this.context = context;
        }

        private String toHexColor(@ColorInt int color) {
            return String.format("#%06X", (0xFFFFFF & color));
        }

        @JavascriptInterface
        public String getPendingRouteFile() {
            return pendingOpenFileJson;
        }

        @JavascriptInterface
        public void clearPendingRouteFile() {
            pendingOpenFileJson = null;
        }

        @JavascriptInterface
        public String getPendingLocation() {
            return pendingLocationJson;
        }

        @JavascriptInterface
        public void clearPendingLocation() {
            pendingLocationJson = null;
        }

        @JavascriptInterface
        public void openMapLocation(double lat, double lng, String label) {
            try {
                String uriString = "geo:" + lat + "," + lng + "?q=" + lat + "," + lng;
                if (label != null && !label.trim().isEmpty()) {
                    uriString += "(" + android.net.Uri.encode(label.trim()) + ")";
                }
                android.net.Uri geoUri = android.net.Uri.parse(uriString);
                android.content.Intent mapIntent = new android.content.Intent(android.content.Intent.ACTION_VIEW, geoUri);
                android.content.Intent chooser = android.content.Intent.createChooser(mapIntent, "Open location with");
                chooser.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(chooser);
            } catch (Exception e) {
                android.util.Log.e("MaterialThemeBridge", "Could not open map chooser", e);
            }
        }

        @JavascriptInterface
        public String getDynamicColorsJson() {
            try {
                JSONObject json = new JSONObject();
                json.put("isDynamicAvailable", DynamicColors.isDynamicColorAvailable());

                String systemSeedColor = null;
                // Query secure settings for theme_customization_overlay_packages
                try {
                    String overlaySetting = android.provider.Settings.Secure.getString(
                        context.getContentResolver(),
                        "theme_customization_overlay_packages"
                    );
                    if (overlaySetting != null && !overlaySetting.isEmpty()) {
                        JSONObject overlayObj = new JSONObject(overlaySetting);
                        if (overlayObj.has("android.theme.customization.system_palette")) {
                            systemSeedColor = overlayObj.optString("android.theme.customization.system_palette");
                        } else if (overlayObj.has("android.theme.customization.accent_color")) {
                            systemSeedColor = overlayObj.optString("android.theme.customization.accent_color");
                        }
                    }
                } catch (Exception ignored) {}

                // Attempt to read system dynamic color palette directly (Android 12+)
                Integer sysAccent1_500 = getSystemColorByName("system_accent1_500");
                Integer sysAccent1_100 = getSystemColorByName("system_accent1_100");
                Integer sysAccent1_700 = getSystemColorByName("system_accent1_700");
                Integer sysAccent1_900 = getSystemColorByName("system_accent1_900");
                Integer sysNeutral1_10 = getSystemColorByName("system_neutral1_10");
                Integer sysNeutral1_50 = getSystemColorByName("system_neutral1_50");
                Integer sysNeutral1_100 = getSystemColorByName("system_neutral1_100");
                Integer sysNeutral1_700 = getSystemColorByName("system_neutral1_700");
                Integer sysNeutral1_800 = getSystemColorByName("system_neutral1_800");
                Integer sysNeutral1_900 = getSystemColorByName("system_neutral1_900");
                Integer sysNeutral2_100 = getSystemColorByName("system_neutral2_100");
                Integer sysNeutral2_200 = getSystemColorByName("system_neutral2_200");
                Integer sysNeutral2_500 = getSystemColorByName("system_neutral2_500");
                Integer sysNeutral2_700 = getSystemColorByName("system_neutral2_700");
                Integer sysNeutral2_800 = getSystemColorByName("system_neutral2_800");

                // Check night mode
                int nightModeFlags = context.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
                boolean isNight = nightModeFlags == android.content.res.Configuration.UI_MODE_NIGHT_YES;

                // Generate Material 3 tonal variations from seed / primary color
                int primaryInt;
                Integer parsedSeed = null;
                if (systemSeedColor != null && !systemSeedColor.isEmpty()) {
                    try {
                        String normalized = systemSeedColor.startsWith("#") ? systemSeedColor : ("#" + systemSeedColor);
                        parsedSeed = android.graphics.Color.parseColor(normalized);
                    } catch (Exception ignored) {}
                }
                if (parsedSeed != null) {
                    primaryInt = parsedSeed;
                } else if (sysAccent1_500 != null) {
                    primaryInt = sysAccent1_500;
                } else {
                    primaryInt = MaterialColors.getColor(context, com.google.android.material.R.attr.colorPrimary, 0xFFAB662F);
                }

                int onPrimaryInt = isLightColor(primaryInt) ? 0xFF111827 : 0xFFFFFFFF;

                // Rich Material You Surfaces & Backgrounds derived from system dynamic tokens
                int backgroundInt;
                int surfaceInt;
                int surfaceVariantInt;
                int primaryContainerInt;
                int onPrimaryContainerInt;
                int outlineInt;

                if (isNight) {
                    backgroundInt = sysNeutral1_900 != null ? sysNeutral1_900 : 0xFF141218;
                    surfaceInt = sysNeutral1_800 != null ? sysNeutral1_800 : (sysNeutral1_900 != null ? sysNeutral1_900 : 0xFF1D1B20);
                    surfaceVariantInt = sysNeutral2_800 != null ? sysNeutral2_800 : (sysNeutral1_700 != null ? sysNeutral1_700 : 0xFF2B2930);
                    primaryContainerInt = sysAccent1_700 != null ? sysAccent1_700 : (sysAccent1_900 != null ? sysAccent1_900 : 0xFF4F378B);
                    onPrimaryContainerInt = sysAccent1_100 != null ? sysAccent1_100 : 0xFFE8DEF8;
                    outlineInt = sysNeutral2_700 != null ? sysNeutral2_700 : 0xFF49454F;
                } else {
                    backgroundInt = sysNeutral1_10 != null ? sysNeutral1_10 : 0xFFFEF7FF;
                    surfaceInt = sysNeutral1_50 != null ? sysNeutral1_50 : 0xFFF3EDF7;
                    surfaceVariantInt = sysNeutral2_100 != null ? sysNeutral2_100 : 0xFFE7E0EC;
                    primaryContainerInt = sysAccent1_100 != null ? sysAccent1_100 : 0xFFE8DEF8;
                    onPrimaryContainerInt = sysAccent1_900 != null ? sysAccent1_900 : 0xFF21005D;
                    outlineInt = sysNeutral2_500 != null ? sysNeutral2_500 : 0xFF79747E;
                }

                int onSurfaceInt = isLightColor(surfaceInt) ? 0xFF1D1B20 : 0xFFE6E1E5;
                int onSurfaceVariantInt = isLightColor(surfaceVariantInt) ? 0xFF49454F : 0xFFCAC4D0;

                json.put("primary", toHexColor(primaryInt));
                json.put("onPrimary", toHexColor(onPrimaryInt));
                json.put("primaryContainer", toHexColor(primaryContainerInt));
                json.put("onPrimaryContainer", toHexColor(onPrimaryContainerInt));
                json.put("surface", toHexColor(surfaceInt));
                json.put("onSurface", toHexColor(onSurfaceInt));
                json.put("surfaceVariant", toHexColor(surfaceVariantInt));
                json.put("onSurfaceVariant", toHexColor(onSurfaceVariantInt));
                json.put("outline", toHexColor(outlineInt));
                json.put("background", toHexColor(backgroundInt));
                json.put("isNight", isNight);

                android.util.Log.i("BikePlannerTheme", "Resolved dynamic colors: " + json.toString());

                return json.toString();
            } catch (Exception e) {
                android.util.Log.e("BikePlannerTheme", "Error building dynamic colors", e);
                return "{}";
            }
        }

        private Integer getSystemColorByName(String name) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                try {
                    int resId = context.getResources().getIdentifier(name, "color", "android");
                    if (resId != 0) {
                        return context.getColor(resId);
                    }
                } catch (Exception ignored) {}
            }
            return null;
        }

        private boolean isLightColor(@ColorInt int color) {
            double r = android.graphics.Color.red(color);
            double g = android.graphics.Color.green(color);
            double b = android.graphics.Color.blue(color);
            double yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;
            return yiq >= 128;
        }

        @JavascriptInterface
        public String saveToDownloads(String fileName, String base64Data, String mimeType) {
            try {
                byte[] data = android.util.Base64.decode(base64Data, android.util.Base64.DEFAULT);

                if (mimeType == null || mimeType.isEmpty()) {
                    mimeType = "application/octet-stream";
                }

                android.net.Uri fileUri = null;
                java.io.File targetFile = null;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    android.content.ContentValues values = new android.content.ContentValues();
                    values.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                    values.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mimeType);
                    values.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS);

                    android.content.ContentResolver resolver = context.getContentResolver();
                    fileUri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);

                    if (fileUri != null) {
                        try (java.io.OutputStream out = resolver.openOutputStream(fileUri)) {
                            if (out != null) {
                                out.write(data);
                                out.flush();
                            }
                        }
                    }
                } else {
                    java.io.File downloadsDir = android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS);
                    if (!downloadsDir.exists()) {
                        downloadsDir.mkdirs();
                    }
                    targetFile = new java.io.File(downloadsDir, fileName);
                    try (java.io.FileOutputStream fos = new java.io.FileOutputStream(targetFile)) {
                        fos.write(data);
                        fos.flush();
                    }
                    fileUri = android.net.Uri.fromFile(targetFile);
                    android.media.MediaScannerConnection.scanFile(context, new String[]{targetFile.getAbsolutePath()}, new String[]{mimeType}, null);
                }

                showDownloadNotification(fileName, mimeType, fileUri);

                JSONObject res = new JSONObject();
                res.put("success", true);
                res.put("fileName", fileName);
                if (fileUri != null) {
                    res.put("uri", fileUri.toString());
                }
                return res.toString();
            } catch (Exception e) {
                android.util.Log.e("BikePlannerDownload", "Failed to save to Downloads", e);
                try {
                    JSONObject err = new JSONObject();
                    err.put("success", false);
                    err.put("error", e.getMessage());
                    return err.toString();
                } catch (Exception ignored) {
                    return "{\"success\":false}";
                }
            }
        }

        private void showDownloadNotification(String fileName, String mimeType, android.net.Uri fileUri) {
            try {
                String channelId = "route_downloads_channel";
                android.app.NotificationManager notificationManager = (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);

                if (notificationManager == null) return;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    android.app.NotificationChannel channel = new android.app.NotificationChannel(
                        channelId,
                        "Route Downloads",
                        android.app.NotificationManager.IMPORTANCE_DEFAULT
                    );
                    channel.setDescription("Notifications for downloaded bike route files");
                    channel.setShowBadge(true);
                    notificationManager.createNotificationChannel(channel);
                }

                androidx.core.app.NotificationCompat.Builder builder = new androidx.core.app.NotificationCompat.Builder(context, channelId)
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("Download complete")
                    .setContentText(fileName)
                    .setAutoCancel(true)
                    .setPriority(androidx.core.app.NotificationCompat.PRIORITY_DEFAULT);

                if (fileUri != null) {
                    android.content.Intent viewIntent = new android.content.Intent(android.content.Intent.ACTION_VIEW);
                    viewIntent.setDataAndType(fileUri, mimeType);
                    viewIntent.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION | android.content.Intent.FLAG_ACTIVITY_NEW_TASK);

                    android.app.PendingIntent pendingIntent = android.app.PendingIntent.getActivity(
                        context,
                        (int) System.currentTimeMillis(),
                        viewIntent,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? android.app.PendingIntent.FLAG_IMMUTABLE : 0)
                    );
                    builder.setContentIntent(pendingIntent);
                }

                notificationManager.notify((int) System.currentTimeMillis(), builder.build());
            } catch (Exception e) {
                android.util.Log.w("BikePlannerDownload", "Failed to show download notification", e);
            }
        }

        @JavascriptInterface
        public void vibratePhone(int durationMs) {
            try {
                android.os.Vibrator vibrator = (android.os.Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
                if (vibrator != null && vibrator.hasVibrator()) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        vibrator.vibrate(android.os.VibrationEffect.createOneShot(durationMs > 0 ? durationMs : 400, android.os.VibrationEffect.DEFAULT_AMPLITUDE));
                    } else {
                        vibrator.vibrate(durationMs > 0 ? durationMs : 400);
                    }
                }
            } catch (Exception e) {
                android.util.Log.w("BikePlannerVibrate", "Vibration failed", e);
            }
        }

        @JavascriptInterface
        public void updateNavNotification(String title, String text) {
            try {
                String channelId = "live_navigation_channel";
                android.app.NotificationManager notificationManager = (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                if (notificationManager == null) return;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    android.app.NotificationChannel channel = new android.app.NotificationChannel(
                        channelId,
                        "Live Navigation",
                        android.app.NotificationManager.IMPORTANCE_LOW
                    );
                    channel.setDescription("Ongoing turn-by-turn navigation");
                    channel.setShowBadge(false);
                    notificationManager.createNotificationChannel(channel);
                }

                android.content.Intent launchIntent = new android.content.Intent(context, MainActivity.class);
                launchIntent.setAction(android.content.Intent.ACTION_MAIN);
                launchIntent.addCategory(android.content.Intent.CATEGORY_LAUNCHER);
                launchIntent.setFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP | android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP);

                android.app.PendingIntent pendingIntent = android.app.PendingIntent.getActivity(
                    context,
                    9999,
                    launchIntent,
                    android.app.PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? android.app.PendingIntent.FLAG_IMMUTABLE : 0)
                );

                androidx.core.app.NotificationCompat.Builder builder = new androidx.core.app.NotificationCompat.Builder(context, channelId)
                    .setSmallIcon(android.R.drawable.ic_menu_directions)
                    .setContentTitle(title != null && !title.isEmpty() ? title : "Bike Route Navigation")
                    .setContentText(text != null ? text : "Navigating route...")
                    .setOngoing(true)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(pendingIntent)
                    .setPriority(androidx.core.app.NotificationCompat.PRIORITY_LOW);

                notificationManager.notify(7777, builder.build());
            } catch (Exception e) {
                android.util.Log.w("BikePlannerNavNotif", "Failed to show nav notification", e);
            }
        }

        @JavascriptInterface
        public void stopNavNotification() {
            try {
                android.app.NotificationManager notificationManager = (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                if (notificationManager != null) {
                    notificationManager.cancel(7777);
                }
            } catch (Exception e) {
                android.util.Log.w("BikePlannerNavNotif", "Failed to cancel nav notification", e);
            }
        }
    }
}
