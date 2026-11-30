import { writeFile } from "node:fs/promises";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { DeviceInfo, Platform } from "./lib/types.js";
import {
  bootDevice,
  captureFullScreen,
  disposeBootWaiters,
  findDevice,
  listDevices,
  showDeviceWindow,
  shutdownDevice,
  snapshotAndroidGrpcPorts,
  loadAndroidGrpcPorts,
} from "./lib/devices.js";
import { allocateLocalPort } from "./lib/android-grpc.js";
import { disposeIdbCompanions } from "./lib/idb.js";
import { disposeSimNativeInput, setSimNativeDataDir } from "./lib/sim-native-input.js";
import { disposeIdbBridges } from "./lib/idb-bridge.js";
import { disposeAndroidTouches } from "./lib/android-touch.js";
import { sendKey, sendSwipe, sendTap, sendText } from "./lib/input.js";
import { StreamHub, type StreamConfig } from "./lib/stream.js";

const platformSchema = z.enum(["ios", "android"]);

const deviceSchema = z.object({
  id: z.string(),
  platform: platformSchema,
  name: z.string(),
  state: z.enum(["booted", "shutdown", "booting", "unknown"]),
  kind: z.enum(["simulator", "emulator", "device"]),
  detail: z.string().nullable(),
  serial: z.string().nullable(),
  screenWidth: z.number().nullable(),
  screenHeight: z.number().nullable(),
  scale: z.number().nullable(),
});

const deviceTargetSchema = z
  .object({
    platform: platformSchema,
    id: z.string().min(1),
  })
  .strict();

export const rpcContract = defineRpcContract({
  devices_list: {
    input: z.null(),
    output: z.object({
      devices: z.array(deviceSchema),
      warnings: z.array(z.string()),
    }),
  },
  device_boot: {
    input: deviceTargetSchema,
    output: z.object({ ok: z.boolean(), message: z.string().nullable() }),
  },
  device_shutdown: {
    input: deviceTargetSchema,
    output: z.object({ ok: z.boolean(), message: z.string().nullable() }),
  },
  device_show: {
    input: deviceTargetSchema,
    output: z.object({ shown: z.boolean(), message: z.string() }),
  },
});

function asPlatform(value: string | undefined): Platform | null {
  return value === "ios" || value === "android" ? value : null;
}

