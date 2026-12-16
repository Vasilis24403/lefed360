# C3 Patrol (Android)
Kotlin shell around the C3 web UI (app/src/main/assets/index.html).
Adds: GPS foreground service (keeps tracking with screen off), microphone, file picker,
saving attachments and the CSV mission log to Downloads.

## Build
1. Open this folder in Android Studio (Koala or newer). It creates the Gradle wrapper and syncs.
2. Plug in the phone (USB debugging on) and press Run.
3. Release APK: Build > Generate Signed App Bundle / APK.

## Next
Messages/positions currently sync only inside one device (demo transport: BroadcastChannel).
Replace `bc` in index.html with a WebSocket/Firebase transport to connect real phones.
