import type { Browser, Page, Response, Route } from "playwright";
import { BROWSER_ENGINE, type BrowserEngine } from "../release-schema.ts";

export interface RecordedRoute {
  readonly matches: RegExp;
  readonly handler: (route: Route) => Promise<void>;
}

export function documentResponse(status: number, url: string): Response {
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    url: () => url,
  } as unknown as Response;
}

/** A browser with one page that records its calls in order and loads documents through `load`. */
export function createRecordingBrowser(
  load: (target: string) => Promise<Response | null>,
  engine: BrowserEngine = BROWSER_ENGINE.WEBKIT,
) {
  const steps: string[] = [];
  const routes: RecordedRoute[] = [];
  const page = {
    context: () => context,
    on: () => page,
    route: async (matches: RegExp, handler: RecordedRoute["handler"]) => {
      steps.push("route");
      routes.push({ matches, handler });
    },
    unroute: async (matches: RegExp, handler: RecordedRoute["handler"]) => {
      steps.push("unroute");
      const index = routes.findIndex(
        (route) => route.matches === matches && route.handler === handler,
      );
      if (index >= 0) routes.splice(index, 1);
    },
    goto: async (target: string, options?: Parameters<Page["goto"]>[1]) => {
      steps.push(`goto ${options?.timeout}`);
      return load(target);
    },
    waitForFunction: async () => {
      steps.push("wait");
      throw new Error("waited for a page that failed to load");
    },
    waitForSelector: async () => {
      steps.push("wait");
      throw new Error("waited for a page that failed to load");
    },
  };
  const context = {
    browser: () => browser,
    newPage: async () => page,
    close: async () => void steps.push("close"),
  };
  const browser = {
    browserType: () => ({ name: () => engine }),
    newContext: async () => context,
  };
  return {
    browser: browser as unknown as Browser,
    page: page as unknown as Page,
    steps,
    routes,
  };
}
