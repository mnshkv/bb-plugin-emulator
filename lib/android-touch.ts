import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { DeviceInfo } from "./types.js";
import { findAndroidSerial } from "./devices.js";
import { resolveAdb } from "./exec.js";

export type TouchAction = "down" | "move" | "up";

/**
 * One long-lived `adb shell` per device. `input motionevent` writes are cheap
 * once the shell is up, so a drag can stream DOWN/MOVE/UP without spawning an
 * adb process for every pointer move.
 */
class AndroidTouchShell {
  private readonly process: ChildProcess;
  private dead = false;

  constructor(adb: string, serial: string) {
    this.process = spawn(adb, ["-s", serial, "shell"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    this.process.on("error", () => {
      this.dead = true;
    });
    this.process.on("close", () => {
      this.dead = true;
    });
  }

  get isDead(): boolean {
    return this.dead || this.process.stdin?.destroyed === true;
  }

  send(action: TouchAction, x: number, y: number): void {
    if (this.isDead) throw new Error("Android input shell exited.");
    const command = `input motionevent ${action.toUpperCase()} ${Math.round(x)} ${Math.round(y)}\n`;
    this.process.stdin?.write(command);
  }

  close(): void {
    this.dead = true;
    this.process.kill("SIGTERM");
  }
}

const shells = new Map<string, AndroidTouchShell>();

export async function sendAndroidTouch(
  device: DeviceInfo,
  action: TouchAction,
  x: number,
  y: number,
): Promise<void> {
  const adb = resolveAdb();
  if (adb === null) throw new Error("adb not found.");
  const serial = device.serial ?? (await findAndroidSerial(device.id));
  if (serial === null) throw new Error("This Android device is not connected.");

  let shell = shells.get(serial);
  if (shell === undefined || shell.isDead) {
    shell?.close();
    shell = new AndroidTouchShell(adb, serial);
    shells.set(serial, shell);
  }
  shell.send(action, x, y);
}

export function disposeAndroidTouches(): void {
  for (const shell of shells.values()) shell.close();
  shells.clear();
}