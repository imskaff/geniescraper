// The slice of the chrome.* API the worker uses, behind an interface so tests can fake it.
// Nothing here needs the "tabs" permission: tabs.create and tabs.remove are unrestricted, and the host
// permission for music.apple.com is what lets the worker read the URL of an Apple Music tab.
import type { ContentRequest, GeniusNotice } from "../shared/messages";

export interface TabState {
  status: "loading" | "complete";
  url: string;
}

/** What a site answered: the final address after redirects, and the page's text ("" unless the status is 200). */
export interface FetchedPage {
  status: number;
  url: string;
  html: string;
}

export interface BrowserPorts {
  /**
   * Fetch a page's HTML in the worker, without the user's cookies. "timeout" when the connection made no progress for
   * too long, null for an error that came at once (nothing was waited for, so another way may still be tried).
   */
  fetchPage(url: string): Promise<FetchedPage | "timeout" | null>;
  /** Open a tab without focusing it; returns its id. */
  createTab(url: string, active: boolean): Promise<number>;
  /** Current state of a tab, or null when it no longer exists. */
  getTab(tabId: number): Promise<TabState | null>;
  removeTab(tabId: number): Promise<void>;
  /** Register `file` to run in the page's own world at document_start on `origins` (idempotent). */
  armReaderGuard(file: string, origins: readonly string[]): Promise<void>;
  /** Inject a provider's content script, Apple Music's by default (idempotent in the page). */
  injectContentScript(tabId: number, file?: string): Promise<void>;
  sendMessage(tabId: number, message: ContentRequest): Promise<unknown>;
  /** Tabs showing genius.com, so a paste session can tell them it started or ended. */
  geniusTabIds(): Promise<number[]>;
  /** The genius.com tab the user is looking at in their current window, or null. */
  activeGeniusTab(): Promise<number | null>;
  /** Tell a Genius tab something; resolves false when nothing there is listening. */
  notifyGenius(tabId: number, notice: GeniusNotice): Promise<boolean>;
  /** Tabs showing genius.com with their addresses (readable through the host permission). */
  geniusTabs(): Promise<{ id: number; url: string }[]>;
  /** Bring a tab, and its window, to the front. */
  focusTab(tabId: number): Promise<void>;
  /** Ask a Genius tab something and wait for its answer; resolves undefined when nothing there is listening. */
  askGenius(tabId: number, notice: GeniusNotice): Promise<unknown>;
  /** Keep the service worker alive while work is in flight; returns the function that stops it. */
  keepAlive(): () => void;
}

export const CONTENT_SCRIPT_FILE = "apple/content.js";
const KEEP_ALIVE_MS = 20_000;

// How long a fetched page may take. A slow connection must not fail here where a window would still get through, so the
// waits before giving up are those of a window: 20 s for the site to start answering (ClientTiming.tabLoadMs), and at
// most 15 s more for the page itself (readyMs of the Apple reader). In between, a page that stops arriving is given up
// after 10 s of silence, however far it got.
const FETCH_ANSWER_MS = 20_000;
const FETCH_SILENCE_MS = 10_000;
const FETCH_TOTAL_MS = 35_000;
/** An error later than this counts as a timeout: the user has waited, and a window would wait on the same connection. */
const FETCH_EARLY_ERROR_MS = 5_000;
/** Longest page kept, so a runaway answer cannot fill the worker's memory. */
const MAX_PAGE_CHARS = 8_000_000;
const GENIUS_MATCH = "https://genius.com/*";

