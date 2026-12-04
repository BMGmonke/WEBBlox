<div align="center">

# WEBBlox

**An Android browser with a 30-second website capture and offline HTML export.**

</div>

## Features

- Android Chromium WebView browser with JavaScript, DOM storage, cookies, navigation, and multiple tabs.
- Browser-managed file downloads.
- Explicit 30-second capture of the current page DOM and accessible resources loaded by the page.
- Single HTML export with fetched resources embedded as data URLs where possible.
- Exports and normal downloads go to `Downloads/Downloaded Webshits`.

## Build the APK

The GitHub Actions workflow **Build WEBBlox APK** builds a debug APK on pushes and pull requests. Download `WEBBlox-debug-apk` from the workflow run's Artifacts section.

To build locally with JDK 17, Android SDK 35, and Gradle 8.9:

```bash
gradle assembleDebug
```

APK output: `app/build/outputs/apk/debug/app-debug.apk`.

## Capture limitations and privacy

Capture is user-initiated and displays a confirmation because a signed-in page or API response can contain private information. WEBBlox does not export browser cookies or passwords. It snapshots the current DOM and re-requests discovered HTTP(S) resources using the page's browser User-Agent, applicable cookies, and Referer. Some resources cannot be fetched again (for example, POST-only APIs, short-lived signed URLs, protected endpoints, DRM media, or cross-origin resources requiring special headers). Dynamic content may change between the browser load and the capture request. The HTML export is therefore a best-effort offline snapshot, not a perfect copy of every website or a way around website access controls.

## Platform

- Minimum Android: 7.0 (API 24)
- Target Android: API 35
- Browser engine: Android System WebView (Chromium-based)
