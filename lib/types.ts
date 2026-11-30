export type Platform = "ios" | "android";
export type DeviceState = "booted" | "shutdown" | "booting" | "unknown";
export type DeviceKind = "simulator" | "emulator" | "device";

export interface DeviceInfo {
  /** Stable id for the device: simulator UDID, AVD name, or adb serial. */
  id: string;
  platform: Platform;
  name: string;
  state: DeviceState;
  kind: DeviceKind;
  /** Runtime / API level / adb state, human readable. */
  detail: string | null;
  /** adb serial for Android devices. */
  serial: string | null;
  /** Physical screen size in pixels, when known. */
  screenWidth: number | null;
  screenHeight: number | null;
  /** iOS simulator screen scale (3 for @3x), 1 elsewhere. */
  scale: number | null;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StreamMeta {
  type: "meta";
  platform: Platform;
  deviceId: string;
  mode: "window" | "screen";
  imageWidth: number;
  imageHeight: number;
  /** Crop rectangle inside the transmitted image. */
  screen: Rect;
  /** Coordinate space used by tap/swipe on this device. */
  inputWidth: number;
  inputHeight: number;
  fps: number;
}

export type StreamServerMessage =
  | StreamMeta
  | { type: "state"; message: string }
  | { type: "error"; message: string };

export type StreamClientMessage =
  | { type: "subscribe"; platform: Platform; deviceId: string }
  | { type: "unsubscribe" }
  | { type: "touch"; action: "down" | "move" | "up"; x: number; y: number }
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string };