import { expect, test } from "bun:test";
import type { Route } from "playwright";
import { BROWSER_ENGINE } from "../release-schema.ts";
import { navigateTestPage } from "./navigate-test-page.ts";
import { createRecordingBrowser, documentResponse } from "./recording-page-fixture.ts";

const TARGET = "http://127.0.0.1:4100/?argv=%5B%22a.b%22%5D&env=(x)";
const TIMEOUT_MS = 30_000;

test("WebKit intercepts exactly the document request while goto runs", async () => {
  const fallbacks: string[] = [];
  const { page, steps, routes } = createRecordingBrowser(async (target) => {
    const [route] = routes;
    expect(route?.matches.test(TARGET)).toBe(true);
    expect(route?.matches.test("http://127.0.0.1:4100/assets/main.js")).toBe(false);
    expect(route?.matches.test(`${TARGET}&more=1`)).toBe(false);
    await route?.handler({
      fallback: async () => void fallbacks.push("fallback"),
    } as unknown as Route);
    return documentResponse(200, target);
  });
  const response = await navigateTestPage(page, `${TARGET}#fragment`, TIMEOUT_MS);
  expect(response?.url()).toBe(`${TARGET}#fragment`);
  expect(steps).toEqual(["route", `goto ${TIMEOUT_MS}`, "unroute"]);
  expect(fallbacks).toEqual(["fallback"]);
  expect(routes).toEqual([]);
});

test("WebKit removes the route and keeps the error when goto fails", async () => {
  const { page, steps, routes } = createRecordingBrowser(async () => {
    throw new Error("refused");
  });
  await expect(navigateTestPage(page, TARGET, TIMEOUT_MS)).rejects.toThrow("refused");
  expect(steps.at(-1)).toBe("unroute");
  expect(routes).toEqual([]);
});

test("Chromium and Firefox navigate without interception", async () => {
  for (const engine of [BROWSER_ENGINE.CHROMIUM, BROWSER_ENGINE.FIREFOX]) {
    const { page, steps } = createRecordingBrowser(
      async (target) => documentResponse(200, target),
      engine,
    );
    await navigateTestPage(page, TARGET, TIMEOUT_MS);
    expect(steps).toEqual([`goto ${TIMEOUT_MS}`]);
  }
});

test("every engine rejects a document with an HTTP error, naming its status and URL", async () => {
  for (const engine of Object.values(BROWSER_ENGINE)) {
    const { page, routes } = createRecordingBrowser(
      async (target) => documentResponse(404, target),
      engine,
    );
    await expect(navigateTestPage(page, TARGET, TIMEOUT_MS)).rejects.toThrow(
      `Page failed to load: HTTP 404 ${TARGET}`,
    );
    expect(routes).toEqual([]);
  }
});
