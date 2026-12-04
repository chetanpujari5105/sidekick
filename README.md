# Sidekick

Your Android phone and your Mac, linked over your own Wi-Fi or hotspot. No account, no cloud
server in the middle, no mobile data.

- **Sync**: pair the two devices, send files at Wi-Fi speed, mirror notifications and messages.
- **Mirror**: show the phone's screen on the Mac and control it from there.
- **Camera**: use the phone as a Mac webcam.

Website and downloads: [sidekickapp.in](https://sidekickapp.in)

## Layout

```
app/            Android app shell: onboarding, navigation, wiring
core/           Identity, pairing, TLS transport, discovery, Room, settings
sync-module/    File transfer, notification and message mirroring
mirror-module/  ADB client, H.264 decode, Mirror UI
input-module/   Input injection
camera-module/  Phone-as-webcam stream
desktop/        Mac app (Electron + TypeScript, native camera extension in desktop/native)
docs/fixtures/  Shared test vectors both apps must reproduce byte for byte
```

## Build the Android app

Needs JDK 17–21 (Android Studio's bundled JBR works) and Android SDK platform 36.

```bash
echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew :app:assembleDebug
```

The APK lands in `app/build/outputs/apk/debug/`. Release signing reads
`keystore.properties` (see `keystore.properties.example`); keys are never committed.

## Build the Mac app

```bash
cd desktop
npm install
npm start        # run
npm test         # tests
npm run dist     # unsigned .dmg
```

## Contributing

Issues and pull requests are welcome. Keep changes small, add a test for new logic,
and run `./gradlew test` and `cd desktop && npm test` before opening a PR.

## License

[MIT](LICENSE). Third-party dependencies (Gradle and npm packages) keep their own licenses.
