// Pages caught while Apple is still drawing them: every list starts as grey placeholder rows in the server's HTML, and
// Apple's scripts swap them for the real rows one list at a time, in any order.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectAlbum, scrapeTrack, type Timing } from "../../src/apple/driver";

const FAST: Timing = { readyMs: 300, creditsMs: 300, drawMs: 300, settleMs: 5, pollMs: 10 };
const ALBUM = "https://music.apple.com/us/album/box-set/1";
const SONG = { url: "https://music.apple.com/us/song/x/1", trackTitle: "" };

function html(markup: string): Document {
  return new DOMParser().parseFromString(markup, "text/html");
}

/** Put the elements of `markup` in the place of `old`, as Apple's scripts do. */
function swap(old: Element | null, markup: string): void {
  old?.replaceWith(...html(markup).body.childNodes);
}

/** The song page exactly as Apple's server sends it, before any script has run: 4 undrawn lists, no credit card. */
function serverSongPage(): Document {
  const file = join(import.meta.dirname, "..", "..", "..", "tests", "fixtures", "harlow-trade-places.song.html");
  return html(readFileSync(file, "utf-8").replace(/<(style|script|iframe)\b[\s\S]*?<\/\1>/gi, ""));
}

const section = (content: string): string => `<div data-testid="section-content">${content}</div>`;
const placeholders = (n: number, name = "placeholder"): string =>
  `<div class="${name}-table"><div>${`<div class="${name}-row"></div>`.repeat(n)}</div></div>`;
const row = (title: string, link = true): string =>
  `<div data-testid="track-list-item"><span class="songs-list-row__song-name" data-testid="track-title">${title}</span>${
    link ? `<a href="https://music.apple.com/us/song/${title.toLowerCase()}/1${String(title.charCodeAt(1))}"></a>` : ""
  }</div>`;
const card = (name: string, role: string): string =>
  `<div class="artist-name">${name}</div><div class="artist-roles">${role}</div>`;
const SPACER = section('<div class="spacer-wrapper"></div>');
const HEADER = section('<div class="song-header-page"><h1>Song</h1></div>');

/** An album page whose discs are drawn when `draw` is called with their number (from 0). */
function albumPage(discs: string[][], footer: string): { doc: Document; draw: (disc: number) => void } {
  const lists = discs.map((titles, i) =>
    section(`<h2 data-testid="disc-header-title">Disc ${String(i + 1)}</h2>${placeholders(titles.length)}`),
  );
  const doc = html(
    `<title>Box Set</title>${lists.join("")}${section(`<p data-testid="tracklist-footer-description">${footer}</p>`)}`,
  );
  const undrawn = [...doc.querySelectorAll(".placeholder-table")];
  return {
    doc,
    draw: (disc) => {
      swap(undrawn[disc] ?? null, (discs[disc] ?? []).map((title) => row(title)).join(""));
    },
  };
}

const later = (ms: number, work: () => void): void => void setTimeout(work, ms);

/** Make the document look as it does while its HTML is still arriving; the returned function ends that. */
function stillLoading(doc: Document): () => void {
  let state = "loading";
  Object.defineProperty(doc, "readyState", { get: () => state });
  return () => {
    state = "interactive";
  };
}

describe("an album drawn one disc at a time", () => {
  const DISCS = [["Aa", "Ab"], ["Ba", "Bb", "Bc"], ["Ca"]];
  const TITLES = DISCS.flat();

  it.each([
    ["English", "June 7, 2019\n6 songs, 1 hour\n℗ 2019 Label"],
    ["German", "7. Juni 2019\n6 Titel, 1 Stunde\n℗ 2019 Label"],
    ["Japanese", "2019年6月7日\n6曲、1時間\n℗ 2019 Label"],
  ])("is read once all discs are there, in album order (%s footer)", async (_language, footer) => {
    const { doc, draw } = albumPage(DISCS, footer);
    later(10, () => {
      draw(1);
    });
    later(60, () => {
      draw(2);
    });
    later(110, () => {
      draw(0);
    });
    const info = await detectAlbum(doc, ALBUM, FAST);
    expect(info.trackCount).toBe(6);
    expect(info.trackTitles).toEqual(TITLES);
    expect(info.trackUrls.every(Boolean)).toBe(true);
  });

  it("is a timeout, not a shorter or shifted album, when a disc never comes", async () => {
    const { doc, draw } = albumPage(DISCS, "June 7, 2019\n6 songs, 1 hour");
    draw(1);
    await expect(detectAlbum(doc, ALBUM, FAST)).rejects.toMatchObject({ code: "timeout" });
  });

  it("does not wait for a footer count the rows never reach", async () => {
    const { doc, draw } = albumPage([["Aa", "Ab"]], "June 7, 2019\n3 songs, 9 minutes");
    draw(0);
    const slow = { ...FAST, readyMs: 60_000, creditsMs: 60_000, drawMs: 60_000 };
    const info = await detectAlbum(doc, ALBUM, slow);
    expect(info.trackTitles).toEqual(["Aa", "Ab", "Track 3"]);
    expect(info.trackUrls[2]).toBe("");
  });

  it("keeps rows without a song page (music videos, unavailable tracks) in their place", async () => {
    const doc = html(
      `${section(row("Aa") + row("Video", false) + row("Ac"))}<p data-testid="tracklist-footer-description">3 Titel, 9 Minuten</p>`,
    );
    const info = await detectAlbum(doc, ALBUM, FAST);
    expect(info.trackTitles).toEqual(["Aa", "Video", "Ac"]);
    expect(info.trackUrls.map(Boolean)).toEqual([true, false, true]);
  });
});

