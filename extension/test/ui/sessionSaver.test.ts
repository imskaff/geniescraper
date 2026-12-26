// How the panel's session is stored: a key per track, each panel writing only its own, whatever another window does.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_SESSION, SESSION_KEY, type Session, type TrackResult } from "../../src/shared/session";
import { chromeStores, SessionSaver, type SessionStore } from "../../src/shared/storage";
import { ALBUM, memoryStore } from "./fakes";

type MemoryStore = ReturnType<typeof memoryStore>;

const COUNT = 6;
/** An album whose every song names it, so credits in the wrong album are seen. */
function listOf(name: string, done = COUNT): Session {
  const titles = Array.from({ length: COUNT }, (_, i) => `${name} ${String(i)}`);
  const album = {
    ...ALBUM,
    albumTitle: name,
    trackCount: COUNT,
    trackTitles: titles,
    trackUrls: titles.map((_, i) => `https://music.apple.com/us/song/${name}/${String(i)}`),
  };
  const results = titles.map((title, index): TrackResult => {
    const url = album.trackUrls[index] ?? "";
    const pending: TrackResult = { index, title, url, status: "pending", song: null, error: "" };
    return index < done ? read(pending, name) : pending;
  });
  return { screen: "review", album, selected: titles.map((_, i) => i), results, current: null };
}

function read(result: TrackResult, name: string): TrackResult {
  const song = {
    title: result.title,
    artist: name,
    appleMusicUrl: result.url,
    credits: [{ role: "Producer", artists: [name] }],
    phonographicCopyright: "",
    copyrightNotice: "",
    coverArtUrl: "",
    youtubeUrl: "",
    youtubeIsMv: false,
    releaseDate: "",
  };
  return { ...result, status: "done", song };
}

const withTrack = (session: Session, index: number, change: (r: TrackResult) => TrackResult): Session => ({
  ...session,
  results: session.results.map((r) => (r.index === index ? change(r) : r)),
});

/** What a panel opened on this store would show, without disturbing the store. */
function readBack(store: MemoryStore): Promise<Session> {
  return new SessionSaver(memoryStore(Object.fromEntries(store.data))).load();
}
const trackKeys = (store: MemoryStore): string[] => [...store.data.keys()].filter((key) => key !== SESSION_KEY);
const closePanels = (store: MemoryStore): void => {
  store.held.clear();
};
async function opened(store: SessionStore): Promise<{ saver: SessionSaver; session: Session }> {
  const saver = new SessionSaver(store);
  return { saver, session: await saver.load() };
}
/** Calls `after` once each write has landed. */
function watched(store: MemoryStore, after: (written: string[]) => void): SessionStore {
  return {
    ...store,
    setAll: async (items) => {
      await store.setAll(items);
      after(Object.keys(items));
    },
    remove: async (keys) => {
      await store.remove(keys);
      after(keys);
    },
  };
}

describe("one panel", () => {
  it("reads back what it saved, and sends only the track that changed", async () => {
    const store = memoryStore();
    const writes: string[][] = [];
    const { saver } = await opened(watched(store, (keys) => writes.push(keys)));
    const first = listOf("A", 3);
    await saver.save(first);
    const second = withTrack(first, 3, (r) => read(r, "A"));
    await saver.save(second);
    expect(await readBack(store)).toEqual(second);
    expect(writes.map((keys) => keys.length)).toEqual([1 + COUNT, 2]);
    expect(writes[1]?.[1]).toMatch(/^session-.+-3$/);
  });

  it("carries on with a closed panel's tracks when it is opened again, without writing them all", async () => {
    const store = memoryStore();
    await (await opened(store)).saver.save(listOf("A", 3));
    closePanels(store);
    const writes: string[][] = [];
    const { saver, session } = await opened(watched(store, (keys) => writes.push(keys)));
    await saver.save(withTrack(session, 3, (r) => read(r, "A")));
    expect(writes.map((keys) => keys.length)).toEqual([2]);
    expect(await readBack(store)).toEqual(listOf("A", 4));
    expect(trackKeys(store)).toHaveLength(COUNT);
  });

  it("reads a session stored under one key by an earlier version, and keeps it from then on", async () => {
    const old = listOf("A");
    const store = memoryStore({ [SESSION_KEY]: old });
    const { saver, session } = await opened(store);
    expect(session).toEqual(old);
    await saver.save({ ...session, current: 2 });
    expect(await readBack(store)).toEqual({ ...old, current: 2 });
  });

  it("puts another album in the place of the last one and leaves none of its tracks", async () => {
    const store = memoryStore();
    const { saver } = await opened(store);
    await saver.save(listOf("A"));
    const b = listOf("B");
    const short = { ...b, results: b.results.slice(0, 2) };
    await saver.save(short);
    expect(await readBack(store)).toEqual(short);
    expect(trackKeys(store)).toHaveLength(2);
    await saver.save({ ...EMPTY_SESSION });
    expect(trackKeys(store)).toEqual([]);
  });

  it("keeps a new list that is saved before the last one's tracks were taken out", async () => {
    const store = memoryStore();
    const { saver } = await opened(store);
    await saver.save(listOf("A"));
    const b = listOf("B");
    await Promise.all([saver.save({ ...b, results: [] }), saver.save(b)]);
    expect(await readBack(store)).toEqual(b);
  });

  it("asks again for a track that is missing from the store, and keeps the rest", async () => {
    const store = memoryStore();
    const { saver } = await opened(store);
    await saver.save(listOf("A"));
    await store.remove(trackKeys(store).filter((key) => key.endsWith("-4")));
    closePanels(store);
    const again = await opened(store);
    expect(again.session.results.map((r) => r.status)).toEqual(["done", "done", "done", "done", "pending", "done"]);
    expect(again.session.results[4]).toMatchObject({ title: "A 4", url: "https://music.apple.com/us/song/A/4" });
    await again.saver.save(again.session);
    expect(trackKeys(store)).toHaveLength(COUNT);
  });
});

