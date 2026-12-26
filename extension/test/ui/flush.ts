import { setImmediate } from "node:timers";

/**
 * Let the panel finish what a click or a message started. A turn of Node's own loop runs every promise that is ready
 * and, unlike a zero timer, does not cost 15 ms on Windows.
 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
