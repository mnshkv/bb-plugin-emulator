import type { ExperimentalPluginWebSocket } from "@get-bb/plugin-sdk";
import type { DeviceInfo, StreamClientMessage, StreamMeta } from "./types.js";
import {
  captureFullScreen,
  findAndroidSerial,
  getAndroidGrpcPort,
  getAndroidInputSize,
  getIosScreen,
} from "./devices.js";
import { resolveAdb, run, sleep } from "./exec.js";
import {
  captureWindowJpeg,
  computeWindowGeometry,
  findSimulatorWindow,
  imageSize,
  tempCapturePath,
  type MacWindow,
} from "./ios-window.js";
import {
  AndroidGrpcUnavailable,
  AndroidScreenshotClient,
  AndroidScreenshotStream,
  defaultAndroidGrpcPort,
} from "./android-grpc.js";
import { SimCaptureStream, ensureSimCaptureBinary } from "./sim-capture.js";
import { prewarmIdb, runIdbHid } from "./idb-bridge.js";
import { resolveIdbDeveloperDir } from "./idb.js";
import { prewarmSimNativeInput, runSimNativeInput } from "./sim-native-input.js";
import { sendAndroidTouch } from "./android-touch.js";
import { sendKey, sendSwipe, sendTap, sendText } from "./input.js";

export interface StreamConfig {
  iosFps: number;
  androidFps: number;
  chromeHeight: number;
}

type MetaPayload = Omit<StreamMeta, "type" | "fps">;

interface CapturedFrame {
  data: Buffer;
  meta: MetaPayload;
}

interface Client {
  socket: ExperimentalPluginWebSocket;
  lastErrorAt: number;
}

