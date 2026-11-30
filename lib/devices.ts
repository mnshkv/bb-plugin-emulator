import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeviceInfo, DeviceState, Platform } from "./types.js";
import {
  resolveAdb,
  resolveEmulator,
  resolveOpen,
  resolveXcrun,
  run,
  runRaw,
  sleep,
  spawnDetached,
} from "./exec.js";

export interface DeviceList {
  devices: DeviceInfo[];
  warnings: string[];
}

export interface ScreenSize {
  /** Physical width in pixels. */
  width: number;
  /** Physical height in pixels. */
  height: number;
  /** Pixels per logical point (iOS); 1 elsewhere. */
  scale: number;
}

const iosScreenCache = new Map<string, ScreenSize>();
const bootingAvds = new Set<string>();
const bootWaiters = new Map<string, AbortController>();
const androidGrpcPorts = new Map<string, number>();

export function setAndroidGrpcPort(avd: string, port: number): void {
  androidGrpcPorts.set(avd, port);
}

export function getAndroidGrpcPort(avd: string): number | null {
  return androidGrpcPorts.get(avd) ?? null;
}

export function loadAndroidGrpcPorts(record: Record<string, number>): void {
  androidGrpcPorts.clear();
  for (const [avd, port] of Object.entries(record)) {
    if (Number.isFinite(port) && port > 0) androidGrpcPorts.set(avd, port);
  }
}

export function snapshotAndroidGrpcPorts(): Record<string, number> {
  return Object.fromEntries(androidGrpcPorts);
}

function requireXcrun(): string {
  const xcrun = resolveXcrun();
  if (xcrun === null) throw new Error("Xcode command line tools are not installed (xcrun not found).");
  return xcrun;
}

function requireAdb(): string {
  const adb = resolveAdb();
  if (adb === null) {
    throw new Error(
      "Android platform-tools not found. Set ANDROID_SDK_ROOT or install the Android SDK.",
    );
  }
  return adb;
}

export async function getIosScreen(udid: string): Promise<ScreenSize | null> {
  const cached = iosScreenCache.get(udid);
  if (cached !== undefined) return cached;
  const xcrun = resolveXcrun();
  if (xcrun === null) return null;
  const keys = [
    "SIMULATOR_MAINSCREEN_WIDTH",
    "SIMULATOR_MAINSCREEN_HEIGHT",
    "SIMULATOR_MAINSCREEN_SCALE",
  ];
  const values = await Promise.all(
    keys.map((key) =>
      runRaw(xcrun, ["simctl", "getenv", udid, key], { timeoutMs: 8_000 }).catch(() => null),
    ),
  );
  const numbers = values.map((value) => {
    if (value === null) return Number.NaN;
    return Number.parseFloat(value.stdout.toString("utf8").trim());
  });
  const [width, height, scale] = numbers;
  if (
    width === undefined ||
    height === undefined ||
    scale === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(scale) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0
  ) {
    return null;
  }
  const screen = { width: Math.round(width), height: Math.round(height), scale };
  iosScreenCache.set(udid, screen);
  return screen;
}

