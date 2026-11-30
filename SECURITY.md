# Security

This plugin is full-trust code running inside the local BB server.

## What it can do

- Run `xcrun simctl`, `screencapture`, `osascript`, `open`, `idb`, `swiftc`, `adb`, and the Android emulator on this Mac.
- Compile and run two small helpers: a ScreenCaptureKit capture process and a persistent idb HID bridge.
- Capture the Simulator window and the Android emulator framebuffer.
- Send taps, held gestures, text, and key events to booted simulators and emulators.
- Read and write small amounts of plugin storage (the Android gRPC port map and the compiled helper).

It does not install apps, change device settings, or make network requests on its own.

## Android gRPC port

Emulators started by this plugin run with an explicit `-grpc <port>`. That flag
disables the emulator's JWT check for the port and, on current emulator builds,
the listener may be bound to **all network interfaces** rather than only
localhost. The port is therefore an unauthenticated device-control endpoint
while the emulator runs.

- Use this plugin on a trusted, single-user network.
- Do not expose the emulator host to an untrusted network while an emulator is
  running.
- Stop the emulator when it is not needed; the listener disappears with it.
- The plugin picks a random free port, but that is not a security control.

The plugin does not add a firewall rule; the host firewall and network
configuration are the operator's responsibility.

## Other boundaries

- The live-view WebSocket is served by BB at `/api/v1/plugins/emulator/http/stream`
  with BB's `local` auth: the BB app origin or no Origin header. Other local
  clients can call it.
- `screencapture -l` captures only the Simulator window, not the whole desktop.
  macOS may ask for Screen Recording permission for bb; the ScreenCaptureKit
  helper checks `CGPreflightScreenCaptureAccess`.
- The idb bridge is a local Python process talking to the companion's Unix
  socket under `/tmp/idb`; it is stopped when the plugin is disposed.
- The persistent adb shell writes local `input` commands to a connected device.

## Credentials

The plugin stores no accounts, API keys, or device credentials. The Android gRPC
port map is non-secret configuration in BB's plugin key-value storage.