describe("panels in two windows", () => {
  it("keeps the album of the panel that saved last, whole", async () => {
    const store = memoryStore();
    const one = await opened(store);
    const two = await opened(store);
    await Promise.all([one.saver.save(listOf("A")), two.saver.save(listOf("B"))]);
    expect(await readBack(store)).toEqual(listOf("B"));
    await one.saver.save({ ...listOf("A"), current: 1 });
    expect(await readBack(store)).toEqual({ ...listOf("A"), current: 1 });
  });

  it("never stores a list without its tracks, whichever window drops it and whichever saves", async () => {
    const list = listOf("A", COUNT - 1);
    const whole = withTrack(list, COUNT - 1, (r) => read(r, "A"));
    for (const next of [{ ...EMPTY_SESSION }, listOf("B")]) {
      for (const dropper of [0, 1]) {
        for (const order of ["drop first", "save first"]) {
          const store = memoryStore();
          // After every single write, as if both windows were closed at that moment.
          const moments: Promise<Session>[] = [];
          const seen = watched(store, () => moments.push(readBack(store)));
          await (await opened(store)).saver.save(list);
          closePanels(store);
          const panels = [await opened(seen), await opened(seen)];
          const drop = async (): Promise<void> => panels[dropper]?.saver.save(next);
          const save = async (): Promise<void> => panels[1 - dropper]?.saver.save(whole);
          await Promise.all(order === "drop first" ? [drop(), save()] : [save(), drop()]);
          expect(moments.length).toBeGreaterThan(1);
          for (const session of await Promise.all(moments)) expect([next, whole]).toContainEqual(session);
          expect(await readBack(store)).toEqual(order === "drop first" ? whole : next);
        }
      }
    }
  });

  it("does not take over, or take out, the tracks of a panel that is still open", async () => {
    const store = memoryStore();
    const one = await opened(store);
    await one.saver.save(listOf("A"));
    const two = await opened(store);
    await two.saver.save({ ...EMPTY_SESSION });
    const three = await opened(store);
    await three.saver.save(listOf("B"));
    // Window 1 still sends one track only, and its list is whole.
    const changed = withTrack(listOf("A"), 0, (r) => ({ ...r, error: "again" }));
    await one.saver.save({ ...changed });
    expect(await readBack(store)).toEqual(changed);
  });

  it("takes out what closed panels left, but not the stored session", async () => {
    const store = memoryStore();
    const one = await opened(store);
    const two = await opened(store);
    await one.saver.save(listOf("A"));
    await two.saver.save(listOf("B"));
    expect(trackKeys(store)).toHaveLength(2 * COUNT);
    closePanels(store);
    await opened(store);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(trackKeys(store)).toHaveLength(COUNT);
    expect(await readBack(store)).toEqual(listOf("B"));
  });
});

describe("a store with a limit", () => {
  function limited(store: MemoryStore, limit: number): SessionStore {
    return {
      ...store,
      setAll: (items) => {
        const after = JSON.stringify({ ...Object.fromEntries(store.data), ...items });
        return after.length > limit ? Promise.reject(new Error("quota")) : store.setAll(items);
      },
    };
  }
  const size = JSON.stringify(listOf("A")).length;

  it("makes room by taking out what a closed panel left, and tries again", async () => {
    const store = memoryStore();
    const small = limited(store, size * 1.8);
    const one = await opened(small);
    const two = await opened(small);
    await one.saver.save(listOf("A"));
    await two.saver.save({ ...EMPTY_SESSION });
    store.held.clear(); // both closed; window 2 is known here only by its saver, which takes its name again
    await store.hold((store.data.get(SESSION_KEY) as { owner: string }).owner);
    await two.saver.save(listOf("B"));
    expect(await readBack(store)).toEqual(listOf("B"));
    expect(trackKeys(store)).toHaveLength(COUNT);
  });

  it("fits a second album where the first one was", async () => {
    const store = memoryStore();
    const { saver } = await opened(limited(store, size * 1.5));
    await saver.save(listOf("A"));
    await saver.save(listOf("B"));
    expect(await readBack(store)).toEqual(listOf("B"));
  });

  it("sends a track again after a save that failed", async () => {
    const store = memoryStore();
    let full = true;
    const { saver } = await opened({
      ...store,
      setAll: (items) => (full ? Promise.reject(new Error("quota")) : store.setAll(items)),
    });
    await saver.save(listOf("A"));
    full = false;
    await saver.save({ ...listOf("A"), current: 1 });
    expect(await readBack(store)).toEqual({ ...listOf("A"), current: 1 });
  });
});

describe("a browser without locks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("still reads the stored session back, and keeps every panel to its own tracks", async () => {
    const store = memoryStore();
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("chrome", {
      storage: {
        sync: {},
        session: {
          get: async (key: string | null) => (key === null ? store.everything() : { [key]: await store.get(key) }),
          set: (items: Record<string, unknown>) => store.setAll(items),
          remove: (keys: string[]) => store.remove(keys),
        },
      },
    });
    const one = await opened(chromeStores().session);
    await one.saver.save(listOf("A"));
    const two = await opened(chromeStores().session);
    expect(two.session).toEqual(listOf("A"));
    await two.saver.save({ ...EMPTY_SESSION });
    await one.saver.save(withTrack(listOf("A"), 0, (r) => ({ ...r })));
    expect(await readBack(store)).toEqual(listOf("A"));
  });
});
