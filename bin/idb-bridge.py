#!/usr/bin/env python3
# Persistent idb HID bridge for BB's Emulator plugin.
#
# The plugin starts this once per simulator and sends newline-delimited JSON
# commands. Keeping the Python client and its gRPC channel alive removes the
# ~250ms startup cost from every tap.

import asyncio
import json
import logging
import sys

from idb.common.types import DomainSocketAddress, HIDButtonType
from idb.grpc.client import Client


async def main() -> None:
    socket = sys.argv[1]
    address = DomainSocketAddress(path=socket)
    logger = logging.getLogger("bb-emulator-idb")
    async with Client.build(address=address, logger=logger) as client:
        print(json.dumps({"ready": True}), flush=True)
        loop = asyncio.get_running_loop()
        while True:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                break
            try:
                command = json.loads(line)
                operation = command.get("op")
                if operation == "tap":
                    await client.tap(
                        float(command["x"]),
                        float(command["y"]),
                        duration=command.get("duration"),
                    )
                elif operation == "swipe":
                    await client.swipe(
                        (float(command["x1"]), float(command["y1"])),
                        (float(command["x2"]), float(command["y2"])),
                        duration=command.get("duration"),
                        delta=command.get("delta"),
                    )
                elif operation == "text":
                    await client.text(str(command["text"]))
                elif operation == "key":
                    await client.key(
                        int(command["keycode"]),
                        duration=command.get("duration"),
                    )
                elif operation == "button":
                    await client.button(
                        HIDButtonType[str(command["button"])],
                        duration=command.get("duration"),
                    )
                else:
                    raise ValueError(f"Unknown op: {operation}")
                print(json.dumps({"ok": True}), flush=True)
            except Exception as error:  # keep the bridge alive for the next command
                print(json.dumps({"ok": False, "error": str(error)}), flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error), "fatal": True}), flush=True)
        sys.exit(1)