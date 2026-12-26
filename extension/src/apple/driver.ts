// The in-page flow, ported from scraper.apple_music: wait for the page and read it. It takes a Document and a
// Timing so tests drive it on saved pages with tiny waits; the content script runs it with REAL_TIMING.
//
// Credits are read from the track's own song page, not through the album's MORE then View Credits menu.
// View Credits only navigates to that song page, and the menu cannot be opened in a hidden tab (measured on
// real Chromium: the album hydrates but the hover-armed menu never opens), while a song page renders its
// credit cards at once, hidden or not.
import type { AlbumInfo, PageScrape } from "../shared/messages";
import { CARD_NAME_SELECTOR, CARD_ROLES_SELECTOR, parseCreditsDocument } from "./credits";
import { AppleError, NOT_FOUND_MESSAGE, TIMEOUT_MESSAGE } from "./errors";
import {
  NOT_FOUND_SELECTOR,
  READY_SELECTOR,
  TRACK_ROW_SELECTOR,
  isDrawn,
  isDrawnWithoutCredits,
  hasSections,
  isNotFound,
  readCopyright,
  readCoverUrl,
  readReleaseDate,
  readTitleArtist,
  readTrackCount,
  readTrackTitle,
  readTrackTitles,
  readTrackUrls,
} from "./page";
import { pause, waitFor } from "./wait";

export interface Timing {
  /** Longest wait for the tracklist or song header (or the not-found view) to render. */
  readyMs: number;
  /** Longest wait for the credit cards of a song page. */
  creditsMs: number;
  /** Further wait for a page that is visibly still being drawn: more credits to come, or more discs of an album. */
  drawMs: number;
  /** Pause between card-count checks while the cards finish rendering. */
  settleMs: number;
  /** Poll interval backing the mutation observer; hidden tabs throttle timers, so the observer leads. */
  pollMs: number;
}

export const REAL_TIMING: Timing = { readyMs: 15_000, creditsMs: 10_000, drawMs: 20_000, settleMs: 150, pollMs: 100 };

const SETTLE_CHECKS = 10;

/**
 * Wait for the hydrated page. Throws "not-found" as soon as Apple renders its error view, and "timeout" when
 * neither the page nor the error view appeared: a page that never rendered has nothing to read, and reading it
 * anyway would report an empty album as if it were the answer.
 */
export async function waitForPage(doc: Document, timing: Timing): Promise<void> {
  const marker = () => doc.querySelector(READY_SELECTOR) ?? doc.querySelector(NOT_FOUND_SELECTOR);
  const found = await waitFor(doc, marker, timing.readyMs, timing.pollMs);
  if (isNotFound(doc)) throw new AppleError("not-found", NOT_FOUND_MESSAGE);
  if (!found) throw new AppleError("timeout", TIMEOUT_MESSAGE);
}

/** Wait until what `read` returns is the same twice, `settleMs` apart. */
async function settle(read: () => string, timing: Timing): Promise<void> {
  let seen = read();
  for (let i = 0; i < SETTLE_CHECKS; i++) {
    await pause(timing.settleMs);
    const next = read();
    if (next === seen) return;
    seen = next;
  }
}

/**
 * Wait until every disc of an album is drawn. Apple draws them one at a time and not from the first, so until then the
 * rows are too few and their positions are not the track numbers. The footer's count is no condition: it is not read in
 * every language and need not match the rows. Rows short of it only get a moment more, in case the placeholders changed.
 */
async function waitForTracks(doc: Document, timing: Timing): Promise<void> {
  if (!(await waitFor(doc, () => isDrawn(doc), timing.drawMs, timing.pollMs))) {
    throw new AppleError("timeout", TIMEOUT_MESSAGE);
  }
  const rows = (): number => doc.querySelectorAll(TRACK_ROW_SELECTOR).length;
  if (rows() < readTrackCount(doc)) await settle(() => String(rows()), timing);
}

