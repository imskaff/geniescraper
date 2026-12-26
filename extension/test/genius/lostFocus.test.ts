import { describe, expect, it } from "vitest";
import { PasteService } from "../../src/background/paste";
import type { QueueItem } from "../../src/core/models";
import { PASTE_KEY, normalisePaste } from "../../src/core/paste";
import { clearTyped, fillStep, type StepOutcome } from "../../src/genius/fill";
import { GeniusPage } from "../../src/genius/page";
import { comboboxByLabel, creditRows } from "../../src/genius/selectors";
import { SETTINGS_KEY } from "../../src/shared/settings";
import { fakeBrowser } from "../background/fakePorts";
import { memoryStore } from "../ui/fakes";
import { loadFakeGenius, rowChips, type FakeGenius, type FakeOptions } from "./fakeGenius";

// Genius's artist and role fields make a new entry of whatever text is left in them when they lose the focus.

const TIMING = { suggestionMs: 600, settleMs: 80, selectMs: 300, pollMs: 5 };
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition never became true");
    await wait(2);
  }
}

const writer = (fake: FakeGenius): HTMLInputElement => comboboxByLabel(fake.form, "Writer") as HTMLInputElement;
const role = (fake: FakeGenius): HTMLInputElement => creditRows(fake.form)[0]?.role as HTMLInputElement;
const rowArtists = (fake: FakeGenius): HTMLInputElement => creditRows(fake.form)[0]?.artists as HTMLInputElement;
const youtube = (fake: FakeGenius): HTMLInputElement =>
  fake.form.querySelector('input[name="youtube_url"]') as HTMLInputElement;

/** The user goes to another tab or window: the field is told it lost the focus, but stays the active element. */
function leavePage(input: HTMLInputElement): void {
  expect(input.ownerDocument.activeElement).toBe(input);
  input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
}

function setup(options: FakeOptions = {}, autoConfirm = true) {
  const fake = loadFakeGenius({ suggestionDelayMs: 40, ...options });
  const run = (item: QueueItem): Promise<StepOutcome> => fillStep(item, { doc: fake.doc, timing: TIMING, autoConfirm });
  return { fake, run };
}

const isOpen = (input: HTMLInputElement): boolean => input.getAttribute("aria-expanded") === "true";

describe("losing the focus in the middle of a step", () => {
  const fields: [string, QueueItem, (fake: FakeGenius) => HTMLInputElement][] = [
    ["Writer", ["written_by", "Billie Eilish"], writer],
    ["Producer", ["produced_by", "FINNEAS"], (fake) => comboboxByLabel(fake.form, "Producer") as HTMLInputElement],
    ["role", ["role", "Mixing Engineer"], role],
    ["artist in a role", ["artist", "Taylor Swift"], rowArtists],
  ];
  for (const [name, item, inputOf] of fields) {
    for (const when of ["before the suggestions", "while they settle"]) {
      it(`${name}: still chooses the existing entry when the page is left ${when}`, async () => {
        const { fake, run } = setup();
        if (item[0] === "artist") await run(["role", "Mixing Engineer"]);
        const step = run(item);
        const input = inputOf(fake);
        await until(() => input.value === item[1] && (when.startsWith("before") || isOpen(input)));
        leavePage(input);
        expect(await step).toMatchObject({ status: "filled" });
        expect(fake.created).toEqual([]);
        expect(fake.chosen.at(-1)).toContain(item[1]);
        expect(input.value).toBe("");
        expect(fake.submits + fake.saveClicks + fake.strayEnters.length).toBe(0);
        expect(fake.enters.every((enter) => enter.open)).toBe(true);
      });
    }
  }

  it("chooses the existing entry when the user goes to another field, and leaves the focus there", async () => {
    const { fake, run } = setup();
    const step = run(["written_by", "Billie Eilish"]);
    await until(() => isOpen(writer(fake)));
    youtube(fake).focus();
    expect(await step).toMatchObject({ status: "filled" });
    expect(fake.created).toEqual([]);
    expect(fake.chosen).toEqual(["Writer: Billie Eilish"]);
    expect(fake.doc.activeElement).toBe(youtube(fake));
    // The field was told in the end, or it would go on acting as focused.
    expect(writer(fake).dataset["focused"]).toBe("false");
  });

  for (const how of ["the Next key", "an automatic run"]) {
    it(`${how}: the step ends on the existing entry`, async () => {
      const fake = loadFakeGenius({ suggestionDelayMs: 40 });
      const session = memoryStore();
      const holder: { page?: GeniusPage } = {};
      const service = new PasteService(
        {
          ...fakeBrowser({ geniusTabs: [{ id: 7, active: true }] }).ports,
          notifyGenius: (_tab, notice) => {
            if (notice.type === "genius/auto-state") holder.page?.setAuto(notice.auto);
            return Promise.resolve(true);
          },
        },
        { settings: memoryStore({ [SETTINGS_KEY]: { autocompleteWaitSeconds: 0.2, autoPaceSeconds: 0.2 } }), session },
        () => Date.now(),
      );
      const page = (holder.page = new GeniusPage({
        doc: fake.doc,
        send: (request) => service.fromGenius(request),
        timing: TIMING,
      }));
      page.setActive(true);
      const queue: [string, string][] = [["written_by", "Billie Eilish"]];
      await service.command({ type: "paste-start", title: "Song", queue });
      if (how === "the Next key") void page.next();
      else await service.command({ type: "paste-auto-start" });
      await until(() => isOpen(writer(fake)));
      leavePage(writer(fake));
      await until(() => normalisePaste(session.data.get(PASTE_KEY)).position === 1);
      expect(fake.created).toEqual([]);
      expect(fake.chosen).toEqual(["Writer: Billie Eilish"]);
    });
  }
});

