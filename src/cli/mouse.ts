import { useEffect, useRef } from "react";
import { useStdin, useStdout } from "ink";

const enableMouseTracking = "\u001B[?1000h\u001B[?1006h";
const disableMouseTracking = "\u001B[?1006l\u001B[?1000l";
const sgrMousePattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/gu;

export function stripMouseReports(input: string): string {
  // Ink can forward an already-buffered report without its escape prefix.
  return input.replace(/\u001B?\[<\d+;\d+;\d+[Mm]/gu, "");
}

type MousePosition = {
  x: number;
  y: number;
};

type MouseEvent = MousePosition &
  ({ type: "click" } | { type: "wheel"; direction: "up" | "down" });

export type MouseRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export function createMouseParser(): {
  push: (chunk: string | Uint8Array) => MouseEvent[];
  reset: () => void;
} {
  let pending = "";

  return {
    push(chunk) {
      pending +=
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      const events: MouseEvent[] = [];
      let match: RegExpExecArray | null;
      let consumedThrough = 0;

      sgrMousePattern.lastIndex = 0;
      while ((match = sgrMousePattern.exec(pending)) !== null) {
        consumedThrough = match.index + match[0].length;
        const button = Number(match[1]);
        const wheelDirection = button & 3;
        const isWheel = (button & 64) !== 0;
        if (match[4] !== "M") continue;
        const position = { x: Number(match[2]), y: Number(match[3]) };
        if (isWheel && (wheelDirection === 0 || wheelDirection === 1)) {
          events.push({
            ...position,
            type: "wheel",
            direction: wheelDirection === 0 ? "up" : "down",
          });
        } else if (button === 0) {
          events.push({ ...position, type: "click" });
        }
      }

      pending = possibleMousePrefix(pending.slice(consumedThrough));
      return events;
    },
    reset() {
      pending = "";
    },
  };
}

export function mouseEventIsInside(
  event: MousePosition,
  region: MouseRegion,
): boolean {
  // Terminal mouse coordinates are one-based; Ink layout coordinates are zero-based.
  return (
    event.x >= region.left + 1 &&
    event.x <= region.left + region.width &&
    event.y >= region.top + 1 &&
    event.y <= region.top + region.height
  );
}

export function useMouse(
  onMouse: (event: MouseEvent) => void,
  enabled: boolean,
): (callback: () => Promise<void>) => Promise<void> {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const onMouseRef = useRef(onMouse);
  onMouseRef.current = onMouse;
  const setTracking = useRef<((enabled: boolean) => void) | null>(null);

  useEffect(() => {
    const inputIsTty = "isTTY" in stdin && Boolean(stdin.isTTY);
    const outputIsTty = "isTTY" in stdout && Boolean(stdout.isTTY);
    if (!enabled || !inputIsTty || !outputIsTty) return;

    const parser = createMouseParser();
    const handleData = (chunk: unknown) => {
      if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
      for (const event of parser.push(chunk)) onMouseRef.current(event);
    };

    let tracking = false;
    const track = (enabled: boolean) => {
      if (enabled === tracking) return;
      tracking = enabled;
      if (enabled) {
        stdin.on("data", handleData);
        stdout.write(enableMouseTracking);
      } else {
        stdin.removeListener("data", handleData);
        parser.reset();
        stdout.write(disableMouseTracking);
      }
    };
    setTracking.current = track;
    track(true);
    return () => {
      setTracking.current = null;
      track(false);
    };
  }, [enabled, stdin, stdout]);

  return async (callback) => {
    const track = setTracking.current;
    track?.(false);
    try {
      await callback();
    } finally {
      if (setTracking.current === track) track?.(true);
    }
  };
}

function possibleMousePrefix(input: string): string {
  const escapeIndex = input.lastIndexOf("\u001B");
  if (escapeIndex === -1) return "";
  const suffix = input.slice(escapeIndex);
  if ("\u001B[<".startsWith(suffix)) return suffix;
  return /^\u001B\[<\d*(?:;\d*){0,2}$/u.test(suffix) ? suffix : "";
}
