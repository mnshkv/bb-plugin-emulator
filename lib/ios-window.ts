import { readFile, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Rect } from "./types.js";
import { resolveOsascript, resolveScreencapture, run } from "./exec.js";

export interface MacWindow {
  id: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowGeometry {
  mode: "window";
  imageWidth: number;
  imageHeight: number;
  screen: Rect;
  inputWidth: number;
  inputHeight: number;
}

const WINDOW_SCRIPT = (filterExpression: string) => `
ObjC.import("Cocoa");
const windows = ObjC.deepUnwrap(
  ObjC.castRefToObject(
    $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID),
  ),
);
const result = windows
  .filter((w) => ${filterExpression})
  .filter((w) => Number(w.kCGWindowLayer) === 0)
  .filter((w) => Number(w.kCGWindowAlpha) > 0.01)
  .map((w) => {
    const b = w.kCGWindowBounds;
    return {
      id: Number(w.kCGWindowNumber),
      name: String(w.kCGWindowName || ""),
      x: Number(b.X),
      y: Number(b.Y),
      width: Number(b.Width),
      height: Number(b.Height),
    };
  })
  .filter((w) => w.width > 80 && w.height > 80);
JSON.stringify(result);
`;

async function runWindowScript(filterExpression: string): Promise<MacWindow[]> {
  const osascript = resolveOsascript();
  if (osascript === null) throw new Error("osascript is not available on this Mac.");
  const result = await run(osascript, ["-l", "JavaScript", "-e", WINDOW_SCRIPT(filterExpression)], {
    timeoutMs: 8_000,
  });
  const text = result.stdout.toString("utf8").trim();
  if (text === "") return [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((window): window is MacWindow => {
      if (typeof window !== "object" || window === null) return false;
      const candidate = window as Partial<MacWindow>;
      return (
        typeof candidate.id === "number" &&
        typeof candidate.name === "string" &&
        typeof candidate.x === "number" &&
        typeof candidate.y === "number" &&
        typeof candidate.width === "number" &&
        typeof candidate.height === "number"
      );
    });
  } catch {
    return [];
  }
}

export async function listMacWindows(owner: string): Promise<MacWindow[]> {
  return runWindowScript(
    `String(w.kCGWindowOwnerName) === ${JSON.stringify(owner)}`,
  );
}

export async function findSimulatorWindow(deviceName: string): Promise<MacWindow | null> {
  const windows = await listMacWindows("Simulator");
  return pickWindow(windows, deviceName);
}

function pickWindow(windows: MacWindow[], deviceName: string): MacWindow | null {
  const isNamed = (window: MacWindow) =>
    window.name === deviceName || window.name.includes(deviceName);
  const named = windows.filter(isNamed);
  const pool = named.length > 0 ? named : windows.filter((window) => window.name !== "");
  const sorted = [...pool].sort(
    (a, b) => b.width * b.height - a.width * a.height,
  );
  return sorted[0] ?? null;
}

export function tempCapturePath(windowId: number): string {
  return path.join(tmpdir(), `bb-emulator-${process.pid}-${windowId}.jpg`);
}

export async function captureWindowJpeg(
  windowId: number,
  outPath: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const screencapture = resolveScreencapture();
  if (screencapture === null) throw new Error("screencapture is not available.");
  await run(screencapture, ["-x", "-o", `-l${windowId}`, "-t", "jpg", outPath], {
    timeoutMs: 10_000,
    signal,
  });
  const info = await stat(outPath);
  if (info.size < 1024) {
    throw new Error(
      "Screen capture came back empty. Grant Screen Recording permission to bb in System Settings → Privacy & Security → Screen Recording.",
    );
  }
  return readFile(outPath);
}

export async function removeCaptureFile(outPath: string): Promise<void> {
  await unlink(outPath).catch(() => undefined);
}

/** Width and height of a PNG or JPEG buffer. */
export function imageSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length > 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === undefined) break;
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/**
 * Compute the device screen inside a Simulator window capture.
 *
 * The window is the device frame plus a title bar. Simulator renders the
 * device at a standard scale (100% by default), so we try the standard scales
 * and keep the one whose implied title bar is plausible. That also copes with
 * windows that hide device bezels (margin 0) and with rotated devices.
 */