describe("a song page whose credits are not drawn yet", () => {
  it("is a timeout, never a song without credits", async () => {
    await expect(scrapeTrack(serverSongPage(), SONG, FAST)).rejects.toMatchObject({ code: "timeout" });
  });

  it("is still read when the credits come after the first wait", async () => {
    const doc = serverSongPage();
    later(400, () => {
      doc.querySelectorAll(".placeholder-table").forEach((table, i) => {
        swap(table, card(`Artist ${String(i)}`, "Songwriter"));
      });
    });
    const result = await scrapeTrack(doc, SONG, { ...FAST, drawMs: 5_000 });
    expect(result.credits).toEqual([{ role: "Songwriter", artists: ["Artist 0", "Artist 1", "Artist 2", "Artist 3"] }]);
  });

  it("waits for the sections that follow the first one", async () => {
    const doc = html(HEADER + section(card("A", "Songwriter")) + section(placeholders(1)) + SPACER);
    later(100, () => {
      swap(doc.querySelector(".placeholder-table"), card("B", "Producer"));
    });
    const result = await scrapeTrack(doc, SONG, FAST);
    expect(result.credits.map((credit) => credit.artists[0])).toEqual(["A", "B"]);
  });

  it("is a timeout when only some of the sections ever come", async () => {
    const doc = html(HEADER + section(card("A", "Songwriter")) + section(placeholders(2)) + SPACER);
    await expect(scrapeTrack(doc, SONG, FAST)).rejects.toMatchObject({ code: "timeout" });
  });

  it("is not taken for a song without credits while its HTML is still arriving", async () => {
    const doc = html(HEADER);
    const arrived = stillLoading(doc);
    later(60, () => {
      doc.body.append(...html(section(card("A", "Songwriter")) + SPACER).body.childNodes);
      arrived();
    });
    expect((await scrapeTrack(doc, SONG, FAST)).credits).toHaveLength(1);
  });

  it("is a timeout when the HTML stops half way", async () => {
    const doc = html(HEADER);
    stillLoading(doc);
    await expect(scrapeTrack(doc, SONG, FAST)).rejects.toMatchObject({ code: "timeout" });
  });

  it("is recognised by its empty sections even if Apple renames the placeholders", async () => {
    const doc = html(HEADER + section(placeholders(2, "skeleton")) + SPACER);
    await expect(scrapeTrack(doc, SONG, FAST)).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("a song that really has no credits", () => {
  const LONG = { ...FAST, creditsMs: 60_000, drawMs: 60_000 };

  it("is answered as soon as the page is drawn, without sitting out the wait", async () => {
    const doc = serverSongPage();
    for (const table of [...doc.querySelectorAll(".placeholder-table")]) {
      table.closest('[data-testid="section-container"]')?.remove();
    }
    const result = await scrapeTrack(doc, SONG, LONG);
    expect(result.credits).toEqual([]);
    expect(result.warnings).toEqual(["No credits were found on this track's page."]);
  });

  it("is answered once its lyrics, the only list, are drawn", async () => {
    const doc = html(HEADER + section(placeholders(1)) + SPACER);
    later(50, () => {
      swap(doc.querySelector(".placeholder-table"), "<p>La la la</p>");
    });
    expect((await scrapeTrack(doc, SONG, LONG)).credits).toEqual([]);
  });
});
