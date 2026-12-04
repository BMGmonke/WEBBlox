package com.bmgmonke.webblox;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import android.util.Base64;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends Activity {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ArrayList<WebView> tabs = new ArrayList<>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private LinearLayout root, toolbar, controls;
    private EditText address;
    private TextView status, tabLabel;
    private ProgressBar progress;
    private FrameLayout webHost;
    private int activeTab = 0;
    private boolean captureRunning = false;
    private static final int STORAGE_PERMISSION = 71;
    private static final int MAX_CAPTURE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_RESOURCE_COUNT = 120;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        CookieManager.getInstance().setAcceptCookie(true);
        buildUi();
        addTab("https://example.com");
    }

    private void buildUi() {
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(20, 25, 35));
        toolbar = new LinearLayout(this);
        toolbar.setPadding(dp(8), dp(8), dp(8), dp(5));
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        address = new EditText(this);
        address.setSingleLine(true);
        address.setTextColor(Color.WHITE);
        address.setHintTextColor(Color.LTGRAY);
        address.setHint("Search or enter website");
        address.setTextSize(14);
        address.setPadding(dp(12), 0, dp(12), 0);
        address.setBackgroundColor(Color.rgb(42, 49, 64));
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setInputType(android.text.InputType.TYPE_TEXT_VARIATION_URI);
        toolbar.addView(address, new LinearLayout.LayoutParams(0, dp(44), 1));
        Button go = button("GO");
        toolbar.addView(go, new LinearLayout.LayoutParams(dp(52), dp(44)));
        go.setOnClickListener(v -> navigateFromBar());
        address.setOnEditorActionListener((v, action, event) -> { navigateFromBar(); return true; });

        controls = new LinearLayout(this);
        controls.setPadding(dp(6), 0, dp(6), dp(5));
        controls.setGravity(Gravity.CENTER_VERTICAL);
        addControl("‹", () -> current().goBack());
        addControl("›", () -> current().goForward());
        addControl("↻", () -> current().reload());
        addControl("+", () -> addTab("about:blank"));
        tabLabel = new TextView(this);
        tabLabel.setTextColor(Color.WHITE);
        tabLabel.setGravity(Gravity.CENTER);
        controls.addView(tabLabel, new LinearLayout.LayoutParams(dp(42), dp(40)));
        addControl("CAPTURE", this::confirmCapture);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        webHost = new FrameLayout(this);
        status = new TextView(this);
        status.setTextColor(Color.LTGRAY);
        status.setTextSize(11);
        status.setPadding(dp(9), dp(4), dp(9), dp(4));
        status.setText("Ready · Captures require your confirmation");
        root.addView(toolbar);
        root.addView(controls);
        root.addView(progress, new LinearLayout.LayoutParams(-1, dp(3)));
        root.addView(webHost, new LinearLayout.LayoutParams(-1, 0, 1));
        root.addView(status);
        setContentView(root);
    }

    private void addControl(String label, Runnable action) {
        Button b = button(label);
        controls.addView(b, new LinearLayout.LayoutParams(-2, dp(40)));
        b.setOnClickListener(v -> action.run());
    }

    private Button button(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(text.length() > 5 ? 9 : 16);
        b.setTextColor(Color.WHITE);
        b.setAllCaps(false);
        b.setPadding(dp(5), 0, dp(5), 0);
        return b;
    }

    private int dp(int n) { return (int)(n * getResources().getDisplayMetrics().density + .5f); }
    private WebView current() { return tabs.get(activeTab); }

    private void addTab(String url) {
        WebView web = new WebView(this);
        configureWebView(web);
        tabs.add(web);
        activeTab = tabs.size() - 1;
        webHost.removeAllViews();
        webHost.addView(web, new FrameLayout.LayoutParams(-1, -1));
        updateTabs();
        if (url != null) web.loadUrl(url);
    }

    private void switchTab() {
        if (tabs.size() < 2) { toast("Only one tab open"); return; }
        activeTab = (activeTab + 1) % tabs.size();
        webHost.removeAllViews();
        webHost.addView(current(), new FrameLayout.LayoutParams(-1, -1));
        updateTabs();
        address.setText(current().getUrl());
    }

    private void updateTabs() {
        tabLabel.setText((activeTab + 1) + "/" + tabs.size());
        tabLabel.setOnClickListener(v -> switchTab());
        address.setText(current().getUrl());
    }

    private void configureWebView(WebView web) {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadsImagesAutomatically(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUserAgentString(s.getUserAgentString());
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);
        web.setBackgroundColor(Color.WHITE);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int p) {
                progress.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
                progress.setProgress(p);
            }
            @Override public void onReceivedTitle(WebView view, String title) {
                if (view == current() && title != null) setTitle("WEBBlox · " + title);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (view == current()) { address.setText(url); status.setText("Loading page…"); }
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (view == current()) { address.setText(url); status.setText("Ready · " + tabs.size() + " tab(s)"); }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return false;
            }
        });
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                startDownload(url, userAgent, contentDisposition, mimeType));
    }

    private void navigateFromBar() {
        String text = address.getText().toString().trim();
        if (text.isEmpty()) return;
        String url = text.matches("(?i)^[a-z][a-z0-9+.-]*://.*") ? text :
                (text.contains(" ") || !text.contains(".") ? "https://www.google.com/search?q=" + Uri.encode(text) : "https://" + text);
        current().loadUrl(url);
    }

    private void startDownload(String url, String userAgent, String disposition, String mime) {
        try {
            String name = android.webkit.URLUtil.guessFileName(url, disposition, mime);
            name = safeName(name);
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setTitle(name);
            req.setDescription("Downloading with WEBBlox");
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Downloaded Webshits/" + name);
            if (userAgent != null) req.addRequestHeader("User-Agent", userAgent);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) req.addRequestHeader("Cookie", cookie);
            String referer = current().getUrl();
            if (referer != null) req.addRequestHeader("Referer", referer);
            ((DownloadManager)getSystemService(DOWNLOAD_SERVICE)).enqueue(req);
            status.setText("Download queued · " + name);
        } catch (Exception e) { toast("Download failed: " + e.getMessage()); }
    }

    private void confirmCapture() {
        if (captureRunning) { toast("Capture already running"); return; }
        new AlertDialog.Builder(this)
                .setTitle("Capture this website?")
                .setMessage("WEBBlox will spend 30 seconds collecting the current page and accessible resources it has loaded, including public or signed-in page data. The exported HTML may contain private information visible on this page. Review it before sharing. Browser cookies and passwords are not exported.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Capture 30 seconds", (d, w) -> beginCapture())
                .show();
    }

    private void beginCapture() {
        captureRunning = true;
        final long endAt = System.currentTimeMillis() + 30000L;
        final WebView web = current();
        final String pageUrl = web.getUrl() == null ? "about:blank" : web.getUrl();
        final String captureUserAgent = web.getSettings().getUserAgentString();
        status.setText("Capturing loaded resources · 30 seconds");
        String js = "(function(){const urls=new Set();const add=u=>{try{if(u){const x=new URL(u,location.href);if(x.protocol==='http:'||x.protocol==='https:')urls.add(x.href)}}catch(e){}};" +
                "document.querySelectorAll('[src],[href],[poster],[srcset]').forEach(e=>['src','href','poster'].forEach(a=>add(e.getAttribute(a))));" +
                "document.querySelectorAll('[srcset]').forEach(e=>(e.getAttribute('srcset')||'').split(',').forEach(x=>add(x.trim().split(/\\s+/)[0])));" +
                "performance.getEntriesByType('resource').forEach(e=>add(e.name));" +
                "return JSON.stringify({url:location.href,title:document.title,html:'<!doctype html>\\n'+document.documentElement.outerHTML,resources:Array.from(urls)});})()";
        web.evaluateJavascript(js, value -> {
            try {
                Object parsed = new JSONTokener(value).nextValue();
                JSONObject snapshot = new JSONObject(String.valueOf(parsed));
                worker.execute(() -> captureWorker(snapshot, pageUrl, captureUserAgent, endAt));
            } catch (Exception e) {
                captureRunning = false;
                runOnUiThread(() -> { status.setText("Capture failed · page snapshot unavailable"); toast("Could not capture this page"); });
            }
        });
    }

    private void captureWorker(JSONObject snapshot, String pageUrl, String userAgent, long endAt) {
        try {
            String html = snapshot.optString("html", "");
            String title = snapshot.optString("title", "website");
            JSONArray list = snapshot.optJSONArray("resources");
            LinkedHashMap<String, String> embedded = new LinkedHashMap<>();
            int totalBytes = 0;
            if (list != null) {
                for (int i = 0; i < list.length() && i < MAX_RESOURCE_COUNT && System.currentTimeMillis() < endAt; i++) {
                    String resource = list.optString(i, "");
                    if (resource.isEmpty() || resource.equals(pageUrl) || embedded.containsKey(resource)) continue;
                    byte[] bytes = fetchResource(resource, pageUrl, userAgent, endAt);
                    if (bytes == null || bytes.length == 0) continue;
                    totalBytes += bytes.length;
                    if (totalBytes > MAX_CAPTURE_BYTES) break;
                    String mime = lastMime;
                    String dataUri = "data:" + (mime == null ? "application/octet-stream" : mime) +
                            ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
                    embedded.put(resource, dataUri);
                }
            }
            while (System.currentTimeMillis() < endAt) Thread.sleep(Math.min(150L, endAt - System.currentTimeMillis()));
            for (Map.Entry<String, String> entry : embedded.entrySet()) {
                html = html.replace(entry.getKey(), entry.getValue());
            }
            html = html.replace("<head>", "<head><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"webblox-capture\" content=\"resource snapshot\">");
            String filename = safeName((title.isEmpty() ? "website" : title) + ".html");
            saveHtml(html, filename);
            final int count = embedded.size();
            runOnUiThread(() -> {
                captureRunning = false;
                status.setText("Capture saved · " + count + " embedded resources");
                toast("Website export saved to Downloads/Downloaded Webshits");
            });
        } catch (Exception e) {
            runOnUiThread(() -> { captureRunning = false; status.setText("Capture failed"); toast("Capture failed: " + e.getMessage()); });
        }
    }

    private volatile String lastMime = "application/octet-stream";
    private byte[] fetchResource(String resource, String referer, String userAgent, long endAt) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(resource);
            if (!url.getProtocol().equals("http") && !url.getProtocol().equals("https")) return null;
            connection = (HttpURLConnection)url.openConnection();
            connection.setConnectTimeout(3500);
            connection.setReadTimeout(3500);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestMethod("GET");
            connection.setRequestProperty("User-Agent", userAgent);
            connection.setRequestProperty("Accept", "*/*");
            connection.setRequestProperty("Referer", referer);
            String cookie = CookieManager.getInstance().getCookie(resource);
            if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            if (System.currentTimeMillis() >= endAt) return null;
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) return null;
            lastMime = connection.getContentType();
            InputStream in = connection.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int n;
            while ((n = in.read(buffer)) > 0 && System.currentTimeMillis() < endAt && out.size() < MAX_CAPTURE_BYTES) {
                out.write(buffer, 0, n);
            }
            in.close();
            return out.toByteArray();
        } catch (Exception ignored) { return null; }
        finally { if (connection != null) connection.disconnect(); }
    }

    private void saveHtml(String html, String filename) throws Exception {
        byte[] bytes = html.getBytes(StandardCharsets.UTF_8);
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(MediaStore.Downloads.MIME_TYPE, "text/html");
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Downloaded Webshits");
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new Exception("Could not create download file");
            try (java.io.OutputStream out = getContentResolver().openOutputStream(uri)) { out.write(bytes); }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            getContentResolver().update(uri, values, null, null);
        } else {
            File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Downloaded Webshits");
            if (!dir.exists() && !dir.mkdirs()) throw new Exception("Cannot create download folder");
            try (FileOutputStream out = new FileOutputStream(new File(dir, filename))) { out.write(bytes); }
        }
    }

    private String safeName(String name) {
        String cleaned = name == null ? "website.html" : name.replaceAll("[\\/:*?\"<>|]", "_").trim();
        if (cleaned.isEmpty()) cleaned = "website.html";
        return cleaned.length() > 100 ? cleaned.substring(0, 100) : cleaned;
    }

    private void toast(String message) { Toast.makeText(this, message, Toast.LENGTH_LONG).show(); }

    @Override public void onBackPressed() {
        if (current().canGoBack()) current().goBack();
        else if (tabs.size() > 1) {
            WebView old = tabs.remove(activeTab);
            old.destroy();
            activeTab = Math.max(0, activeTab - 1);
            webHost.removeAllViews();
            webHost.addView(current(), new FrameLayout.LayoutParams(-1, -1));
            updateTabs();
        } else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        for (WebView web : tabs) web.destroy();
        worker.shutdownNow();
        super.onDestroy();
    }
}
