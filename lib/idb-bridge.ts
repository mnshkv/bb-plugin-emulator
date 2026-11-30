import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBin, resolveIdb } from "./exec.js";
import { ensureIdbCompanion, getIdbCompanionSocket } from "./idb.js";

export type IdbHidCommand =
  | { op: "tap"; x: number; y: number; duration?: number }
  | {
      op: "swipe";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      duration?: number;
      delta?: number;
    }
  | { op: "text"; text: string }
  | { op: "key"; keycode: number; duration?: number }
  | { op: "button"; button: "HOME" | "LOCK" | "SIRI" | "APPLE_PAY" | "SIDE_BUTTON" };

function locateBridgeScript(): string | null {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "..", "bin", "idb-bridge.py"),
    path.resolve(moduleDir, "..", "..", "bin", "idb-bridge.py"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The Python that owns the installed idb package, not necessarily /usr/bin/python3. */
export function resolveIdbPython(): string | null {
  const idb = resolveIdb();
  if (idb !== null) {
    const directory = path.dirname(idb);
    for (const name of ["python3", "python"]) {
      const candidate = path.join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
    try {
      const first = readFileSync(idb, "utf8").split("\n", 1)[0] ?? "";
      if (first.startsWith("#!")) {
        const candidate = first.slice(2).trim().split(/\s+/)[0] ?? "";
        if (candidate !== "" && existsSync(candidate)) return candidate;
      }
    } catch {
      // fall through to PATH
    }
  }
  return resolveBin("python3", ["/usr/bin/python3"]);
}

export class IdbBridge {
  readonly ready: Promise<void>;
  private readonly process: ChildProcess;
  private buffer = "";
  private stderr = "";
  private dead = false;
  private chain: Promise<void> = Promise.resolve();
  private pending: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;

  constructor(python: string, script: string, socket: string) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.process = spawn(python, [script, socket], { stdio: ["pipe", "pipe", "pipe"] });
    this.process.stdout?.on("data", (chunk: Buffer) => this.consume(chunk));
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4_000);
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

  get isDead(): boolean {
    return this.dead;
  }

  private consume(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line === "") continue;
      this.handle(line);
    }
  }

  private handle(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.ready === true) {
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    if (message.ready === false) {
      const error = new Error(typeof message.error === "string" ? message.error : "idb bridge failed");
      this.readyReject?.(error);
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    const pending = this.pending;
    this.pending = null;
    if (message.ok === true) {
      pending?.resolve();
    } else {
      pending?.reject(
        new Error(typeof message.error === "string" ? message.error : "idb command failed"),
      );
    }
    if (message.fatal === true) this.finish();
  }

  private finish(): void {
    if (this.dead) return;
    this.dead = true;
    const error = new Error(this.stderr.trim() || "idb bridge exited.");
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
    this.pending?.reject(error);
    this.pending = null;
  }

  run(command: IdbHidCommand): Promise<void> {
    const task = this.chain.then(() => this.send(command));
    this.chain = task.catch(() => undefined);
    return task;
  }

  private send(command: IdbHidCommand): Promise<void> {
    if (this.dead) return Promise.reject(new Error(this.stderr.trim() || "idb bridge exited."));
    if (this.pending !== null) return Promise.reject(new Error("idb bridge is busy."));
    return new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject };
      try {
        this.process.stdin?.write(`${JSON.stringify(command)}\n`);
      } catch (cause) {
        this.pending = null;
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  close(): void {
    this.dead = true;
    this.process.kill("SIGTERM");
    this.finish();
  }
}

const bridgePromises = new Map<string, Promise<IdbBridge | null>>();
const liveBridges = new Set<IdbBridge>();

function timeout(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error("idb bridge timed out.")), ms);
  });
}

export async function getIdbBridge(udid: string): Promise<IdbBridge | null> {
  const existing = bridgePromises.get(udid);
  if (existing !== undefined) {
    const bridge = await existing;
    if (bridge !== null && !bridge.isDead) return bridge;
    bridgePromises.delete(udid);
  }

  const task = (async (): Promise<IdbBridge | null> => {
    let bridge: IdbBridge | null = null;
    try {
      await ensureIdbCompanion(udid);
      const script = locateBridgeScript();
      const python = resolveIdbPython();
      if (script === null || python === null) return null;
      bridge = new IdbBridge(python, script, getIdbCompanionSocket(udid));
      liveBridges.add(bridge);
      await Promise.race([bridge.ready, timeout(8_000)]);
      return bridge;
    } catch {
      bridge?.close();
      if (bridge !== null) liveBridges.delete(bridge);
      return null;
    }
  })();

  bridgePromises.set(udid, task);
  return task;
}

export async function runIdbHid(udid: string, command: IdbHidCommand): Promise<boolean> {
  const bridge = await getIdbBridge(udid);
  if (bridge === null) return false;
  try {
    await bridge.run(command);
    return true;
  } catch {
    bridge.close();
    liveBridges.delete(bridge);
    return false;
  }
}

export function prewarmIdb(udid: string): void {
  void getIdbBridge(udid).catch(() => undefined);
}

export function disposeIdbBridges(): void {
  for (const bridge of liveBridges) bridge.close();
  liveBridges.clear();
  bridgePromises.clear();
}