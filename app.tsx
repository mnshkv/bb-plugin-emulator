import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  definePluginApp,
  experimental_saveFile,
  experimental_usePluginId,
  experimental_useTabVisible,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { DeviceInfo, Platform, StreamMeta } from "./lib/types";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

function keyOf(device: DeviceInfo): string {
  return `${device.platform}:${device.id}`;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function platformTitle(platform: Platform): string {
  return platform === "ios" ? "iOS simulators" : "Android emulators & devices";
}

function stateLabel(device: DeviceInfo): string {
  if (device.state === "booted") return "running";
  if (device.state === "booting") return "booting";
  if (device.state === "shutdown") return "stopped";
  return device.detail ?? "unknown";
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function EmulatorPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const pluginId = experimental_usePluginId();
  const tabVisible = experimental_useTabVisible();

  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [meta, setMeta] = useState<StreamMeta | null>(null);
  const [connection, setConnection] = useState("idle");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [viewport, setViewport] = useState({ width: 0, height: 0 });

  const wsRef = useRef<WebSocket | null>(null);
  const decodingRef = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const metaRef = useRef<StreamMeta | null>(null);
  const fitRef = useRef({ width: 0, height: 0 });
  const dragRef = useRef<{ lastX: number; lastY: number; lastAt: number } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const result = await rpc.call("devices_list");
      setDevices(result.devices);
      setWarnings(result.warnings);
      setError(null);
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, [rpc]);

  useEffect(() => {
    if (!tabVisible) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 4_000);
    return () => clearInterval(timer);
  }, [tabVisible, refresh]);

  useRealtime("devices-changed", () => {
    void refresh();
  });

  const selected = useMemo(
    () => devices?.find((device) => keyOf(device) === selectedKey) ?? null,
    [devices, selectedKey],
  );

  useEffect(() => {
    if (devices === null) return;
    if (selectedKey !== null && devices.some((device) => keyOf(device) === selectedKey)) return;
    const next = devices.find((device) => device.state === "booted") ?? devices[0] ?? null;
    setSelectedKey(next === null ? null : keyOf(next));
  }, [devices, selectedKey]);

  const stageVisible = selected?.state === "booted";

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect === undefined) return;
      setViewport({ width: rect.width, height: rect.height });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stageVisible]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const bitmap = bitmapRef.current;
    const current = metaRef.current;
    const fit = fitRef.current;
    if (canvas === null || bitmap === null || current === null) return;
    if (fit.width < 1 || fit.height < 1) return;
    const context = canvas.getContext("2d");
    if (context === null) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(fit.width * dpr));
    const height = Math.max(1, Math.round(fit.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const { screen } = current;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(
      bitmap,
      screen.x,
      screen.y,
      screen.width,
      screen.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  }, []);

  const fit = useMemo(() => {
    if (meta === null || viewport.width < 1 || viewport.height < 1) {
      return { width: 0, height: 0 };
    }
    const aspect = meta.screen.width / Math.max(1, meta.screen.height);
    let width = viewport.width;
    let height = width / aspect;
    if (height > viewport.height) {
      height = viewport.height;
      width = height * aspect;
    }
    return {
      width: Math.max(1, Math.floor(width)),
      height: Math.max(1, Math.floor(height)),
    };
  }, [meta, viewport.width, viewport.height]);

  fitRef.current = fit;

  useEffect(() => {
    if (fit.width > 0 && fit.height > 0) draw();
  }, [fit.width, fit.height, meta, draw]);

  useEffect(() => {
    const platform = selected?.platform;
    const deviceId = selected?.id;
    const deviceState = selected?.state;
    if (!tabVisible || platform === undefined || deviceId === undefined || deviceState !== "booted") {
      setMeta(null);
      setStreamError(null);
      setConnection("idle");
      metaRef.current = null;
      bitmapRef.current?.close();
      bitmapRef.current = null;
      return;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(
      `${protocol}//${window.location.host}/api/v1/plugins/${pluginId}/http/stream`,
    );
    socket.binaryType = "blob";
    wsRef.current = socket;
    setConnection("connecting");
    setStreamError(null);
    setMeta(null);
    metaRef.current = null;
    bitmapRef.current?.close();
    bitmapRef.current = null;

    socket.onopen = () => {
      setConnection("live");
      socket.send(JSON.stringify({ type: "subscribe", platform, deviceId }));
    };

    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        let message: unknown;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (typeof message !== "object" || message === null) return;
        const payload = message as Record<string, unknown>;
        if (payload.type === "meta") {
          const next = payload as unknown as StreamMeta;
          metaRef.current = next;
          setMeta(next);
          setStreamError(null);
          setConnection("live");
          draw();
        } else if (payload.type === "error") {
          setStreamError(typeof payload.message === "string" ? payload.message : "Stream error");
        } else if (payload.type === "state") {
          setConnection(typeof payload.message === "string" ? payload.message : "connecting");
        }
        return;
      }
      if (decodingRef.current) return;
      decodingRef.current = true;
      void createImageBitmap(event.data as Blob)
        .then((bitmap) => {
          bitmapRef.current?.close();
          bitmapRef.current = bitmap;
          draw();
        })
        .catch(() => undefined)
        .finally(() => {
          decodingRef.current = false;
        });
    };

    socket.onerror = () => {
      setStreamError("Could not connect to the emulator stream.");
    };

    socket.onclose = () => {
      if (wsRef.current === socket) wsRef.current = null;
    };

    return () => {
      wsRef.current = null;
      socket.close();
    };
  }, [tabVisible, selected?.platform, selected?.id, selected?.state, pluginId, draw]);

  const send = useCallback((message: unknown) => {
    const socket = wsRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  const runAction = useCallback(
    async (key: string, action: () => Promise<unknown>) => {
      setBusyKey(key);
      setError(null);
      try {
        await action();
        await refresh();
      } catch (cause) {
        setError(messageOf(cause));
      } finally {
        setBusyKey(null);
      }
    },
    [refresh],
  );

  const grouped = useMemo(() => {
    const ios = devices?.filter((device) => device.platform === "ios") ?? [];
    const android = devices?.filter((device) => device.platform === "android") ?? [];
    return { ios, android };
  }, [devices]);

  const boot = (device: DeviceInfo) =>
    runAction(keyOf(device), () =>
      rpc.call("device_boot", { platform: device.platform, id: device.id }),
    );

  const shutdown = (device: DeviceInfo) =>
    runAction(keyOf(device), () =>
      rpc.call("device_shutdown", { platform: device.platform, id: device.id }),
    );

  const showWindow = (device: DeviceInfo) =>
    runAction(keyOf(device), () =>
      rpc.call("device_show", { platform: device.platform, id: device.id }),
    );

  const saveScreenshot = useCallback(() => {
    const canvas = canvasRef.current;
    if (canvas === null || selected === null) return;
    canvas.toBlob((blob) => {
      if (blob === null) return;
      void experimental_saveFile({ fileName: `${selected.name}.png`, blob });
    }, "image/png");
  }, [selected]);

  const normalize = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((event.clientY - rect.top) / Math.max(1, rect.height)),
    };
  };

  const isBooted = selected?.state === "booted";
  const busy = busyKey !== null;
  const showCanvas = isBooted && meta !== null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5">
        <select
          value={selectedKey ?? ""}
          onChange={(event) => setSelectedKey(event.target.value === "" ? null : event.target.value)}
          className="h-8 min-w-0 max-w-[18rem] flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-label="Device"
        >
          <option value="">Select a device…</option>
          {grouped.ios.length > 0 ? (
            <optgroup label={platformTitle("ios")}>
              {grouped.ios.map((device) => (
                <option key={keyOf(device)} value={keyOf(device)}>
                  {device.name} · {stateLabel(device)}
                </option>
              ))}
            </optgroup>
          ) : null}
          {grouped.android.length > 0 ? (
            <optgroup label={platformTitle("android")}>
              {grouped.android.map((device) => (
                <option key={keyOf(device)} value={keyOf(device)}>
                  {device.name} · {stateLabel(device)}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>

        {selected === null ? null : (
          <>
            {isBooted ? (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label="Stop device"
                disabled={busy}
                onClick={() => void shutdown(selected)}
              >
                <Icon name="Square" className="size-4" />
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label="Start device"
                disabled={busy || selected.state === "booting"}
                onClick={() => void boot(selected)}
              >
                <Icon name="Play" className="size-4" />
              </Button>
            )}
            {selected.platform === "ios" && isBooted ? (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label="Show Simulator window"
                disabled={busy}
                onClick={() => void showWindow(selected)}
              >
                <Icon name="MonitorUp" className="size-4" />
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Save screenshot"
              disabled={!showCanvas}
              onClick={saveScreenshot}
            >
              <Icon name="Download" className="size-4" />
            </Button>
          </>
        )}

        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label="Refresh devices"
          onClick={() => void refresh()}
        >
          <Icon name="RefreshCw" className={cn("size-4", busy && "animate-spin")} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden p-2">
        {devices === null ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            Looking for simulators and emulators…
          </div>
        ) : selected === null ? (
          <div className="mx-auto flex h-full max-w-md flex-col items-center justify-center gap-3 text-center">
            <Icon name="Smartphone" className="size-8 text-muted-foreground" />
            <p className="text-sm font-medium">No devices found</p>
            <p className="text-xs text-muted-foreground">
              Create an iOS simulator in Xcode or an Android virtual device in Android Studio.
            </p>
            {warnings.map((warning) => (
              <p key={warning} className="text-xs text-destructive">
                {warning}
              </p>
            ))}
          </div>
        ) : !isBooted ? (
          <div className="mx-auto flex h-full max-w-md flex-col items-center justify-center gap-3 text-center">
            <Icon name="Smartphone" className="size-8 text-muted-foreground" />
            <p className="text-sm font-medium">{selected.name}</p>
            <p className="text-xs text-muted-foreground">
              {selected.state === "booting"
                ? "Booting… this can take a minute."
                : "Start this device to stream its screen here."}
            </p>
            <Button
              size="sm"
              disabled={busy || selected.state === "booting"}
              onClick={() => void boot(selected)}
            >
              <Icon name="Play" className="size-4" />
              {selected.state === "booting" ? "Booting…" : "Start device"}
            </Button>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            <div ref={stageRef} className="relative min-h-0 flex-1">
              {meta === null ? (
                <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
                  {streamError ??
                    (connection === "live" ? "Waiting for the first frame…" : "Connecting…")}
                </div>
              ) : (
                <div className="flex h-full w-full items-center justify-center">
                  <canvas
                    ref={canvasRef}
                    style={{ width: fit.width, height: fit.height, touchAction: "none" }}
                    className="max-h-full max-w-full rounded-2xl bg-black shadow-xl ring-1 ring-border"
                    aria-label="Device screen"
                    onPointerDown={(event) => {
                      event.currentTarget.setPointerCapture(event.pointerId);
                      const point = normalize(event);
                      dragRef.current = {
                        lastX: point.x,
                        lastY: point.y,
                        lastAt: performance.now(),
                      };
                      send({ type: "touch", action: "down", x: point.x, y: point.y });
                    }}
                    onPointerMove={(event) => {
                      const drag = dragRef.current;
                      if (drag === null) return;
                      const point = normalize(event);
                      const now = performance.now();
                      if (now - drag.lastAt < 12) return;
                      drag.lastX = point.x;
                      drag.lastY = point.y;
                      drag.lastAt = now;
                      send({ type: "touch", action: "move", x: point.x, y: point.y });
                    }}
                    onPointerUp={(event) => {
                      if (dragRef.current === null) return;
                      dragRef.current = null;
                      const point = normalize(event);
                      send({ type: "touch", action: "up", x: point.x, y: point.y });
                    }}
                    onPointerCancel={() => {
                      const drag = dragRef.current;
                      if (drag === null) return;
                      dragRef.current = null;
                      send({ type: "touch", action: "up", x: drag.lastX, y: drag.lastY });
                    }}
                  />
                </div>
              )}
              {streamError !== null && meta !== null ? (
                <div className="pointer-events-none absolute inset-x-2 bottom-2 rounded-md bg-card/95 px-3 py-2 text-xs text-muted-foreground ring-1 ring-border">
                  {streamError}
                </div>
              ) : null}
            </div>

            <div className="mt-2 flex items-center gap-1.5">
              <input
                value={text}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  if (text === "") return;
                  send({ type: "text", text });
                  setText("");
                }}
                placeholder="Type to device, then press Enter"
                aria-label="Text to send to the device"
                className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                disabled={text === ""}
                onClick={() => {
                  if (text === "") return;
                  send({ type: "text", text });
                  setText("");
                }}
              >
                Send
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                aria-label="Home"
                onClick={() => send({ type: "key", key: "home" })}
              >
                <Icon name="Home" className="size-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                aria-label="Back"
                onClick={() => send({ type: "key", key: "back" })}
              >
                <Icon name="ArrowLeft" className="size-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                aria-label="Enter"
                onClick={() => send({ type: "key", key: "enter" })}
              >
                <Icon name="CornerDownLeft" className="size-4" />
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border px-2 py-1 text-[11px] text-muted-foreground">
        <span className="truncate">
          {error ?? streamError ?? warnings[0] ?? selected?.detail ?? "Right-panel live device view"}
        </span>
        <span className="shrink-0 font-mono">
          {meta === null ? connection : `${meta.mode} · ${meta.imageWidth}×${meta.imageHeight} · ${meta.fps} fps`}
        </span>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "device",
    title: "Emulator",
    icon: "Smartphone",
    component: EmulatorPanel,
    layout: "flush",
  });

  app.slots.experimental_newThreadPanelAction({
    id: "device",
    title: "Emulator",
    icon: "Smartphone",
    component: EmulatorPanel,
    layout: "flush",
  });
});