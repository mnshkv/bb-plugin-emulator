import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdir, rename, stat, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBin, run } from "./exec.js";
import { resolveIdbDeveloperDir } from "./idb.js";

export type SimNativeCommand =
  | { type: "touch"; phase: "down" | "move" | "up"; x: number; y: number }
  | { type: "tap"; x: number; y: number; hold?: number }
  | { type: "button-tap"; name: "home" | "lock" | "side" | "siri" | "applepay" }
  | { type: "keyboard"; usage: number; phase: "down" | "up" };

const compileCache = new Map<string, Promise<string>>();

async function locateSource(): Promise<string> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "..", "bin", "sim-input.m"),
    path.resolve(moduleDir, "..", "..", "bin", "sim-input.m"),
  ];
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile() === true) return candidate;
  }
  throw new Error("sim-input.m is missing from the plugin.");
}

async function compile(dataDir: string): Promise<string> {
  const outputDir = path.join(dataDir, "plugins", "emulator", "bin");
  const output = path.join(outputDir, "sim-input");
  const cached = compileCache.get(output);
  if (cached !== undefined) return cached;

  const task = (async () => {
    const source = await locateSource();
    const sourceInfo = await stat(source);
    const outputInfo = await stat(output).catch(() => null);
    if (outputInfo !== null && outputInfo.mtimeMs >= sourceInfo.mtimeMs) return output;

    const clang = resolveBin("clang", ["/usr/bin/clang"]);
    if (clang === null) throw new Error("clang is not available; install Xcode command line tools.");
    await mkdir(outputDir, { recursive: true });
    const temporary = `${output}.tmp-${process.pid}-${Date.now()}`;
    try {
      await run(
        clang,
        [
          "-fobjc-arc",
          "-O2",
          "-framework",
          "Foundation",
          "-framework",
          "CoreGraphics",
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

export class SimNativeInputBridge {
  readonly ready: Promise<void>;
  private readonly process: ChildProcess;
  private stderr = "";
  private dead = false;
  private chain: Promise<void> = Promise.resolve();
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;

  constructor(binary: string, udid: string, developerDir: string | undefined) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (developerDir !== undefined) env.DEVELOPER_DIR = developerDir;
    this.process = spawn(binary, [udid], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.process.stdout?.on("data", () => undefined);
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4_000);
      if (this.stderr.includes("HID client ready")) {
        this.readyResolve?.();
        this.readyResolve = null;
        this.readyReject = null;
      } else if (this.stderr.includes("FAIL") || this.stderr.includes("no booted device")) {
        this.readyReject?.(new Error(this.stderr.trim()));
        this.readyResolve = null;
        this.readyReject = null;
      }
    });
    this.process.on("error", (cause) => {
      this.stderr = cause.message;
      this.finish();
    });
    this.process.on("close", () => this.finish());
  }

  get isDead(): boolean {
    return this.dead;
  }

  get errorText(): string {
    return this.stderr.trim();
  }

  private finish(): void {
    if (this.dead) return;
    this.dead = true;
    const error = new Error(this.stderr.trim() || "sim-input exited.");
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
  }

  run(command: SimNativeCommand): Promise<void> {
    const task = this.chain.then(() => {
      if (this.dead) throw new Error(this.stderr.trim() || "sim-input exited.");
      this.process.stdin?.write(`${JSON.stringify(command)}\n`);
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  close(): void {
    this.dead = true;
    this.process.kill("SIGTERM");
    this.finish();
  }
}

const bridgePromises = new Map<string, Promise<SimNativeInputBridge | null>>();
const liveBridges = new Set<SimNativeInputBridge>();

let dataDirGetter: (() => string | null) | null = null;
export function setSimNativeDataDir(fn: () => string | null): void {
  dataDirGetter = fn;
}

function timeout(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error("sim-input timed out.")), ms);
  });
}

export async function getSimNativeInputBridge(udid: string): Promise<SimNativeInputBridge | null> {
  const dataDir = dataDirGetter?.();
  if (dataDir == null) return null;
  const existing = bridgePromises.get(udid);
  if (existing !== undefined) {
    const bridge = await existing;
    if (bridge !== null && !bridge.isDead) return bridge;
    bridgePromises.delete(udid);
  }

  const task = (async (): Promise<SimNativeInputBridge | null> => {
    let bridge: SimNativeInputBridge | null = null;
    try {
      const binary = await compile(dataDir);
      const developerDir = await resolveIdbDeveloperDir();
      bridge = new SimNativeInputBridge(binary, udid, developerDir);
      liveBridges.add(bridge);
      await Promise.race([bridge.ready, timeout(8_000)]);
      return bridge;
    } catch (cause) {
      bridge?.close();
      if (bridge !== null) liveBridges.delete(bridge);
      throw cause;
    }
  })();

  bridgePromises.set(udid, task);
  return task;
}

export async function runSimNativeInput(
  udid: string,
  command: SimNativeCommand,
): Promise<boolean> {
  const bridge = await getSimNativeInputBridge(udid).catch(() => null);
  if (bridge === null) return false;
  try {
    await bridge.run(command);
    return true;
  } catch {
    bridge.close();
    liveBridges.delete(bridge);
    bridgePromises.delete(udid);
    return false;
  }
}

export function prewarmSimNativeInput(udid: string): void {
  void getSimNativeInputBridge(udid).catch(() => undefined);
}

export function disposeSimNativeInput(): void {
  for (const bridge of liveBridges) bridge.close();
  liveBridges.clear();
  bridgePromises.clear();
}