import type { DeviceInfo } from "./types.js";
import { findAndroidSerial } from "./devices.js";
import { resolveAdb, run } from "./exec.js";
import { runIdb } from "./idb.js";
import { runIdbHid } from "./idb-bridge.js";
import { runSimNativeInput } from "./sim-native-input.js";

async function androidSerial(device: DeviceInfo): Promise<string> {
  const serial = device.serial ?? (await findAndroidSerial(device.id));
  if (serial === null) throw new Error("This Android device is not connected.");
  return serial;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export async function sendTap(device: DeviceInfo, x: number, y: number): Promise<void> {
  const px = Math.round(x);
  const py = Math.round(y);
  if (device.platform === "ios") {
    if (await runSimNativeInput(device.id, { type: "tap", x: px, y: py, hold: 80 })) return;
    if (await runIdbHid(device.id, { op: "tap", x: px, y: py })) return;
    await runIdb(device.id, ["ui", "tap", String(px), String(py)]);
    return;
  }
  const adb = resolveAdb();
  if (adb === null) throw new Error("adb not found.");
  const serial = await androidSerial(device);
  await run(adb, ["-s", serial, "shell", "input", "tap", String(px), String(py)], {
    timeoutMs: 15_000,
  });
}

export async function sendSwipe(
  device: DeviceInfo,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs: number,
): Promise<void> {
  const duration = clamp(Math.round(durationMs), 80, 3_000);
  if (device.platform === "ios") {
    const width = device.screenWidth;
    const height = device.screenHeight;
    const scale = device.scale ?? 1;
    if (width !== null && height !== null) {
      const logicalWidth = width / scale;
      const logicalHeight = height / scale;
      if (
        await runSimNativeInput(device.id, {
          type: "touch",
          phase: "down",
          x: x1 / logicalWidth,
          y: y1 / logicalHeight,
        })
      ) {
        await runSimNativeInput(device.id, {
          type: "touch",
          phase: "up",
          x: x2 / logicalWidth,
          y: y2 / logicalHeight,
        });
        return;
      }
    }
    if (
      await runIdbHid(device.id, {
        op: "swipe",
        x1: Math.round(x1),
        y1: Math.round(y1),
        x2: Math.round(x2),
        y2: Math.round(y2),
        duration: duration / 1_000,
      })
    ) {
      return;
    }
    await runIdb(device.id, [
      "ui",
      "swipe",
      String(Math.round(x1)),
      String(Math.round(y1)),
      String(Math.round(x2)),
      String(Math.round(y2)),
      "--duration",
      (duration / 1_000).toFixed(2),
    ]);
    return;
  }
  const adb = resolveAdb();
  if (adb === null) throw new Error("adb not found.");
  const serial = await androidSerial(device);
  await run(
    adb,
    [
      "-s",
      serial,
      "shell",
      "input",
      "swipe",
      String(Math.round(x1)),
      String(Math.round(y1)),
      String(Math.round(x2)),
      String(Math.round(y2)),
      String(duration),
    ],
    { timeoutMs: 15_000 },
  );
}

function androidTextArgument(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/([()<>|;&*~"'`$!#[\]{}])/g, "\\$1")
    .replace(/ /g, "%s");
}

export async function sendText(device: DeviceInfo, text: string): Promise<void> {
  if (text === "") return;
  if (device.platform === "ios") {
    if (await runIdbHid(device.id, { op: "text", text })) return;
    await runIdb(device.id, ["ui", "text", text], { timeoutMs: 30_000 });
    return;
  }
  const adb = resolveAdb();
  if (adb === null) throw new Error("adb not found.");
  const serial = await androidSerial(device);
  await run(
    adb,
    ["-s", serial, "shell", "input", "text", androidTextArgument(text)],
    { timeoutMs: 30_000 },
  );
}

const IOS_KEYS: Record<string, string> = {
  enter: "40",
  return: "40",
  delete: "42",
  backspace: "42",
  escape: "41",
  esc: "41",
  tab: "43",
  space: "44",
  up: "82",
  down: "81",
  left: "80",
  right: "79",
};

const ANDROID_KEYCODES: Record<string, string> = {
  home: "3",
  back: "4",
  enter: "66",
  return: "66",
  delete: "67",
  backspace: "67",
  escape: "111",
  esc: "111",
  tab: "61",
  space: "62",
  up: "19",
  down: "20",
  left: "21",
  right: "22",
  power: "26",
  menu: "82",
};

export async function sendKey(
  device: DeviceInfo,
  key: string,
  inputWidth: number,
  inputHeight: number,
): Promise<void> {
  const normalized = key.toLowerCase();
  if (device.platform === "ios") {
    const button =
      normalized === "home"
        ? "home"
        : normalized === "lock"
          ? "lock"
          : normalized === "siri"
            ? "siri"
            : null;
    if (button !== null) {
      if (await runSimNativeInput(device.id, { type: "button-tap", name: button })) return;
      if (await runIdbHid(device.id, { op: "button", button: button.toUpperCase() as "HOME" | "LOCK" | "SIRI" })) return;
      await runIdb(device.id, ["ui", "button", button.toUpperCase()]);
      return;
    }
    if (normalized === "back") {
      // iOS has no back button; perform the system edge-swipe gesture.
      await sendSwipe(
        device,
        1,
        inputHeight * 0.5,
        inputWidth * 0.7,
        inputHeight * 0.5,
        220,
      );
      return;
    }
    const code = IOS_KEYS[normalized];
    if (code === undefined) throw new Error(`Unknown iOS key: ${key}`);
    if (await runSimNativeInput(device.id, { type: "keyboard", usage: Number(code), phase: "down" })) {
      await runSimNativeInput(device.id, { type: "keyboard", usage: Number(code), phase: "up" });
      return;
    }
    if (await runIdbHid(device.id, { op: "key", keycode: Number(code) })) return;
    await runIdb(device.id, ["ui", "key", code]);
    return;
  }

  const adb = resolveAdb();
  if (adb === null) throw new Error("adb not found.");
  const serial = await androidSerial(device);
  const code = ANDROID_KEYCODES[normalized];
  if (code === undefined) throw new Error(`Unknown Android key: ${key}`);
  await run(adb, ["-s", serial, "shell", "input", "keyevent", code], {
    timeoutMs: 15_000,
  });
}