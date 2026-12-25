// The pages in server-data/ are real ones as Apple's server sent them (25 December 2026), cut down to the fields a
// reader could use; the texts and their order are untouched. window-readings.json holds what the in-page reader gave for
// the same pages, opened in a window of a real browser.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAlbumPage, parseSongPage, type ServerRead } from "../../src/apple/serverData";
import { applePageId } from "../../src/apple/url";

const page = (name: string): string => readFileSync(join(import.meta.dirname, "server-data", `${name}.html`), "utf-8");

const READINGS = JSON.parse(
  readFileSync(join(import.meta.dirname, "server-data", "window-readings.json"), "utf-8"),
) as Record<string, { url: string; data: unknown }>;

function data<T>(read: ServerRead<T>): T {
  if ("miss" in read) throw new Error(`missed: ${read.miss}`);
  return read.data;
}

const SONG_URL = "https://music.apple.com/us/song/fortnight-feat-post-malone/1736268216";
const ALBUM_URL = "https://music.apple.com/us/album/the-tortured-poets-department/1736268215";
const DISCS_URL = "https://music.apple.com/us/album/the-rolling-thunder-revue-the-1975-live-recordings/1461532314";
const song = page("swift-ttpd-t1.song");
const album = page("swift-ttpd-t1.album");
const readSong = (html: string) => parseSongPage(html, SONG_URL, "");
const readAlbum = (html: string) => parseAlbumPage(html, ALBUM_URL);

/** The page with one thing changed; fails when there was nothing to change, so no test passes by accident. */
function changed(html: string, from: string | RegExp, to: string): string {
  const result = html.replace(from, to);
  expect(result).not.toBe(html);
  return result;
}

