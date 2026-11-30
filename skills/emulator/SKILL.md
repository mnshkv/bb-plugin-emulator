---
name: emulator
description: Drive iOS simulators and Android emulators from BB. Use to list devices, boot or shut them down, take screenshots, and tap, swipe, type, or press keys with the `bb emulator` command or the emulator_* agent tools.
---

# Emulator

Use the `bb emulator` CLI (or the `emulator_*` tools) to see and drive a device.
The human-facing live screen is the **Emulator** tab in BB's right panel.

## List devices

```bash
bb emulator list
```

Each line is `platform  state  id  name  detail`. Pass the `platform` and `id`
to the other commands. Boot a stopped device first:

```bash
bb emulator boot ios "iPhone 14 Pro"
bb emulator boot android Pixel_8_API_34
```

Android emulators started this way run headless. Booting can take a minute;
`bb emulator list` shows `booting` until it is ready.

## See the screen

```bash
bb emulator screenshot ios "iPhone 14 Pro" /tmp/ios.png
bb emulator screenshot android Pixel_8_API_34 /tmp/android.png
```

The `emulator_screenshot` tool returns the image directly. Always take a
screenshot before deciding where to tap.

## Drive the device

Coordinates are **absolute device coordinates**:

- iOS: logical points. iPhone 14 Pro is 393×852.
- Android: pixels. Pixel 8 is 1080×2400.

```bash
bb emulator tap ios "iPhone 14 Pro" 200 400
bb emulator swipe ios "iPhone 14 Pro" 200 700 200 200 300
bb emulator text ios "iPhone 14 Pro" "hello world"
bb emulator key ios "iPhone 14 Pro" enter

bb emulator tap android Pixel_8_API_34 540 1200
bb emulator swipe android Pixel_8_API_34 540 1800 540 700 250
bb emulator text android Pixel_8_API_34 "hello"
bb emulator key android Pixel_8_API_34 back
```

Keys: `home`, `back`, `enter`, `delete`, `escape`, `tab`, `space`, `up`,
`down`, `left`, `right`, plus `lock` and `siri` on iOS.

`back` on iOS is the system edge-swipe gesture, because iOS has no back button.
Android `text` is ASCII-only through `adb shell input text`; use `key` for
newlines and special keys.

## Agent tools

- `emulator_list`
- `emulator_boot` — `{ platform, id }`
- `emulator_screenshot` — `{ platform, id }`, returns an image
- `emulator_input` — `{ platform, id, action: "tap" | "swipe" | "text" | "key", ... }`

## Typical loop

1. `bb emulator list`
2. Boot the device if needed, then wait for `booted`.
3. `bb emulator screenshot …` and inspect it.
4. Tap or swipe by coordinates from the screenshot.
5. Take another screenshot to verify.

## Notes

- iOS input requires idb (`brew install idb-companion` and `pip install fb-idb`).
  Without it, screenshots still work and input returns a setup error.
- Android live view is fastest for emulators started from this plugin or with
  an explicit `-grpc <port>`; others fall back to slower adb screenshots.
- Do not use `bb emulator shutdown` unless the task wants the device stopped.