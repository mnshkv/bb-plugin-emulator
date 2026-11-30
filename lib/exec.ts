import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function spawnFor(command: string, args: string[], options: RunOptions) {
  return spawn(command, args, {
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    signal: options.signal,
  });
}

function collect(
  command: string,
  args: string[],
  options: RunOptions,
  rejectOnFailure: boolean,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawnFor(command, args, options);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (settled) return;
      settled = true;
      reject(new Error(`${path.basename(command)} timed out`));
    }, options.timeoutMs ?? 30_000);

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (cause) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(cause);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString("utf8").trim();
      if (options.signal?.aborted) {
        const abort = new Error("aborted");
        abort.name = "AbortError";
        reject(abort);
        return;
      }
      if (rejectOnFailure && (code ?? 1) !== 0) {
        reject(new Error(stderr || `${path.basename(command)} exited ${code ?? "signal"}`));
        return;
      }
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

/** Run a command and reject on a non-zero exit code. */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return collect(command, args, options, true);
}

/** Run a command and resolve with its exit code and output. */
export function runRaw(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return collect(command, args, options, false);
}

export function spawnDetached(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): number | null {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child.pid ?? null;
}

export function resolveBin(name: string, extra: string[] = []): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of dirs) {
    if (dir === "") continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  for (const candidate of extra) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function androidSdkRoots(): string[] {
  return [
    process.env.ANDROID_SDK_ROOT ?? "",
    process.env.ANDROID_HOME ?? "",
    path.join(homedir(), "Library", "Android", "sdk"),
    path.join(homedir(), "Android", "Sdk"),
    "/opt/homebrew/share/android-commandlinetools",
  ].filter((root) => root !== "");
}

export function resolveAdb(): string | null {
  return resolveBin(
    "adb",
    androidSdkRoots().map((root) => path.join(root, "platform-tools", "adb")),
  );
}

export function resolveEmulator(): string | null {
  return resolveBin(
    "emulator",
    androidSdkRoots().map((root) => path.join(root, "emulator", "emulator")),
  );
}

export function resolveXcrun(): string | null {
  return resolveBin("xcrun", ["/usr/bin/xcrun"]);
}

export function resolveIdb(): string | null {
  return resolveBin("idb", [
    "/opt/homebrew/bin/idb",
    "/usr/local/bin/idb",
    "/opt/homebrew/anaconda3/bin/idb",
    "/opt/homebrew/miniconda3/bin/idb",
    "/opt/anaconda3/bin/idb",
    "/opt/miniconda3/bin/idb",
    path.join(homedir(), "anaconda3", "bin", "idb"),
    path.join(homedir(), "miniconda3", "bin", "idb"),
    path.join(homedir(), "opt", "anaconda3", "bin", "idb"),
  ]);
}

export function resolveIdbCompanion(): string | null {
  return resolveBin("idb_companion", [
    "/opt/homebrew/bin/idb_companion",
    "/usr/local/bin/idb_companion",
    "/opt/homebrew/anaconda3/bin/idb_companion",
    "/opt/anaconda3/bin/idb_companion",
    path.join(homedir(), "anaconda3", "bin", "idb_companion"),
    path.join(homedir(), "miniconda3", "bin", "idb_companion"),
  ]);
}

export function resolveScreencapture(): string | null {
  return resolveBin("screencapture", ["/usr/sbin/screencapture"]);
}

export function resolveOsascript(): string | null {
  return resolveBin("osascript", ["/usr/bin/osascript"]);
}

export function resolveOpen(): string | null {
  return resolveBin("open", ["/usr/bin/open"]);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abort = new Error("aborted");
      abort.name = "AbortError";
      reject(abort);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const abort = new Error("aborted");
      abort.name = "AbortError";
      reject(abort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}