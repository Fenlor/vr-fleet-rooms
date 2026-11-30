# Fleet Agent (headset app)

Kotlin APK that runs as a foreground service under the stock Horizon OS home. It keeps one
WebSocket to the control server, reports telemetry, and launches content on command. It never
captures the screen (that's the capture host's job over ADB).

- `core/`: plain Kotlin, no Android: protocol, `AgentCore` (heartbeat, state changes, commands, crash
  detection, worn/removed), `AgentRunner` (OkHttp WebSocket, reconnect 1 s -> 30 s with jitter).
- Android layer: `AgentService` (foreground service), `BootReceiver`, `AndroidPlatform` (battery,
  Wi-Fi, UsageStats foreground, display state, launching), `StatusActivity`, `PlayerActivity` (Media3).

## Build

Needs JDK 17 and the Android SDK (no Android Studio needed; the JDK and SDK bundled with Unity's
Android build support work too). `local.properties` (gitignored) holds the SDK path and the build
settings:

```
sdk.dir=<path to the Android SDK>
vrfleet.serverUrl=ws://<control server LAN IP>:8080/ws/device
vrfleet.enrolmentSecret=<server ENROLMENT_SECRET, dev: server/data/dev-secrets.json>
```

```bash
export JAVA_HOME=<path to JDK 17>
./gradlew :app:testDebugUnitTest   # unit tests (no headset needed)
./gradlew :app:assembleDebug       # app/build/outputs/apk/debug/app-debug.apk
```

If Gradle fails with "Could not move temporary workspace", run it again (antivirus locking its cache).

Integration test against a running server (skipped otherwise):
`VRFLEET_TEST_HTTP=http://127.0.0.1:18082 VRFLEET_TEST_SECRET=... VRFLEET_TEST_EMAIL=... VRFLEET_TEST_PASSWORD=... ./gradlew :app:testDebugUnitTest`.
The admin must sign in without a code, so use a throwaway server started with `ADMIN_TOTP=optional`
(e.g. `PORT=18082 DATABASE_URL=pglite PGLITE_DIR=memory ADMIN_TOTP=optional`, whose first admin is
in server/data/dev-secrets.json). It registers a `JVMTEST-...` device in that server's database.

## Headset setup (per headset, once, over ADB)

`setup_headsets.py` in the repository root does all of this for each headset you plug in by USB, then
points the agent at this computer, switches on ADB over Wi-Fi and checks that the headset shows up on
the server (`--dry-run` shows what it would do; `--help` for options). On the lab box, use
`deploy/headsets.sh` instead, so the headsets trust the capture host's ADB key. By hand:

1. Install: `adb install -r app-debug.apk` (or deploy it through your device-management service).
2. Usage access, needed for the foreground app / on-task:
   `adb shell appops set io.github.fenlor.vrfleet.agent GET_USAGE_STATS allow`
3. Notifications, needed for instructor messages: `adb shell pm grant io.github.fenlor.vrfleet.agent android.permission.POST_NOTIFICATIONS`
4. Open "Fleet Agent" once from the app library (Android doesn't deliver boot broadcasts to an app
   that has never been opened). Whether apps installed through HMS need this is still to be checked.

Debug builds can be pointed at another server without rebuilding:
`adb shell am start -n io.github.fenlor.vrfleet.agent/.StatusActivity --es serverUrl ws://192.168.1.10:8080/ws/device`

## Known gaps / to verify on a headset

- Serial: normal apps can't call `Build.getSerial()` and Horizon OS doesn't allow it either; the agent
  falls back to `aid-<ANDROID_ID>` and the capture host supplies the real serial over ADB.
- Controller battery: not readable by a normal app; the agent reports unknown and the capture host
  reads it over ADB.
- "Worn" uses display on/off as the proxy (Quest turns the display off when taken off).
- Instructor messages are sent as a toast + notification, but in testing neither showed in the
  headset's view. An in-headset message panel is planned.
- Stop closes our own player and brings home forward; other apps keep running in the background
  (S2: Home doesn't close panels). A hard stop needs `am force-stop` from the capture host.
- Video: 2D only; files must be readable by the app (S2: `adb push` into `Android/data` is not).
- ws:// (cleartext) on the LAN; move to wss before the pilot.
- No wake lock: a sleeping headset stops sending heartbeats (it shows as "Asleep") and reconnects
  about 20 s after waking. Whether to hold a wake lock while docked or in a session is undecided.
