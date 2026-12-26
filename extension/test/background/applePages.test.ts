// Apple Music pages read by fetching them, and every way back to the hidden tab.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchedPage } from "../../src/background/ports";
import { detectAlbum, scrapeTrack } from "../../src/background/providerClient";
import { ALBUM_INFO, FAST_CLIENT, PAGE_SCRAPE, fakeBrowser } from "./fakePorts";

const saved = (name: string): string =>
  readFileSync(join(import.meta.dirname, "..", "apple", "server-data", `${name}.html`), "utf-8");
const SONG = "https://music.apple.com/us/song/fortnight-feat-post-malone/1736268216";
const ALBUM = "https://music.apple.com/us/album/the-tortured-poets-department/1736268215";
const songHtml = saved("swift-ttpd-t1.song");
const albumHtml = saved("swift-ttpd-t1.album");

const ok = (html: string, url = SONG): FetchedPage => ({ status: 200, url, html });
const status = (code: number): FetchedPage => ({ status: code, url: SONG, html: "" });
const read = (browser: ReturnType<typeof fakeBrowser>) => scrapeTrack(browser.ports, SONG, "", FAST_CLIENT);
const count = (browser: ReturnType<typeof fakeBrowser>, call: string) =>
  browser.log.filter((line) => line.startsWith(call)).length;

describe("a page that can be read as fetched", () => {
  it("gives a track's credits without opening a tab", async () => {
    const browser = fakeBrowser({ page: () => ok(songHtml) });
    const result = await scrapeTrack(browser.ports, SONG, "Known Title", FAST_CLIENT);
    expect(result).toMatchObject({ ok: true, data: { title: "Known Title", artist: "Taylor Swift", warnings: [] } });
    expect(browser.log).toEqual([`fetch:${SONG}`]);
  });

  it("gives an album without opening a tab", async () => {
    const browser = fakeBrowser({ page: () => ok(albumHtml, ALBUM) });
    const result = await detectAlbum(browser.ports, ALBUM, undefined, FAST_CLIENT);
    expect(result).toMatchObject({ ok: true, data: { url: ALBUM, artist: "Taylor Swift", trackCount: 17 } });
    expect(browser.log).toEqual([`fetch:${ALBUM}`]);
  });

  it("follows a redirect that only corrects the name in the address", async () => {
    const asked = "https://music.apple.com/us/song/old-name/1736268216";
    const browser = fakeBrowser({ page: () => ok(songHtml) });
    expect(await scrapeTrack(browser.ports, asked, "", FAST_CLIENT)).toMatchObject({ ok: true });
    expect(count(browser, "create:")).toBe(0);
  });
});

describe("what is never fetched", () => {
  it("the user's own open tab", async () => {
    const browser = fakeBrowser({
      page: () => ok(albumHtml, ALBUM),
      userTabs: { 7: { status: "complete", url: ALBUM } },
    });
    expect(await detectAlbum(browser.ports, ALBUM, 7, FAST_CLIENT)).toEqual({ ok: true, data: ALBUM_INFO });
    expect(browser.log).toEqual(["inject:7", "send:7:apple/detect"]);
  });

  it("a Spotify page", async () => {
    const browser = fakeBrowser({ page: () => ok(songHtml) });
    await scrapeTrack(browser.ports, "https://open.spotify.com/track/1jX3nPWUbEQVGxMBb7NPXp", "", FAST_CLIENT);
    expect(count(browser, "fetch:")).toBe(0);
    expect(count(browser, "create:")).toBe(1);
  });

  it.each(["https://evil.example/us/song/x/1", "http://music.apple.com/us/song/x/1", ALBUM])(
    "an address that is not a song page (%s)",
    async (url) => {
      const browser = fakeBrowser({ page: () => ok(songHtml) });
      expect(await scrapeTrack(browser.ports, url, "", FAST_CLIENT)).toMatchObject({ ok: false });
      expect(browser.log).toEqual([]);
    },
  );
});

