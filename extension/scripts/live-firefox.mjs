// Opt-in live check of the Firefox build in a real Firefox, run unattended: headless, a throwaway profile, and no
// use of the desktop's mouse or keyboard (a full-screen game on the same machine is left alone). It drives Firefox
// over Marionette (scripts/lib/marionette.mjs).
//
//   npm run build:firefox
//   node scripts/live-firefox.mjs [--firefox <firefox.exe>] [--no-spotify] [--no-genius]
//        [--apple-album <url>] [--spotify-album <url>]
//
// It reads one Apple Music album and one Spotify album through the panel page served from dist-firefox, one read at
// a time (a few page loads in all), and opens one Genius page. Run it sparingly, never in a loop.
//
// What it proves: the add-on installs, its panel renders (in a tab and as the sidebar), an album is detected and one
// track read for each service, the hidden reader windows open minimized and close again, the Spotify guard is armed
// and no playback starts, and a key on a Genius page reaches the content script (F9, the Firefox default next key, and
// F8, its default back key). F7 is not checked: a headless Firefox hands it to the page, a normal one keeps it for caret browsing).
// Permissions are driven with real mouse clicks inside the browser (not the desktop) and the permission prompt is
// answered through the browser window's own notification, so grant, refuse and revoke are all exercised unattended.
// What it cannot prove: a real click on the toolbar button (the browser chrome is not clicked here).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { clearTimeout } from "node:timers";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_UUID, launchFirefox, sleep } from "./lib/marionette.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const firefoxPath =
  option("--firefox", process.env["FIREFOX_PATH"]) ??
  [
    "C:/Program Files/Mozilla Firefox/firefox.exe",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "/usr/bin/firefox",
  ].find((path) => existsSync(path));
if (!firefoxPath) throw new Error("Pass --firefox <path to Firefox 140 or newer> (or set FIREFOX_PATH).");
const golden = JSON.parse(readFileSync(join(root, "..", "tests", "golden", "eilish-hmhas-t3.json"), "utf-8"));
const APPLE_ALBUM = option("--apple-album", golden.apple_music_url);
const SPOTIFY_ALBUM = option("--spotify-album", "https://open.spotify.com/album/4yP0hdKOZPNshxUOjY0cZj");
const GENIUS_PAGE = "https://genius.com/Billie-eilish-chihiro-lyrics";

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

execFileSync(process.execPath, [join(root, "scripts", "build.mjs"), "--firefox"], { cwd: root, stdio: "ignore" });
const ff = await launchFirefox({ firefoxPath });
const hardStop = setTimeout(async () => {
  console.log("FAIL  timed out after 6 minutes");
  await ff.stop();
  process.exit(1);
}, 360_000);

const cmd = (name, params) => ff.command(name, params);
await cmd("WebDriver:SetTimeouts", { script: 120_000, pageLoad: 60_000 });
const setContext = (value) => cmd("Marionette:SetContext", { value });
const inChrome = async (script) => {
  await setContext("chrome");
  try {
    return (await cmd("WebDriver:ExecuteAsyncScript", { script, args: [] })).value;
  } finally {
    await setContext("content");
  }
};
const handles = () => cmd("WebDriver:GetWindowHandles");
const switchTo = (handle) => cmd("WebDriver:SwitchToWindow", { handle });
/** Run an async body in the selected page. `chrome` is the page's extension API; the body returns JSON data. */
const inPage = async (body) => {
  const script = `const done = arguments[arguments.length - 1];
    const chrome = window.wrappedJSObject?.chrome ?? window.chrome;
    (async () => { ${body} })().then((v) => done(JSON.stringify(v ?? null)), (e) => done(JSON.stringify({ error: String(e) })));`;
  const { value } = await cmd("WebDriver:ExecuteAsyncScript", { script, args: [] });
  return JSON.parse(value);
};
const text = () => inPage("return document.body.innerText;");
const until = async (what, probe, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => null);
    if (value) return value;
    await sleep(300);
  }
  check(`waited for ${what}`, false, "timed out");
  return null;
};
const KEYS = { F7: "\uE037", F8: "\uE038", F9: "\uE039" };
const pressKey = async (name) => {
  const value = KEYS[name];
  await cmd("WebDriver:PerformActions", {
    actions: [
      {
        type: "key",
        id: "keyboard",
        actions: [
          { type: "keyDown", value },
          { type: "keyUp", value },
        ],
      },
    ],
  });
  await cmd("WebDriver:ReleaseActions");
};