async function fetchPage(url: string): Promise<FetchedPage | "timeout" | null> {
  const started = Date.now();
  const stop = new AbortController();
  const giveUp = (): void => {
    stop.abort();
  };
  const total = setTimeout(giveUp, FETCH_TOTAL_MS);
  let silence = setTimeout(giveUp, FETCH_ANSWER_MS);
  const progress = (): void => {
    clearTimeout(silence);
    silence = setTimeout(giveUp, FETCH_SILENCE_MS);
  };
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: stop.signal });
    const page = { status: response.status, url: response.url, html: "" };
    if (response.status !== 200 || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      return page;
    }
    progress();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { ...page, html: page.html + decoder.decode() };
      progress();
      page.html += decoder.decode(value, { stream: true });
      if (page.html.length > MAX_PAGE_CHARS) {
        giveUp();
        return null;
      }
    }
  } catch {
    return stop.signal.aborted || Date.now() - started > FETCH_EARLY_ERROR_MS ? "timeout" : null;
  } finally {
    clearTimeout(total);
    clearTimeout(silence);
  }
}

export function chromePorts(): BrowserPorts {
  return {
    fetchPage,
    async createTab(url, active) {
      if (!active) {
        // A background read gets a window of its own, minimized, so no tab appears in the user's tab strip. The
        // window closes with its only tab. If the browser will not make one, a background tab does the same job.
        try {
          const win = await chrome.windows.create({ url, state: "minimized", focused: false });
          const id = win?.tabs?.[0]?.id;
          if (id !== undefined) return id;
          // A window with no tab id we can use would stay open with nobody to close it: close it before falling back.
          if (win?.id !== undefined) await chrome.windows.remove(win.id).catch(() => undefined);
        } catch {
          // fall through to a tab
        }
      }
      const tab = await chrome.tabs.create({ url, active });
      if (tab.id === undefined) throw new Error("The browser did not return a tab id.");
      return tab.id;
    },
    async getTab(tabId) {
      try {
        const tab = await chrome.tabs.get(tabId);
        return { status: tab.status === "complete" ? "complete" : "loading", url: tab.url ?? "" };
      } catch {
        return null;
      }
    },
    async removeTab(tabId) {
      await chrome.tabs.remove(tabId);
    },
    async armReaderGuard(file, origins) {
      const script = {
        id: `guard:${file}`,
        js: [file],
        matches: [...origins],
        world: "MAIN" as const,
        runAt: "document_start" as const,
        persistAcrossSessions: true,
      };
      const known = await chrome.scripting.getRegisteredContentScripts({ ids: [script.id] });
      if (known.length === 0) await chrome.scripting.registerContentScripts([script]);
      else await chrome.scripting.updateContentScripts([script]);
    },
    async injectContentScript(tabId, file = CONTENT_SCRIPT_FILE) {
      await chrome.scripting.executeScript({ target: { tabId }, files: [file], injectImmediately: true });
    },
    sendMessage(tabId, message) {
      return chrome.tabs.sendMessage(tabId, message);
    },
    async geniusTabIds() {
      const tabs = await chrome.tabs.query({ url: GENIUS_MATCH });
      return tabs.flatMap((tab) => (tab.id === undefined ? [] : [tab.id]));
    },
    async activeGeniusTab() {
      const [tab] = await chrome.tabs.query({ url: GENIUS_MATCH, active: true, lastFocusedWindow: true });
      return tab?.id ?? null;
    },
    async notifyGenius(tabId, notice) {
      try {
        await chrome.tabs.sendMessage(tabId, notice);
        return true;
      } catch {
        return false;
      }
    },
    async geniusTabs() {
      const tabs = await chrome.tabs.query({ url: GENIUS_MATCH });
      return tabs.flatMap((tab) => (tab.id === undefined ? [] : [{ id: tab.id, url: tab.url ?? "" }]));
    },
    async focusTab(tabId) {
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    },
    async askGenius(tabId, notice) {
      try {
        return (await chrome.tabs.sendMessage(tabId, notice)) as unknown;
      } catch {
        return undefined;
      }
    },
    keepAlive() {
      // MV3 stops an idle worker after about 30 seconds; an extension API call resets that timer.
      const timer = setInterval(() => void chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS);
      return () => {
        clearInterval(timer);
      };
    },
  };
}
