import os
from pathlib import Path

import pytest

FIXTURE_DIR = Path(__file__).parent / "fixtures"


@pytest.fixture(scope="session")
async def browser():
    """Plain headless Chromium for offline fixture tests (no stealth, no network)."""
    from playwright.async_api import async_playwright

    async with async_playwright() as pw:
        b = await pw.chromium.launch(headless=True, channel=os.environ.get("GENIESCRAPER_BROWSER_CHANNEL") or None)
        yield b
        await b.close()


@pytest.fixture
async def load_fixture(browser):
    """Return a coroutine that opens tests/fixtures/<name> in a fresh offline page.

    JavaScript stays on: the saved pages hold no scripts, but the parser's own waits run in the page, and
    with JavaScript off the "cards settled" wait can only end by running out its 10 seconds.
    """
    context = await browser.new_context(offline=True)

    async def _load(name: str):
        page = await context.new_page()
        await page.set_content((FIXTURE_DIR / name).read_text(encoding="utf-8"), wait_until="domcontentloaded")
        return page

    yield _load
    await context.close()
