// The worker's page fetch: what it asks for, and when it gives up. Time is faked; the answers are real streams.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromePorts, type FetchedPage } from "../../src/background/ports";

const URL = "https://music.apple.com/us/song/x/1";
const bytes = (text: string) => new TextEncoder().encode(text);

/** Stands in for the network: headers after `answerMs` (never when absent), then one part of the body per `[ms, text]`. */
function site(answerMs: number | undefined, parts: [number, string][] = [], end: "close" | "hang" | "error" = "close") {
  return vi.fn((_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
      if (answerMs === undefined) return;
      setTimeout(() => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            signal.addEventListener("abort", () => {
              controller.error(new DOMException("aborted", "AbortError"));
            });
            for (const [ms, text] of parts) {
              await new Promise((next) => setTimeout(next, ms));
              if (signal.aborted) return;
              controller.enqueue(bytes(text));
            }
            if (end === "close") controller.close();
            if (end === "error") controller.error(new TypeError("network error"));
          },
        });
        resolve(Object.defineProperty(new Response(body), "url", { value: `${URL}?final` }));
      }, answerMs);
    });
  });
}

/** Runs the fetch to its end and tells what came of it and after how many seconds. */
async function run(
  network: ReturnType<typeof site>,
): Promise<{ page: FetchedPage | "timeout" | null; seconds: number }> {
  vi.stubGlobal("fetch", network);
  const started = Date.now();
  let seconds = NaN;
  const page = chromePorts()
    .fetchPage(URL)
    .finally(() => {
      seconds = Math.round((Date.now() - started) / 1000);
    });
  await vi.advanceTimersByTimeAsync(120_000);
  return { page: await page, seconds };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("fetchPage", () => {
  it("asks without cookies or referrer and gives the text with its final address", async () => {
    const network = site(300, [
      [10, "<p>on"],
      [10, "e</p>"],
    ]);
    const { page } = await run(network);
    expect(page).toEqual({ status: 200, url: `${URL}?final`, html: "<p>one</p>" });
    expect(network.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("joins a letter that was split between two parts", async () => {
    const [a, b] = [bytes("℗").slice(0, 1), bytes("℗").slice(1)];
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(a);
              controller.enqueue(b);
              controller.close();
            },
          }),
        ),
      ),
    );
    expect(await chromePorts().fetchPage(URL)).toMatchObject({ html: "℗" });
  });

  it("gives the status alone for anything but a 200", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("Access denied", { status: 403 })));
    expect(await chromePorts().fetchPage(URL)).toEqual({ status: 403, url: "", html: "" });
  });

  it("reports an error that came at once as such, so another way can be tried", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    expect(await chromePorts().fetchPage(URL)).toBeNull();
    expect((await run(site(100, [[100, "half"]], "error"))).page).toBeNull();
  });

  it("reports an error that came late as a timeout", async () => {
    expect(await run(site(4_000, [[3_000, "half"]], "error"))).toEqual({ page: "timeout", seconds: 7 });
  });
});

describe("a slow connection that still works is not given up", () => {
  it("answers after 19 s", async () => {
    expect(await run(site(19_000, [[100, "page"]]))).toMatchObject({ page: { html: "page" }, seconds: 19 });
  });

  it("answers after 12 s and then trickles for another 20 s", async () => {
    const trickle = Array.from({ length: 5 }, (): [number, string] => [4_000, "x"]);
    expect(await run(site(12_000, trickle))).toMatchObject({ page: { html: "xxxxx" }, seconds: 32 });
  });
});

describe("a connection that is not getting anywhere is given up", () => {
  it("20 s without an answer", async () => {
    expect(await run(site(undefined))).toEqual({ page: "timeout", seconds: 20 });
  });

  it("10 s of silence in the middle of the page", async () => {
    expect(await run(site(500, [[500, "half"]], "hang"))).toEqual({ page: "timeout", seconds: 11 });
  });

  it("35 s in all, however steadily it trickles", async () => {
    const endless = Array.from({ length: 100 }, (): [number, string] => [1_000, "x"]);
    expect(await run(site(1_000, endless))).toEqual({ page: "timeout", seconds: 35 });
  });
});
