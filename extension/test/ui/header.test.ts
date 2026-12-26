import { afterEach, describe, expect, it } from "vitest";
import type { PageScrape, Result } from "../../src/shared/messages";
import { PanelController } from "../../src/ui/controller";
import { PanelView } from "../../src/ui/view";
import { ALBUM, SINGLE, deferred, fakeEnv, scrapeFor } from "./fakes";
import { flush } from "./flush";

const $ = (root: ParentNode, selector: string): HTMLElement => {
  const node = root.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return node;
};
const details = (root: ParentNode, summary: string): HTMLDetailsElement => {
  const node = [...root.querySelectorAll("details")].find((d) =>
    d.querySelector("summary")?.textContent.startsWith(summary),
  );
  if (!node) throw new Error(`no details ${summary}`);
  return node;
};
const open = (node: HTMLDetailsElement, on: boolean): void => {
  node.open = on;
  node.dispatchEvent(new Event("toggle"));
};

async function mount(options: Parameters<typeof fakeEnv>[0] = {}) {
  document.body.replaceChildren();
  const root = document.createElement("div");
  document.body.append(root);
  const env = fakeEnv(options);
  const panel = await PanelController.create(env);
  new PanelView(root, panel);
  return { root, env, panel };
}

async function toTracks(options: Parameters<typeof fakeEnv>[0] = {}) {
  const ui = await mount(options);
  await ui.panel.detect(ALBUM.url);
  await flush();
  return ui;
}

async function toReview(options: Parameters<typeof fakeEnv>[0] = {}) {
  const ui = await toTracks(options);
  await ui.panel.setAllSelected(true);
  await ui.panel.getCredits();
  await flush();
  return ui;
}

/** The review screen with the first track's credits opened, which the user does by clicking it. */
async function toReviewOpen(options: Parameters<typeof fakeEnv>[0] = {}) {
  const ui = await toReview(options);
  await ui.panel.showTrack(0);
  await flush();
  return ui;
}

afterEach(() => {
  document.body.replaceChildren();
});

const startButton = (root: HTMLElement): HTMLButtonElement | null =>
  root.querySelector<HTMLButtonElement>('main [data-key="start"]');

