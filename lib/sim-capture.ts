import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdir, rename, stat, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBin, run } from "./exec.js";
import { resolveIdbDeveloperDir } from "./idb.js";

export interface SimCaptureMeta {
  type: "meta";
  windowWidth: number;
  windowHeight: number;
  width: number;
  height: number;
  fps: number;
}

export interface SimCaptureFrame {
  meta: SimCaptureMeta;
  data: Buffer;
}

const compileCache = new Map<string, Promise<string>>();

async function locateSource(): Promise<string> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "..", "bin", "sim-capture.swift"),
    path.resolve(moduleDir, "..", "..", "bin", "sim-capture.swift"),
  ];
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile() === true) return candidate;
  }
  throw new Error("sim-capture.swift is missing from the plugin.");
}

async function compile(dataDir: string): Promise<string> {
  const outputDir = path.join(dataDir, "plugins", "emulator", "bin");
  const output = path.join(outputDir, "sim-capture");
  const cached = compileCache.get(output);
  if (cached !== undefined) return cached;

  const task = (async () => {
    const source = await locateSource();
    const sourceInfo = await stat(source);
    const outputInfo = await stat(output).catch(() => null);
    if (outputInfo !== null && outputInfo.mtimeMs >= sourceInfo.mtimeMs) return output;

    const swiftc = resolveBin("swiftc", ["/usr/bin/swiftc"]);
    if (swiftc === null) {
      throw new Error("swiftc is not available; install Xcode command line tools.");
    }
    await mkdir(outputDir, { recursive: true });
    const temporary = `${output}.tmp-${process.pid}-${Date.now()}`;
    try {
      await run(
        swiftc,
        [
          "-O",
          "-swift-version",
          "5",
          "-F",
          "/Library/Developer/PrivateFrameworks",
          "-framework",
          "CoreImage",
          "-framework",
          "Foundation",
          "-framework",
          "IOSurface",
          source,
          "-o",
          temporary,
        ],
        { timeoutMs: 180_000 },
      );
      await rename(temporary, output);
      return output;
    } catch (cause) {
      await rm(temporary, { force: true });
      throw cause;
    }
  })();

  compileCache.set(output, task);
  try {
    return await task;
  } catch (cause) {
    compileCache.delete(output);
    throw cause;
  }
}

export async function ensureSimCaptureBinary(dataDir: string): Promise<string> {
  return compile(dataDir);
}

function imageSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1];
    if (marker === undefined) break;
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const length = data.readUInt16BE(offset + 2);
    if (length < 2) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: data.readUInt16BE(offset + 5),
        width: data.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  return null;
}

export class SimCaptureStream {
  private readonly process: ChildProcess;
  private buffer: Buffer = Buffer.alloc(0);
  private meta: SimCaptureMeta | null = null;
  private latest: Buffer | null = null;
  private waiters: Array<(frame: SimCaptureFrame | null) => void> = [];
  private stderr = "";
  private dead = false;

  constructor(binary: string, udid: string, developerDir: string | undefined) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (developerDir !== undefined) env.DEVELOPER_DIR = developerDir;
    this.process = spawn(binary, [udid], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process.stdout?.on("data", (chunk: Buffer) => this.consume(chunk));
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4_000);
      const match = this.stderr.match(/\{[^\n]*"type"\s*:\s*"stream-started"[^\n]*\}/);
      if (match !== null) {
        try {
          const parsed = JSON.parse(match[0]) as Record<string, unknown>;
          const pixelWidth = Number(parsed.pixelWidth ?? 0);
          const pixelHeight = Number(parsed.pixelHeight ?? 0);
          if (pixelWidth > 0 && pixelHeight > 0) {
            this.meta = {
              type: "meta",
              windowWidth: Number(parsed.pointWidth ?? pixelWidth / 3),
              windowHeight: Number(parsed.pointHeight ?? pixelHeight / 3),
              width: pixelWidth,
              height: pixelHeight,
              fps: Number(parsed.fps ?? 60),
            };
          }
        } catch {
          // keep the fallback meta from the first JPEG
        }
      }
    });
    this.process.on("error", (cause) => {
      this.stderr = cause.message;
      this.finish();
    });
    this.process.on("close", () => this.finish());
  }

  get errorText(): string {
    return this.stderr.trim();
  }

  private finish(): void {
    if (this.dead) return;
    this.dead = true;
    for (const resolve of this.waiters.splice(0)) resolve(null);
    this.latest = null;
  }

  private fallbackMeta(data: Buffer): SimCaptureMeta | null {
    const size = imageSize(data);
    if (size === null) return null;
    return {
      type: "meta",
      windowWidth: Math.max(1, Math.round(size.width / 3)),
      windowHeight: Math.max(1, Math.round(size.height / 3)),
      width: size.width,
      height: size.height,
      fps: 60,
    };
  }

  private consume(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > 20_000_000) {
        this.stderr = "Invalid frame from sim-capture.";
        this.finish();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const payload = Buffer.from(this.buffer.subarray(4, 4 + length));
      this.buffer = this.buffer.subarray(4 + length);

      if (this.meta === null) {
        this.meta = this.fallbackMeta(payload);
      }
      if (this.meta === null) continue;

      const waiter = this.waiters.shift();
      if (waiter !== undefined) {
        waiter({ meta: this.meta, data: payload });
      } else {
        this.latest = payload;
      }
    }
  }

  next(signal: AbortSignal): Promise<SimCaptureFrame> {
    if (this.dead && this.latest === null) {
      return Promise.reject(new Error(this.stderr.trim() || "sim-capture exited."));
    }
    if (this.latest !== null) {
      const frame = { meta: this.meta!, data: this.latest };
      this.latest = null;
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        const abort = new Error("aborted");
        abort.name = "AbortError";
        reject(abort);
      };
      const waiter = (frame: SimCaptureFrame | null) => {
        signal.removeEventListener("abort", onAbort);
        if (frame === null) {
          reject(new Error(this.stderr.trim() || "sim-capture exited."));
        } else {
          resolve(frame);
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.dead = true;
    this.process.kill("SIGTERM");
    for (const resolve of this.waiters.splice(0)) resolve(null);
    this.latest = null;
  }
}