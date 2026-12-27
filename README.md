<p align="center"><img src="public/pwa-512x512.png" width="160" alt="TrafficCount icon"></p>

# TrafficCount

A workstation for viewing, analyzing and archiving state DOT traffic volume data. Missouri is the first state being filled in.

## Run

```sh
bun install
bun run dev
```

## Android APK

Every push builds one: open the **Actions** tab, pick the latest *Android APK* run and download `TrafficArch-apk`.

To build locally (Android SDK and JDK 21 needed):

```sh
bun run build && npx cap sync android
cd android && ./gradlew assembleDebug
```
