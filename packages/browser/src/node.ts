// @effect-diagnostics nodeBuiltinImport:off -- The Node provider runs acceptance tests and scripts, never a Worker release.
import { existsSync } from "node:fs";

import { BrowserError } from "@scwrap/domain";
import { Effect } from "effect";
import { chromium } from "playwright";
import type * as Playwright from "playwright-core";

import { playwrightBrowser } from "./playwright.js";

const executablePath = [
  chromium.executablePath(),
  "/usr/bin/google-chrome",
].find(existsSync);

const launchOptions =
  executablePath === undefined
    ? { args: ["--no-sandbox"] }
    : { args: ["--no-sandbox"], executablePath };

export const nodeBrowser = (
  options: {
    readonly prepare?: (context: Playwright.BrowserContext) => Promise<void>;
  } = {}
) =>
  playwrightBrowser({
    connect: chromium.launch.bind(chromium, launchOptions),
    prepare: (context) =>
      options.prepare === undefined
        ? Effect.void
        : Effect.tryPromise({
            catch: (cause) =>
              new BrowserError({ operation: "open", reason: String(cause) }),
            try: options.prepare.bind(undefined, context),
          }),
  });
