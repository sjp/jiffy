// Smoke-test config: the real-browser test in smoke/, run by `npm run test:smoke`
// against the built extension. It shares nothing with vitest.config.ts — no
// jsdom, no import transforms — and is kept apart so `npm test` stays fast and
// never needs a browser.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["smoke/**/*.test.ts"],
    environment: "node",
    // Name every check in the log, passed or not, as the old script did: in CI
    // the list of what ran is the record of what this build was checked for.
    reporters: ["verbose"],
    // Each step drives a real browser; a pick alone may wait 30s for the player.
    testTimeout: 60_000,
    // The first `beforeAll` may download Chrome for Testing.
    hookTimeout: 300_000,
  },
});