/** A real (trusted) mouse click on an element of the selected page, through the browser's own input pipeline. */
const realClick = async (selector) => {
  await inPage(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" });`);
  const found = await cmd("WebDriver:FindElement", { using: "css selector", value: selector });
  const origin = found.value;
  await cmd("WebDriver:PerformActions", {
    actions: [
      {
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", origin, x: 0, y: 0 },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ],
  });
  await cmd("WebDriver:ReleaseActions");
};
/** Answer the browser's permission prompt (a notification in the browser window), as the user would with a button. */
const answerPrompt = async (accept) => {
  for (let i = 0; i < 30; i++) {
    const answered = await inChrome(
      `const done = arguments[arguments.length - 1];
       const win = Services.wm.getMostRecentWindow("navigator:browser");
       const note = (win.PopupNotifications._currentNotifications ?? []).find((n) => n.id === "addon-webext-permissions");
       if (!note) { done(false); } else {
         const action = ${accept ? "note.mainAction" : "note.secondaryActions[0]"};
         action.callback({});
         done(true);
       }`,
    );
    if (answered) return true;
    await sleep(200);
  }
  return false;
};
const textOf = (selector) => inPage(`return document.querySelector(${JSON.stringify(selector)})?.textContent ?? null;`);

try {
  const version = await inChrome("const done = arguments[arguments.length - 1]; done(Services.appinfo.version);");
  console.log(`Firefox ${String(version)}, headless, throwaway profile`);
  check("Firefox is 140 or newer", Number.parseInt(String(version), 10) >= 140, String(version));

  const installed = await cmd("Addon:Install", { path: join(root, "dist-firefox"), temporary: true });
  check("the Firefox build installs", installed.value === "geniescraper@imskaff", String(installed.value));
  await sleep(1500);

  // The panel page, opened in a tab (WebDriver cannot navigate to moz-extension:// itself, the browser can).
  const first = (await handles())[0];
  await inChrome(
    `const done = arguments[arguments.length - 1];
     gBrowser.selectedTab = gBrowser.addTab("moz-extension://${EXTENSION_UUID}/ui/panel.html", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
     done(true);`,
  );
  const panel = await until("the panel tab", async () => (await handles()).find((h) => h !== first));
  await switchTo(panel);
  await until("the panel to render", async () => /Géniescraper/.test(await text()));
  // A fresh profile starts with the first-time set-up; this check is about reading and pasting, so mark it done.
  await inPage("await chrome.storage.sync.set({ settings: { onboarded: true } });");
  await cmd("WebDriver:Refresh");
  await until("the link screen", async () => inPage("return !!document.querySelector('#link');"));
  check("the panel renders from the Firefox build", /Géniescraper/.test(await text()));
  const info = await inPage(
    "return { sidebar: typeof chrome.sidebarAction, sidePanel: typeof chrome.sidePanel, promise: typeof chrome.storage.local.get('x').then === 'function' };",
  );
  check(
    "Firefox API surface: sidebarAction yes, sidePanel no, promises",
    info.sidebar === "object" && info.sidePanel === "undefined" && info.promise,
    JSON.stringify(info),
  );

  // The sidebar: opened through the browser's own sidebar controller (a real toolbar click is not made here).
  const sidebarId = "geniescraper_imskaff-sidebar-action";
  const shown = await inChrome(
    `const done = arguments[arguments.length - 1];
     SidebarController.show("${sidebarId}").then(async () => {
       for (let i = 0; i < 50; i++) {
         const inner = SidebarController.browser.contentDocument?.getElementById("webext-panels-browser");
         if (inner?.currentURI?.spec.endsWith("/ui/panel.html")) break;
         await new Promise((r) => setTimeout(r, 100));
       }
       const inner = SidebarController.browser.contentDocument?.getElementById("webext-panels-browser");
       done({ id: SidebarController.currentID, url: inner?.currentURI?.spec ?? null });
     }, (e) => done({ error: String(e) }));`,
  );
  check(
    "the sidebar opens and shows the panel page",
    shown?.id === sidebarId && String(shown.url).endsWith("/ui/panel.html"),
    JSON.stringify(shown),
  );

  // Permissions, driven with real clicks. The user's revoking of a required site is made through the extension's own
  // permissions.remove (Firefox allows it for manifest sites too); the prompt is answered the way a button would.
  await inPage("await chrome.permissions.remove({ origins: ['https://genius.com/*', 'https://music.apple.com/*'] });");
  await until("the grant-access banner", async () =>
    (await textOf("#access"))?.includes("genius.com, music.apple.com"),
  );
  check(
    "revoked required sites show the Grant access state",
    (await textOf("#access"))?.includes("Grant access") === true,
  );
  await realClick("[data-key=grant-access]");
  check("the click shows the browser's permission prompt, and refusing it works", await answerPrompt(false));
  await until("the refusal", async () => (await textOf("#alert"))?.includes("did not grant access"));
  check("a refusal keeps the banner and says so", (await textOf("#access"))?.includes("Grant access") === true);
  await realClick("[data-key=grant-access]");
  check("the second click shows the prompt, and accepting it works", await answerPrompt(true));
  await until("the banner to go", async () => (await textOf("#access")) === "");
  check(
    "granting clears the banner and the sites are granted again",
    (await inPage(
      "return await chrome.permissions.contains({ origins: ['https://genius.com/*', 'https://music.apple.com/*'] });",
    )) === true,
  );

  // The optional YouTube switch in Settings: asks from a click, handles a refusal, follows the grant and a revoke.
  await realClick("#settings-toggle");
  await until("the settings", async () => inPage("return !!document.querySelector('[data-key=host-youtube]');"));
  await realClick("[data-key=host-youtube]");
  check("ticking the YouTube switch shows the prompt, and refusing it works", await answerPrompt(false));
  await until("the refusal", async () => (await textOf("#alert"))?.includes("did not grant access"));
  check(
    "a refused YouTube switch goes back to unticked",
    (await inPage("return document.querySelector('[data-key=host-youtube]').checked;")) === false,
  );
  await realClick("[data-key=host-youtube]");
  check("ticking it again shows the prompt, and accepting it works", await answerPrompt(true));
  await until("the switch to tick", async () =>
    inPage("return document.querySelector('[data-key=host-youtube]').checked;"),
  );
  check(
    "an accepted YouTube switch is ticked and granted",
    (await inPage("return await chrome.permissions.contains({ origins: ['https://www.youtube.com/*'] });")) === true,
  );
  await inPage("await chrome.permissions.remove({ origins: ['https://www.youtube.com/*'] });");
  await until("the switch to untick", async () =>
    inPage("return !document.querySelector('[data-key=host-youtube]').checked;"),
  );
  check(
    "revoking YouTube later unticks the switch",
    (await inPage("return document.querySelector('[data-key=host-youtube]').checked;")) === false,
  );
  // The user's own YouTube key: saving it asks for Google's site together with the optional data consent (a fake key
  // of the right shape is used, so Google answers "not accepted" and nothing is kept; one request goes out).
  const FAKE_KEY = "AIza" + "x".repeat(35);
  await inPage(
    `const box = document.querySelector('[data-key=youtube-key]'); box.value = ${JSON.stringify(FAKE_KEY)}; box.dispatchEvent(new Event('input', { bubbles: true }));`,
  );
  await realClick("[data-key=youtube-key-save]");
  check("saving a key shows the prompt, and refusing it works", await answerPrompt(false));
  await until(
    "the refusal",
    async () =>
      (await textOf("[data-key=youtube-key-state]"))?.includes("needs your OK") ||
      (await textOf("#youtube-key-message"))?.includes("needs your OK"),
  );
  const refused = await inPage(
    "return await chrome.permissions.contains({ data_collection: ['authenticationInfo'] });",
  );
  check("a refused key leaves the data consent off", refused === false, String(refused));
  await realClick("[data-key=youtube-key-save]");
  check("saving again shows the prompt, and accepting it works", await answerPrompt(true));
  await until("the key check", async () =>
    /did not accept this key|Could not reach/.test((await textOf("#youtube-key-message")) ?? ""),
  );
  const consent = await inPage(
    "return await chrome.permissions.contains({ origins: ['https://www.googleapis.com/*'], data_collection: ['authenticationInfo'] });",
  );
  check(
    "an accepted key request grants the site and the optional data consent together",
    consent === true,
    String(consent),
  );
  await inPage(
    "await chrome.permissions.remove({ origins: ['https://www.googleapis.com/*'], data_collection: ['authenticationInfo'] });",
  );
  const after = await inPage("return await chrome.permissions.contains({ data_collection: ['authenticationInfo'] });");
  check("revoking takes the data consent back", after === false, String(after));
  await realClick("#settings-toggle");

  // One read of a service: submit the link in the real form, pick a track, read it, and watch the reader windows.
  const readAlbum = async (name, url) => {
    console.log(`\n== ${name}: ${url}`);
    await switchTo(panel);
    await inPage(
      `const link = document.querySelector('#link'); link.value = ${JSON.stringify(url)};
       link.dispatchEvent(new Event('input', { bubbles: true }));
       document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));`,
    );
    const listed = await until(
      `${name} tracks`,
      async () => inPage("return document.querySelectorAll('[data-key^=track-]').length;"),
      90_000,
    );
    check(`${name}: the album is detected and its tracks listed`, Number(listed) > 2, `${String(listed)} tracks`);
    if (!listed) return;
    await inPage("document.querySelector('[data-key=track-2]').click();");
    await inPage("document.querySelector('[data-key=go]').click();");

    // Poll the browser's windows while the read runs: the reader must be minimized, and must be gone at the end.
    const seen = { windows: 0, minimized: false, urls: new Set(), guard: null, playing: 0 };
    const deadline = Date.now() + 120_000;
    let summary = false;
    while (Date.now() < deadline && !summary) {
      const now = await inPage(
        `const wins = await chrome.windows.getAll({ populate: true });
         const out = [];
         for (const w of wins) for (const t of w.tabs ?? []) if (/music\\.apple\\.com|open\\.spotify\\.com/.test(t.url ?? "")) {
           let probe = null;
           if (/open\\.spotify\\.com/.test(t.url) && t.status === "complete") {
             try {
               const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, world: "MAIN", func: () => ({
                 guarded: String(HTMLMediaElement.prototype.play).includes("Playback is off") || String(HTMLMediaElement.prototype.play).includes("NOT_ALLOWED"),
                 playing: [...document.querySelectorAll("audio,video")].filter((m) => !m.paused && !m.ended).length,
                 session: navigator.mediaSession ? navigator.mediaSession.playbackState : "none" }) });
               probe = r.result;
             } catch { probe = null; }
           }
           out.push({ state: w.state, url: t.url, probe });
         }
         return { out, body: document.body.innerText };`,
      );
      for (const item of now.out) {
        seen.windows = Math.max(seen.windows, now.out.length);
        seen.urls.add(item.url.replace(/\?.*/, ""));
        if (item.state === "minimized") seen.minimized = true;
        if (item.probe) {
          seen.guard = item.probe.guarded;
          seen.playing += item.probe.playing + (item.probe.session === "playing" ? 1 : 0);
        }
      }
      summary = /Got credits for 1 track/.test(now.body);
      if (!summary) await sleep(150);
    }
    check(`${name}: one track was read and the credits shown`, summary);
    // An Apple page is fetched, and opened only when that fails, so for Apple no window at all is right too.
    check(
      `${name}: the reader window, if one is needed, opened minimized`,
      seen.windows > 0 ? seen.minimized : name === "Apple Music",
      [...seen.urls].join(", "),
    );
    await sleep(1500);
    const left = await inPage(
      `const wins = await chrome.windows.getAll({ populate: true });
       return wins.flatMap((w) => w.tabs ?? []).filter((t) => /music\\.apple\\.com|open\\.spotify\\.com/.test(t.url ?? "")).length;`,
    );
    check(`${name}: no reader window is left open`, left === 0, String(left));
    if (name === "Spotify") {
      check("Spotify: the page-world guard was in place on the reader page", seen.guard === true, String(seen.guard));
      check("Spotify: no playback started", seen.playing === 0, String(seen.playing));
    }
    await inPage(
      "[...document.querySelectorAll('button')].find((b) => /Back to main menu/.test(b.textContent))?.click();",
    );
    await sleep(500);
  };
  await readAlbum("Apple Music", APPLE_ALBUM);
  if (!args.includes("--no-spotify")) {
    await readAlbum("Spotify", SPOTIFY_ALBUM);
    const after = await inPage("return (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);");
    check(
      "the Spotify guard script is registered",
      after.some((id) => String(id).startsWith("guard:")),
      JSON.stringify(after),
    );
  }

  if (!args.includes("--no-genius")) {
    console.log(`\n== Genius hotkeys: ${GENIUS_PAGE}`);
    await switchTo(panel);
    const created = await cmd("WebDriver:NewWindow", { type: "tab" });
    await switchTo(created.handle);
    await cmd("WebDriver:Navigate", { url: GENIUS_PAGE });
    await sleep(3000);
    // A paste session makes the content script active (the worker tells every Genius tab).
    await switchTo(panel);
    const started = await inPage(
      `return await chrome.runtime.sendMessage({ type: "paste-start", title: "Firefox check", queue: [["written_by", "x"]] });`,
    );
    check("a paste session starts", started?.ok === true, JSON.stringify(started)?.slice(0, 120));
    await switchTo(created.handle);
    await cmd("WebDriver:ExecuteScript", {
      script: `window.__keys = []; window.addEventListener("keydown", (e) => window.__keys.push([e.key, e.defaultPrevented]), true);`,
      args: [],
    });
    for (const key of ["F9", "F8", "F7"]) {
      await pressKey(key);
      await sleep(400);
    }
    const keys = (await cmd("WebDriver:ExecuteScript", { script: "return JSON.stringify(window.__keys);", args: [] }))
      .value;
    const pressed = JSON.parse(keys);
    const prevented = (name) => pressed.find(([key]) => key === name)?.[1] ?? null;
    check(
      "Genius: the content script took F9, the Firefox default next key",
      prevented("F9") === true,
      JSON.stringify(pressed),
    );
    check("Genius: the content script took F8, the Firefox default back key", prevented("F8") === true);
    await switchTo(panel);
    await inPage(`await chrome.runtime.sendMessage({ type: "paste-stop" });`);
  }
} catch (error) {
  check("the run finished without an error", false, String(error instanceof Error ? error.message : error));
} finally {
  clearTimeout(hardStop);
  await ff.stop();
}

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${String(failures.length)} check(s) failed.`);
process.exit(failures.length === 0 ? 0 : 1);
