package com.dabreakr.craft;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebSettings;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Hosts Structure Studio (a single-page WebGL app under assets/web/) and bridges
 * .mcstructure export/import between the page's JavaScript and the Android system:
 *
 *   AndroidBridge.saveMcstructureToDownloads(name, base64) — write into Downloads (MediaStore)
 *   AndroidBridge.shareMcstructure(name, base64)          — ACTION_SEND via FileProvider
 *   AndroidBridge.pickMcstructure()                        — file picker, result into JS
 *   receiveMcstructure(name, base64)                       — JS entry point for imports
 */
public class MainActivity extends Activity {
    private static final String TAG = "StructureStudio";
    private static final String WEB_ENTRY = "file:///android_asset/web/index.html";
    private static final int REQ_PICK_MCSTRUCTURE = 42;
    private static final int MAX_IMPORT_BYTES = 64 * 1024 * 1024;

    private WebView webView;
    private boolean webReady = false;
    private String pendingImportName;
    private String pendingImportB64;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);      // localStorage: palette favorites, quick-saves, autosave
        s.setAllowFileAccess(true);        // load file:///android_asset/...
        s.setAllowContentAccess(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // load file:///android_asset/web/* and fetch() sibling JSON from the same origin
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
            s.setAllowFileAccessFromFileURLs(true);
            s.setAllowUniversalAccessFromFileURLs(true);
        }
        s.setUseWideViewPort(false);
        s.setLoadWithOverviewMode(false);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && "file".equalsIgnoreCase(uri.getScheme())) {
                    return false; // never leave the bundled app
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                    Toast.makeText(MainActivity.this, "No app can open that link", Toast.LENGTH_SHORT).show();
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                webReady = true;
                deliverPendingImport();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, android.webkit.JsResult result) {
                Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show();
                result.confirm();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, android.webkit.JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                        .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }
        });

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.loadUrl(WEB_ENTRY);
        setContentView(webView);

        handleViewIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleViewIntent(intent);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidBridge");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ------------------------------------------------ .mcstructure intent handling

    private void handleViewIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (uri == null) return;
        try {
            byte[] bytes = readUri(uri);
            if (bytes == null || bytes.length == 0) {
                toast("That file could not be read");
                return;
            }
            pendingImportName = displayNameOf(uri);
            pendingImportB64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
            deliverPendingImport();
        } catch (Exception e) {
            Log.e(TAG, "import intent failed", e);
            toast("Import failed: " + e.getMessage());
        }
    }

    private byte[] readUri(Uri uri) throws Exception {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) return null;
            ByteArrayOutputStream buf = new ByteArrayOutputStream(64 * 1024);
            byte[] chunk = new byte[8192];
            int n, total = 0;
            while ((n = in.read(chunk)) != -1) {
                total += n;
                if (total > MAX_IMPORT_BYTES) throw new IllegalStateException("file larger than 64 MB");
                buf.write(chunk, 0, n);
            }
            return buf.toByteArray();
        }
    }

    private String displayNameOf(Uri uri) {
        String name = null;
        try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) name = c.getString(0);
        } catch (Exception ignored) { }
        if (name == null) {
            String path = uri.getLastPathSegment();
            name = (path != null && !path.isEmpty()) ? path : "structure.mcstructure";
        }
        if (!name.toLowerCase().endsWith(".mcstructure")) name += ".mcstructure";
        return name;
    }

    private void deliverPendingImport() {
        if (!webReady || pendingImportB64 == null || webView == null) return;
        String name = pendingImportName != null ? pendingImportName : "structure.mcstructure";
        String js = "receiveMcstructure(" + JSONObject.quote(name) + ",'" + pendingImportB64 + "')";
        webView.evaluateJavascript(js, null);
        pendingImportName = null;
        pendingImportB64 = null;
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
    }

    // ------------------------------------------------ JS bridge

    public class AndroidBridge {

        /** Write the exported structure into the user's Downloads folder via MediaStore. */
        @JavascriptInterface
        public void saveMcstructureToDownloads(String name, String base64) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                String safeName = sanitizeFileName(name);
                android.content.ContentValues values = new android.content.ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri out = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (out == null) throw new IllegalStateException("Downloads insert failed");
                try (OutputStream os = getContentResolver().openOutputStream(out)) {
                    if (os == null) throw new IllegalStateException("Downloads stream unavailable");
                    os.write(bytes);
                }
                values.clear();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                getContentResolver().update(out, values, null, null);
                runOnUiThread(() -> toast("Saved to Downloads/" + safeName));
            } catch (Exception e) {
                Log.e(TAG, "saveMcstructureToDownloads failed", e);
                runOnUiThread(() -> toast("Save failed: " + e.getMessage()));
            }
        }

        /** Share the exported structure through any installed app (Drive, Discord, Files...). */
        @JavascriptInterface
        public void shareMcstructure(String name, String base64) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                String safeName = sanitizeFileName(name);
                File dir = new File(getCacheDir(), "exports");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("cache dir unavailable");
                File f = new File(dir, safeName);
                try (FileOutputStream fos = new FileOutputStream(f)) {
                    fos.write(bytes);
                }
                Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", f);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("application/octet-stream");
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.putExtra(Intent.EXTRA_TITLE, safeName);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(Intent.createChooser(send, "Share structure")));
            } catch (Exception e) {
                Log.e(TAG, "shareMcstructure failed", e);
                runOnUiThread(() -> toast("Share failed: " + e.getMessage()));
            }
        }

        /** Open a system file picker; the chosen .mcstructure is handed to JS via receiveMcstructure(). */
        @JavascriptInterface
        public void pickMcstructure() {
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.setType("application/octet-stream");
                i.addCategory(Intent.CATEGORY_OPENABLE);
                startActivityForResult(i, REQ_PICK_MCSTRUCTURE);
            });
        }

        /**
         * Read a bundled web asset as UTF-8 text. The page uses this as a fallback when
         * fetch() over file:// is refused (targetSdk WebView restrictions) — it must
         * never touch the network or any path outside assets/web/.
         */
        @JavascriptInterface
        public String readAssetText(String path) {
            byte[] bytes = readAssetBytes(path);
            return bytes == null ? null : new String(bytes, StandardCharsets.UTF_8);
        }

        /** Same as readAssetText but returns base64 — used for the atlas image fallback. */
        @JavascriptInterface
        public String readAssetB64(String path) {
            byte[] bytes = readAssetBytes(path);
            return bytes == null ? null : Base64.encodeToString(bytes, Base64.NO_WRAP);
        }

        private byte[] readAssetBytes(String path) {
            String p = sanitizeAssetPath(path);
            if (p == null) return null;
            try (InputStream in = getAssets().open(p);
                 ByteArrayOutputStream out = new ByteArrayOutputStream(64 * 1024)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                return out.toByteArray();
            } catch (Exception e) {
                Log.w(TAG, "readAssetBytes failed for " + path, e);
                return null;
            }
        }

        /** Map a page-relative URL (mc/catalog.json) to an asset entry (web/mc/catalog.json). */
        private String sanitizeAssetPath(String path) {
            if (path == null) return null;
            String p = path.replace('\\', '/').trim();
            if (p.startsWith("file://")) p = p.substring("file://".length());
            p = p.replaceAll("^/+", "");
            if (p.startsWith("android_asset/")) p = p.substring("android_asset/".length());
            if (p.startsWith("web/")) p = p.substring("web/".length());
            if (p.isEmpty() || p.indexOf("..") >= 0) return null;
            return "web/" + p;
        }

        private String sanitizeFileName(String name) {
            String n = (name == null || name.trim().isEmpty()) ? "structure.mcstructure" : name.trim();
            n = n.replaceAll("[^A-Za-z0-9._-]", "_");
            if (!n.toLowerCase().endsWith(".mcstructure")) n += ".mcstructure";
            return n;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_MCSTRUCTURE || resultCode != RESULT_OK || data == null) return;
        Uri uri = data.getData();
        if (uri == null) return;
        try {
            byte[] bytes = readUri(uri);
            pendingImportName = displayNameOf(uri);
            pendingImportB64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
            deliverPendingImport();
        } catch (Exception e) {
            Log.e(TAG, "pick import failed", e);
            toast("Import failed: " + e.getMessage());
        }
    }
}