describe("Start pasting in the button row", () => {
  it("is not shown before there are credits to paste", async () => {
    for (const go of [mount, toTracks]) {
      const { root } = await go();
      expect(startButton(root)).toBeNull();
    }
  });

  it("is in the row with Back to tracks and Back to main menu, first, in standard primary styling", async () => {
    const { root } = await toReview();
    const start = startButton(root);
    expect(start?.textContent).toBe("Start pasting");
    expect(start?.classList.contains("primary")).toBe(true);
    expect(start?.classList.contains("magic")).toBe(false);
    const row = start?.parentElement;
    expect(row?.firstElementChild).toBe(start);
    expect(row?.contains($(root, '[data-key="back"]'))).toBe(true);
    expect(row?.contains($(root, '[data-key="menu"]'))).toBe(true);
  });

  it("is shown for a single song too, in the row with Back to main menu", async () => {
    const { root } = await mount({ api: { detect: () => Promise.resolve({ ok: true, data: SINGLE }) } });
    const input = $(root, "#link") as HTMLInputElement;
    input.value = SINGLE.url;
    $(root, "form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    const start = startButton(root);
    expect(start).not.toBeNull();
    expect(start?.parentElement?.contains($(root, '[data-key="menu"]'))).toBe(true);
  });

  it("names the track it will paste, for a screen reader, while the label keeps its visible words", async () => {
    const { root } = await toReview();
    const start = startButton(root);
    const label = start?.getAttribute("aria-label") ?? "";
    expect(label).toBe("Start pasting One automatically. It pauses when you interact with Genius.");
    expect(label.startsWith(start?.textContent ?? "?")).toBe(true);
  });

  it("pastes the track on screen", async () => {
    const { root, env, panel } = await toReview();
    $(root, '[data-key="show-2"]').click();
    await flush();
    expect(startButton(root)?.getAttribute("aria-label")).toBe(
      "Start pasting Three automatically. It pauses when you interact with Genius.",
    );
    startButton(root)?.click();
    await flush();
    expect(env.api.pasteState.title).toBe("Three");
    expect(panel.state.paste.active).toBe(true);
    expect($(root, "h2").textContent).toMatch(/^Demo Artist - [A-Za-z]+$/);
    expect(startButton(root)).toBeNull();
  });

  it("is disabled, and loses its glow, while credits are still being read", async () => {
    const gate = deferred<Result<PageScrape>>();
    const scrapeTrack = (_url: string, title: string) =>
      title === "One" ? Promise.resolve({ ok: true as const, data: scrapeFor(title) }) : gate.promise;
    const { root, panel } = await toTracks({ api: { scrapeTrack } });
    await panel.setAllSelected(true);
    void panel.getCredits();
    await flush();
    expect(panel.state.busy).toBe("scrape");
    // The first track is in, so the button is there, but the rest of the run is still on.
    expect(startButton(root)?.disabled).toBe(true);
    expect(startButton(root)?.classList.contains("magic")).toBe(false);
    gate.resolve({ ok: true, data: scrapeFor("Two") });
    await flush();
    expect(panel.state.busy).toBeNull();
    expect(startButton(root)?.disabled).toBe(false);
    expect(startButton(root)?.classList.contains("magic")).toBe(false);
  });

  it("is absent when the settings leave nothing to paste, with a track open or not", async () => {
    for (const go of [toReview, toReviewOpen]) {
      const { root, panel } = await go();
      expect(startButton(root)).not.toBeNull();
      for (const key of [
        "scrapeCore",
        "scrapeAdditional",
        "scrapeCopyright",
        "scrapeYoutube",
        "scrapeCoverArt",
        "scrapeReleaseDate",
      ] as const) {
        await panel.setSetting(key, false);
      }
      await flush();
      expect(startButton(root)).toBeNull();
    }
  });

  it("is not shown over settings", async () => {
    const { root, panel } = await toReview();
    panel.openSettings();
    await flush();
    expect(startButton(root)).toBeNull();
  });
});

describe("the paste queue", () => {
  it("is collapsed until the user opens it, and says how long it is", async () => {
    const { root } = await toReviewOpen();
    const queue = details(root, "Paste queue");
    expect(queue.open).toBe(false);
    expect(queue.querySelector("summary")?.textContent).toMatch(/^Paste queue \(\d+ steps\)$/);
    expect(queue.querySelector('ol[aria-label="Paste queue"]')).not.toBeNull();
  });

  it("opens and closes on request, and stays open when the screen is redrawn", async () => {
    const { root, panel } = await toReviewOpen();
    open(details(root, "Paste queue"), true);
    await panel.setSetting("scrapeYoutube", false); // any change redraws the screen
    await flush();
    expect(details(root, "Paste queue").open).toBe(true);

    open(details(root, "Paste queue"), false);
    await panel.setSetting("scrapeYoutube", true);
    await flush();
    expect(details(root, "Paste queue").open).toBe(false);
  });

  it("keeps keyboard focus on its heading across a redraw", async () => {
    const { root, panel } = await toReviewOpen();
    const summary = $(root, '[data-key="details-queue"]');
    summary.focus();
    await panel.setSetting("scrapeYoutube", false);
    await flush();
    expect(document.activeElement).toBe($(root, '[data-key="details-queue"]'));
  });

  it("counts a single step in the singular", async () => {
    const credits = [{ role: "Songwriter", artists: ["Writer One"] }];
    const { root, panel } = await toReviewOpen({
      api: { scrapeTrack: (_url, title) => Promise.resolve({ ok: true, data: { ...scrapeFor(title), credits } }) },
    });
    for (const key of ["scrapeCopyright", "scrapeYoutube", "scrapeCoverArt", "scrapeReleaseDate"] as const) {
      await panel.setSetting(key, false);
    }
    await flush();
    expect($(root, '[data-key="details-queue"]').textContent).toBe("Paste queue (1 step)");
  });

  it("shows roles under Genius's names", async () => {
    const credits = [
      { role: "Songwriter", artists: ["W"] },
      { role: "Programming", artists: ["P"] },
      { role: "Drum Programming", artists: ["D"] },
    ];
    const { root } = await toReviewOpen({
      api: { scrapeTrack: (_url, title) => Promise.resolve({ ok: true, data: { ...scrapeFor(title), credits } }) },
    });
    const items = [...details(root, "Paste queue").querySelectorAll("li")].map((li) => li.textContent);
    expect(items).toContain("Additional roleProgrammer");
    expect(items).toContain("Additional roleDrum Programmer");
    expect(items.some((text) => text.endsWith("Programming"))).toBe(false);
  });
});
