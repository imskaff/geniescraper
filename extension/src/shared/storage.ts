// The slice of chrome.storage the panel uses, behind an interface so tests can fake it.
// Settings go to the synced area; the working session (album, tracks, credits) stays in the session area:
// it survives the panel closing, but never leaves the browser or outlives it.
import { PASTE_KEY, normalisePaste, type PasteState } from "../core/paste";
import { SETTINGS_KEY, normaliseSettings, type Settings } from "./settings";
import type { AlbumInfo } from "./messages";
import { SESSION_KEY, normaliseSession, type Session, type TrackResult } from "./session";

export interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/** The session area holds a key per track, so it is also read and written several keys at a time. */
export interface SessionStore extends KeyValueStore {
  /** Everything stored, as it was at one moment. */
  everything(): Promise<Record<string, unknown>>;
  setAll(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** Take a name for as long as this page is open; false when another open page has it. */
  hold(name: string): Promise<boolean>;
}

export interface Stores {
  settings: KeyValueStore;
  session: SessionStore;
}

/**
 * The browser gives a lock back when the page that has it closes, however it closes. Where there are no locks nobody
 * gets the name, so every panel keeps to its own tracks.
 */
function hold(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const taken = (lock: Lock | null): Promise<void> | undefined => {
      resolve(lock !== null);
      return lock ? new Promise<void>(() => undefined) : undefined;
    };
    const ask = async (): Promise<void> => navigator.locks.request(name, { ifAvailable: true }, taken);
    ask().catch(() => {
      resolve(false);
    });
  });
}

function area(storage: chrome.storage.StorageArea): SessionStore {
  return {
    async get(key) {
      const items = await storage.get(key);
      return items[key];
    },
    async set(key, value) {
      await storage.set({ [key]: value });
    },
    everything: () => storage.get(null),
    setAll: (items) => storage.set(items),
    remove: (keys) => storage.remove(keys),
    hold,
  };
}

export function chromeStores(): Stores {
  return { settings: area(chrome.storage.sync), session: area(chrome.storage.session) };
}

export async function loadSettings(stores: Stores): Promise<Settings> {
  try {
    return normaliseSettings(await stores.settings.get(SETTINGS_KEY));
  } catch {
    return normaliseSettings(undefined);
  }
}

export async function saveSettings(stores: Stores, settings: Settings): Promise<void> {
  await stores.settings.set(SETTINGS_KEY, settings);
}

/**
 * Where one track's result is kept: on its own, so news about one track does not rewrite every other track's credits.
 * `owner` names the open panel that writes there. No other panel ever does, so panels in two windows cannot fill each
 * other's track lists; which panel's session is read back is what SESSION_KEY says.
 */
const trackKey = (owner: string, index: number): string => `${SESSION_KEY}-${owner}-${String(index)}`;
const ownerOfKey = (key: string): string => /^session-(.+)-\d+$/.exec(key)?.[1] ?? "";

function ownerOf(stored: unknown): string {
  const owner = (stored as { owner?: unknown } | null | undefined)?.owner;
  return typeof owner === "string" ? owner : "";
}

/** The stored session with its tracks put back in. A track that is not there is asked for again, not a reason to lose the rest. */
function assemble(items: Record<string, unknown>): Session {
  const raw = items[SESSION_KEY] as { tracks?: unknown; album?: Partial<AlbumInfo> | null } | undefined;
  const owner = ownerOf(raw);
  // Stored by a version that kept everything under one key.
  if (!owner || !Array.isArray(raw?.tracks)) return normaliseSession(raw);
  const results = (raw.tracks as number[]).map(
    (index) =>
      items[trackKey(owner, index)] ?? {
        index,
        title: raw.album?.trackTitles?.[index],
        url: raw.album?.trackUrls?.[index],
        status: "pending",
        song: null,
        error: "",
      },
  );
  return normaliseSession({ ...raw, results });
}

/** Keeps one panel's session in the store, sending only the tracks that changed. */
export class SessionSaver {
  private owner: string = crypto.randomUUID();
  private session: Session | null = null;
  /** This owner's tracks in the store, as last sent; null when that failed. */
  private readonly sent = new Map<number, TrackResult | null>();

  constructor(private readonly store: SessionStore) {}

  async load(): Promise<Session> {
    try {
      // The panel that stored the session is gone when its name is free: carry on under it. Otherwise it is open in
      // another window, and this one keeps its own copy. The name comes first, so nothing changes after the read.
      const before = ownerOf(await this.store.get(SESSION_KEY));
      const free = before !== "" && (await this.store.hold(before));
      const items = await this.store.everything();
      const session = assemble(items);
      if (free && ownerOf(items[SESSION_KEY]) === before) {
        this.owner = before;
        for (const key of Object.keys(items).filter((name) => ownerOfKey(name) === before)) {
          const index = Number(key.slice(key.lastIndexOf("-") + 1));
          this.sent.set(index, session.results.find((result) => result.index === index) ?? null);
        }
      } else await this.store.hold(this.owner);
      void this.sweep().catch(() => false);
      return session;
    } catch {
      return normaliseSession(undefined);
    }
  }

  /** Keep the session. A failed save must not break the panel; the session simply is not kept. */
  async save(session: Session): Promise<void> {
    this.session = session;
    try {
      await this.send(session);
    } catch {
      // Full, perhaps of what closed panels left behind.
      if (await this.sweep().catch(() => false)) await this.send(this.session).catch(() => undefined);
    }
  }

  private async send(session: Session): Promise<void> {
    const { results, ...rest } = session;
    const changed = results.filter((result) => this.sent.get(result.index) !== result);
    for (const result of changed) this.sent.set(result.index, result);
    try {
      // Sent at once and in one call, so closing the panel never leaves a list without its tracks. The list goes with
      // every save, so the panel that saved last is the one that is read back.
      await this.store.setAll({
        [SESSION_KEY]: { ...rest, owner: this.owner, tracks: results.map((result) => result.index) },
        ...Object.fromEntries(changed.map((result) => [trackKey(this.owner, result.index), result])),
      });
    } catch (error) {
      for (const result of changed) this.sent.set(result.index, null);
      throw error;
    }
    const listed = new Set(this.session?.results.map((result) => result.index));
    const gone = [...this.sent.keys()].filter((index) => !listed.has(index));
    if (gone.length === 0) return;
    for (const index of gone) this.sent.delete(index);
    await this.store.remove(gone.map((index) => trackKey(this.owner, index)));
  }

  /** Take out the tracks of panels that have closed, except the stored session's; true when there were any. */
  private async sweep(): Promise<boolean> {
    const items = await this.store.everything();
    const owners = new Set(Object.keys(items).map(ownerOfKey));
    for (const keep of ["", this.owner, ownerOf(items[SESSION_KEY])]) owners.delete(keep);
    let found = false;
    for (const owner of owners) {
      // Its name is free: no open panel writes there, and none will.
      if (!(await this.store.hold(owner))) continue;
      await this.store.remove(Object.keys(items).filter((key) => ownerOfKey(key) === owner));
      found = true;
    }
    return found;
  }
}

/** The paste session as the worker last stored it. The worker is its only writer; the panel only reads. */
export async function loadPaste(stores: Stores): Promise<PasteState> {
  try {
    return normalisePaste(await stores.session.get(PASTE_KEY));
  } catch {
    return normalisePaste(undefined);
  }
}