describe("falling back to the hidden tab", () => {
  const otherSong = songHtml.replaceAll("1736268216", "1736268220");
  it.each<[string, FetchedPage | null]>([
    ["an error at once", null],
    ["a page that does not exist", status(404)],
    ["a refusal", status(403)],
    ["too many requests", status(429)],
    ["a server error", status(503)],
    ["a page of another shape", ok(songHtml.replace('"sections":', '"parts":'))],
    ["a page without credits", ok(songHtml.replaceAll('"songDetailItemLockup"', '"spacer"'))],
    ["the data of another song", ok(otherSong)],
    ["a redirect to another site", ok(songHtml, "https://example.com/us/song/x/1736268216")],
    ["a redirect to another song", ok(songHtml, "https://music.apple.com/us/song/x/1736268220")],
    ["a redirect to the album", ok(songHtml, "https://music.apple.com/us/album/x/1736268216")],
    ["a redirect to another country's page", ok(songHtml, "https://music.apple.com/de/song/x/1736268216")],
    ["a redirect to the front page", ok(songHtml, "https://music.apple.com/us/new")],
  ])("%s", async (_name, answer) => {
    const browser = fakeBrowser({ page: () => answer });
    expect(await read(browser)).toEqual({ ok: true, data: PAGE_SCRAPE });
    expect(browser.log).toEqual([
      `fetch:${SONG}`,
      `create:${SONG}:active=false`,
      "inject:1000",
      "send:1000:apple/scrape",
      "remove:1000",
    ]);
  });

  it("does so for an album too", async () => {
    const browser = fakeBrowser({ page: () => ok(albumHtml.replace('"trackLockup"', '"row"'), ALBUM) });
    expect(await detectAlbum(browser.ports, ALBUM, undefined, FAST_CLIENT)).toEqual({ ok: true, data: ALBUM_INFO });
    expect(count(browser, "create:")).toBe(1);
  });

  it("but not after a timeout: a tab would wait on the same connection again", async () => {
    const browser = fakeBrowser({ page: () => "timeout" });
    expect(await read(browser)).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(await detectAlbum(browser.ports, ALBUM, undefined, FAST_CLIENT)).toMatchObject({
      ok: false,
      error: { code: "timeout" },
    });
    expect(count(browser, "create:")).toBe(0);
  });
});

describe("pausing the fetches", () => {
  const PAUSE_MS = 10 * 60_000;
  const strange = ok(songHtml.replace('"sections":', '"parts":'));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([403, 429])("goes straight to the tab after a %i, and fetches again later", async (code) => {
    let answer: FetchedPage = status(code);
    const browser = fakeBrowser({ page: () => answer });
    await read(browser);
    await read(browser);
    await detectAlbum(browser.ports, ALBUM, undefined, FAST_CLIENT);
    expect(count(browser, "fetch:")).toBe(1);
    expect(count(browser, "create:")).toBe(3);

    answer = ok(songHtml);
    vi.setSystemTime(Date.now() + PAUSE_MS - 1000);
    await read(browser);
    expect(count(browser, "fetch:")).toBe(1);
    vi.setSystemTime(Date.now() + 1000);
    expect(await read(browser)).toMatchObject({ ok: true, data: { artist: "Taylor Swift" } });
    expect(count(browser, "fetch:")).toBe(2);
    expect(count(browser, "create:")).toBe(4);
  });

  it("pauses after three pages in a row of an unknown shape", async () => {
    const browser = fakeBrowser({ page: () => strange });
    for (let i = 0; i < 5; i++) expect(await read(browser)).toEqual({ ok: true, data: PAGE_SCRAPE });
    expect(count(browser, "fetch:")).toBe(3);
    expect(count(browser, "create:")).toBe(5);
  });

  it("does not add up strange pages with good ones between them", async () => {
    let turn = 0;
    const browser = fakeBrowser({ page: () => (++turn % 3 === 0 ? ok(songHtml) : strange) });
    for (let i = 0; i < 9; i++) await read(browser);
    expect(count(browser, "fetch:")).toBe(9);
  });

  it.each<[string, FetchedPage | "timeout" | null]>([
    ["tracks without credits", ok(songHtml.replaceAll('"songDetailItemLockup"', '"spacer"'))],
    ["pages that do not exist", status(404)],
    ["server errors", status(503)],
    ["failed connections", null],
    ["timeouts", "timeout"],
  ])("keeps fetching after %s", async (_name, answer) => {
    const browser = fakeBrowser({ page: () => answer });
    for (let i = 0; i < 6; i++) await read(browser);
    expect(count(browser, "fetch:")).toBe(6);
  });
});