describe("a step left for the user", () => {
  it("makes no new entry of a name Genius has, however the field is left or the next step is started", async () => {
    const { fake, run } = setup({}, false);
    expect(await run(["written_by", "Billie Eilish"])).toMatchObject({ status: "needs-choice" });
    leavePage(writer(fake));
    youtube(fake).focus();
    expect(writer(fake).value).toBe("Billie Eilish");
    await run(["produced_by", "FINNEAS"]);
    expect(writer(fake).value).toBe("");
    expect(fake.created).toEqual([]);
  });

  it("makes no new entry of an unknown name just because the user looks at another tab", async () => {
    const { fake, run } = setup();
    expect(await run(["written_by", "Zzyzx Qwerty"])).toMatchObject({ status: "needs-choice" });
    leavePage(writer(fake));
    expect(fake.created).toEqual([]);
    expect(writer(fake).value).toBe("Zzyzx Qwerty");
    clearTyped(fake.doc, ["written_by", "Zzyzx Qwerty"]);
    expect(writer(fake).value).toBe("");
  });

  it("lets the user make a new entry of an unknown name, with Create or by leaving the field", async () => {
    const { fake, run } = setup();
    await run(["written_by", "Zzyzx Qwerty"]);
    const options = [...fake.doc.querySelectorAll<HTMLElement>('[role="option"]')];
    options.find((option) => option.textContent.startsWith("Create"))?.click();
    expect(fake.created).toEqual(["Writer: Zzyzx Qwerty"]);

    await run(["produced_by", "Xyzzy Plugh"]);
    youtube(fake).focus();
    expect(fake.created).toEqual(["Writer: Zzyzx Qwerty", "Producer: Xyzzy Plugh"]);
  });

  it("leaves text the user typed to Genius, also when the page is left", async () => {
    const { fake, run } = setup({}, false);
    await run(["written_by", "Billie Eilish"]);
    writer(fake).value = "Billie E";
    leavePage(writer(fake));
    expect(fake.created).toEqual(["Writer: Billie E"]);
  });

  it("does not touch entries that were already in the field", async () => {
    const { fake, run } = setup();
    await run(["role", "Mixing Engineer"]);
    await run(["artist", "FINNEAS"]);
    const step = run(["artist", "Taylor Swift"]);
    await until(() => isOpen(rowArtists(fake)));
    leavePage(rowArtists(fake));
    await step;
    expect(rowChips(fake.form)[0]?.artists.sort()).toEqual(["FINNEAS", "Taylor Swift"]);
    expect(fake.created).toEqual([]);
  });
});
