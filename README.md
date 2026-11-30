# Emulator for BB

iOS simulators and Android emulators in BB's right panel — a live screen with real-time gestures. On Android, drag inside the panel while you hold the pointer and the device follows; on iOS a held drag is replayed as one accurate swipe on release.

## What you get

- An **Emulator** tab in every thread's right panel (and in the New thread panel actions).
- A device picker with boot/stop, a live screen, **streamed gestures** (pointer down → move → up), text input, Home/Back/Enter, and "Save screenshot".
- iOS live view through **CoreSimulator** at the device's refresh rate. Input uses SimulatorKit's Indigo HID, so a tap or a held drag is a real continuous touch, not a chain of short swipes.
- Android live view through the emulator's gRPC **`streamScreenshot`** — the device pushes frames as it changes, up to ~50 fps during a drag. Gestures use `input motionevent` DOWN/MOVE/UP through one long-lived `adb shell`.
- `bb emulator` CLI commands and four agent tools for the same device operations.

## Requirements

- macOS with Xcode (the iOS capture helper is compiled with `swiftc` on first use).
- **iOS:** at least one iOS simulator. Input needs Meta's idb:
  ```bash
  brew install idb-companion
  pip install fb-idb
  ```
  The first iOS live view also needs **Screen Recording** permission for bb
  (System Settings → Privacy & Security → Screen Recording).
- **Android:** Android SDK with `platform-tools` and `emulator`. `ANDROID_SDK_ROOT` / `ANDROID_HOME` are honored; `~/Library/Android/sdk` is the fallback.
- No extra npm packages and no ffmpeg.

## Install

```bash
bb plugin install /path/to/bb-plugin-emulator --yes
```

Open a thread, press `⌘ J` to show the right panel, then **New tab → Emulator**.

While developing:

```bash
bb plugin build
bb plugin reload emulator
```

## How the two platforms work

**iOS.** The plugin boots the simulator with `simctl` only — Simulator.app is
not required. `bin/sim-capture.swift` (compiled into the plugin data directory
on first use) reads the device framebuffer directly through CoreSimulator
(`SimServiceContext`, `SimDeviceIOClient`, `SimDisplayIOSurfaceRenderable`) and
emits length-prefixed JPEGs at the device's refresh rate. No Simulator window
is needed for that path. `bin/sim-input.m` sends HID events through
SimulatorKit's `SimDeviceLegacyHIDClient`: a quick tap is one tap, and a held
drag is streamed as `touch down → move → up` with normalized coordinates, so
the finger stays on screen while you drag. This is the same native approach
Claude's simulator pane uses, not idb's public tap/swipe API. Text input still
uses idb, since the HID helper handles touch and hardware buttons but not free
text. If the private API is unavailable, the plugin falls back to
`screencapture` (about 8 fps) or `simctl io screenshot` (headless, slower).

**Android.** Emulators started from this panel run with `-no-window` and
`-grpc <port>`, so no emulator window appears. A server-streaming
`streamScreenshot` call feeds 540×1200 PNG frames to the panel; the emulator
sends frames as the screen changes and can produce ~50 fps during a drag.
Gestures are written as `DOWN`/`MOVE`/`UP` motion events to one persistent
`adb shell`, so the drag is not replayed after release. Emulators started
outside the plugin (Android Studio, a terminal) may expose only a
JWT-protected gRPC port; the plugin detects that and falls back to `adb
screencap` — slower, but still live. Use **Start Android emulators with a
window** if you want the emulator's own window instead of the headless default.

Coordinates are normalized in the panel: a gesture on the canvas maps to the
device's own input space (iOS points, Android pixels).

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `ios_fps` | 30 | iOS delivery frame rate |
| `android_fps` | 30 | Android delivery frame rate |
| `android_show_window` | off | Start Android emulators with a window |
| `simulator_chrome_height` | 44 | Fallback Simulator title-bar height (points) |

Change them in **Settings → Installed plugins → Emulator**, or with
`bb plugin config emulator set <key> <value>`.

## CLI

```bash
bb emulator list
bb emulator boot ios "iPhone 14 Pro"
bb emulator screenshot android Pixel_8_API_34 /tmp/screen.png
bb emulator tap ios "iPhone 14 Pro" 200 400
bb emulator swipe android Pixel_8_API_34 540 1800 540 600
bb emulator text android Pixel_8_API_34 "hello"
bb emulator key android Pixel_8_API_34 back
```

`bb emulator list` prints the id to pass to the other commands. Use
`--json` for machine-readable output. Screenshot coordinates are absolute:
iOS points (iPhone 14 Pro is 393×852) or Android pixels (Pixel 8 is 1080×2400).
The CLI sends one tap or swipe; only the panel streams a held gesture.

## Agent tools

- `emulator_list`
- `emulator_boot`
- `emulator_screenshot` (returns the screen as an image)
- `emulator_input` (tap, swipe, text, key)

The bundled `emulator` skill in `skills/emulator/SKILL.md` explains the
workflow to agents.

## Layout

```
bb-plugin-emulator/
├── server.ts                  # RPC, WebSocket stream, CLI, agent tools
├── app.tsx                    # right-panel tab, canvas, live gestures
├── bin/
│   ├── sim-capture.swift      # ScreenCaptureKit window capture → JPEG
│   └── idb-bridge.py          # persistent idb HID client
├── lib/
│   ├── android-grpc.ts        # emulator getScreenshot + streamScreenshot
│   ├── android-touch.ts       # persistent adb shell + input motionevent
│   ├── devices.ts             # discovery, boot/stop, screen sizes
│   ├── exec.ts                # process and path helpers
│   ├── idb.ts                 # idb companion lifecycle
│   ├── idb-bridge.ts          # persistent idb bridge manager
│   ├── input.ts               # taps, swipes, text, keys
│   ├── ios-window.ts          # screencapture fallback and geometry
│   ├── sim-capture.ts         # ScreenCaptureKit helper process
│   ├── stream.ts              # per-device frame loops and WebSocket fan-out
│   └── types.ts
└── skills/emulator/SKILL.md
```

## Security

See [SECURITY.md](SECURITY.md).