function fail(message: string): never {
  throw new Error(message);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
  setSimNativeDataDir(() => {
    try {
      return bb.server.experimental_dataDir;
    } catch {
      return null;
    }
  });

  const settings = bb.settings.define({
    ios_fps: {
      type: "number",
      label: "iOS live view frame rate",
      default: 30,
      experimental_schema: z.number().int().min(1).max(30),
    },
    android_fps: {
      type: "number",
      label: "Android live view frame rate",
      default: 30,
      experimental_schema: z.number().int().min(1).max(30),
    },
    android_show_window: {
      type: "boolean",
      label: "Start Android emulators with a window",
      default: false,
    },
    simulator_chrome_height: {
      type: "number",
      label: "Simulator title bar height (points)",
      default: 44,
      experimental_schema: z.number().min(0).max(200),
    },
  });

  const initial = await settings.get();
  const savedGrpcPorts =
    (await bb.storage.kv.get<Record<string, number>>("android-grpc-ports")) ?? {};
  loadAndroidGrpcPorts(savedGrpcPorts);
  let config: StreamConfig = {
    iosFps: initial.ios_fps,
    androidFps: initial.android_fps,
    chromeHeight: initial.simulator_chrome_height,
  };
  let showAndroidWindow = initial.android_show_window;
  settings.onChange((next) => {
    config = {
      iosFps: next.ios_fps,
      androidFps: next.android_fps,
      chromeHeight: next.simulator_chrome_height,
    };
    showAndroidWindow = next.android_show_window;
  });

  const hub = new StreamHub(
    () => config,
    () => bb.server.experimental_dataDir,
  );
  const changed = () => bb.realtime.publish("devices-changed", { at: Date.now() });

  function send(socket: { readyState: number; send(data: string | Uint8Array): void }, value: unknown) {
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(value));
    } catch {
      // socket is gone; onClose cleans up
    }
  }

  async function resolveTarget(platform: Platform, id: string): Promise<DeviceInfo> {
    const device = await findDevice(platform, id);
    if (device === null) fail(`Unknown ${platform} device: ${id}`);
    return device;
  }

  async function bootWithGrpc(device: DeviceInfo): Promise<void> {
    let grpcPort: number | undefined;
    if (device.platform === "android" && device.serial === null) {
      try {
        grpcPort = await allocateLocalPort();
      } catch {
        grpcPort = undefined;
      }
    }
    await bootDevice(device, changed, grpcPort, showAndroidWindow);
    if (grpcPort !== undefined) {
      await bb.storage.kv.set("android-grpc-ports", snapshotAndroidGrpcPorts());
    }
    changed();
  }

  async function deviceListOutput() {
    const result = await listDevices();
    return { devices: result.devices, warnings: result.warnings };
  }

  bb.rpc.register(rpcContract, {
    devices_list: () => deviceListOutput(),
    device_boot: async ({ platform, id }) => {
      const device = await resolveTarget(platform, id);
      if (device.state === "booted") return { ok: true, message: null };
      await bootWithGrpc(device);
      return { ok: true, message: null };
    },
    device_shutdown: async ({ platform, id }) => {
      const device = await resolveTarget(platform, id);
      await shutdownDevice(device, changed);
      changed();
      return { ok: true, message: null };
    },
    device_show: async ({ platform, id }) => {
      const device = await resolveTarget(platform, id);
      return showDeviceWindow(device);
    },
  });

  bb.http.experimental_websocket("/stream", () => {
    let subscribing = false;
    return {
      onMessage(socket, data) {
        if (typeof data !== "string") return;
        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch {
          return;
        }
        if (typeof payload !== "object" || payload === null) return;
        const message = payload as Record<string, unknown>;
        const type = message.type;

        if (type === "subscribe") {
          if (subscribing) return;
          const platform = asPlatform(typeof message.platform === "string" ? message.platform : undefined);
          const deviceId = typeof message.deviceId === "string" ? message.deviceId : null;
          if (platform === null || deviceId === null) {
            send(socket, { type: "error", message: "Invalid subscribe message." });
            return;
          }
          subscribing = true;
          void (async () => {
            try {
              const device = await resolveTarget(platform, deviceId);
              if (device.state !== "booted") {
                send(socket, {
                  type: "error",
                  message: `${device.name} is not running. Start it first.`,
                });
                return;
              }
              hub.subscribe(socket, device);
            } catch (cause) {
              send(socket, {
                type: "error",
                message: cause instanceof Error ? cause.message : String(cause),
              });
            } finally {
              subscribing = false;
            }
          })();
          return;
        }

        if (type === "unsubscribe") {
          hub.unsubscribe(socket);
          return;
        }

        if (type === "touch") {
          const action = message.action;
          if (action !== "down" && action !== "move" && action !== "up") return;
          const x = finite(message.x);
          const y = finite(message.y);
          if (x === null || y === null) return;
          hub.input(socket, { type: "touch", action, x, y });
          return;
        }
        if (type === "tap") {
          const x = finite(message.x);
          const y = finite(message.y);
          if (x === null || y === null) return;
          hub.input(socket, { type: "tap", x, y });
          return;
        }
        if (type === "swipe") {
          const x1 = finite(message.x1);
          const y1 = finite(message.y1);
          const x2 = finite(message.x2);
          const y2 = finite(message.y2);
          if (x1 === null || y1 === null || x2 === null || y2 === null) return;
          const durationMs = finite(message.durationMs) ?? 250;
          hub.input(socket, { type: "swipe", x1, y1, x2, y2, durationMs });
          return;
        }
        if (type === "text") {
          if (typeof message.text !== "string" || message.text.length > 4_000) return;
          hub.input(socket, { type: "text", text: message.text });
          return;
        }
        if (type === "key") {
          if (typeof message.key !== "string" || message.key.length > 24) return;
          hub.input(socket, { type: "key", key: message.key });
        }
      },
      onClose(socket) {
        hub.unsubscribe(socket);
      },
      onError(socket) {
        hub.unsubscribe(socket);
      },
    };
  });

  const usage = [
    "Usage:",
    "  bb emulator list [--json]",
    "  bb emulator boot <ios|android> <device>",
    "  bb emulator shutdown <ios|android> <device>",
    "  bb emulator show <ios|android> <device>",
    "  bb emulator screenshot <ios|android> <device> [out.jpg] [--json]",
    "  bb emulator tap <ios|android> <device> <x> <y>",
    "  bb emulator swipe <ios|android> <device> <x1> <y1> <x2> <y2> [durationMs]",
    "  bb emulator text <ios|android> <device> <text...>",
    "  bb emulator key <ios|android> <device> touch|home|back|enter|delete|escape|tab|up|down|left|right",
    "",
    "Coordinates are absolute: iOS points (393×852 for an iPhone 14 Pro) or",
    "Android pixels. Use `bb emulator screenshot` to see the current screen.",
  ].join("\n");

  function cliResult(ok: boolean, stdout: string, stderr = "") {
    return ok ? { exitCode: 0, stdout } : { exitCode: 1, stderr };
  }

  bb.cli.register({
    name: "emulator",
    summary: "List, boot, and drive iOS simulators and Android emulators",
    commands: [
      { name: "list", summary: "List simulators, emulators, and devices", usage: "bb emulator list [--json]" },
      { name: "boot", summary: "Boot a simulator or emulator", usage: "bb emulator boot <ios|android> <device>" },
      { name: "shutdown", summary: "Shut a device down", usage: "bb emulator shutdown <ios|android> <device>" },
      { name: "show", summary: "Open the Simulator window", usage: "bb emulator show <ios|android> <device>" },
      { name: "screenshot", summary: "Save a device screenshot", usage: "bb emulator screenshot <ios|android> <device> [out.jpg]" },
      { name: "tap", summary: "Tap a point", usage: "bb emulator tap <ios|android> <device> <x> <y>" },
      { name: "swipe", summary: "Swipe between two points", usage: "bb emulator swipe <ios|android> <device> <x1> <y1> <x2> <y2> [durationMs]" },
      { name: "text", summary: "Type text into the device", usage: "bb emulator text <ios|android> <device> <text...>" },
      { name: "key", summary: "Send a hardware key", usage: "bb emulator key <ios|android> <device> <key>" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((arg) => arg !== "--json");
      const [command, ...rest] = args;
      if (command === undefined || command === "help" || command === "--help") {
        return cliResult(true, usage);
      }

      if (command === "list") {
        const output = await deviceListOutput();
        if (json) return cliResult(true, JSON.stringify(output, null, 2));
        const lines = output.devices.map(
          (device) =>
            `${device.platform}\t${device.state}\t${device.id}\t${device.name}${
              device.detail === null ? "" : `\t${device.detail}`
            }`,
        );
        if (output.warnings.length > 0) {
          lines.push("", ...output.warnings.map((warning) => `warning: ${warning}`));
        }
        return cliResult(true, lines.length === 0 ? "No devices." : lines.join("\n"));
      }

      const platform = asPlatform(rest[0]);
      const id = rest[1];
      if (platform === null || id === undefined) return cliResult(false, "", usage);
      const device = await resolveTarget(platform, id);

      switch (command) {
        case "boot": {
          await bootWithGrpc(device);
          return cliResult(true, `Booting ${device.name} (${device.platform}).`);
        }
        case "shutdown": {
          await shutdownDevice(device, changed);
          changed();
          return cliResult(true, `Shut down ${device.name}.`);
        }
        case "show": {
          const result = await showDeviceWindow(device);
          return cliResult(result.shown, result.message, result.shown ? "" : result.message);
        }
        case "screenshot": {
          const capture = await captureFullScreen(device);
          const extension = capture.mimeType === "image/png" ? "png" : "jpg";
          const out = rest[2] ?? path.join(process.cwd(), `emulator-${device.platform}-${device.id}.${extension}`);
          await writeFile(out, capture.data);
          const summary = `${out} (${capture.width}×${capture.height}, ${capture.mimeType})`;
          return cliResult(true, json ? JSON.stringify({ path: out, width: capture.width, height: capture.height }) : summary);
        }
        case "tap": {
          const x = Number(rest[2]);
          const y = Number(rest[3]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return cliResult(false, "", usage);
          await sendTap(device, x, y);
          return cliResult(true, `Tapped ${x},${y} on ${device.name}.`);
        }
        case "swipe": {
          const x1 = Number(rest[2]);
          const y1 = Number(rest[3]);
          const x2 = Number(rest[4]);
          const y2 = Number(rest[5]);
          const durationMs = rest[6] === undefined ? 250 : Number(rest[6]);
          if (![x1, y1, x2, y2, durationMs].every(Number.isFinite)) return cliResult(false, "", usage);
          await sendSwipe(device, x1, y1, x2, y2, durationMs);
          return cliResult(true, `Swiped on ${device.name}.`);
        }
        case "text": {
          const text = rest.slice(2).join(" ");
          if (text === "") return cliResult(false, "", usage);
          await sendText(device, text);
          return cliResult(true, `Typed into ${device.name}.`);
        }
        case "key": {
          const key = rest[2];
          if (key === undefined) return cliResult(false, "", usage);
          const width = device.screenWidth === null ? 0 : device.screenWidth / (device.scale ?? 1);
          const height = device.screenHeight === null ? 0 : device.screenHeight / (device.scale ?? 1);
          await sendKey(device, key, width, height);
          return cliResult(true, `Sent ${key} to ${device.name}.`);
        }
        default:
          return cliResult(false, "", usage);
      }
    },
  });

  bb.agents.registerTool({
    name: "emulator_list",
    description:
      "List iOS simulators and Android emulators/devices with their ids, state, and platform.",
    parameters: z.object({}),
    async execute() {
      const output = await deviceListOutput();
      const lines = output.devices.map(
        (device) =>
          `${device.platform}\t${device.state}\t${device.id}\t${device.name}${
            device.detail === null ? "" : `\t${device.detail}`
          }`,
      );
      return {
        content: [
          {
            type: "text",
            text: lines.length === 0 ? "No devices." : lines.join("\n"),
          },
        ],
      };
    },
  });

  bb.agents.registerTool({
    name: "emulator_boot",
    description: "Boot an iOS simulator or Android emulator by its id.",
    parameters: z.object({ platform: platformSchema, id: z.string().min(1) }).strict(),
    async execute({ platform, id }) {
      const device = await resolveTarget(platform, id);
      await bootWithGrpc(device);
      return { content: [{ type: "text", text: `Booting ${device.name}.` }] };
    },
  });

  bb.agents.registerTool({
    name: "emulator_screenshot",
    description:
      "Take a screenshot of a running iOS simulator or Android emulator. Returns the device screen as an image.",
    parameters: z.object({ platform: platformSchema, id: z.string().min(1) }).strict(),
    async execute({ platform, id }) {
      const device = await resolveTarget(platform, id);
      const capture = await captureFullScreen(device);
      return {
        content: [
          { type: "text", text: `${device.name} (${capture.width}×${capture.height})` },
          {
            type: "image",
            data: capture.data.toString("base64"),
            mimeType: capture.mimeType,
          },
        ],
      };
    },
  });

  bb.agents.registerTool({
    name: "emulator_input",
    description:
      "Drive a running iOS simulator or Android emulator: tap, swipe, type text, or send a hardware key (home, back, enter, delete, escape, tab, up, down, left, right). Tap and swipe coordinates are absolute device coordinates: iOS points, Android pixels.",
    parameters: z
      .object({
        platform: platformSchema,
        id: z.string().min(1),
        action: z.enum(["tap", "swipe", "text", "key"]),
        x: z.number().optional(),
        y: z.number().optional(),
        x1: z.number().optional(),
        y1: z.number().optional(),
        x2: z.number().optional(),
        y2: z.number().optional(),
        durationMs: z.number().optional(),
        text: z.string().optional(),
        key: z.string().optional(),
      })
      .strict(),
    async execute(params) {
      const device = await resolveTarget(params.platform, params.id);
      if (params.action === "tap") {
        if (params.x === undefined || params.y === undefined) fail("tap needs x and y");
        await sendTap(device, params.x, params.y);
        return { content: [{ type: "text", text: `Tapped ${params.x},${params.y}.` }] };
      }
      if (params.action === "swipe") {
        if (
          params.x1 === undefined ||
          params.y1 === undefined ||
          params.x2 === undefined ||
          params.y2 === undefined
        ) {
          fail("swipe needs x1, y1, x2, y2");
        }
        await sendSwipe(device, params.x1, params.y1, params.x2, params.y2, params.durationMs ?? 250);
        return { content: [{ type: "text", text: "Swiped." }] };
      }
      if (params.action === "text") {
        if (params.text === undefined) fail("text needs text");
        await sendText(device, params.text);
        return { content: [{ type: "text", text: "Typed." }] };
      }
      if (params.key === undefined) fail("key needs key");
      const width = device.screenWidth === null ? 0 : device.screenWidth / (device.scale ?? 1);
      const height = device.screenHeight === null ? 0 : device.screenHeight / (device.scale ?? 1);
      await sendKey(device, params.key, width, height);
      return { content: [{ type: "text", text: `Sent ${params.key}.` }] };
    },
  });

  bb.onDispose(() => {
    hub.dispose();
    disposeBootWaiters();
    disposeIdbBridges();
    disposeIdbCompanions();
    disposeAndroidTouches();
    disposeSimNativeInput();
  });
}