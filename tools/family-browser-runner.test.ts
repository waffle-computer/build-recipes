import { expect, test } from "bun:test";
import { createRecordingBrowser, documentResponse } from "./browser/recording-page-fixture.ts";
import { runQualificationPage } from "./family-browser-runner.ts";
import { BROWSER_ENGINE } from "./release-schema.ts";

const ORIGIN = "http://127.0.0.1:4100";

test("a qualification page that fails to load is reported without waiting for completion", async () => {
  const { page, steps } = createRecordingBrowser(async (target) => documentResponse(503, target));
  await expect(runQualificationPage(page, ORIGIN, BROWSER_ENGINE.WEBKIT)).rejects.toThrow(
    `Page failed to load: HTTP 503 ${ORIGIN}`,
  );
  expect(steps).toEqual(["route", "goto 30000", "unroute"]);
});
