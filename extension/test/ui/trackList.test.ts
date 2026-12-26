// The track list keeps the rows that did not change. Whatever happens, it must show what a full redraw would.
import { afterEach, describe, expect, it } from "vitest";
import { PanelController } from "../../src/ui/controller";
import { PanelView } from "../../src/ui/view";
import type { AlbumInfo, PageScrape, Result, YoutubeAnswer } from "../../src/shared/messages";
import { ALBUM, deferred, fakeEnv, scrapeFor } from "./fakes";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const albumOf = (name: string, titles: string[]): AlbumInfo => ({
  ...ALBUM,
  albumTitle: name,
  trackCount: titles.length,
  trackTitles: titles,
  trackUrls: titles.map((_, i) => `https://music.apple.com/us/song/${name}/${String(i + 1)}`),
});
const FIRST = albumOf("first", ["One", "Two", "Three", "Four"]);
/** Another album: one title in the same place as before, the others new, and one track fewer. */
const SECOND = albumOf("second", ["One", "Zwei", "Drei"]);
const FOUND: YoutubeAnswer = {
  url: "https://www.youtube.com/watch?v=abcdefg1234",
  isMusicVideo: false,
  throttled: false,
  keyProblem: "",
};

/** What is on the page, with what markup alone does not say. */
function shows(root: ParentNode): string {
  const main = root.querySelector("main");
  const boxes = [...(main?.querySelectorAll("input") ?? [])].map((box) => [box.checked, box.value]);
  return `${main?.innerHTML ?? "no screen"} ${JSON.stringify(boxes)}`;
}

