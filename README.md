<p align="center"><img src="public/pwa-512x512.png" width="160" alt="Traffic Archive icon"></p>

# Traffic Archive

View, analyze and archive state DOT traffic volume data, for all 50 states. Missouri is the first state being fleshed out.

The repository holds no traffic data. Segments come from FHWA HPMS or a state's own service and are built on your device, from the **Data Packs** tab or with `scripts/build-data.ts`. Until a state is built, the app shows a few hand-entered examples, labelled as sample data.

## Run

```sh
deno install
deno run -A npm:vite --port=3000
```

## Android APK

Pull requests that touch the app build one: open the **Actions** tab, pick the latest *Android APK* run and download `traffic-archive-debug-apk`.

This app is not affiliated with any DOT; agencies are data sources only.
