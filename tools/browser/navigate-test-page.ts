import type { Page, Response, Route } from "playwright";
import { BROWSER_ENGINE } from "../release-schema.ts";

export type NavigationPage = Pick<Page, "goto" | "route" | "unroute"> & {
  context(): { browser(): { browserType(): { name(): string } } | null };
};

/** Playwright resolves `goto` on HTTP errors, and an error page never reports that it is ready. */
async function loadDocument(
  page: NavigationPage,
  target: string,
  timeoutMs: number,
): Promise<Response | null> {
  const response = await page.goto(target, { timeout: timeoutMs });
  if (response && !response.ok()) {
    throw new Error(`Page failed to load: HTTP ${response.status()} ${response.url()}`);
  }
  return response;
}

/**
 * `page.goto` for cross-origin-isolated test pages. Use it for every navigation that can run in
 * WebKit. A document that arrives with an HTTP error status rejects with that status and its URL.
 *
 * WebKit bug 325840: a response with COOP can overtake the old web process's load-start message.
 * WebKit then cancels its own navigation, Playwright misses the cancellation, and `goto` waits on
 * about:blank until its timeout. While a route matches the document, Playwright intercepts that
 * request, and WebKit handles the load-start message before the request reaches the server. The
 * route only falls through, so the page still gets the real response.
 *
 * The matcher is a RegExp because Playwright cannot serialize a predicate and would intercept
 * every request. Remove this once Playwright ships https://github.com/WebKit/WebKit/pull/75569.
 */
export async function navigateTestPage(
  page: NavigationPage,
  target: string,
  timeoutMs: number,
): Promise<Response | null> {
  const engine = page.context().browser()?.browserType().name();
  if (engine !== BROWSER_ENGINE.WEBKIT || !/^https?:/.test(target)) {
    return loadDocument(page, target, timeoutMs);
  }
  const url = new URL(target);
  url.hash = "";
  const matches = new RegExp(`^${url.href.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`);
  const resume = (route: Route) => route.fallback();
  await page.route(matches, resume);
  let failed = false;
  try {
    return await loadDocument(page, target, timeoutMs);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const cleanup = page.unroute(matches, resume);
    if (failed) await cleanup.catch(() => {});
    else await cleanup;
  }
}
