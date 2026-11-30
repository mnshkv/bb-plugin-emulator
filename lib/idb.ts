import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  resolveIdb,
  resolveIdbCompanion,
  run,
  sleep,
  type RunResult,
} from "./exec.js";

interface Companion {
  child: ChildProcess;
  socket: string;
}

const companions = new Map<string, Companion>();
let developerDirPromise: Promise<string | undefined> | null = null;

function hasSimulatorKit(developerDir: string): boolean {
  return existsSync(
    path.join(developerDir, "Library", "PrivateFrameworks", "SimulatorKit.framework"),
  );
}

/**
 * The Homebrew idb-companion (1.1.x) expects SimulatorKit at the pre-Xcode-27
 * location. Xcode 27 moved it to SharedFrameworks, so pick a Developer dir
 * that still has the framework the companion can load.
 */
export async function resolveIdbDeveloperDir(): Promise<string | undefined> {
  if (developerDirPromise !== null) return developerDirPromise;
  developerDirPromise = (async () => {
    const candidates: string[] = [];
    if (process.env.DEVELOPER_DIR) candidates.push(process.env.DEVELOPER_DIR);
    try {
      const selected = await run("/usr/bin/xcode-select", ["-p"], { timeoutMs: 5_000 });
      candidates.push(selected.stdout.toString("utf8").trim());
    } catch {
      // xcode-select is optional; the /Applications scan below may still find one.
    }
    try {
      const apps = await readdir("/Applications");
      for (const app of apps.sort()) {
        if (!app.startsWith("Xcode") || !app.endsWith(".app")) continue;
        candidates.push(path.join("/Applications", app, "Contents", "Developer"));
      }
    } catch {
      // ignore
    }
    const unique = [...new Set(candidates.filter((candidate) => candidate !== ""))];
    return unique.find(hasSimulatorKit) ?? unique[0];
  })();
  return developerDirPromise;
}

function companionSocket(udid: string): string {
  return `/tmp/idb/${udid}_companion.sock`;
}

export function getIdbCompanionSocket(udid: string): string {
  return companionSocket(udid);
}

function isCompanionAlive(entry: Companion): boolean {
  return entry.child.exitCode === null && !entry.child.killed;
}

export async function ensureIdbCompanion(udid: string): Promise<void> {
  const existing = companions.get(udid);
  if (existing !== undefined && isCompanionAlive(existing) && existsSync(existing.socket)) {
    return;
  }
  if (existing !== undefined) {
    existing.child.kill("SIGTERM");
    companions.delete(udid);
  }

  const socket = companionSocket(udid);
  if (existsSync(socket)) return;

  const companion = resolveIdbCompanion();
  if (companion === null) {
    throw new Error(
      "iOS input needs Meta's idb companion. Install it with: brew install idb-companion && pip install fb-idb",
    );
  }
  const developerDir = await resolveIdbDeveloperDir();
  const env: NodeJS.ProcessEnv = { ...process.env };
  await mkdir(path.dirname(socket), { recursive: true });
  if (developerDir !== undefined) env.DEVELOPER_DIR = developerDir;

  const child = spawn(
    companion,
    ["--udid", udid, "--only", "simulator", "--grpc-domain-sock", socket],
    { env, detached: true, stdio: "ignore" },
  );
  child.unref();
  companions.set(udid, { child, socket });

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (existsSync(socket)) return;
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error("idb companion did not start. Reinstall it with: brew install idb-companion");
}

export async function runIdb(
  udid: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<RunResult> {
  const idb = resolveIdb();
  if (idb === null) {
    throw new Error(
      "iOS input needs Meta's idb. Install it with: brew install idb-companion && pip install fb-idb",
    );
  }
  const developerDir = await resolveIdbDeveloperDir();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (developerDir !== undefined) env.DEVELOPER_DIR = developerDir;
  const fullArgs = [...args, "--udid", udid];

  await ensureIdbCompanion(udid);
  try {
    return await run(idb, fullArgs, { env, timeoutMs: options.timeoutMs ?? 20_000 });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!/Connection refused|Failed to connect to companion/i.test(message)) throw cause;
    const stale = companions.get(udid);
    stale?.child.kill("SIGTERM");
    companions.delete(udid);
    await rm(companionSocket(udid), { force: true });
    await ensureIdbCompanion(udid);
    return run(idb, fullArgs, { env, timeoutMs: options.timeoutMs ?? 20_000 });
  }
}

export function disposeIdbCompanions(): void {
  for (const entry of companions.values()) {
    entry.child.kill("SIGTERM");
    void rm(entry.socket, { force: true });
  }
  companions.clear();
}