async function listIosDevices(): Promise<{ devices: DeviceInfo[]; warning: string | null }> {
  const xcrun = resolveXcrun();
  if (xcrun === null) {
    return { devices: [], warning: "Xcode not found: install Xcode to use iOS simulators." };
  }
  let payload: unknown;
  try {
    const result = await run(xcrun, ["simctl", "list", "devices", "-j"], {
      timeoutMs: 20_000,
    });
    payload = JSON.parse(result.stdout.toString("utf8"));
  } catch (cause) {
    return {
      devices: [],
      warning: `Could not list iOS simulators: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const runtimes =
    typeof payload === "object" && payload !== null && "devices" in payload
      ? (payload as { devices?: Record<string, unknown> }).devices
      : undefined;
  if (runtimes === undefined || typeof runtimes !== "object" || runtimes === null) {
    return { devices: [], warning: null };
  }

  const devices: DeviceInfo[] = [];
  for (const [runtimeId, entries] of Object.entries(runtimes)) {
    if (!runtimeId.includes(".SimRuntime.iOS-")) continue;
    if (!Array.isArray(entries)) continue;
    const runtime = runtimeId
      .split(".SimRuntime.")[1]
      ?.replaceAll("-", ".")
      .replace(/^iOS\./, "iOS ") ?? runtimeId;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const candidate = entry as {
        udid?: unknown;
        name?: unknown;
        state?: unknown;
        isAvailable?: unknown;
      };
      if (typeof candidate.udid !== "string" || typeof candidate.name !== "string") continue;
      if (candidate.isAvailable === false) continue;
      const state: DeviceState =
        candidate.state === "Booted" ? "booted" : candidate.state === "Shutdown" ? "shutdown" : "unknown";
      const screen = state === "booted" ? await getIosScreen(candidate.udid) : null;
      devices.push({
        id: candidate.udid,
        platform: "ios",
        name: candidate.name,
        state,
        kind: "simulator",
        detail: runtime,
        serial: null,
        screenWidth: screen?.width ?? null,
        screenHeight: screen?.height ?? null,
        scale: screen?.scale ?? null,
      });
    }
  }
  devices.sort((a, b) => a.name.localeCompare(b.name));
  return { devices, warning: null };
}

interface AdbDevice {
  serial: string;
  state: string;
  model: string | null;
}

async function adbDevices(adb: string): Promise<AdbDevice[]> {
  const result = await runRaw(adb, ["devices", "-l"], { timeoutMs: 15_000 });
  const lines = result.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines[0]?.startsWith("List of devices") === true) lines.shift();
  const devices: AdbDevice[] = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (serial === undefined || state === undefined) continue;
    const model = /model:(\S+)/.exec(line)?.[1]?.replaceAll("_", " ") ?? null;
    devices.push({ serial, state, model });
  }
  return devices;
}

async function avdNameForSerial(adb: string, serial: string): Promise<string | null> {
  if (!serial.startsWith("emulator-")) return null;
  const result = await runRaw(adb, ["-s", serial, "emu", "avd", "name"], {
    timeoutMs: 8_000,
  });
  const name = result.stdout.toString("utf8").split("\n")[0]?.trim() ?? "";
  return name === "" || name === "OK" ? null : name;
}

function adbStateToDeviceState(state: string): DeviceState {
  if (state === "device") return "booted";
  if (state === "offline" || state === "authorizing" || state === "connecting") return "booting";
  return "unknown";
}

async function listAndroidDevices(): Promise<{ devices: DeviceInfo[]; warnings: string[] }> {
  const adb = resolveAdb();
  const emulator = resolveEmulator();
  const warnings: string[] = [];
  if (adb === null) {
    return {
      devices: [],
      warnings: ["Android platform-tools not found: install the Android SDK or set ANDROID_SDK_ROOT."],
    };
  }

  let adbList: AdbDevice[] = [];
  try {
    adbList = await adbDevices(adb);
  } catch (cause) {
    warnings.push(
      `Could not list Android devices: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const serialToAvd = new Map<string, string>();
  await Promise.all(
    adbList
      .filter((device) => device.serial.startsWith("emulator-"))
      .map(async (device) => {
        const name = await avdNameForSerial(adb, device.serial).catch(() => null);
        if (name !== null) serialToAvd.set(device.serial, name);
      }),
  );

  const avdNames: string[] = [];
  if (emulator !== null) {
    try {
      const result = await runRaw(emulator, ["-list-avds"], { timeoutMs: 15_000 });
      for (const line of result.stdout.toString("utf8").split("\n")) {
        const name = line.trim();
        if (name !== "" && !avdNames.includes(name)) avdNames.push(name);
      }
    } catch (cause) {
      warnings.push(
        `Could not list Android emulators: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  } else {
    warnings.push("Android emulator binary not found; only connected devices are listed.");
  }

  const devices: DeviceInfo[] = [];
  const usedSerials = new Set<string>();

  for (const avd of avdNames) {
    const serial =
      [...serialToAvd.entries()].find(([, name]) => name === avd)?.[0] ?? null;
    if (serial !== null) usedSerials.add(serial);
    const adbEntry = serial === null ? null : adbList.find((device) => device.serial === serial) ?? null;
    const state: DeviceState =
      serial === null
        ? bootingAvds.has(avd)
          ? "booting"
          : "shutdown"
        : adbEntry === null
          ? "unknown"
          : adbStateToDeviceState(adbEntry.state);
    devices.push({
      id: avd,
      platform: "android",
      name: avd,
      state,
      kind: "emulator",
      detail: serial === null ? "not running" : serial,
      serial,
      screenWidth: null,
      screenHeight: null,
      scale: null,
    });
  }

  for (const entry of adbList) {
    if (usedSerials.has(entry.serial)) continue;
    const avd = serialToAvd.get(entry.serial) ?? null;
    const isEmulator = entry.serial.startsWith("emulator-");
    devices.push({
      id: avd ?? entry.serial,
      platform: "android",
      name: avd ?? entry.model ?? entry.serial,
      state: adbStateToDeviceState(entry.state),
      kind: isEmulator ? "emulator" : "device",
      detail: `${entry.serial} · ${entry.state}`,
      serial: entry.serial,
      screenWidth: null,
      screenHeight: null,
      scale: null,
    });
  }

  devices.sort((a, b) => {
    if (a.state === "booted" && b.state !== "booted") return -1;
    if (b.state === "booted" && a.state !== "booted") return 1;
    return a.name.localeCompare(b.name);
  });
  return { devices, warnings };
}

export async function listDevices(): Promise<DeviceList> {
  const [ios, android] = await Promise.all([listIosDevices(), listAndroidDevices()]);
  const warnings = [...android.warnings];
  if (ios.warning !== null) warnings.push(ios.warning);
  return { devices: [...ios.devices, ...android.devices], warnings };
}

export async function findDevice(platform: Platform, id: string): Promise<DeviceInfo | null> {
  const { devices } = await listDevices();
  return (
    devices.find(
      (device) =>
        device.platform === platform &&
        (device.id === id || device.serial === id || device.name === id),
    ) ?? null
  );
}

async function waitForIosBoot(udid: string, onChanged: () => void): Promise<void> {
  const controller = new AbortController();
  bootWaiters.get(udid)?.abort();
  bootWaiters.set(udid, controller);
  try {
    const xcrun = resolveXcrun();
    if (xcrun !== null) {
      await runRaw(xcrun, ["simctl", "bootstatus", udid, "-b"], {
        timeoutMs: 180_000,
        signal: controller.signal,
      });
    }
  } catch {
    // bootstatus is best effort
  } finally {
    bootWaiters.delete(udid);
    iosScreenCache.delete(udid);
    onChanged();
  }
}

async function waitForAndroidBoot(avd: string, onChanged: () => void): Promise<void> {
  const adb = resolveAdb();
  if (adb === null) {
    bootingAvds.delete(avd);
    return;
  }
  const controller = new AbortController();
  bootWaiters.get(avd)?.abort();
  bootWaiters.set(avd, controller);
  try {
    const deadline = Date.now() + 240_000;
    let serial: string | null = null;
    while (Date.now() < deadline && !controller.signal.aborted) {
      const devices = await adbDevices(adb).catch(() => []);
      for (const device of devices) {
        if (!device.serial.startsWith("emulator-")) continue;
        const name = await avdNameForSerial(adb, device.serial).catch(() => null);
        if (name === avd) {
          serial = device.serial;
          break;
        }
      }
      if (serial !== null) break;
      await sleep(2_000, controller.signal);
    }
    if (serial === null) return;
    while (Date.now() < deadline && !controller.signal.aborted) {
      const result = await runRaw(adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
        timeoutMs: 8_000,
        signal: controller.signal,
      }).catch(() => null);
      if (result?.stdout.toString("utf8").trim() === "1") break;
      await sleep(2_000, controller.signal);
    }
  } catch {
    // aborted or adb failed; the list reflects reality either way
  } finally {
    bootingAvds.delete(avd);
    bootWaiters.delete(avd);
    onChanged();
  }
}

export async function bootDevice(
  device: DeviceInfo,
  onChanged: () => void,
  grpcPort?: number,
  showWindow = true,
): Promise<void> {
  if (device.platform === "ios") {
    const xcrun = requireXcrun();
    await runRaw(xcrun, ["simctl", "boot", device.id], { timeoutMs: 90_000 });
    // CoreSimulator/Indigo works without Simulator.app, so booting stays headless.
    iosScreenCache.delete(device.id);
    onChanged();
    void waitForIosBoot(device.id, onChanged);
    return;
  }

  if (device.serial !== null) {
    onChanged();
    return;
  }
  const emulator = resolveEmulator();
  if (emulator === null) {
    throw new Error("Android emulator binary not found. Set ANDROID_SDK_ROOT or install the Android SDK.");
  }
  const args = [
    "-avd",
    device.id,
    "-no-snapshot-save",
    "-netdelay",
    "none",
    "-netspeed",
    "full",
  ];
  if (grpcPort !== undefined) {
    args.push("-grpc", String(grpcPort));
    setAndroidGrpcPort(device.id, grpcPort);
  }
  if (!showWindow) args.push("-no-window");
  spawnDetached(emulator, args);
  bootingAvds.add(device.id);
  onChanged();
  void waitForAndroidBoot(device.id, onChanged);
}

export async function shutdownDevice(device: DeviceInfo, onChanged: () => void): Promise<void> {
  if (device.platform === "ios") {
    const xcrun = requireXcrun();
    await runRaw(xcrun, ["simctl", "shutdown", device.id], { timeoutMs: 60_000 });
    iosScreenCache.delete(device.id);
    onChanged();
    return;
  }
  const adb = requireAdb();
  const serial = device.serial ?? (await findAndroidSerial(device.id));
  if (serial === null) {
    throw new Error("This emulator is not running.");
  }
  await runRaw(adb, ["-s", serial, "emu", "kill"], { timeoutMs: 15_000 });
  onChanged();
}

export async function getAndroidInputSize(
  serial: string,
): Promise<{ width: number; height: number } | null> {
  const adb = resolveAdb();
  if (adb === null) return null;
  const result = await runRaw(adb, ["-s", serial, "shell", "wm", "size"], {
    timeoutMs: 10_000,
  }).catch(() => null);
  if (result === null) return null;
  const text = result.stdout.toString("utf8");
  const match =
    /Override size: (\d+)x(\d+)/.exec(text) ?? /Physical size: (\d+)x(\d+)/.exec(text);
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : null;
}

export async function findAndroidSerial(avdOrSerial: string): Promise<string | null> {
  const adb = resolveAdb();
  if (adb === null) return null;
  const devices = await adbDevices(adb).catch(() => []);
  if (devices.some((device) => device.serial === avdOrSerial)) return avdOrSerial;
  for (const device of devices) {
    if (!device.serial.startsWith("emulator-")) continue;
    const name = await avdNameForSerial(adb, device.serial).catch(() => null);
    if (name === avdOrSerial) return device.serial;
  }
  return null;
}

export async function showDeviceWindow(device: DeviceInfo): Promise<{ shown: boolean; message: string }> {
  if (device.platform === "ios") {
    const open = resolveOpen();
    if (open === null) return { shown: false, message: "open is not available." };
    await runRaw(open, ["-a", "Simulator", "--args", "-CurrentDeviceUDID", device.id], {
      timeoutMs: 15_000,
    });
    return { shown: true, message: "Opened Simulator." };
  }
  return {
    shown: false,
    message: "The Android emulator window is managed by the emulator; start it with a window to see it.",
  };
}

export interface ScreenCapture {
  data: Buffer;
  mimeType: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

export async function captureFullScreen(
  device: DeviceInfo,
  signal?: AbortSignal,
): Promise<ScreenCapture> {
  const file = path.join(tmpdir(), `bb-emulator-screen-${process.pid}-${Date.now()}.jpg`);
  try {
    if (device.platform === "ios") {
      const xcrun = requireXcrun();
      await run(xcrun, ["simctl", "io", device.id, "screenshot", "--type=jpeg", file], {
        timeoutMs: 30_000,
        signal,
      });
      const data = await readFile(file);
      const screen = await getIosScreen(device.id);
      return {
        data,
        mimeType: "image/jpeg",
        width: screen?.width ?? 0,
        height: screen?.height ?? 0,
      };
    }
    const adb = requireAdb();
    const serial = device.serial ?? (await findAndroidSerial(device.id));
    if (serial === null) throw new Error("This emulator is not running.");
    const result = await run(adb, ["-s", serial, "exec-out", "screencap", "-p"], {
      timeoutMs: 30_000,
      signal,
    });
    const data = result.stdout;
    if (data.length < 24 || data[0] !== 0x89 || data[1] !== 0x50) {
      throw new Error(result.stderr || "Android screencap returned no image.");
    }
    return {
      data,
      mimeType: "image/png",
      width: data.readUInt32BE(16),
      height: data.readUInt32BE(20),
    };
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

export function disposeBootWaiters(): void {
  for (const controller of bootWaiters.values()) controller.abort();
  bootWaiters.clear();
  bootingAvds.clear();
}