async function mount(options: Parameters<typeof fakeEnv>[0] = {}) {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const env = fakeEnv({ hosts: { youtube: true }, ...options });
  const panel = await PanelController.create(env);
  new PanelView(root, panel);
  // After every change of state, compare with a view that has never drawn anything before.
  const different: string[] = [];
  let compared = 0;
  const still = Object.create(panel, { subscribe: { value: () => () => undefined } }) as PanelController;
  panel.subscribe(() => {
    const fresh = document.createElement("div");
    new PanelView(fresh, still);
    compared++;
    if (shows(root) !== shows(fresh)) different.push(`${shows(root)}\n  instead of\n${shows(fresh)}`);
  });
  const row = (index: number): HTMLElement => {
    const node = root.querySelector<HTMLElement>(`[data-key="show-${String(index)}"]`);
    if (!node) throw new Error(`no row ${String(index)}`);
    return node;
  };
  const check = (): void => {
    expect(compared).toBeGreaterThan(0);
    expect(different).toEqual([]);
    compared = 0;
  };
  const read = async (url = ALBUM.url): Promise<void> => {
    await panel.detect(url);
    await panel.setAllSelected(true);
    void panel.getCredits();
    await flush();
  };
  return { root, env, panel, row, check, read };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("the track list against a full redraw", () => {
  it("is the same through a read, with tracks that fail, wait, stop and are tried again", async () => {
    const gates = new Map(FIRST.trackTitles.map((title) => [title, deferred<Result<PageScrape>>()]));
    let failing = true;
    const ui = await mount({
      settings: { onboarded: true, parallelReads: 2 },
      api: {
        detect: () => Promise.resolve({ ok: true, data: FIRST }),
        scrapeTrack: (_url, title) => {
          if (title === "Two" && failing) {
            return Promise.resolve({ ok: false, error: { code: "timeout", message: "x" } });
          }
          return gates.get(title)?.promise ?? Promise.resolve({ ok: true, data: scrapeFor(title) });
        },
      },
    });
    await ui.read();
    ui.check();
    expect(ui.row(0).textContent).toContain("Reading");
    expect(ui.row(1).textContent).toContain("Failed");
    expect(ui.row(3).textContent).toContain("Waiting");
    gates.get("One")?.resolve({ ok: true, data: { ...scrapeFor("One"), credits: [] } });
    await flush();
    ui.check();
    await ui.panel.stop();
    ui.check();
    expect(ui.row(2).textContent).toContain("Waiting");
    failing = false;
    gates.get("Two")?.resolve({ ok: true, data: scrapeFor("Two") });
    gates.get("Three")?.resolve({ ok: true, data: scrapeFor("Three") });
    gates.get("Four")?.resolve({ ok: true, data: scrapeFor("Four") });
    await ui.panel.retry(1);
    await flush();
    ui.check();
  });

  it("is the same as YouTube links are looked for, found, not found, refused, given and taken off", async () => {
    const answers: Record<string, YoutubeAnswer> = { One: FOUND, Three: { ...FOUND, url: "", throttled: true } };
    const ui = await mount({
      api: {
        detect: () => Promise.resolve({ ok: true, data: FIRST }),
        lookupYoutube: (title) => Promise.resolve({ ok: true, data: answers[title] ?? { ...FOUND, url: "" } }),
      },
    });
    await ui.read();
    ui.check();
    expect(ui.row(0).textContent).toContain("All found");
    expect(ui.row(1).textContent).toContain("Needs a look");
    await ui.panel.showTrack(1);
    await flush();
    await ui.panel.setYoutubeLink(1, "https://youtu.be/dQw4w9WgXcQ");
    ui.check();
    expect(ui.row(1).textContent).toContain("All found");
    await ui.panel.clearYoutubeLink(1);
    ui.check();
    expect(ui.row(1).textContent).toContain("Needs a look");
  });

  it("is the same when tracks are opened and closed, settings change, and other screens come between", async () => {
    const ui = await mount({
      api: {
        detect: () => Promise.resolve({ ok: true, data: { ...FIRST, coverArtUrl: "" } }),
        lookupYoutube: () => Promise.resolve({ ok: true, data: FOUND }),
      },
    });
    await ui.read();
    for (const index of [0, 2, 2, 3]) {
      await ui.panel.showTrack(index);
      await flush();
    }
    ui.check();
    expect(ui.root.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
    expect(ui.row(0).textContent).toContain("cover art");
    ui.panel.openSettings();
    await ui.panel.setSetting("scrapeCoverArt", false);
    ui.panel.closeSettings();
    ui.check();
    expect(ui.row(0).textContent).toContain("All found");
    await ui.panel.setSetting("scrapeCoverArt", true);
    ui.env.hosts.changeElsewhere("youtube", false);
    await flush();
    await ui.panel.startPaste(0);
    await ui.panel.stopPaste();
    await ui.panel.backToTracks();
    await ui.panel.setTrackSelected(1, false);
    void ui.panel.getCredits();
    await flush();
    ui.check();
    expect(ui.root.querySelectorAll(".track")).toHaveLength(3);
  });

  it("is the same for the next album, with tracks in the same places", async () => {
    let album = FIRST;
    // Nothing is ever answered, so the later tracks of both albums say "Waiting" and only their titles differ.
    const ui = await mount({
      settings: { onboarded: true, parallelReads: 1 },
      api: {
        detect: () => Promise.resolve({ ok: true, data: album }),
        scrapeTrack: () => new Promise(() => undefined),
      },
    });
    await ui.read();
    await ui.panel.newAlbum();
    album = SECOND;
    await ui.read();
    ui.check();
    expect([...ui.root.querySelectorAll(".track .name")].map((n) => n.textContent)).toEqual([
      "1. One",
      "2. Zwei",
      "3. Drei",
    ]);
    // A row left from the last album acts on this one.
    ui.row(0).click();
    await flush();
    expect(ui.panel.state.session.current).toBe(0);
    ui.check();
  });
});

describe("focus while tracks arrive", () => {
  it("stays on the same row, which is not rebuilt when others change, and on a row that is", async () => {
    const gates = [deferred<Result<PageScrape>>(), deferred<Result<PageScrape>>()];
    const ui = await mount({
      settings: { onboarded: true, parallelReads: 0 },
      api: {
        detect: () => Promise.resolve({ ok: true, data: FIRST }),
        scrapeTrack: (_url, title) =>
          (title === "One" ? gates[0] : title === "Two" ? gates[1] : undefined)?.promise ??
          Promise.resolve({ ok: true, data: scrapeFor(title) }),
      },
    });
    await ui.read();
    const second = ui.row(1);
    second.focus();
    gates[0]?.resolve({ ok: true, data: scrapeFor("One") });
    await flush();
    expect(ui.row(1)).toBe(second);
    expect(document.activeElement).toBe(second);
    gates[1]?.resolve({ ok: true, data: scrapeFor("Two") });
    await flush();
    expect(ui.row(1)).not.toBe(second);
    expect(document.activeElement).toBe(ui.row(1));
    ui.check();
  });
});
