import { defineConfig } from "vitest/config";

// Code that never touches a page is tested in plain Node: setting up a browser stand-in for each of these files took
// longer than the tests in them. A test here that needs a page belongs in one of the other folders.
const NO_PAGE = ["test/*.test.ts", "test/{core,lookups,parity,shared}/**/*.test.ts"];

export default defineConfig({
  test: {
    projects: [
      { test: { name: "node", environment: "node", include: NO_PAGE } },
      {
        test: {
          name: "page",
          environment: "happy-dom",
          // happy-dom never loads stylesheets, scripts or fonts; the saved Apple Music pages link some,
          // so report those loads as successful instead of logging an error per link.
          environmentOptions: {
            happyDOM: {
              settings: { handleDisabledFileLoadingAsSuccess: true },
            },
          },
          include: ["test/**/*.test.ts"],
          exclude: NO_PAGE,
        },
      },
    ],
  },
});
