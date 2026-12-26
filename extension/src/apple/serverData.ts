// Reads an Apple Music song or album page from its HTML text, without a DOM: Apple's server puts everything the page
// shows into one JSON script, `serialized-server-data`. The fields go through the same helpers as the in-page readers
// (page.ts, credits.ts), so both give the same answer for the same page.
//
// The JSON is Apple's own and may change without notice, so nothing here guesses: a page that is not exactly as
// expected, or that leaves a field empty, is a "miss", and the caller opens the page in a window instead.
import { splitCopyright, trackCountFromFooter } from "../core/copyright";
import { pickCoverUrl } from "../core/cover";
import { pickReleaseDate } from "../core/releaseDate";
import type { AlbumInfo, PageScrape } from "../shared/messages";
import { creditsFromCards } from "./credits";
import { extractTitleArtist } from "./title";
import { applePageId, parseAppleMusicUrl } from "./url";

/**
 * Why a page was not read: "unknown" when its shape is not the known one (the next page will hardly do better), "unsure"
 * when the shape is known but this page is another one than asked for, or has no credits, cover or date to show.
 */
export type Miss = "unknown" | "unsure";
export type ServerRead<T> = { data: T } | { miss: Miss };

const UNKNOWN = { miss: "unknown" } as const;
const UNSURE = { miss: "unsure" } as const;

type Json = Record<string, unknown>;

