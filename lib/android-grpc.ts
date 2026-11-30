import http2 from "node:http2";
import { createServer } from "node:net";

const SCREENSHOT_PATH =
  "/android.emulation.control.EmulatorController/getScreenshot";
const STREAM_SCREENSHOT_PATH =
  "/android.emulation.control.EmulatorController/streamScreenshot";

/** Ask for PNG frames scaled to 540×1200 (the emulator scales only when both are set). */
const SCREENSHOT_MESSAGE = Buffer.from([0x18, 0x9c, 0x04, 0x20, 0xb0, 0x09]);
const SCREENSHOT_REQUEST = Buffer.concat([
  Buffer.from([0, 0, 0, 0, SCREENSHOT_MESSAGE.length]),
  SCREENSHOT_MESSAGE,
]);

export class AndroidGrpcUnavailable extends Error {}

interface ParsedImage {
  data: Buffer;
  width: number;
  height: number;
}

function readVarint(buffer: Buffer, start: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let index = start;
  while (index < buffer.length) {
    const byte = buffer[index];
    index += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: index };
    shift += 7;
    if (shift > 49) return null;
  }
  return null;
}

function extractImage(message: Buffer): Buffer | null {
  let index = 0;
  while (index < message.length) {
    const key = readVarint(message, index);
    if (key === null) return null;
    index = key.next;
    const field = Math.floor(key.value / 8);
    const wire = key.value & 7;
    if (wire === 0) {
      const value = readVarint(message, index);
      if (value === null) return null;
      index = value.next;
    } else if (wire === 2) {
      const size = readVarint(message, index);
      if (size === null) return null;
      index = size.next;
      const end = index + size.value;
      if (end > message.length) return null;
      if (field === 4) return message.subarray(index, end);
      index = end;
    } else if (wire === 1) {
      index += 8;
    } else if (wire === 5) {
      index += 4;
    } else {
      return null;
    }
  }
  return null;
}

function pngSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 24) return null;
  if (data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47) return null;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

function headerValue(headers: http2.IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

export class AndroidScreenshotClient {
  readonly port: number;
  private session: http2.ClientHttp2Session | null = null;

  constructor(port: number) {
    this.port = port;
  }

  private connect(): http2.ClientHttp2Session {
    if (this.session !== null && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const session = http2.connect(`http://127.0.0.1:${this.port}`);
    session.on("error", () => {
      if (this.session === session) this.session = null;
    });
    session.on("goaway", () => {
      if (this.session === session) this.session = null;
    });
    session.setTimeout(10_000, () => {
      session.destroy();
      if (this.session === session) this.session = null;
    });
    this.session = session;
    return session;
  }

  async screenshot(signal?: AbortSignal): Promise<ParsedImage> {
    if (signal?.aborted) {
      const abort = new Error("aborted");
      abort.name = "AbortError";
      throw abort;
    }
    let session: http2.ClientHttp2Session;
    try {
      session = this.connect();
    } catch (cause) {
      throw new AndroidGrpcUnavailable(cause instanceof Error ? cause.message : String(cause));
    }

    return new Promise<ParsedImage>((resolve, reject) => {
      let settled = false;
      let status: string | null = null;
      let grpcMessage: string | null = null;
      const chunks: Buffer[] = [];
      const finish = (error: Error | null, image?: ParsedImage) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error !== null) {
          session.destroy();
          if (this.session === session) this.session = null;
          reject(error);
        } else if (image !== undefined) {
          resolve(image);
        }
      };
      const onAbort = () => {
        request.close();
        finish(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        request.close();
        finish(new AndroidGrpcUnavailable("Android emulator screenshot timed out."));
      }, 5_000);

      const request = session.request({
        ":method": "POST",
        ":path": SCREENSHOT_PATH,
        "content-type": "application/grpc",
        "te": "trailers",
        "grpc-accept-encoding": "identity",
      });

      request.on("response", (headers) => {
        const headerStatus = headerValue(headers, "grpc-status");
        if (headerStatus !== null) status = headerStatus;
        const headerMessage = headerValue(headers, "grpc-message");
        if (headerMessage !== null) grpcMessage = headerMessage;
      });
      request.on("trailers", (trailers) => {
        const trailerStatus = headerValue(trailers, "grpc-status");
        if (trailerStatus !== null) status = trailerStatus;
        const trailerMessage = headerValue(trailers, "grpc-message");
        if (trailerMessage !== null) grpcMessage = trailerMessage;
      });
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("error", (cause) => {
        finish(new AndroidGrpcUnavailable(cause.message));
      });
      request.on("end", () => {
        if (status !== null && status !== "0") {
          const message = grpcMessage === null ? `gRPC status ${status}` : decodeURIComponent(grpcMessage);
          finish(new AndroidGrpcUnavailable(message));
          return;
        }
        const buffer = Buffer.concat(chunks);
        if (buffer.length < 5) {
          finish(new AndroidGrpcUnavailable("The emulator returned an empty screenshot."));
          return;
        }
        const length = buffer.readUInt32BE(1);
        if (buffer.length < 5 + length) {
          finish(new AndroidGrpcUnavailable("The emulator returned a truncated screenshot."));
          return;
        }
        const data = extractImage(buffer.subarray(5, 5 + length));
        if (data === null) {
          finish(new AndroidGrpcUnavailable("The emulator returned no image."));
          return;
        }
        const size = pngSize(data);
        if (size === null) {
          finish(new AndroidGrpcUnavailable("The emulator returned an unsupported image."));
          return;
        }
        finish(null, { data, width: size.width, height: size.height });
      });

      request.end(SCREENSHOT_REQUEST);
    });
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }
}

