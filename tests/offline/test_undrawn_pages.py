"""Pages caught while Apple is still drawing them.

Apple's server sends grey placeholder rows in place of every track and credit; its scripts then swap them for
the real rows one list at a time, in any order.  Each page here is served to the reader's own _open().
"""

import asyncio
import re
from pathlib import Path

import pytest

from scraper import apple_music as am

pytestmark = pytest.mark.browser

ALBUM = "https://music.apple.com/us/album/box-set/1"
SONG = "https://music.apple.com/us/song/x/1"
HEADER = '<div data-testid="section-content"><div class="song-header-page"><h1>Song</h1></div></div>'
SPACER = '<div data-testid="section-content"><div class="spacer-wrapper"></div></div>'
SERVER_SONG_PAGE = Path(__file__).parent.parent / "fixtures" / "harlow-trade-places.song.html"


@pytest.fixture(autouse=True)
def short_waits(monkeypatch):
    monkeypatch.setattr(am, "_READY_TIMEOUT_MS", 2_000)
    monkeypatch.setattr(am, "_CREDITS_TIMEOUT_MS", 500)
    monkeypatch.setattr(am, "_DRAW_TIMEOUT_MS", 1_500, raising=False)


@pytest.fixture
async def open_page(browser):
    """Return a coroutine that serves `html` at `url` and opens it the way a scrape does."""
    context = await browser.new_context()

    async def _open_page(url: str, html: str):
        page = await context.new_page()

        async def serve(route):
            if route.request.url == url:
                await route.fulfill(body=html, content_type="text/html; charset=utf-8")
            else:
                await route.abort()

        await page.route("**/*", serve)
        await am._open(page, url)
        return page

    yield _open_page
    await context.close()


def section(content: str) -> str:
    return f'<div data-testid="section-content">{content}</div>'


def undrawn(name: str, rows: int, row_class: str = "placeholder-row") -> str:
    bars = f'<div class="{row_class}"></div>' * rows
    return section(f'<div id="{name}"><div>{bars}</div></div>')


def row(title: str) -> str:
    return (
        f'<div data-testid="track-list-item"><span data-testid="track-title">{title}</span>'
        f'<a href="https://music.apple.com/us/song/{title}/1{ord(title[0])}{title[1]}">x</a></div>'
    )


def card(name: str, role: str) -> str:
    return f'<div class="artist-name">{name}</div><div class="artist-roles">{role}</div>'


def draw(name: str, markup: str, after_ms: int) -> str:
    """A script that puts `markup` in the place of the undrawn list `name`, as Apple's scripts do."""
    return f"<script>setTimeout(() => {{ document.getElementById('{name}').outerHTML = `{markup}`; }}, {after_ms})</script>"


async def test_album_discs_drawn_out_of_order_are_read_whole(open_page):
    html = undrawn("d1", 2) + undrawn("d2", 3) + undrawn("d3", 1)
    html += draw("d2", row("b1") + row("b2") + row("b3"), 0)
    html += draw("d3", row("c1"), 300) + draw("d1", row("a1") + row("a2"), 600)

    page = await open_page(ALBUM, html)

    assert await am._extract_row_titles(page) == ["a1", "a2", "b1", "b2", "b3", "c1"]
    assert all(await am._extract_song_links(page))


async def test_album_with_a_disc_that_never_comes_is_a_timeout(open_page):
    with pytest.raises(am.PageTimeoutError):
        await open_page(ALBUM, undrawn("d1", 2) + section(row("b1")))


async def test_page_that_never_renders_is_a_timeout(open_page):
    with pytest.raises(am.PageTimeoutError):
        await open_page(ALBUM, "<p>nothing yet</p>")


async def test_undrawn_credits_are_a_timeout_not_a_song_without_credits(open_page):
    """The song page exactly as Apple's server sends it, before any script has run."""
    html = re.sub(r"<(script|iframe)\b[\s\S]*?</\1>", "", SERVER_SONG_PAGE.read_text(encoding="utf-8"))
    page = await open_page(SONG, html)
    with pytest.raises(am.PageTimeoutError):
        await am._parse_credits_page(page, strategy_0_only=True)


async def test_credits_that_come_after_the_first_wait_are_read(open_page):
    page = await open_page(SONG, HEADER + undrawn("c", 2) + SPACER + draw("c", card("A", "Songwriter"), 1_200))
    credits = await am._parse_credits_page(page, strategy_0_only=True)
    assert [c.artists for c in credits] == [["A"]]


async def test_every_credit_section_is_waited_for(open_page):
    html = HEADER + section(card("A", "Songwriter")) + undrawn("c", 1) + draw("c", card("B", "Producer"), 400)
    page = await open_page(SONG, html)
    credits = await am._parse_credits_page(page, strategy_0_only=True)
    assert [c.artists for c in credits] == [["A"], ["B"]]


async def test_empty_sections_are_not_a_song_without_credits_even_if_placeholders_are_renamed(open_page):
    page = await open_page(SONG, HEADER + undrawn("c", 2, "skeleton-row") + SPACER)
    with pytest.raises(am.PageTimeoutError):
        await am._parse_credits_page(page, strategy_0_only=True)


async def test_song_without_credits_is_answered_without_sitting_out_the_wait(open_page, monkeypatch):
    monkeypatch.setattr(am, "_CREDITS_TIMEOUT_MS", 60_000)
    page = await open_page(SONG, HEADER + undrawn("lyrics", 1) + SPACER + draw("lyrics", "<p>La la la</p>", 200))
    assert await asyncio.wait_for(am._parse_credits_page(page, strategy_0_only=True), timeout=10) == []


async def test_album_still_shown_after_view_credits_is_not_a_song_without_credits(open_page):
    """The click path parses while the drawn album page is still there; it must wait for the song page."""
    html = f'<div id="album">{section(row("a1"))}</div>' + draw("album", HEADER + section(card("A", "Songwriter")), 300)
    page = await open_page(ALBUM, html)
    assert [c.artists for c in await am._parse_credits_page(page)] == [["A"]]


@pytest.mark.parametrize("case", ["eilish-hmhas-t3", "kendrick-nlu-song", "swift-ttpd-t1", "sza-sos-t1"])
async def test_real_song_page_with_its_credits_taken_out_has_none(case, load_fixture):
    """Nothing else on a drawn Apple page may look like a list still to come."""
    page = await load_fixture(f"{case}.credits.html")
    await page.evaluate(
        """() => document.querySelectorAll('[data-testid="section-content"]').forEach((section) => {
            if (section.querySelector('.artist-name')) section.remove();
        })"""
    )
    assert await page.locator(".artist-name").count() == 0
    assert await am._parse_credits_page(page, strategy_0_only=True) == []


async def test_a_scrape_that_times_out_saves_the_page_for_inspection(browser, monkeypatch, tmp_path):
    async def undrawn_song_page():
        context = await browser.new_context()
        page = await context.new_page()
        html = HEADER + undrawn("c", 2)
        await page.route("**/*", lambda route: route.fulfill(body=html, content_type="text/html"))
        return context, page

    async def no_cover(url):
        return ""

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(am, "_new_stealth_page", undrawn_song_page)
    monkeypatch.setattr(am, "_lookup_cover_url", no_cover)
    with pytest.raises(am.PageTimeoutError):
        await am.scrape(SONG)
    assert "placeholder-row" in (tmp_path / "debug" / "page.html").read_text(encoding="utf-8")
