# timeline-android

An Android app that uploads Pixel Recorder exports, Cube ACR call recordings, the call log and WhatsApp's backup from the phone to Timeline over the tailnet. Setting up the Mac and using the app are covered in [Companion app](../../docs/user/source-setup.md#companion-app); this file covers building and installing it.

It uses platform APIs only: no AndroidX or other runtime libraries. It needs Android 13 or later.

## Build

You need JDK 17 or later and the Android SDK with platform 36. The Gradle wrapper fetches Gradle and the Android build tools.

```sh
cd tools/timeline-android
export ANDROID_HOME=~/Library/Android/sdk   # or wherever the SDK lives
./gradlew test assembleDebug
```

The APK is `app/build/outputs/apk/debug/app-debug.apk`. A debug APK can update only a debug install signed by the same SDK key. Use a separate test device or emulator after switching to [published releases](../../docs/operations/releases.md#android-companion).

## Install

Turn on USB debugging on the phone (Settings → System → Developer options), connect it, and accept the prompt. Then:

```sh
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

For a matching debug installation, `-r` keeps the app's settings and its list of uploaded files. If Android refuses the update, don't uninstall to force it. Open the app once afterwards to apply changes to background schedules.

## Trying it on an emulator

Debug builds allow plain HTTP to `10.0.2.2`, the emulator's address for the computer running it, so the app can talk to a local `bun run service`. Token uploads need the `Tailscale-User-Login` header that Tailscale Serve adds, so put a small proxy in front of the service that adds it, and enter `http://10.0.2.2:<proxy port>` as the address. Push recordings with `adb push <file> /sdcard/Recordings/CubeACR/` and pick that folder. For WhatsApp, push a synthetic backup, such as one from `src/platforms/whatsapp/msgstore-fixture.ts`, to `/sdcard/Android/media/com.whatsapp/WhatsApp/Databases/msgstore.db.crypt15`.