export interface AndroidStreamFrame {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Server-streaming `streamScreenshot`: the emulator pushes PNG frames for the
 * life of the request, so the browser can follow a drag in real time instead
 * of waiting for the next polling call.
 */
export class AndroidScreenshotStream {
  private readonly port: number;
  private session: http2.ClientHttp2Session | null = null;
  private request: http2.ClientHttp2Stream | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private latest: AndroidStreamFrame | null = null;
  private waiters: Array<(frame: AndroidStreamFrame | null) => void> = [];
  private dead = false;
  private errorText = "";

  constructor(port: number) {
    this.port = port;
    this.start();
  }

  private start(): void {
    try {
      const session = http2.connect(`http://127.0.0.1:${this.port}`);
      this.session = session;
      session.on("error", (cause) => {
        this.errorText = cause.message;
        this.finish();
      });
      const request = session.request({
        ":method": "POST",
        ":path": STREAM_SCREENSHOT_PATH,
        "content-type": "application/grpc",
        "te": "trailers",
        "grpc-accept-encoding": "identity",
      });
      this.request = request;
      let status: string | null = null;
      let message: string | null = null;
      request.on("response", (headers) => {
        status = headerValue(headers, "grpc-status") ?? status;
        message = headerValue(headers, "grpc-message") ?? message;
      });
      request.on("trailers", (trailers) => {
        status = headerValue(trailers, "grpc-status") ?? status;
        message = headerValue(trailers, "grpc-message") ?? message;
      });
      request.on("data", (chunk: Buffer) => this.consume(chunk));
      request.on("error", (cause) => {
        this.errorText = cause.message;
        this.finish();
      });
      request.on("end", () => {
        if (status !== null && status !== "0") {
          this.errorText =
            message === null ? `gRPC status ${status}` : decodeURIComponent(message);
        }
        this.finish();
      });
      request.end(SCREENSHOT_REQUEST);
    } catch (cause) {
      this.errorText = cause instanceof Error ? cause.message : String(cause);
      this.finish();
    }
  }

  private consume(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 5) {
      const length = this.buffer.readUInt32BE(1);
      if (length === 0 || length > 20_000_000) {
        this.errorText = "Invalid gRPC frame.";
        this.finish();
        return;
      }
      if (this.buffer.length < 5 + length) return;
      const message = this.buffer.subarray(5, 5 + length);
      this.buffer = this.buffer.subarray(5 + length);
      const data = extractImage(message);
      if (data === null) continue;
      const size = pngSize(data);
      if (size === null) continue;
      const frame = { data: Buffer.from(data), width: size.width, height: size.height };
      const waiter = this.waiters.shift();
      if (waiter !== undefined) {
        waiter(frame);
      } else {
        this.latest = frame;
      }
    }
  }

  private finish(): void {
    if (this.dead) return;
    this.dead = true;
    this.request?.close();
    this.session?.close();
    this.request = null;
    this.session = null;
    for (const resolve of this.waiters.splice(0)) resolve(null);
    this.latest = null;
  }

  next(signal: AbortSignal): Promise<AndroidStreamFrame> {
    if (this.dead && this.latest === null) {
      return Promise.reject(new Error(this.errorText || "Android screenshot stream stopped."));
    }
    if (this.latest !== null) {
      const frame = this.latest;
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
      const waiter = (frame: AndroidStreamFrame | null) => {
        signal.removeEventListener("abort", onAbort);
        if (frame === null) {
          reject(new Error(this.errorText || "Android screenshot stream stopped."));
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
    this.request?.close();
    this.session?.close();
    this.request = null;
    this.session = null;
    for (const resolve of this.waiters.splice(0)) resolve(null);
    this.latest = null;
  }
}

export function defaultAndroidGrpcPort(serial: string | null): number | null {
  if (serial === null || !serial.startsWith("emulator-")) return null;
  const consolePort = Number(serial.slice("emulator-".length));
  if (!Number.isFinite(consolePort)) return null;
  return 8554 + (consolePort - 5554);
}

export function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Could not allocate a local port."));
      });
    });
  });
}