class CaptureUnavailable extends Error {}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function sendJson(socket: ExperimentalPluginWebSocket, value: unknown): boolean {
  if (socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

class DeviceStream {
  readonly key: string;
  readonly device: DeviceInfo;
  private readonly clients = new Map<ExperimentalPluginWebSocket, Client>();
  private controller: AbortController | null = null;
  private stopRequested = false;
  private readonly getConfig: () => StreamConfig;
  private readonly onEmpty: () => void;
  private running = false;
  private lastMeta: MetaPayload | null = null;
  private inputQueue: Promise<void> = Promise.resolve();
  private windowMissingAt = 0;
  private windowCache: { window: MacWindow; at: number } | null = null;
  private androidInput: { width: number; height: number } | null = null;
  private androidGrpc: AndroidScreenshotClient | null = null;
  private androidGrpcUnavailable = false;
  private androidStream: AndroidScreenshotStream | null = null;
  private androidStreamUnavailable = false;
  private slowAndroidReported = false;
  private iosScStream: SimCaptureStream | null = null;
  private iosScUnavailable = false;
  private iosScReported = false;
  private iosTouch: { startX: number; startY: number; at: number; moved: boolean } | null = null;
  private androidTouchActive = false;
  private liveSent = false;
  private idbPrewarmed = false;
  private readonly getDataDir: () => string | null;

  constructor(
    device: DeviceInfo,
    getConfig: () => StreamConfig,
    getDataDir: () => string | null,
    onEmpty: () => void,
  ) {
    this.key = `${device.platform}:${device.id}`;
    this.device = device;
    this.getConfig = getConfig;
    this.getDataDir = getDataDir;
    this.onEmpty = onEmpty;
  }

  add(socket: ExperimentalPluginWebSocket): void {
    this.clients.set(socket, { socket, lastErrorAt: 0 });
    sendJson(socket, { type: "state", message: "Connecting…" });
    if (this.lastMeta !== null) {
      sendJson(socket, {
        ...this.lastMeta,
        type: "meta",
        fps: this.currentFps(),
      });
    }
    if (!this.running) void this.loop();
  }

  remove(socket: ExperimentalPluginWebSocket): void {
    this.clients.delete(socket);
    if (this.clients.size === 0) {
      this.controller?.abort();
      this.running = false;
      this.stopAndroidGrpc();
      this.stopIosSc();
      this.onEmpty();
    }
  }

  stop(): void {
    this.stopRequested = true;
    this.controller?.abort();
    this.stopAndroidGrpc();
    this.stopIosSc();
    this.running = false;
    this.clients.clear();
  }

  private stopAndroidGrpc(): void {
    this.androidGrpc?.close();
    this.androidGrpc = null;
    this.androidStream?.close();
    this.androidStream = null;
  }

  private stopIosSc(): void {
    this.iosScStream?.close();
    this.iosScStream = null;
    this.iosTouch = null;
    this.androidTouchActive = false;
  }

  private currentFps(): number {
    const config = this.getConfig();
    return this.device.platform === "ios"
      ? Math.max(1, Math.min(30, config.iosFps))
      : Math.max(1, Math.min(30, config.androidFps));
  }

  private broadcastJson(value: unknown): void {
    for (const [socket] of this.clients) {
      if (!sendJson(socket, value)) this.clients.delete(socket);
    }
  }

  private broadcastFrame(data: Buffer): void {
    for (const [socket] of this.clients) {
      if (socket.readyState !== 1) {
        this.clients.delete(socket);
        continue;
      }
      try {
        socket.send(data);
      } catch {
        this.clients.delete(socket);
      }
    }
  }

  private reportError(message: string): void {
    const now = Date.now();
    for (const [socket, client] of this.clients) {
      if (now - client.lastErrorAt < 4_000) continue;
      if (!sendJson(socket, { type: "error", message })) this.clients.delete(socket);
      client.lastErrorAt = now;
    }
  }

  private async captureAndroid(signal: AbortSignal): Promise<CapturedFrame> {
    const adb = resolveAdb();
    if (adb === null) throw new Error("adb not found.");
    const serial = this.device.serial ?? (await findAndroidSerial(this.device.id));
    if (serial === null) throw new Error("The emulator is not connected.");
    if (this.androidInput === null) {
      this.androidInput = await getAndroidInputSize(serial);
    }

    if (!this.androidStreamUnavailable) {
      if (this.androidStream === null) {
        const port = getAndroidGrpcPort(this.device.id) ?? defaultAndroidGrpcPort(serial);
        if (port !== null) this.androidStream = new AndroidScreenshotStream(port);
      }
      if (this.androidStream !== null) {
        try {
          const image = await this.androidStream.next(signal);
          let inputWidth = this.androidInput?.width ?? image.width;
          let inputHeight = this.androidInput?.height ?? image.height;
          if (image.width > image.height && inputWidth < inputHeight) {
            [inputWidth, inputHeight] = [inputHeight, inputWidth];
          } else if (image.width < image.height && inputWidth > inputHeight) {
            [inputWidth, inputHeight] = [inputHeight, inputWidth];
          }
          return {
            data: image.data,
            meta: {
              platform: "android",
              deviceId: this.device.id,
              mode: "screen",
              imageWidth: image.width,
              imageHeight: image.height,
              screen: { x: 0, y: 0, width: image.width, height: image.height },
              inputWidth,
              inputHeight,
            },
          };
        } catch (cause) {
          if (cause instanceof Error && cause.name === "AbortError") throw cause;
          this.androidStream.close();
          this.androidStream = null;
          this.androidStreamUnavailable = true;
        }
      }
    }

    if (!this.androidGrpcUnavailable) {
      if (this.androidGrpc === null) {
        const port = getAndroidGrpcPort(this.device.id) ?? defaultAndroidGrpcPort(serial);
        if (port !== null) this.androidGrpc = new AndroidScreenshotClient(port);
      }
      if (this.androidGrpc !== null) {
        try {
          const image = await this.androidGrpc.screenshot(signal);
          let inputWidth = this.androidInput?.width ?? image.width;
          let inputHeight = this.androidInput?.height ?? image.height;
          if (image.width > image.height && inputWidth < inputHeight) {
            [inputWidth, inputHeight] = [inputHeight, inputWidth];
          } else if (image.width < image.height && inputWidth > inputHeight) {
            [inputWidth, inputHeight] = [inputHeight, inputWidth];
          }
          return {
            data: image.data,
            meta: {
              platform: "android",
              deviceId: this.device.id,
              mode: "screen",
              imageWidth: image.width,
              imageHeight: image.height,
              screen: { x: 0, y: 0, width: image.width, height: image.height },
              inputWidth,
              inputHeight,
            },
          };
        } catch (cause) {
          if (cause instanceof Error && cause.name === "AbortError") throw cause;
          if (cause instanceof AndroidGrpcUnavailable) {
            this.androidGrpcUnavailable = true;
            this.androidGrpc.close();
            this.androidGrpc = null;
            if (!this.slowAndroidReported) {
              this.slowAndroidReported = true;
              this.reportError(
                `Fast Android capture is unavailable (${cause.message}). Using slower adb screenshots; start the emulator from this panel for the live view.`,
              );
            }
          } else {
            throw cause;
          }
        }
      }
    }

    return this.captureAndroidScreenshot(adb, serial, signal);
  }

  private async captureAndroidScreenshot(
    adb: string,
    serial: string,
    signal: AbortSignal,
  ): Promise<CapturedFrame> {
    const result = await run(adb, ["-s", serial, "exec-out", "screencap", "-p"], {
      timeoutMs: 30_000,
      signal,
    });
    const data = result.stdout;
    if (data.length < 24 || data[0] !== 0x89 || data[1] !== 0x50) {
      throw new Error(result.stderr || "Android screencap returned no image.");
    }
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    return {
      data,
      meta: {
        platform: "android",
        deviceId: this.device.id,
        mode: "screen",
        imageWidth: width,
        imageHeight: height,
        screen: { x: 0, y: 0, width, height },
        inputWidth: width,
        inputHeight: height,
      },
    };
  }

  private async captureIosWindow(signal: AbortSignal): Promise<CapturedFrame> {
    let window: MacWindow | null = null;
    if (this.windowCache !== null && Date.now() - this.windowCache.at < 2_000) {
      window = this.windowCache.window;
    }
    if (window === null) {
      window = await findSimulatorWindow(this.device.name);
      this.windowCache = window === null ? null : { window, at: Date.now() };
    }
    if (window === null) {
      throw new CaptureUnavailable(
        "Simulator window not found. Open Simulator.app to use the fast live view.",
      );
    }
    const path = tempCapturePath(window.id);
    let data: Buffer;
    try {
      data = await captureWindowJpeg(window.id, path, signal);
    } catch (cause) {
      this.windowCache = null;
      throw cause;
    }
    const size = imageSize(data);
    if (size === null) throw new Error("Could not read the Simulator window image.");

    let screen =
      this.device.screenWidth !== null &&
      this.device.screenHeight !== null &&
      this.device.scale !== null
        ? {
            width: this.device.screenWidth,
            height: this.device.screenHeight,
            scale: this.device.scale,
          }
        : null;
    if (screen === null) screen = await getIosScreen(this.device.id);
    if (screen === null) {
      throw new Error("Could not read the simulator screen size. Is the device booted?");
    }

    const geometry = computeWindowGeometry({
      windowWidth: window.width,
      windowHeight: window.height,
      imageWidth: size.width,
      imageHeight: size.height,
      physicalWidth: screen.width,
      physicalHeight: screen.height,
      scale: screen.scale,
      chromeHeight: this.getConfig().chromeHeight,
    });
    return {
      data,
      meta: {
        platform: "ios",
        deviceId: this.device.id,
        mode: "window",
        imageWidth: geometry.imageWidth,
        imageHeight: geometry.imageHeight,
        screen: geometry.screen,
        inputWidth: geometry.inputWidth,
        inputHeight: geometry.inputHeight,
      },
    };
  }

  private async captureIosFramebuffer(signal: AbortSignal): Promise<CapturedFrame> {
    const capture = await captureFullScreen(this.device, signal);
    const screen = await getIosScreen(this.device.id);
    let inputWidth = screen === null ? capture.width : Math.round(screen.width / screen.scale);
    let inputHeight = screen === null ? capture.height : Math.round(screen.height / screen.scale);
    if (capture.width > capture.height && inputWidth < inputHeight) {
      [inputWidth, inputHeight] = [inputHeight, inputWidth];
    }
    return {
      data: capture.data,
      meta: {
        platform: "ios",
        deviceId: this.device.id,
        mode: "screen",
        imageWidth: capture.width,
        imageHeight: capture.height,
        screen: { x: 0, y: 0, width: capture.width, height: capture.height },
        inputWidth,
        inputHeight,
      },
    };
  }

  private async captureIos(signal: AbortSignal): Promise<CapturedFrame> {
    if (!this.iosScUnavailable) {
      if (this.iosScStream === null) {
        const dataDir = this.getDataDir();
        if (dataDir !== null) {
          try {
            const binary = await ensureSimCaptureBinary(dataDir);
            this.iosScStream = new SimCaptureStream(
              binary,
              this.device.id,
              await resolveIdbDeveloperDir(),
            );
            if (!this.idbPrewarmed) {
              this.idbPrewarmed = true;
              prewarmIdb(this.device.id);
            }
          } catch (cause) {
            this.iosScUnavailable = true;
            if (!this.iosScReported) {
              this.iosScReported = true;
              this.reportError(
                `High-FPS iOS capture unavailable (${
                  cause instanceof Error ? cause.message : String(cause)
                }). Falling back to screencapture.`,
              );
            }
          }
        } else {
          this.iosScUnavailable = true;
        }
      }

      if (this.iosScStream !== null) {
        try {
          const frame = await this.iosScStream.next(signal);
          let screen =
            this.device.screenWidth !== null &&
            this.device.screenHeight !== null &&
            this.device.scale !== null
              ? {
                  width: this.device.screenWidth,
                  height: this.device.screenHeight,
                  scale: this.device.scale,
                }
              : null;
          if (screen === null) screen = await getIosScreen(this.device.id);
          if (screen === null) {
            throw new Error("Could not read the simulator screen size. Is the device booted?");
          }
          return {
            data: frame.data,
            meta: {
              platform: "ios",
              deviceId: this.device.id,
              mode: "screen",
              imageWidth: frame.meta.width,
              imageHeight: frame.meta.height,
              screen: { x: 0, y: 0, width: frame.meta.width, height: frame.meta.height },
              inputWidth: Math.round(frame.meta.windowWidth),
              inputHeight: Math.round(frame.meta.windowHeight),
            },
          };
        } catch (cause) {
          if (cause instanceof Error && cause.name === "AbortError") throw cause;
          this.iosScStream.close();
          this.iosScStream = null;
          this.iosScUnavailable = true;
          if (!this.iosScReported) {
            this.iosScReported = true;
            this.reportError(
              `ScreenCaptureKit stopped (${
                cause instanceof Error ? cause.message : String(cause)
              }). Falling back to screencapture.`,
            );
          }
        }
      }
    }

    const retryWindow = this.windowMissingAt === 0 || Date.now() - this.windowMissingAt > 15_000;
    if (retryWindow) {
      const wasMissing = this.windowMissingAt !== 0;
      try {
        const frame = await this.captureIosWindow(signal);
        this.windowMissingAt = 0;
        return frame;
      } catch (cause) {
        if (cause instanceof Error && cause.name === "AbortError") throw cause;
        if (!(cause instanceof CaptureUnavailable) && !wasMissing) {
          this.reportError(
            `Simulator window capture failed (${
              cause instanceof Error ? cause.message : String(cause)
            }). Using slow screenshots; grant Screen Recording permission to bb for the fast view.`,
          );
        }
        this.windowMissingAt = Date.now();
      }
    }
    return this.captureIosFramebuffer(signal);
  }

  private async capture(signal: AbortSignal): Promise<CapturedFrame> {
    return this.device.platform === "ios" ? this.captureIos(signal) : this.captureAndroid(signal);
  }

  private metaJson(meta: MetaPayload): string {
    return JSON.stringify(meta);
  }

  private async loop(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;
    while (!signal.aborted && this.clients.size > 0) {
      const started = Date.now();
      try {
        const frame = await this.capture(signal);
        if (signal.aborted || this.clients.size === 0) break;
        const json = this.metaJson(frame.meta);
        const meta: MetaPayload = frame.meta;
        const changed = this.lastMeta === null || this.metaJson(this.lastMeta) !== json;
        this.lastMeta = meta;
        if (changed) {
          this.broadcastJson({ ...meta, type: "meta", fps: this.currentFps() });
        }
        this.broadcastFrame(frame.data);
      } catch (cause) {
        if (signal.aborted) break;
        const message = cause instanceof Error ? cause.message : String(cause);
        this.reportError(message);
      }
      const elapsed = Date.now() - started;
      const frameBudget = Math.floor(1_000 / this.currentFps());
      try {
        await sleep(Math.max(1, frameBudget - elapsed), signal);
      } catch {
        break;
      }
    }
    this.running = false;
    if (this.clients.size > 0 && !this.stopRequested) {
      void this.loop();
    } else {
      this.stopAndroidGrpc();
      this.stopIosSc();
      if (this.clients.size === 0) this.onEmpty();
    }
  }

  private async iosNativeTouch(action: "down" | "move" | "up", nx: number, ny: number): Promise<void> {
    const ok = await runSimNativeInput(this.device.id, {
      type: "touch",
      phase: action,
      x: nx,
      y: ny,
    });
    if (ok) this.liveSent = true;
  }

  private async iosNativeTap(nx: number, ny: number): Promise<void> {
    const ok = await runSimNativeInput(this.device.id, {
      type: "tap",
      x: nx,
      y: ny,
      hold: 80,
    });
    if (ok) this.liveSent = true;
  }

  private touch(action: "down" | "move" | "up", nx: number, ny: number): void {
    const meta = this.lastMeta;
    if (meta === null) return;
    const x = clamp01(nx);
    const y = clamp01(ny);

    if (this.device.platform === "ios") {
      const px = x * meta.inputWidth;
      const py = y * meta.inputHeight;

      if (action === "down") {
        this.iosTouch = { startX: px, startY: py, at: Date.now(), moved: false };
        this.liveSent = false;
        if (!this.idbPrewarmed) {
          this.idbPrewarmed = true;
          prewarmIdb(this.device.id);
        }
        prewarmSimNativeInput(this.device.id);
        return;
      }

      const state = this.iosTouch;
      if (state === null) return;

      if (action === "move") {
        const now = Date.now();
        if (now - state.at < 12) return;
        if (Math.hypot(px - state.startX, py - state.startY) < 1) return;
        state.at = now;
        state.moved = true;
        this.enqueueInput(() => this.iosNativeTouch("move", nx, ny));
        return;
      }

      this.iosTouch = null;
      const distance = Math.hypot(px - state.startX, py - state.startY);
      const elapsed = Date.now() - state.at;
      const isTap = distance < 6 && elapsed < 600 && !state.moved;

      if (isTap) {
        this.enqueueInput(() => this.iosNativeTap(nx, ny));
      } else {
        this.enqueueInput(() => this.iosNativeTouch("up", nx, ny));
      }
      if (!this.liveSent) {
        if (isTap) {
          this.enqueueInput(() => sendTap(this.device, px, py));
        } else {
          this.enqueueInput(() =>
            sendSwipe(
              this.device,
              state.startX,
              state.startY,
              px,
              py,
              Math.max(80, Math.min(3_000, elapsed)),
            ),
          );
        }
      }
      return;
    }

    const px = Math.round(x * meta.inputWidth);
    const py = Math.round(y * meta.inputHeight);
    if (action === "down") {
      this.androidTouchActive = true;
      this.enqueueInput(() => sendAndroidTouch(this.device, "down", px, py));
      return;
    }
    if (!this.androidTouchActive) return;
    if (action === "up") this.androidTouchActive = false;
    this.enqueueInput(() => sendAndroidTouch(this.device, action, px, py));
  }

  enqueueInput(action: () => Promise<void>): void {
    const runAction = async () => {
      try {
        await action();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        this.reportError(message);
      }
    };
    this.inputQueue = this.inputQueue.then(runAction, runAction);
  }

  input(message: StreamClientMessage): void {
    const meta = this.lastMeta;
    if (meta === null) return;
    const width = meta.inputWidth;
    const height = meta.inputHeight;
    switch (message.type) {
      case "tap": {
        const x = clamp01(message.x) * width;
        const y = clamp01(message.y) * height;
        this.enqueueInput(() => sendTap(this.device, x, y));
        break;
      }
      case "swipe": {
        const x1 = clamp01(message.x1) * width;
        const y1 = clamp01(message.y1) * height;
        const x2 = clamp01(message.x2) * width;
        const y2 = clamp01(message.y2) * height;
        this.enqueueInput(() =>
          sendSwipe(this.device, x1, y1, x2, y2, message.durationMs ?? 250),
        );
        break;
      }
      case "text": {
        this.enqueueInput(() => sendText(this.device, message.text));
        break;
      }
      case "key": {
        const key = message.key;
        this.enqueueInput(() => sendKey(this.device, key, width, height));
        break;
      }
      case "touch": {
        this.touch(message.action, message.x, message.y);
        break;
      }
      default:
        break;
    }
  }
}

export class StreamHub {
  private readonly streams = new Map<string, DeviceStream>();
  private readonly leases = new Map<ExperimentalPluginWebSocket, DeviceStream>();
  private readonly getConfig: () => StreamConfig;
  private readonly getDataDir: () => string | null;

  constructor(getConfig: () => StreamConfig, getDataDir: () => string | null) {
    this.getConfig = getConfig;
    this.getDataDir = getDataDir;
  }

  subscribe(socket: ExperimentalPluginWebSocket, device: DeviceInfo): void {
    this.unsubscribe(socket);
    const key = `${device.platform}:${device.id}`;
    let stream = this.streams.get(key);
    if (stream === undefined) {
      stream = new DeviceStream(device, this.getConfig, this.getDataDir, () => {
        this.streams.delete(key);
      });
      this.streams.set(key, stream);
    }
    stream.add(socket);
    this.leases.set(socket, stream);
  }

  unsubscribe(socket: ExperimentalPluginWebSocket): void {
    const stream = this.leases.get(socket);
    if (stream === undefined) return;
    this.leases.delete(socket);
    stream.remove(socket);
  }

  input(socket: ExperimentalPluginWebSocket, message: StreamClientMessage): void {
    this.leases.get(socket)?.input(message);
  }

  dispose(): void {
    for (const stream of this.streams.values()) stream.stop();
    this.streams.clear();
    this.leases.clear();
  }
}