describe("real pages", () => {
  it.each(Object.keys(READINGS).filter((name) => name.endsWith(".album")))(
    "%s: every field as in the window",
    (name) => {
      const { url, data: shown } = READINGS[name] ?? { url: "", data: null };
      expect(data(parseAlbumPage(page(name), url))).toEqual(shown);
    },
  );

  it.each(Object.keys(READINGS).filter((name) => name.endsWith(".song")))(
    "%s: every field as in the window",
    (name) => {
      const { url, data: shown } = READINGS[name] ?? { url: "", data: null };
      expect(data(parseSongPage(page(name), url, ""))).toEqual(shown);
    },
  );

  it("gives the cover as the readers do, and none when the header shows an editorial picture", () => {
    expect(data(readAlbum(album)).coverArtUrl).toMatch(/\/image\/thumb\/Music221\/.+\/1000x1000bb\.png$/);
    expect(data(readSong(song)).coverArtUrl).toBe(data(readAlbum(album)).coverArtUrl);
    const sour = parseAlbumPage(page("rodrigo-sour-t6.album"), "https://music.apple.com/us/album/sour/1560734944");
    expect(data(sour).coverArtUrl).toBe("");
  });

  it("keeps the title the album's track list already gave", () => {
    expect(data(parseSongPage(song, SONG_URL, "Known Title")).title).toBe("Known Title");
  });

  it("reads a song address as an album of one track", () => {
    expect(data(parseAlbumPage(song, SONG_URL))).toMatchObject({
      albumTitle: "Fortnight (feat. Post Malone)",
      artist: "Taylor Swift",
      trackCount: 1,
      trackUrls: [SONG_URL],
      phonographicCopyright: "",
      releaseDate: "2024-04-19",
    });
  });

  it("lists an album of several discs from the first track of the first disc to the last of the last", () => {
    const info = data(parseAlbumPage(page("discs.album"), DISCS_URL));
    expect(info.trackCount).toBe(148);
    expect(info.trackTitles).toHaveLength(148);
    expect(info.trackTitles.filter((title) => /^Track \d+$/.test(title))).toEqual([]);
    expect(info.trackTitles[0]).toBe("Rake and Ramblin' Boy (incomplete) [S.I.R. Studio Rehearsals]");
    expect(new Set(info.trackUrls).size).toBe(148);
    expect(info.trackUrls[0]).toBe(
      "https://music.apple.com/us/song/rake-and-ramblin-boy-incomplete-s-i-r-studio-rehearsals/1461532470",
    );
    // The discs follow each other in the page's order, each complete.
    const html = page("discs.album");
    const starts = [...html.matchAll(/"itemKind":"trackLockup","items":\[\{"id":"[^"]*","title":"((?:[^"\\]|\\.)*)"/g)];
    const firsts = starts.map((m) => info.trackTitles.indexOf(JSON.parse(`"${m[1] ?? ""}"`) as string));
    expect(firsts.length).toBeGreaterThan(5);
    expect(firsts).toEqual([...firsts].sort((a, b) => a - b));
  });

  it("reads a page in another language, whose title and footer are not English", () => {
    const url = "https://music.apple.com/de/album/the-tortured-poets-department/1736268215";
    const info = data(parseAlbumPage(page("german.album"), url));
    expect(info).toMatchObject({ artist: "Taylor Swift", trackCount: 17, releaseDate: "2024-04-19" });
    expect(info.trackUrls[1]).toBe("https://music.apple.com/de/song/the-tortured-poets-department/1736268219");
    const track = data(parseSongPage(page("german.song"), SONG_URL.replace("/us/", "/de/"), ""));
    expect(track).toMatchObject({
      title: "Fortnight (feat. Post Malone)",
      artist: "Taylor Swift",
      releaseDate: "2024-04-19",
    });
    expect(track.credits.length).toBeGreaterThan(10);
  });

  it("reads a song without lyrics, which has an empty object in their place", () => {
    const html = changed(song, /\{"id":"lyric-details".*?"items":\[\{\}\]\}/, "{}");
    expect(data(readSong(html)).credits).toEqual(data(readSong(song)).credits);
  });
});

describe("pages of another shape are never guessed at", () => {
  const damage: [string, (html: string) => string][] = [
    ["no data script", (html) => changed(html, "serialized-server-data", "other-data")],
    ["a page cut short", (html) => html.slice(0, Math.floor(html.length * 0.7))],
    ["broken JSON", (html) => changed(html, '{"data":[', '{"data":[,')],
    [
      "JSON that is not an object",
      (html) => changed(html, /("serialized-server-data">)[\s\S]*?(<\/script>)/, "$1[1]$2"),
    ],
    ["renamed sections", (html) => changed(html, '"sections":', '"parts":')],
    ["a section that is not an object", (html) => changed(html, '"sections":[', '"sections":[null,')],
    ["no page title", (html) => changed(html, '"pageTitle"', '"name"')],
    ["no catalog id", (html) => changed(html, '"storeAdamID"', '"adamID"')],
  ];

  it.each(damage)("%s", (_name, spoil) => {
    expect(readSong(spoil(song))).toEqual({ miss: "unknown" });
    expect(readAlbum(spoil(album))).toEqual({ miss: "unknown" });
  });

  it.each([
    ["the header is renamed", '"songDetailHeader"', '"newHeader"'],
    ["one credit section is of a new kind", /("id":"performer","itemKind":)"songDetailItemLockup"/, '$1"newLockup"'],
    ["a credit section has no items", /("id":"performer","itemKind":"songDetailItemLockup",)"items"/, '$1"cards"'],
    ["one card has no name", /"name":("[^"]*","roleNames")/, '"label":$1'],
    ["one card has no roles", '"roleNames"', '"roles"'],
    ["one card's roles are not texts", /"roleNames":\[/, '"roleNames":[{},'],
  ])("song: %s", (_name, from, to) => {
    expect(readSong(changed(song, from, to))).toEqual({ miss: "unknown" });
  });

  it.each([
    ["the header is renamed", '"containerDetailHeaderLockup"', '"newHeader"'],
    ["the footer is renamed", '"containerDetailTracklistFooterLockup"', '"newFooter"'],
    ["the track list is renamed", '"trackLockup"', '"newRow"'],
    ["the rows are not a list", /("itemKind":"trackLockup","items":)\[/, '$1{},"rest":['],
    ["one row has no title", /("itemKind":"trackLockup","items":\[\{"id":"[^"]*",)"title"/, '$1"name"'],
    ["a song links somewhere else", "/1736268215?i=1736268216", "/1736268215#1736268216"],
    ["the footer counts more songs than there are rows", "17 songs", "18 songs"],
  ])("album: %s", (_name, from, to) => {
    expect(readAlbum(changed(album, from, to))).toEqual({ miss: "unknown" });
  });

  it("album: no row links to a song", () => {
    const html = album.replace(/"url":"[^"]*\?i=\d+"/g, '"href":""');
    expect(readAlbum(html)).toEqual({ miss: "unknown" });
  });

  it("the not-found page", () => {
    expect(readSong("<!doctype html><title>Apple Music</title><h1>Not found</h1>")).toEqual({ miss: "unknown" });
  });
});

describe("known pages that cannot be answered from are not counted as a new shape", () => {
  it("another song or album than the one asked for", () => {
    expect(parseSongPage(song, "https://music.apple.com/us/song/x/1", "")).toEqual({ miss: "unsure" });
    expect(parseAlbumPage(album, "https://music.apple.com/us/album/x/1")).toEqual({ miss: "unsure" });
    expect(parseAlbumPage(song, "https://music.apple.com/us/album/x/1736268216")).toEqual({ miss: "unsure" });
  });

  it("a song without a single credit", () => {
    const html = song.replace(
      /("id":"(?:performer|composer-and-lyrics|production-and-engineering)".*?"items":)\[.*?\]\}\]/g,
      "$1[]",
    );
    expect(readSong(html)).toEqual({ miss: "unsure" });
  });

  it("a page without a cover or a date", () => {
    expect(readSong(changed(song, '"artwork"', '"picture"'))).toEqual({ miss: "unsure" });
    expect(readAlbum(changed(album, '"artwork"', '"picture"'))).toEqual({ miss: "unsure" });
    const undated = changed(song, /<meta property="music:release_date"[^>]*>/, "");
    expect(readSong(undated.replaceAll('"releaseDate"', '"date"'))).toEqual({ miss: "unsure" });
    // The visible date still counts when only the meta tag is gone.
    expect(data(readSong(undated)).releaseDate).toBe("2024-04-19");
  });
});

describe("applePageId", () => {
  it.each([
    [SONG_URL, "1736268216"],
    [`${ALBUM_URL}?i=1736268216`, "1736268215"],
    ["https://music.apple.com/us/album/1989/1440935467", "1440935467"],
    ["https://music.apple.com/us/album/1440935467", "1440935467"],
    ["https://example.com/us/album/x/1", ""],
  ])("%s", (url, id) => {
    expect(applePageId(url)).toBe(id);
  });
});