export function computeWindowGeometry(input: {
  windowWidth: number;
  windowHeight: number;
  imageWidth: number;
  imageHeight: number;
  physicalWidth: number;
  physicalHeight: number;
  scale: number;
  chromeHeight: number;
}): WindowGeometry {
  const { windowWidth, windowHeight, imageWidth, imageHeight } = input;
  const deviceScale = input.scale > 0 ? input.scale : 1;
  let logicalWidth = input.physicalWidth / deviceScale;
  let logicalHeight = input.physicalHeight / deviceScale;

  // A window wider than it is tall means the device was rotated to landscape.
  if (windowWidth > windowHeight && logicalWidth < logicalHeight) {
    [logicalWidth, logicalHeight] = [logicalHeight, logicalWidth];
  }

  const span = logicalHeight - logicalWidth;
  const standardScales = [1, 0.75, 0.5, 1.5, 0.8, 0.9, 1.1, 1.25, 2, 0.66, 0.33];

  let best: { scale: number; chrome: number; margin: number; score: number } | null = null;
  for (const scale of standardScales) {
    if (Math.abs(span) < 1) break;
    const chrome = windowHeight - windowWidth - scale * span;
    if (chrome < 16 || chrome > 90) continue;
    const margin = (windowWidth - logicalWidth * scale) / 2;
    if (margin < -1) continue;
    const height = logicalHeight * scale;
    if (chrome + Math.max(0, margin) + height > windowHeight + 1.5) continue;
    if (logicalWidth * scale + Math.max(0, margin) * 2 > windowWidth + 1.5) continue;
    const score = Math.abs(scale - 1) + Math.abs(chrome - 44) / 500;
    if (best === null || score < best.score) best = { scale, chrome, margin, score };
  }

  let renderScale: number;
  let chrome: number;
  let margin: number;
  if (best !== null) {
    renderScale = best.scale;
    chrome = best.chrome;
    margin = Math.max(0, best.margin);
  } else {
    renderScale =
      Math.abs(span) > 1 ? (windowHeight - input.chromeHeight - windowWidth) / span : Number.NaN;
    if (!Number.isFinite(renderScale) || renderScale < 0.3 || renderScale > 3) {
      renderScale = 1;
    }
    chrome = input.chromeHeight;
    margin = Math.max(0, (windowWidth - logicalWidth * renderScale) / 2);
  }

  let x = margin;
  let y = Math.max(0, chrome + margin);
  let width = logicalWidth * renderScale;
  let height = logicalHeight * renderScale;

  if (x + width > windowWidth) width = windowWidth - x;
  if (y + height > windowHeight) height = windowHeight - y;
  if (width <= 0 || height <= 0) {
    x = 0;
    y = 0;
    width = windowWidth;
    height = windowHeight;
  }

  const pixelScale = imageWidth / windowWidth;
  const screen: Rect = {
    x: Math.round(x * pixelScale),
    y: Math.round(y * pixelScale),
    width: Math.round(width * pixelScale),
    height: Math.round(height * pixelScale),
  };
  if (
    screen.width <= 0 ||
    screen.height <= 0 ||
    screen.x < 0 ||
    screen.y < 0 ||
    screen.x + screen.width > imageWidth ||
    screen.y + screen.height > imageHeight
  ) {
    screen.x = 0;
    screen.y = 0;
    screen.width = imageWidth;
    screen.height = imageHeight;
  }

  return {
    mode: "window",
    imageWidth,
    imageHeight,
    screen,
    inputWidth: Math.round(logicalWidth),
    inputHeight: Math.round(logicalHeight),
  };
}