/**
 * Album or song summary for the track picker, including each track's song page and the album's ℗ and ©
 * lines (song pages carry no footer, so the copyright has to be read here).
 */
export async function detectAlbum(doc: Document, url: string, timing: Timing): Promise<AlbumInfo> {
  const isSongPage = url.includes("/song/");
  await waitForPage(doc, timing);
  if (!isSongPage) await waitForTracks(doc, timing);
  const [albumTitle, artist] = readTitleArtist(doc);
  const trackCount = readTrackCount(doc);
  const [phonographicCopyright, copyrightNotice] = readCopyright(doc);
  return {
    url,
    albumTitle,
    artist,
    trackCount,
    // Python leaves a single's titles empty and lets the UI fall back to the album title; here every
    // track is listed, so the picker and the scrape request treat singles, songs and albums alike.
    trackTitles: trackCount > 1 ? readTrackTitles(doc, trackCount) : [readTrackTitle(doc, 1) || albumTitle],
    // A song URL is its own only track page.
    trackUrls: isSongPage ? [url] : readTrackUrls(doc, trackCount),
    phonographicCopyright,
    copyrightNotice,
    coverArtUrl: readCoverUrl(doc),
    releaseDate: readReleaseDate(doc),
  };
}

/** What the cards say right now: their names and roles, so a card whose text is still filling in is seen changing. */
function cardsSignature(doc: Document): string {
  const text = (selector: string): string => [...doc.querySelectorAll(selector)].map((el) => el.textContent).join("\n");
  return `${text(CARD_NAME_SELECTOR)}\u0000${text(CARD_ROLES_SELECTOR)}`;
}

/**
 * Wait for the credit cards, then for their names and roles to stop changing. Returns without cards only for a page that
 * is fully drawn and has none; a page whose credits are still to come at the end of the wait is a "timeout", because
 * reading it would report a song without credits, or with only some of them.
 */
export async function waitForCredits(doc: Document, timing: Timing): Promise<void> {
  const deadline = Date.now() + timing.creditsMs + timing.drawMs;
  const hasCards = (): boolean => doc.querySelector(CARD_NAME_SELECTOR) !== null;
  const shown = (): boolean => hasCards() || isDrawnWithoutCredits(doc);
  if (!(await waitFor(doc, shown, timing.creditsMs, timing.pollMs))) {
    // Drawn, but not a page this reader knows: after the full wait it is taken to have no credits.
    if (isDrawn(doc) && !hasSections(doc)) return;
    await waitFor(doc, shown, deadline - Date.now(), timing.pollMs);
    if (!shown()) throw new AppleError("timeout", TIMEOUT_MESSAGE);
  }
  await settle(() => cardsSignature(doc), timing);
  if (isDrawn(doc)) return;
  // The cards come section by section, usually within a few milliseconds of each other.
  if (!(await waitFor(doc, () => isDrawn(doc), deadline - Date.now(), timing.pollMs))) {
    throw new AppleError("timeout", TIMEOUT_MESSAGE);
  }
  await settle(() => cardsSignature(doc), timing);
}

export interface ScrapeRequest {
  /** The track's song page. */
  url: string;
  /** Title already known from the album's track list; "" to read it from the page. */
  trackTitle: string;
}

/** Title, artist, credits, release date and header cover of one song page. */
export async function scrapeTrack(doc: Document, request: ScrapeRequest, timing: Timing): Promise<PageScrape> {
  await waitForPage(doc, timing);
  const [pageTitle, artist] = readTitleArtist(doc);
  const coverArtUrl = readCoverUrl(doc);
  const releaseDate = readReleaseDate(doc);
  await waitForCredits(doc, timing);
  // The text walk would misparse the lyrics and navigation that fill a song page, so cards only.
  const credits = parseCreditsDocument(doc, { cardsOnly: true });
  const warnings = credits.length === 0 ? ["No credits were found on this track's page."] : [];
  return { title: request.trackTitle || pageTitle, artist, credits, coverArtUrl, releaseDate, warnings };
}