const DATA_SCRIPT = /<script\b[^>]*\bid="?serialized-server-data"?[^>]*>([\s\S]*?)<\/script>/;
const RELEASE_META = /<meta\b[^>]*\bproperty="music:release_date"[^>]*\bcontent="([^"]*)"/;
/** The English footer names the number of songs; in other languages the rows are the only count. */
const FOOTER_COUNT = /\d+\s+songs?/;
/** An album row links its song as ".../album/<slug>/<album>?i=<song>"; the song's own page is ".../song/<slug>/<song>". */
const ROW_LINK = /^(https:\/\/music\.apple\.com\/[a-z]{2})\/album\/([^/?#]+)\/\d+\?i=(\d+)$/;

function record(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

/** The value as a list of objects, or null when it is anything else. */
function records(value: unknown): Json[] | null {
  if (!Array.isArray(value)) return null;
  const list = value.map(record);
  return list.every((item) => item !== null) ? list : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

interface ServerPage {
  sections: Json[];
  title: string;
  releaseMeta: string;
}

/** The page's sections, once it is certain that this is the page `url` names. */
function readPage(html: string, url: string): ServerRead<ServerPage> {
  const asked = parseAppleMusicUrl(url);
  const raw = DATA_SCRIPT.exec(html)?.[1];
  if (!asked || !raw) return UNKNOWN;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return UNKNOWN;
  }
  const page = records(record(parsed)?.["data"])?.[0];
  const target = record(record(page?.["intent"])?.["contentDescriptor"]);
  const id = text(record(target?.["identifiers"])?.["storeAdamID"]);
  const data = record(page?.["data"]);
  const sections = records(data?.["sections"]);
  const title = text(record(data?.["seoData"])?.["pageTitle"]);
  if (!target || !id || !sections || !title) return UNKNOWN;
  if (target["kind"] !== asked.kind || id !== applePageId(url)) return UNSURE;
  return { data: { sections, title, releaseMeta: RELEASE_META.exec(html)?.[1] ?? "" } };
}

/** The first item of the page's section of this kind. */
function firstItem(page: ServerPage, itemKind: string): Json | undefined {
  return records(page.sections.find((section) => section["itemKind"] === itemKind)?.["items"])?.[0];
}

/** Title and artist from the page title, which is parsed in English only, else from the header itself. */
function titleArtist(page: ServerPage, header: Json, links: "artistLinks" | "subtitleLinks"): [string, string] {
  const [title, artist] = extractTitleArtist(page.title);
  const linked = text(records(header[links])?.[0]?.["title"]);
  return [title || text(header["title"]), artist || text(header["artists"]) || linked];
}

/** The header's cover, "" when it shows an editorial picture instead (as the in-page reader), null when it names none. */
function coverUrl(header: Json): string | null {
  const template = text(record(record(header["artwork"])?.["dictionary"])?.["url"]);
  return template ? pickCoverUrl([template.replace("{w}x{h}", "1000x1000").replace("{f}", "png")]) : null;
}

interface SongHeader {
  title: string;
  artist: string;
  coverArtUrl: string;
  releaseDate: string;
}

function readSongHeader(page: ServerPage): ServerRead<SongHeader> {
  const header = firstItem(page, "songDetailHeader");
  if (!header) return UNKNOWN;
  const [title, artist] = titleArtist(page, header, "artistLinks");
  if (!title || !artist) return UNKNOWN;
  const coverArtUrl = coverUrl(header);
  const releaseDate = pickReleaseDate(page.releaseMeta, text(header["releaseDate"]), "");
  return coverArtUrl !== null && releaseDate ? { data: { title, artist, coverArtUrl, releaseDate } } : UNSURE;
}

/** Names and roles of the credit cards in page order, or null when a section is not one this reader knows. */
function readCards(page: ServerPage): { names: string[]; roles: string[] } | null {
  const names: string[] = [];
  const roles: string[] = [];
  for (const section of page.sections) {
    // The song's own part ends at the spacer; shelves with other music follow.
    if (section["itemKind"] === "spacer") break;
    if (section["itemKind"] === "songDetailHeader" || section["id"] === "lyric-details") continue;
    // A song without lyrics has an empty object in their place.
    if (Object.keys(section).length === 0) continue;
    // Any other section may hold credits: reading on without it would silently drop them.
    const items = section["itemKind"] === "songDetailItemLockup" ? records(section["items"]) : null;
    if (!items) return null;
    for (const item of items) {
      const roleNames = item["roleNames"];
      if (typeof item["name"] !== "string" || !Array.isArray(roleNames)) return null;
      if (!roleNames.every((role) => typeof role === "string")) return null;
      names.push(item["name"]);
      roles.push(roleNames.join(", "));
    }
  }
  return { names, roles };
}

/** Title, artist, credits, release date and cover of the song page at `url`, as the in-page `scrapeTrack` gives them. */
export function parseSongPage(html: string, url: string, trackTitle: string): ServerRead<PageScrape> {
  const page = readPage(html, url);
  if ("miss" in page) return page;
  const cards = readCards(page.data);
  if (!cards) return UNKNOWN;
  const header = readSongHeader(page.data);
  if ("miss" in header) return header;
  const credits = creditsFromCards(cards.names, cards.roles);
  if (credits.length === 0) return UNSURE;
  const { title, artist, coverArtUrl, releaseDate } = header.data;
  return { data: { title: trackTitle || title, artist, credits, coverArtUrl, releaseDate, warnings: [] } };
}

/**
 * The song page of an album row: "" for a row that has none (a music video, or a track without a link), null for a song
 * whose link has another form than the known one.
 */
function songUrl(row: Json): string | null {
  const target = record(row["contentDescriptor"]);
  if (!target?.["url"] || (typeof target["kind"] === "string" && target["kind"] !== "song")) return "";
  const [, site, slug, id] = ROW_LINK.exec(text(target["url"])) ?? [];
  const url = site && slug && id ? `${site}/song/${slug}/${id}` : "";
  return parseAppleMusicUrl(url)?.kind === "song" ? url : null;
}

/** Album or song summary of the page at `url`, as the in-page `detectAlbum` gives it. */
export function parseAlbumPage(html: string, url: string): ServerRead<AlbumInfo> {
  const read = readPage(html, url);
  if ("miss" in read) return read;
  const page = read.data;

  if (parseAppleMusicUrl(url)?.kind === "song") {
    const song = readSongHeader(page);
    if ("miss" in song) return song;
    const { title, artist, coverArtUrl, releaseDate } = song.data;
    return {
      data: {
        url,
        albumTitle: title,
        artist,
        trackCount: 1,
        trackTitles: [title],
        trackUrls: [url],
        phonographicCopyright: "",
        copyrightNotice: "",
        coverArtUrl,
        releaseDate,
      },
    };
  }

  const header = firstItem(page, "containerDetailHeaderLockup");
  const footer = text(firstItem(page, "containerDetailTracklistFooterLockup")?.["description"]);
  // An album of several discs has one list per disc, in order.
  const discs = page.sections
    .filter((section) => section["itemKind"] === "trackLockup")
    .map((disc) => records(disc["items"]));
  if (!header || !footer || !discs.every((disc) => disc !== null)) return UNKNOWN;
  const rows = discs.flat();
  const links = rows.map(songUrl);
  const trackCount = FOOTER_COUNT.test(footer) ? trackCountFromFooter(footer) : rows.length;
  if (!links.every((link) => link !== null) || links.every((link) => link === "")) return UNKNOWN;
  // Fewer rows than songs would leave tracks out.
  if (rows.length < trackCount || !rows.every((row) => typeof row["title"] === "string")) return UNKNOWN;

  const [albumTitle, artist] = titleArtist(page, header, "subtitleLinks");
  if (!albumTitle || !artist) return UNKNOWN;
  const [phonographicCopyright, copyrightNotice] = splitCopyright(footer);
  const coverArtUrl = coverUrl(header);
  const releaseDate = pickReleaseDate(page.releaseMeta, "", footer);
  if (coverArtUrl === null || !releaseDate || (!phonographicCopyright && !copyrightNotice)) return UNSURE;
  return {
    data: {
      url,
      albumTitle,
      artist,
      trackCount,
      trackTitles: rows.slice(0, trackCount).map((row, index) => text(row["title"]) || `Track ${String(index + 1)}`),
      trackUrls: links.slice(0, trackCount),
      phonographicCopyright,
      copyrightNotice,
      coverArtUrl,
      releaseDate,
    },
  };
}
