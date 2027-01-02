import { expect, test, type Page, type Route } from "@playwright/test";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { MemoryIndexWithContacts, MemoryNote } from "@shared/memory";
import type { TranscriptRun } from "../src/lib/api";
import type { TimelineEvent } from "../src/lib/types";

const TEST_DATE = "2025-01-15";

test.use({ launchOptions: { args: ["--enable-unsafe-swiftshader"] } });

const summaryModel = {
  id: "example-summary",
  name: "Example Summary",
  provider: "Example",
  price: "Free",
  contextLength: 32_768,
};
const summaryMetadata = `\0${JSON.stringify({
  tokenCount: 120,
  eventCount: 0,
  model: summaryModel.id,
  cached: true,
  metadata: null,
})}`;

const summaryTest = test.extend<{ summaryResponse: ServerResponse }>({
  summaryResponse: async ({ page }, use) => {
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    // route.fulfill buffers the whole body; a local server lets the browser read
    // real HTTP chunks, with each write controlled by the test's DOM assertions.
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP test server");
      const responseReady = new Promise<ServerResponse>((resolve) => {
        server.once("request", (_request, response) => {
          response.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
          });
          response.flushHeaders();
          resolve(response);
        });
      });
      const unexpectedRequests = await installApiMock(page, async (route, url) => {
        if (await fulfillTimelineReads(route, url, [])) return true;
        if (url.pathname === "/api/summary/models") {
          await route.fulfill({ json: { models: [summaryModel] } });
          return true;
        }
        if (url.pathname === `/api/day/${TEST_DATE}/summary`) {
          expect(url.searchParams.get("model")).toBe(summaryModel.id);
          await route.continue({ url: `http://127.0.0.1:${address.port}/summary` });
          return true;
        }
        return false;
      });

      await page.clock.setFixedTime(new Date(`${TEST_DATE}T12:00:00.000Z`));
      await page.goto(`/?date=${TEST_DATE}&summary=true`);
      await expect(page.getByText("Generating summary...")).toBeVisible();
      await use(await responseReady);
      expect(unexpectedRequests).toEqual([]);
      expect(browserErrors).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  },
});

type ApiHandler = (route: Route, url: URL) => Promise<boolean>;

const authStatus = {
  authenticated: true,
  authEnabled: false,
};

const stats = {
  total_events: 120,
  sources: [
    { source: "discord", type: "message:group", count: 120 },
    { source: "google-calendar", type: "event", count: 1 },
    { source: "manual", type: "note", count: 1 },
  ],
  date_range: { earliest: TEST_DATE, latest: TEST_DATE },
};

async function installApiMock(page: Page, handler: ApiHandler): Promise<string[]> {
  const unexpectedRequests: string[] = [];

  // Modified link clicks open tabs that need the same synthetic API as the main page.
  await page.context().route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/changes") {
      await route.fulfill({ status: 204 });
      return;
    }
    if (request.method() === "POST" && url.pathname === "/api/page-timing") {
      await route.fulfill({ status: 204 });
      return;
    }

    if (request.method() === "GET" && url.pathname === "/api/auth/status") {
      await route.fulfill({ json: authStatus });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/stats") {
      await route.fulfill({ json: stats });
      return;
    }
    if (await handler(route, url)) return;

    const requestLabel = `${request.method()} ${url.pathname}${url.search}`;
    unexpectedRequests.push(requestLabel);
    await route.fulfill({
      status: 500,
      json: { error: `Unexpected browser-test request: ${requestLabel}` },
    });
  });

  return unexpectedRequests;
}

function timelineEvent(overrides: Partial<TimelineEvent> & {
  id: number;
  source: string;
  type: string;
  timestamp: string;
  title: string;
}): TimelineEvent {
  return {
    source_id: `event-${overrides.id}`,
    source_account: "example",
    end_timestamp: null,
    duration_ms: null,
    content: null,
    latitude: null,
    longitude: null,
    location_name: null,
    people: null,
    tags: null,
    raw_data: "{}",
    imported_at: overrides.timestamp,
    import_batch: "playwright-core-workflows",
    conversation_id: null,
    ...overrides,
  };
}

function dayResponse(events: TimelineEvent[]) {
  const bySource = new Map<string, number>();
  const byType = new Map<string, number>();
  for (const event of events) {
    bySource.set(event.source, (bySource.get(event.source) ?? 0) + 1);
    byType.set(event.type, (byType.get(event.type) ?? 0) + 1);
  }

  return {
    date: TEST_DATE,
    centerTimestamp: `${TEST_DATE}T12:00:00.000Z`,
    events,
    attachments: {},
    summary: {
      totalEvents: events.length,
      bySource: Array.from(bySource, ([source, count]) => ({ source, count })),
      byType: Array.from(byType, ([type, count]) => ({ type, count })),
      timeRange: {
        earliest: events[0]?.timestamp ?? null,
        latest: events.at(-1)?.timestamp ?? null,
      },
    },
  };
}

async function fulfillTimelineReads(route: Route, url: URL, events: TimelineEvent[]): Promise<boolean> {
  if (route.request().method() !== "GET") return false;

  if (url.pathname === "/api/day") {
    await route.fulfill({ json: dayResponse(events) });
    return true;
  }
  if (url.pathname === `/api/day/${TEST_DATE}/health`) {
    await route.fulfill({
      json: { healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0 },
    });
    return true;
  }
  if (url.pathname === "/api/timeline/date-index") {
    await route.fulfill({
      json: {
        dates: events.length > 0
          ? [{ date: TEST_DATE, eventCount: events.length }]
          : [],
      },
    });
    return true;
  }
  if (url.pathname === "/api/contacts") {
    await route.fulfill({ json: { contacts: [] } });
    return true;
  }

  return false;
}

test.describe("packaged map", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("https://api.maptiler.com/resources/logo.svg", (route) => route.fulfill({
      contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="24"/>',
    }));
  });

  test("loads its worker and displays a location marker", async ({ page }) => {
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    await page.addInitScript(() => {
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener("message", () => {
            document.documentElement.dataset.workerResponded = "true";
          });
        }
      };
    });
    await page.route("https://api.maptiler.com/maps/**", (route) => route.fulfill({
      json: {
        version: 8,
        sources: {
          fixture: {
            type: "geojson",
            data: {
              type: "FeatureCollection",
              features: [{
                type: "Feature",
                properties: {},
                geometry: { type: "Point", coordinates: [0, 0] },
              }],
            },
          },
        },
        layers: [{ id: "fixture", type: "circle", source: "fixture" }],
      },
    }));
    const visit = timelineEvent({
      id: 9001, latitude: 0, longitude: 0, location_name: "Example location", title: "Example visit",
      type: "location:visit", source: "google-location", timestamp: TEST_DATE + "T12:00:00Z",
    });
    const departure = { ...visit, id: 9002, type: "location:transit", title: "Example departure" };
    const events = [visit, departure];
    const unexpectedRequests = await installApiMock(page, async (route, url) => {
      if (await fulfillTimelineReads(route, url, events)) return true;
      if (url.pathname === `/api/map/day/${TEST_DATE}`) {
        await route.fulfill({ json: { events, count: events.length } });
        return true;
      }
      return false;
    });
    await page.setViewportSize({ width: 390, height: 820 });
    await page.addInitScript(() => localStorage.setItem("timeline:mapFilters", '["location:visit"]'));
    await page.goto(`/?date=${TEST_DATE}&map=true`);
    await expect(page.locator("html")).toHaveAttribute("data-worker-responded", "true");
    const source = page.getByRole("button", { name: "Google Location", exact: true });
    await expect(source).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".maplibregl-marker")).toHaveCount(0);
    await source.click();
    await page.reload();
    await expect(source).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".maplibregl-marker")).toHaveCount(1);
    await page.locator(".maplibregl-marker").click();
    const popup = page.locator(".maplibregl-popup");
    await expect(popup).toContainText("Example visit");
    await expect(popup).toContainText("Example departure");
    await popup.getByRole("button", { name: "View in timeline" }).last().click();
    await expect(page.getByText("Example departure").first()).toBeVisible();
    await expect(page.locator(".maplibregl-canvas")).toHaveCount(0);
    expect(browserErrors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });

  test("shares one map between the day's journeys and pins, only after opening it", async ({ page }) => {
    // The middle pin fits the day but falls outside either individual route.
    const visit = timelineEvent({
      id: 103, source: "google-location", type: "location:visit", title: "Gallery",
      timestamp: `${TEST_DATE}T08:30:00Z`, latitude: 0.02, longitude: 0.02,
    });
    const events = [
      timelineEvent({
        id: 101, source: "google-health", type: "exercise", title: "Walk", timestamp: `${TEST_DATE}T08:00:00Z`,
        raw_data: JSON.stringify({ exercise: { exerciseMetadata: { hasGps: true } } }),
      }),
      visit,
      timelineEvent({ id: 102, source: "comma", type: "drive", title: "2 mi", timestamp: `${TEST_DATE}T09:00:00Z` }),
    ];
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    const mapRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.hostname === "api.maptiler.com") mapRequests.push(url.pathname);
    });
    await page.route("https://api.maptiler.com/maps/**", (route) => route.fulfill({
      json: { version: 8, sources: {}, layers: [] },
    }));
    const next = "2025-01-16";
    const unexpectedRequests = await installApiMock(page, async (route, url) => {
      if (url.pathname === "/api/day" && url.searchParams.get("date") === next) {
        await route.fulfill({ json: { ...dayResponse([]), date: next, centerTimestamp: `${next}T12:00:00Z` } });
        return true;
      }
      if (await fulfillTimelineReads(route, url, events)) return true;
      if (url.pathname === "/api/events/101/workout-route") {
        await route.fulfill({ json: { tracks: [[[0, 0], [0.005, 0.005]]] } });
      } else if (url.pathname === "/api/events/102/drive-route") {
        await route.fulfill({ json: { tracks: [[[0.03, 0.03], [0.04, 0.04]]] } });
      } else if (url.pathname === `/api/map/day/${TEST_DATE}`) {
        await route.fulfill({ json: { events: [visit], count: 1 } });
      } else if (url.pathname === `/api/map/day/${next}`) {
        await route.fulfill({ json: { events: [], count: 0 } });
      } else if (url.pathname === `/api/day/${next}/health`) {
        await route.fulfill({ json: { healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0 } });
      } else {
        return false;
      }
      return true;
    });

    await page.goto(`/?date=${TEST_DATE}`);
    const workout = page.getByRole("button", { name: "Show workout on map" });
    const drive = page.getByRole("button", { name: "Show drive on map" });
    await expect(workout).toBeVisible();
    await expect(drive).toBeVisible();
    expect(mapRequests).toEqual([]);

    await page.getByRole("button", { name: "Show map", exact: true }).click();
    const pin = page.locator(".maplibregl-marker");
    await expect(page.getByText("1 pin · 2 journeys")).toBeVisible();
    await expect(pin).toBeInViewport();
    const map = page.getByRole("region", { name: "Day map" });
    const locations = map.getByRole("button", { name: "Google Location", exact: true });
    const health = map.getByRole("button", { name: "Google Health", exact: true });
    await expect(pin).toHaveAccessibleName(/Google Location, Gallery/);
    await pin.press("Enter");
    await expect(map.getByRole("button", { name: "View in timeline" })).toBeVisible();
    await health.click();
    await expect(map.getByRole("button", { name: "View in timeline" })).toBeVisible();
    await health.click();
    await locations.click();
    await expect(pin).toHaveCount(0);
    await expect(map).toContainText("0 pins · 2 journeys");
    await expect(locations).toHaveAttribute("aria-pressed", "false");
    await health.click();
    await expect(map).toContainText("0 pins · 1 journey");
    await workout.click();
    await expect(health).toHaveAttribute("aria-pressed", "true");
    await health.click();
    await expect(map.getByRole("button", { name: "All day" })).toHaveCount(0);
    await locations.click();
    await health.click();
    await expect(pin).toBeInViewport();
    for (const journey of [workout, drive]) {
      await journey.click();
      await expect(pin).not.toBeInViewport();
      await page.getByRole("button", { name: "All day" }).click();
      await expect(pin).toBeInViewport();
    }
    const pinX = () => pin.evaluate((marker) => marker.getBoundingClientRect().x);
    const start = await pinX();
    await page.locator(".maplibregl-canvas").press("ArrowRight");
    await expect.poll(pinX).toBeLessThan(start - 30);
    await expect(page.getByText("1 pin · 2 journeys")).toBeVisible();

    await drive.press("ArrowRight");
    await expect(page.getByText("No events for this day")).toBeVisible();
    await expect(map).toContainText("0 pins");
    await expect(locations).toHaveCount(0);
    await expect(map).not.toContainText("journey");
    await page.keyboard.press("ArrowLeft");
    await expect(map).toContainText("1 pin · 2 journeys");
    await expect(pin).toBeInViewport();
    expect(mapRequests.filter((path) => path.endsWith("/style.json"))).toHaveLength(1);
    expect(browserErrors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
});

summaryTest("streaming Markdown preserves link focus and code scrolling", async ({ page, summaryResponse }) => {
  summaryResponse.write([
    "## Example day",
    "",
    "[Example reference](https://example.com/reference)",
    "",
    "```text",
    "A deliberately long line of example code. ".repeat(20),
    "```",
    "",
    "The answer",
  ].join("\n"));

  const markdown = page.locator(".prose");
  const link = markdown.getByRole("link", { name: "Example reference" });
  const code = markdown.locator("pre");
  const regenerate = page.getByRole("button", { name: "Regenerate", exact: true });
  await expect(markdown.getByText("The answer", { exact: true })).toBeVisible();
  await expect(regenerate).toBeDisabled();
  await expect.poll(() => code.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(80);
  await code.evaluate((element) => { element.scrollLeft = 80; });
  await link.focus();
  await expect(link).toBeFocused();
  const originalLink = await link.elementHandle();
  const originalCode = await code.elementHandle();
  if (!originalLink || !originalCode) throw new Error("Expected rendered Markdown elements");

  for (const [chunk, text] of [
    [" is", "The answer is"],
    // Unfinished emphasis renders as emphasis while the summary streams.
    [" **arriving", "The answer is arriving"],
    [" now**.\n\n- Done", "The answer is arriving now."],
  ]) {
    summaryResponse.write(chunk);
    await expect(markdown.getByText(text, { exact: true })).toBeVisible();
    await expect(markdown.getByText("**")).toHaveCount(0);
    await expect(regenerate).toBeDisabled();
    await expect(link).toBeFocused();
    expect(await link.evaluate((element, original) => element === original, originalLink)).toBe(true);
    expect(await code.evaluate((element, original) => element === original, originalCode)).toBe(true);
    await expect(code).toHaveJSProperty("scrollLeft", 80);
  }

  summaryResponse.end(summaryMetadata);
  await expect(regenerate).toBeEnabled();
  await expect(markdown.locator("strong")).toHaveText("arriving now");
  await expect(markdown.getByRole("listitem")).toHaveText("Done");
  await expect(link).toBeFocused();
  await expect(code).toHaveJSProperty("scrollLeft", 80);
});

summaryTest.describe("Markdown layout at 390px", () => {
  summaryTest.use({ viewport: { width: 390, height: 844 } });

  summaryTest("aligns tables and contains wide code", async ({ page, summaryResponse }) => {
    summaryResponse.end([
      "## Example day",
      "",
      "| Left | Centre | Right |",
      "| :--- | :---: | ---: |",
      "| Alpha | Beta | Gamma |",
      "",
      "```text",
      "A deliberately long line of example code. ".repeat(20),
      "```",
      summaryMetadata,
    ].join("\n"));

    const markdown = page.locator(".prose");
    await markdown.getByRole("heading", { name: "Example day" }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();

    const table = markdown.getByRole("table");
    await expect(table).toBeInViewport();
    for (const [index, alignment] of ["left", "center", "right"].entries()) {
      await expect(table.getByRole("columnheader").nth(index)).toHaveCSS("text-align", alignment);
      await expect(table.getByRole("cell").nth(index)).toHaveCSS("text-align", alignment);
    }

    const code = markdown.locator("pre");
    await expect(code).toHaveCSS("overflow-x", "auto");
    await expect.poll(() => code.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(80);
    const contentWidth = await markdown.evaluate((element) => element.clientWidth);
    for (const block of [table, code]) {
      expect(await block.evaluate((element) => element.getBoundingClientRect().width)).toBeLessThanOrEqual(contentWidth + 1);
    }
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(0);

    await code.evaluate((element) => { element.scrollLeft = 80; });
    await expect(code).toHaveJSProperty("scrollLeft", 80);
  });
});

test("creates, edits, and deletes a Timeline note", async ({ page }) => {
  let events: TimelineEvent[] = [];
  const requests: Array<{ method: string; body?: Record<string, unknown> }> = [];
  const eventId = 7_001;

  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    const request = route.request();
    if (await fulfillTimelineReads(route, url, events)) return true;

    if (request.method() === "POST" && url.pathname === "/api/events/manual") {
      const body = request.postDataJSON() as {
        timestamp: string;
        title: string;
        content?: string;
        people?: number[];
      };
      requests.push({ method: request.method(), body });
      const event = timelineEvent({
        id: eventId,
        source: "manual",
        source_id: "manual-playwright-note",
        source_account: "user",
        type: "note",
        timestamp: body.timestamp,
        title: body.title,
        content: body.content ?? null,
        people: body.people?.length
          ? JSON.stringify(body.people.map((contactId) => `contact:${contactId}`))
          : null,
        raw_data: JSON.stringify({ origin: { type: "user", created_via: "web-ui" } }),
      });
      events = [event];
      await route.fulfill({ status: 201, json: { event } });
      return true;
    }

    if (request.method() === "PATCH" && url.pathname === `/api/events/${eventId}`) {
      const body = request.postDataJSON() as Partial<{
        timestamp: string;
        title: string;
        content: string | null;
        people: number[] | null;
      }>;
      requests.push({ method: request.method(), body });
      const current = events[0];
      if (!current) throw new Error("Expected the note to exist before editing it");
      const event: TimelineEvent = {
        ...current,
        timestamp: body.timestamp ?? current.timestamp,
        title: body.title ?? current.title,
        content: body.content === undefined ? current.content : body.content,
        people: body.people === undefined
          ? current.people
          : body.people?.length
            ? JSON.stringify(body.people.map((contactId) => `contact:${contactId}`))
            : null,
      };
      events = [event];
      await route.fulfill({ json: { event } });
      return true;
    }

    if (request.method() === "DELETE" && url.pathname === `/api/events/${eventId}`) {
      requests.push({ method: request.method() });
      events = [];
      await route.fulfill({ status: 204, body: "" });
      return true;
    }

    return false;
  });

  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto(`/?date=${TEST_DATE}`);
  await expect(page.getByText("No events for this day")).toBeVisible();

  await page.getByRole("button", { name: "Add event" }).click();
  await page.getByRole("menuitem", { name: /Note/ }).click();

  const addDialog = page.getByRole("dialog").filter({ hasText: "Add Note" });
  await addDialog.locator('input[type="date"]').fill(TEST_DATE);
  await addDialog.locator('input[type="time"]').fill("10:30");
  await addDialog.getByPlaceholder("Daily reflection").fill("Planning notes");
  await addDialog.getByPlaceholder("Write your thoughts...").fill("Outline the next project milestone.");
  await addDialog.getByRole("button", { name: "Create" }).click();

  const event = page.locator(`#event-${eventId}`);
  await expect(event.getByText("Planning notes")).toBeVisible();
  await expect(event.getByText("Outline the next project milestone.")).toBeVisible();

  await event.hover();
  await event.getByTitle("Edit event").click();
  const editDialog = page.getByRole("dialog").filter({ hasText: "Edit Note" });
  await editDialog.getByPlaceholder("Daily reflection").fill("Revised planning notes");
  await editDialog.getByPlaceholder("Write your thoughts...").fill("Confirm the next project milestone.");
  await editDialog.getByRole("button", { name: "Update" }).click();

  await expect(event.getByText("Revised planning notes")).toBeVisible();
  await expect(event.getByText("Confirm the next project milestone.")).toBeVisible();

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toBe('Delete "Revised planning notes"?');
    await dialog.accept();
  });
  await event.hover();
  await event.getByTitle("Delete event").click();

  await expect(event).toHaveCount(0);
  await expect(page.getByText("No events for this day")).toBeVisible();
  expect(requests).toEqual([
    {
      method: "POST",
      body: expect.objectContaining({
        timestamp: "2025-01-15T10:30:00.000Z",
        title: "Planning notes",
        content: "Outline the next project milestone.",
      }),
    },
    {
      method: "PATCH",
      body: expect.objectContaining({
        title: "Revised planning notes",
        content: "Confirm the next project milestone.",
      }),
    },
    { method: "DELETE" },
  ]);
  expect(unexpectedRequests).toEqual([]);
});

// The headless shell can leave modified-click tabs without a committed document.
const searchTest = test.extend({ channel: "chromium" });

searchTest("searches from the form and opens the highlighted Timeline result", async ({ page }) => {
  const browserErrors: string[] = [];
  page.context().on("weberror", (error) => browserErrors.push(error.error().message));
  const result = timelineEvent({
    id: 7_101,
    source: "google-calendar",
    type: "event",
    timestamp: "2025-01-15T09:30:00.000Z",
    title: "Library planning session",
    content: "Review the project outline in the quiet room.",
  });
  const searchQueries: string[] = [];

  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    if (await fulfillTimelineReads(route, url, [result])) return true;

    if (route.request().method() === "GET" && url.pathname === "/api/recent") {
      await route.fulfill({ json: { events: [], count: 0, nextCursor: null } });
      return true;
    }
    if (route.request().method() === "GET" && url.pathname === `/api/events/${result.id}`) {
      await route.fulfill({ json: { event: result } });
      return true;
    }

    if (route.request().method() === "GET" && url.pathname === "/api/search") {
      const query = url.searchParams.get("q") ?? "";
      searchQueries.push(query);
      await route.fulfill({
        json: {
          events: query === "library" ? [result] : [],
          count: query === "library" ? 1 : 0,
          nextCursor: null,
        },
      });
      return true;
    }

    return false;
  });

  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/search");

  const searchInput = page.getByRole("combobox", { name: "Search timeline" });
  await searchInput.fill("library");
  await page.getByRole("button", { name: "Search", exact: true }).click();

  await expect(page).toHaveURL(/\/search\?q=library$/);
  const titleLink = page.getByRole("link", { name: "Library planning session", exact: true });
  const dayLink = page.getByRole("link", { name: "this day", exact: true });
  await expect(titleLink).toHaveAttribute("href", `/event/${result.id}`);
  await expect(dayLink).toHaveAttribute("href", `/?date=${TEST_DATE}#event-${result.id}`);

  for (const link of [titleLink, dayLink]) {
    for (const options of [{ button: "middle" as const }, { modifiers: ["ControlOrMeta" as const] }]) {
      const popupPromise = page.context().waitForEvent("page");
      await link.click(options);
      const popup = await popupPromise;
      await expect(popup).toHaveURL(`/?date=${TEST_DATE}#event-${result.id}`);
      const popupEvent = popup.locator(`#event-${result.id}`);
      await expect(popupEvent.getByText("Library planning session")).toBeVisible();
      await expect(popupEvent.locator(".ring-2")).toHaveCount(1);
      await popup.close();
      await expect(page).toHaveURL(/\/search\?q=library$/);
    }
  }
  await dayLink.click();

  await expect(page).toHaveURL(`/?date=${TEST_DATE}#event-${result.id}`);
  const highlightedEvent = page.locator(`#event-${result.id}`);
  await expect(highlightedEvent.getByText("Library planning session")).toBeVisible();
  await expect(highlightedEvent.locator(".ring-2")).toHaveCount(1);
  await page.goBack();
  await expect(titleLink).toBeVisible();
  await titleLink.click();
  await expect(page).toHaveURL(`/?date=${TEST_DATE}#event-${result.id}`);
  await expect(highlightedEvent.locator(".ring-2")).toHaveCount(1);
  expect(browserErrors).toEqual([]);
  expect(searchQueries).toContain("library");
  expect(unexpectedRequests).toEqual([]);
});

function conversationMessage(index: number): TimelineEvent {
  const id = 8_000 + index;
  const timestamp = new Date(Date.UTC(2025, 0, 15, 8, index - 1)).toISOString();
  const author = index % 2 === 0 ? "bob" : "alice";
  return timelineEvent({
    id,
    source: "discord",
    source_id: `message-${id}`,
    type: "message:group",
    timestamp,
    title: "Study Group",
    content: `Message ${index}: synthetic browser-test conversation content.`,
    people: JSON.stringify([`discord:${author}`]),
    conversation_id: "study-group",
  });
}

async function openStudyGroup(page: Page, withMedia = false) {
  const messages = Array.from({ length: 120 }, (_, index) => conversationMessage(index + 1));
  const oldest = messages[0];
  const newest = messages.at(-1);
  if (!oldest || !newest) throw new Error("Expected generated conversation messages");

  const attachments = withMedia ? [60, 61].map(id => ({
    id, event_id: messages[60].id, source: "discord", status: "stored", filename: `notes-${id}.svg`,
    mime_type: "image/svg+xml", storage_path: `notes-${id}.svg`, width: 800, height: 500,
  })) : [];
  // Record a single synthetic frame so Chromium uses native video controls and fullscreen.
  const clip = withMedia && await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const recorder = new MediaRecorder(canvas.captureStream(), { mimeType: "video/webm" });
    const recorded = new Promise<Blob>(resolve => { recorder.ondataavailable = event => resolve(event.data); });
    recorder.onstart = () => recorder.stop();
    recorder.start();
    canvas.getContext("2d")?.fillRect(0, 0, canvas.width, canvas.height);
    return Array.from(new Uint8Array(await (await recorded).arrayBuffer()));
  });
  if (clip) attachments.push({
    ...attachments[0], id: 62, filename: "clip.webm", storage_path: "clip.webm", mime_type: "video/webm",
  });
  const exportRequests: Record<string, unknown>[] = [];
  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    const request = route.request();

    if (clip && url.pathname === "/api/media/clip.webm") {
      await route.fulfill({ contentType: "video/webm", body: Buffer.from(clip) });
      return true;
    }
    if (url.pathname === "/api/conversation/media") {
      await route.fulfill({ json: { attachments: attachments.map(file => ({ ...file, timestamp: oldest.timestamp })), nextCursor: null } });
      return true;
    }
    if (attachments.some(file => url.pathname === `/api/media/${file.storage_path}`)) {
      await route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="white"/></svg>',
      });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/conversations") {
      await route.fulfill({
        json: {
          conversations: [{
            source: "discord",
            sourceAccount: "example",
            conversationId: "study-group",
            title: "Study Group",
            messageCount: messages.length,
            firstMessage: oldest.timestamp,
            lastMessage: newest.timestamp,
          }],
          total: 1,
        },
      });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/conversations/sources") {
      await route.fulfill({ json: { sources: ["discord"] } });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/conversation") {
      const cursor = url.searchParams.get("cursor");
      const pageEvents = cursor === "older-page"
        ? messages.slice(0, 20).reverse()
        : messages.slice(20).reverse();
      await route.fulfill({
        json: {
          title: "Study Group",
          events: pageEvents,
          attachments: { [messages[60].id]: attachments },
          nextCursor: cursor === "older-page" ? null : "older-page",
          participants: {
            "discord:alice": { name: "Alice", contactId: null, avatarUrl: null },
            "discord:bob": { name: "Bob", contactId: null, avatarUrl: null },
          },
          server: { source: "discord", id: "example-server", name: "Example University" },
        },
      });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/discord/subscription") {
      await route.fulfill({ json: { direct: true, rows: [] } });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/conversation/refresh") {
      await route.fulfill({ json: { refreshable: false, reason: "Conversations from this source can't be refreshed one at a time" } });
      return true;
    }
    if (request.method() === "GET" && url.pathname === "/api/conversation/stats") {
      await route.fulfill({
        json: {
          totalMessages: messages.length,
          firstMessage: oldest.timestamp,
          lastMessage: newest.timestamp,
          firstEventId: oldest.id,
          lastEventId: newest.id,
          participants: [
            { identifier: "discord:alice", name: "Alice", contactId: null, count: 60 },
            { identifier: "discord:bob", name: "Bob", contactId: null, count: 60 },
          ],
          attachmentCount: attachments.length,
          activityByMonth: [{ month: "2025-01", count: messages.length }],
          titles: [],
          tokenUsage: null,
        },
      });
      return true;
    }
    if (request.method() === "POST" && url.pathname === "/api/conversation/export-range") {
      exportRequests.push(request.postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        json: {
          text: "Alice: First message\nBob: Latest message",
          eventCount: messages.length,
          tokenCount: 12,
          range: {
            startEventId: oldest.id,
            endEventId: newest.id,
            requestedStartEventId: oldest.id,
            requestedEndEventId: newest.id,
            source: "discord",
            sourceAccount: "example",
            conversationId: "study-group",
            title: "Study Group",
            startTimestamp: oldest.timestamp,
            endTimestamp: newest.timestamp,
          },
        },
      });
      return true;
    }

    return false;
  });

  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/conversations");
  await page.getByRole("link", { name: /Study Group/ }).click();

  await expect(page).toHaveURL("/conversation/discord/study-group");
  await expect(page.locator(`#event-${newest.id}`)).toBeVisible();
  const viewport = page.locator("main div.overflow-auto").filter({
    has: page.locator(`#event-${newest.id}`),
  }).first();
  await expect.poll(() => viewport.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

  return { viewport, oldest, newest, messages, exportRequests, unexpectedRequests };
}

test("conversation media viewer keeps keys working across menu dismissal, zoom and video", async ({ page }) => {
  await openStudyGroup(page, true);
  const opener = page.getByRole("link", { name: "notes-60.svg" });
  await opener.click();
  const viewer = page.getByRole("dialog", { name: "notes-60.svg" });
  const more = viewer.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("dialog", { name: "Media actions" });
  await more.click();
  await menu.getByRole("button", { name: "Details" }).click();
  await expect(menu).toContainText("800 × 500");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  for (const x of [90, 640]) {
    await more.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(x, 380);
    await expect(menu).toBeHidden();
    await expect(viewer.getByRole("button", { name: "Zoom in" })).toBeVisible();
  }
  await viewer.getByRole("button", { name: "Next" }).click();
  await page.mouse.move(640, 380);
  await page.mouse.wheel(0, -120);
  await expect(page.getByRole("button", { name: "Zoom out" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  const video = page.getByRole("dialog", { name: "clip.webm" });
  await expect(video.locator("video")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "Zoom in" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(video).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();

  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page.getByRole("link", { name: "clip.webm" }).click();
  await expect(video).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("dialog")).toHaveAccessibleName("notes-61.svg");
});

test("conversation media viewer skips its abandoned entry after reload and a round trip to the list", async ({ page }) => {
  await openStudyGroup(page, true);
  await page.getByRole("link", { name: "notes-60.svg" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("link", { name: "notes-60.svg" })).toBeVisible();
  const hasMarker = () => page.evaluate(() => !!history.state?.mediaViewer);
  await expect.poll(hasMarker).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL("/conversations");
  await page.goForward();
  const opener = page.getByRole("link", { name: "notes-60.svg" });
  await opener.click();
  await expect(page.getByRole("dialog")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL("/conversations");
  await page.goForward();
  await expect(page).toHaveURL("/conversation/discord/study-group");
  await page.goForward();
  await expect.poll(hasMarker).toBe(false);
  await expect(page).toHaveURL("/conversation/discord/study-group");
  await page.goBack();
  await expect(page).toHaveURL("/conversations");
});

test.describe("conversation media viewer", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 412, height: 915 } });

  test("dismissing a menu or the viewer never taps through to the layer underneath", async ({ page }) => {
    await openStudyGroup(page, true);
    const opener = page.getByRole("link", { name: "notes-60.svg" });
    await opener.evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.evaluate(() => {
      const target = document.createElement("button");
      target.style.cssText = "position:fixed;left:0;top:120px;width:100%;height:200px;z-index:40";
      target.textContent = "Untouched";
      target.onclick = () => { target.textContent = "Tapped"; };
      document.body.append(target);
    });
    const viewer = page.getByRole("dialog", { name: "notes-60.svg" });
    await opener.tap();
    await viewer.getByRole("button", { name: "More", exact: true }).tap();
    await page.touchscreen.tap(80, 200);
    await expect(page.getByRole("dialog", { name: "Media actions" })).toBeHidden();
    await expect(viewer).toBeVisible();
    const untouched = page.getByRole("button", { name: "Untouched" });
    const session = await page.context().newCDPSession(page);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 80, y: 140 }] });
    await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 80, y: 290 }] });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(opener).toBeFocused();
    await expect(untouched).toBeVisible();
    for (let i = 0; i < 8; i++) {
      await opener.tap();
      await expect(viewer).toBeVisible();
      await page.touchscreen.tap(80, 200);
      await expect(untouched).toBeVisible();
      await expect(opener).toBeFocused();
    }
  });

  test("Back restores the reader and a swipe pans only while zoomed", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const { viewport, unexpectedRequests } = await openStudyGroup(page, true);
    const opener = page.getByRole("link", { name: "notes-60.svg" });
    await opener.evaluate(el => el.scrollIntoView({ block: "center" }));
    const scrollTop = () => viewport.evaluate(el => el.scrollTop);
    const before = await scrollTop();
    expect(before).toBeLessThan(0);
    await opener.tap();
    const dialog = page.getByRole("dialog");
    const image = dialog.getByRole("img");
    await expect(dialog).toHaveAccessibleName("notes-60.svg");
    const session = await page.context().newCDPSession(page);
    const swipe = async (from = 280, to = 100) => {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y: 450 }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: to, y: 450 }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const toggleZoom = async () => {
      await page.touchscreen.tap(206, 450);
      await page.touchscreen.tap(206, 450);
    };
    const strip = dialog.getByRole("group", { name: "Message attachments" });
    await expect(strip).toBeVisible();
    const pinch = (spread: number) => [{ x: 206 - spread, y: 450, id: 1 }, { x: 206 + spread, y: 450, id: 2 }];
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pinch(100) });
    await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pinch(102) });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(strip).toBeVisible();
    await toggleZoom();
    await expect(strip).toBeHidden();
    const left = () => image.evaluate(el => el.getBoundingClientRect().left);
    const zoomed = await left();
    expect(zoomed).toBeLessThan(0);
    await swipe();
    await expect(dialog).toHaveAccessibleName("notes-60.svg");
    expect(await left()).toBeLessThan(zoomed);
    await toggleZoom();
    await expect(strip).toBeVisible();
    await swipe();
    await expect(dialog).toHaveAccessibleName("notes-61.svg");
    await swipe();
    await dialog.locator("video").evaluate(video => video.requestFullscreen());
    await swipe(100, 280);
    await expect(dialog).toHaveAccessibleName("clip.webm");
    await page.evaluate(() => document.exitFullscreen());
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(await scrollTop()).toBe(before);
    await page.goForward();
    await dialog.getByRole("button", { name: "Close" }).tap();
    await expect(dialog).toHaveCount(0);
    expect(await scrollTop()).toBe(before);
    await page.goBack();
    await expect(page).toHaveURL("/conversations");
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
});

test("scrolls a long conversation, jumps to latest, and downloads an export", async ({ page }) => {
  const { viewport, oldest, newest, messages, exportRequests, unexpectedRequests } = await openStudyGroup(page);
  // Late layout in a message must keep the newest edge in view.
  const endMarker = viewport.getByText("End of conversation");
  await expect(endMarker).toBeInViewport();
  await page.locator(`#event-${newest.id}`).evaluate((element) => {
    element.style.paddingBottom = "200px";
  });
  await expect(endMarker).toBeInViewport();

  // Replay the native scroll-origin reset seen after list navigation.
  await viewport.evaluate((element) => element.scrollTo(0, 0));
  await expect(endMarker).toBeInViewport();

  const firstLoaded = `#event-${messages[20].id}`;
  const readerTop = await viewport.evaluate((element, selector) => {
    element.scrollTop = -element.scrollHeight;
    const row = element.querySelector(selector);
    if (!row) throw new Error("Missing initial page");
    return row.getBoundingClientRect().top;
  }, firstLoaded);
  await expect(page.locator(`#event-${oldest.id}`)).toBeAttached();
  await expect(viewport.getByText("Loading older messages...")).toHaveCount(0);
  await expect.poll(() => page.locator(firstLoaded).evaluate((row) => row.getBoundingClientRect().top))
    .toBeCloseTo(readerTop, 0);
  const jumpToLatest = page.getByRole("button", { name: "Jump to latest messages" });
  await expect(jumpToLatest).toBeVisible();
  await jumpToLatest.click();
  await expect.poll(() => viewport.evaluate(
    (element) => Math.abs(element.scrollTop),
  )).toBeLessThanOrEqual(2);

  await page.getByRole("button", { name: "Select messages to export" }).click();
  await page.getByRole("button", { name: "Select all" }).click();

  const preview = page.getByRole("dialog", { name: "Export preview" });
  await expect(preview.getByText("120 messages · 2 lines · 12 tokens")).toBeVisible();
  await expect(preview.getByRole("textbox")).toHaveValue(
    "Alice: First message\nBob: Latest message",
  );

  const downloadPromise = page.waitForEvent("download");
  await preview.getByRole("button", { name: "Download" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("discord-study-group-2025-01-15.txt");

  expect(exportRequests).toEqual([
    expect.objectContaining({
      startEventId: oldest.id,
      endEventId: newest.id,
      format: expect.objectContaining({ timeZone: "Europe/London" }),
    }),
  ]);
  expect(unexpectedRequests).toEqual([]);
});

test("renders the journal pane with source context and a Markdown reflection", async ({ page }) => {
  const journalModel = {
    id: "example-journal",
    name: "Example Journal",
    provider: "Example",
    price: "Free",
    contextLength: 32_768,
  };
  const journalState = {
    date: TEST_DATE,
    questions: [
      {
        question: "What helped you settle into the day?",
        category: "activity",
        group_ids: ["morning-walk"],
        answered: true,
        answer: "A quiet walk by the river gave me space to plan the morning.",
        event_id: 8_001,
      },
      {
        question: "What progress felt most satisfying?",
        category: "work",
        group_ids: ["project-session"],
        answered: true,
        answer: "Turning the project notes into a clear outline made the next step feel manageable.",
        event_id: 8_002,
      },
    ],
    contextGroups: {
      "morning-walk": {
        id: "morning-walk",
        source: "google-fit",
        label: "Morning walk",
        summary: "A relaxed walk along the riverside path.",
        eventCount: 1,
        timeRange: {
          start: `${TEST_DATE}T07:35:00.000Z`,
          end: `${TEST_DATE}T08:10:00.000Z`,
        },
      },
      "project-session": {
        id: "project-session",
        source: "wakatime",
        label: "Project planning",
        summary: "Focused writing and planning session.",
        eventCount: 1,
        timeRange: {
          start: `${TEST_DATE}T10:00:00.000Z`,
          end: `${TEST_DATE}T11:20:00.000Z`,
        },
      },
    },
    reflection: {
      content: [
        "Today had a reassuring rhythm: **movement first, focused work later**.",
        "",
        "- The riverside walk created some breathing room.",
        "- The project outline turned ideas into a practical next step.",
      ].join("\n"),
      event_id: 8_003,
    },
    cached: true,
  };

  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    if (await fulfillTimelineReads(route, url, [])) return true;
    if (route.request().method() === "GET" && url.pathname === "/api/summary/models") {
      await route.fulfill({ json: { models: [journalModel] } });
      return true;
    }
    if (route.request().method() === "GET" && url.pathname === `/api/journal/${TEST_DATE}`) {
      expect(url.searchParams.get("model")).toBe(journalModel.id);
      await route.fulfill({ json: journalState });
      return true;
    }
    return false;
  });

  await page.clock.setFixedTime(new Date(`${TEST_DATE}T12:00:00.000Z`));
  await page.goto(`/?date=${TEST_DATE}&journal=true`);

  const journal = page
    .getByRole("heading", { name: "Journal", exact: true })
    .locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' h-full ')][1]");
  await expect(journal.getByText("What helped you settle into the day?")).toBeVisible();
  await journal.getByTitle("Show source context").first().click();
  await expect(journal.getByText("A relaxed walk along the riverside path.")).toBeVisible();

  const reflection = journal.locator(".prose");
  await expect(reflection.locator("strong")).toHaveText("movement first, focused work later");
  await expect(reflection.getByRole("listitem")).toHaveCount(2);
  expect(unexpectedRequests).toEqual([]);

  await expect(journal).toHaveScreenshot("journal-pane.png");
});

function memoryNote(project: string, index: number): MemoryNote {
  return {
    id: index + (project ? 1000 : 1),
    project,
    name: `note-${index}`,
    kind: project ? "project" : "topic",
    title: `Example note ${index}`,
    summary: "A synthetic note for browser tests.",
    details: "",
    contact_id: null,
    created_at: "2025-01-01T09:00:00.000Z",
    updated_at: "2025-01-02T09:00:00.000Z",
  };
}

test("Memory scrolls the window and returns to where it was left", async ({ page }) => {
  const memory: MemoryIndexWithContacts = {
    account: Array.from({ length: 40 }, (_, index) => memoryNote("", index + 1)),
    projects: [{ key: "example-project", useAccountMemory: true, notes: [memoryNote("example-project", 1)] }],
    deleted: [],
    contacts: {},
  };
  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    if (await fulfillTimelineReads(route, url, [])) return true;
    if (route.request().method() === "GET" && url.pathname === "/api/memory") {
      await route.fulfill({ json: memory });
      return true;
    }
    if (route.request().method() === "GET" && url.pathname === "/api/memory/notes/note-1/versions") {
      await route.fulfill({ json: { versions: [] } });
      return true;
    }
    if (route.request().method() === "GET" && url.pathname === "/api/memory/notes/note-1") {
      const note = memory.account[0];
      await route.fulfill({ json: { note: { ...note, details: Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of a long synthetic note.`).join("\n\n") } } });
      return true;
    }
    // The navigation's Timeline link opens today rather than TEST_DATE.
    if (route.request().method() === "GET" && /^\/api\/day\/[^/]+\/health$/.test(url.pathname)) {
      await route.fulfill({ json: { healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0 } });
      return true;
    }
    return false;
  });
  await page.setViewportSize({ width: 1280, height: 500 });
  const scrollY = () => page.evaluate(() => Math.round(window.scrollY));
  const documentScroll = () => page.evaluate(() => document.documentElement.hasAttribute("data-document-scroll"));

  await page.goto(`/?date=${TEST_DATE}`);
  await expect(page.getByRole("main")).toBeVisible();
  expect(await documentScroll()).toBe(false);

  // A page left without scrolling comes back at the top.
  await page.goto("/memory");
  await page.getByRole("main").getByRole("link", { name: /Example note 1\b/ }).click();
  await expect(page.getByRole("heading", { name: "Example note 1", exact: true })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 800));
  await expect.poll(scrollY).toBe(800);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  await expect.poll(scrollY).toBe(0);

  const projectLink = page.getByRole("main").getByRole("link", { name: /example-project/ });
  await projectLink.scrollIntoViewIfNeeded();
  const left = await scrollY();
  expect(left).toBeGreaterThan(500);
  expect(await documentScroll()).toBe(true);

  await projectLink.click();
  await expect(page.getByRole("heading", { name: "example-project" })).toBeVisible();
  expect(await scrollY()).toBe(0);
  await page.goBack();
  await expect.poll(scrollY).toBe(left);

  // The page's own back link returns through history rather than adding an entry.
  await projectLink.click();
  await expect(page.getByRole("heading", { name: "example-project" })).toBeVisible();
  const entries = await page.evaluate(() => history.length);
  await page.getByRole("main").getByRole("link", { name: "Memory", exact: true }).click();
  await expect.poll(scrollY).toBe(left);
  expect(await page.evaluate(() => history.length)).toBe(entries);

  // Still so after reloading the project.
  await projectLink.click();
  await expect(page.getByRole("heading", { name: "example-project" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "example-project" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Memory", exact: true }).click();
  await expect.poll(scrollY).toBe(left);
  expect(await page.evaluate(() => history.length)).toBe(entries);

  // Other pages keep the one-screen shell, and Back still finds Memory's place.
  await page.getByRole("complementary", { name: "App navigation" }).getByRole("link", { name: "Timeline", exact: true }).click();
  await expect.poll(documentScroll).toBe(false);
  expect(await scrollY()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(500);
  await page.goBack();
  await expect.poll(scrollY).toBe(left);
  expect(unexpectedRequests).toEqual([]);
});

/** A mono 8 kHz 16-bit tone, as a WAV file. */
function toneWav(seconds = 1): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds * 2);
  for (let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 6000), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test("plays a call recording from its timeline card", async ({ page }) => {
  const recording = timelineEvent({
    id: 9_001,
    source: "call-recordings",
    type: "recording:unknown",
    timestamp: `${TEST_DATE}T10:00:00.000Z`,
    end_timestamp: `${TEST_DATE}T10:00:01.000Z`,
    duration_ms: 1_000,
    title: "Alice",
    raw_data: JSON.stringify({
      file: "phone_20250115-100000.amr",
      app: "phone",
      recorded_at: "20250115-100000",
      time_zone: "UTC",
      start_precision_s: 1,
      contact: null,
      number: null,
      codec: "AMR-NB",
      playable: true,
      unplayable_reason: null,
    }),
  });
  const second = { ...recording, id: 9_002, source_id: "event-9002", title: "Bob",
    timestamp: `${TEST_DATE}T11:00:00.000Z`, end_timestamp: `${TEST_DATE}T11:00:01.000Z` };
  const audioRequests: string[] = [];
  const waveformRequests: string[] = [];
  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    if (await fulfillTimelineReads(route, url, [recording, second])) return true;
    if (url.pathname === `/api/call-recordings/${recording.id}/waveform` || url.pathname === `/api/call-recordings/${second.id}/waveform`) {
      waveformRequests.push(url.pathname);
      await route.fulfill({ json: { durationMs: 1000, peaks: Array(512).fill(0.1),
        markers: url.pathname.includes(`/${second.id}/`) ? [] : [{ kind: "keypad", startMs: 300, endMs: 500 }] } });
      return true;
    }
    if (url.pathname === `/api/call-recordings/${recording.id}/audio`) {
      audioRequests.push(url.pathname);
      await route.fulfill({ body: toneWav(), contentType: "audio/wav" });
      return true;
    }
    return false;
  });

  await page.goto(`/?date=${TEST_DATE}`);
  const card = page.locator(`#event-${recording.id}`);
  const play = card.getByRole("button", { name: "Play recording, 0:01 long" });
  await expect(play).toBeVisible();
  await expect(card.getByRole("link", { name: /Open recording/ })).toHaveAttribute("href", `/recordings?id=${recording.id}`);
  await expect(card.getByRole("button", { name: "Link to contact" })).toHaveCount(0);
  const audio = card.locator("audio");
  await expect(audio).toBeHidden();
  const slider = card.getByRole("slider", { name: "Seek recording" });
  await expect(slider).toBeVisible();
  await expect(page.locator(`#event-${second.id}`).getByRole("slider")).toBeVisible();
  await expect(page.getByRole("button", { name: /waveform/i })).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 680 });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: /Keypad tones/ }).click();
  await expect(slider).toHaveValue("300");
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("400");
  // preload="none": inspecting the waveform doesn't fetch or play the audio.
  expect(audioRequests).toEqual([]);
  await play.click();
  await expect(audio).toBeVisible();
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0.4);
  expect(waveformRequests).toHaveLength(2);
  expect(unexpectedRequests).toEqual([]);
});

test("opens the matched call recording and returns to the day", async ({ page }) => {
  const browserErrors: string[] = [];
  page.on("pageerror", error => browserErrors.push(error.message));
  const details = { timestamp: `${TEST_DATE}T10:00:00.000Z`, duration_ms: 60_000, title: "Alice" };
  const call = timelineEvent({
    ...details, id: 41, source: "phone", type: "call:outgoing", conversation_id: "alice", people: '["phone:me","phone:alice"]',
  });
  const recording = timelineEvent({
    ...details, id: 42, source: "call-recordings", type: "recording:unknown", people: '["phone:alice"]',
    raw_data: JSON.stringify({ app: "phone", file: "example.amr", playable: true }),
  });
  const events = [call, recording];
  let transcriptRequested = false;
  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    if (url.pathname === "/api/day") {
      await route.fulfill({ json: {
        ...dayResponse(events), callLinks: { [recording.id]: [call] }, callRecordings: { [call.id]: [recording] },
      } });
      return true;
    }
    if (await fulfillTimelineReads(route, url, events)) return true;
    if (url.pathname === "/api/identities/resolve") {
      await route.fulfill({ json: { resolved: { "phone:alice": { name: "Alice", contactId: 7, isSelf: false, avatarUrl: null } } } });
      return true;
    }
    if (url.pathname === `/api/call-recordings/${recording.id}/waveform`) {
      await route.fulfill({ json: { durationMs: recording.duration_ms, peaks: [0.1, 0.3], markers: [] } });
      return true;
    }
    if (url.pathname === "/api/recordings" && url.searchParams.get("id") === String(recording.id)) {
      await route.fulfill({ json: {
        recordings: [{
          ...recording, contacts: [{ id: 7, name: "Alice" }], app: "phone", playable: true, unplayable: null,
          transcribed: false, transcribing: false,
        }],
        nextCursor: null,
      } });
      return true;
    }
    if (url.pathname === `/api/call-recordings/${recording.id}/transcript` && route.request().method() === "GET") {
      transcriptRequested = true;
      await route.fulfill({ json: {
        timeZone: "UTC",
        unavailable: null, estimate: { credits: 20, keyterms: ["Alice"], quote: "quote" }, possiblyCharged: false,
        run: null, engines: ["scribe_v2"], levellingUnavailable: "Unavailable",
      } });
      return true;
    }
    if (url.pathname === "/api/transcription/status") {
      await route.fulfill({ json: { balance: { remaining: 100 } } });
      return true;
    }
    return false;
  });

  await page.goto(`/?date=${TEST_DATE}`);
  const card = page.locator(`#event-${call.id}`);
  const link = card.getByRole("link", { name: /Open recording/ });
  await expect(card.getByRole("slider", { name: "Seek recording" })).toBeVisible();
  await expect(card.getByRole("button", { name: /Change|Transcribe/ })).toHaveCount(0);
  expect(transcriptRequested).toBe(false);
  await link.click();
  await expect(page).toHaveURL(`/recordings?id=${recording.id}`);
  await expect(page.getByRole("button", { name: /Alice.*No transcript/ })).toHaveAttribute("aria-expanded", "true");
  const tabs = page.getByRole("navigation", { name: "Recordings" });
  await expect(tabs.getByText("All recordings")).toBeVisible();
  await expect(tabs.getByText("Vocabulary lists")).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search names and transcripts" })).toHaveCount(0);
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Search contacts" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /Transcribe · about/ }).click();
  const dialog = page.getByRole("dialog", { name: "Transcribe this recording?" });
  await expect(dialog.getByLabel("Terms sent to Scribe")).toHaveValue("Alice");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.goBack();
  await expect(page).toHaveURL(`/?date=${TEST_DATE}`);
  await expect(link).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
  expect(browserErrors).toEqual([]);
});

async function openCallTranscript(page: Page, run: (route: Route) => Partial<TranscriptRun>) {
  const browserErrors: string[] = [];
  page.on("pageerror", error => browserErrors.push(error.message));
  const recording = {
    id: 42, source: "call-recordings", timestamp: `${TEST_DATE}T15:00:00.000Z`, duration_ms: 40_000,
    contacts: [{ id: 7, name: "Alice" }], app: "phone", playable: true, transcribed: true,
  };
  const unexpectedRequests = await installApiMock(page, async (route, url) => {
    const transcriptPath = `/api/call-recordings/${recording.id}/transcript`;
    const method = route.request().method();
    if (method !== "GET" && !(method === "PATCH" && url.pathname === transcriptPath)) return false;
    if (url.pathname === "/api/recordings") {
      await route.fulfill({ json: { recordings: [recording], nextCursor: null } });
    } else if (url.pathname === transcriptPath) {
      await route.fulfill({ json: {
        timeZone: "America/New_York", engines: ["elevenlabs/scribe_v3"], parties: null,
        run: { id: 1, status: "done", engine: "elevenlabs/scribe_v3", requestedAt: recording.timestamp, ...run(route) },
      } });
    } else if (url.pathname === `/api/call-recordings/${recording.id}/waveform`) {
      const peaks = Array.from({ length: 512 }, (_, i) => Math.abs(Math.sin(i) * Math.cos(i / 15)));
      await route.fulfill({ json: { durationMs: recording.duration_ms, peaks, markers: [] } });
    } else if (url.pathname === `/api/call-recordings/${recording.id}/audio`) {
      const body = toneWav(recording.duration_ms / 1000);
      await route.fulfill({ body, status: 206, contentType: "audio/wav", headers: {
        "Accept-Ranges": "bytes", "Content-Range": `bytes 0-${body.length - 1}/${body.length}`,
      } });
    } else return false;
    return true;
  });

  await page.setViewportSize({ width: 390, height: 980 });
  await page.goto(`/recordings?id=${recording.id}`);
  return { unexpectedRequests, browserErrors };
}

test("follows a recording transcript until the listener scrolls away", async ({ page }) => {
  const turns = [
    "Are we still on for Saturday?", "Yes, the forecast looks good.",
    "Shall we take the train?", "That would be perfect.",
    "There’s one at nine.", "When does it get in?",
    "Just before ten.", "Plenty of time, then.",
    "Should I book tickets?", "Yes, two returns please.",
    "Do you have the trail map?", "I downloaded it yesterday.",
    "Which route did you pick?", "The one along the river.",
    "Is there a lunch stop?", "There’s a café by the bridge.",
    "I’ll bring snacks too.", "Great, see you at the station.",
    "By the ticket office?", "Yes, see you there!",
  ].map((text, i) => ({ speaker: i % 2 ? "Bob" : "Alice", speakerId: null, time: "10:00", start: i * 2, text }));
  const { unexpectedRequests, browserErrors } = await openCallTranscript(page, () => ({ turns }));
  const list = page.getByRole("list", { name: "Transcript" });
  const current = list.locator('li[aria-current="true"]');
  const clock = page.getByLabel("Recording time");
  const slider = page.getByRole("slider", { name: "Seek recording" });
  const audio = page.locator("audio");
  await expect(list.getByRole("listitem")).toHaveCount(6);
  await slider.press("End");
  await slider.press("ArrowLeft");
  await expect(current).toContainText("0:36");
  await expect(current).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect(clock).toHaveText("10:00:36");
  await expect(audio).toHaveJSProperty("paused", true);
  const stamp = list.getByRole("button", { name: "0:30", exact: true });
  await expect(stamp).toHaveAttribute("title", "10:00:30");
  await stamp.click();
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime > 30 && el.currentTime < 36)).toBe(true);
  await audio.evaluate((el: HTMLAudioElement) => { el.pause(); el.currentTime = 31; });
  await expect(clock).toHaveText("10:00:31");
  await expect(current).toContainText("0:30");

  await list.hover();
  await page.mouse.wheel(0, -1500);
  await expect(list).toHaveJSProperty("scrollTop", 0);
  await audio.evaluate((el: HTMLAudioElement) => el.play());
  await expect(current).toContainText(/0:3[2468]/);
  await expect(list).toHaveJSProperty("scrollTop", 0);
  await audio.evaluate((el: HTMLAudioElement) => { el.pause(); el.currentTime = 35; });
  await expect(current).toContainText("0:34");
  await expect(current).toBeInViewport({ ratio: 1 });
  await expect(slider).toBeInViewport();
  expect(unexpectedRequests).toEqual([]);
  expect(browserErrors).toEqual([]);
});

test("corrects selected matches in a call transcript and undoes them without losing playback position", async ({ page }) => {
  const edits: unknown[] = [];
  const { unexpectedRequests, browserErrors } = await openCallTranscript(page, route => {
    if (route.request().method() === "PATCH") edits.push(route.request().postDataJSON());
    const corrected = edits.length === 1;
    const name = corrected ? "Mary" : "Merry";
    return {
      revision: corrected ? "corrected" : "original",
      correctionCount: corrected ? 1 : 0,
      turns: [
        `${name} got us two tickets.`, `Did ${name} say where to meet?`,
        "By the ticket office.", "Great, Merry Christmas!",
      ].map((text, i) => ({
        speaker: i % 2 ? "Bob" : "Alice", speakerId: String(i % 2), time: "10:00", start: 4 * i, text,
      })),
    };
  });
  const list = page.getByRole("list", { name: "Transcript" });
  const slider = page.getByRole("slider", { name: "Seek recording" });
  const current = list.locator('[aria-current="true"]');
  await slider.press("ArrowRight");
  await expect(current).toContainText("Did Merry say where to meet?");
  const dialog = page.getByRole("dialog", { name: "Correct transcript" });
  await page.getByRole("button", { name: "Correct transcript" }).press("Enter");
  await dialog.getByLabel("Find").fill("Merry");
  await expect(dialog.getByRole("checkbox")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(edits).toEqual([]);
  // Double-click the first word as a reader would, using the browser's native selection.
  await list.getByText("Merry got us two tickets.").dblclick({ position: { x: 12, y: 9 } });
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await expect(dialog.getByLabel("Selected text")).toHaveValue("Merry");
  const matches = dialog.getByRole("checkbox");
  await expect(matches).toHaveCount(3);
  await expect(matches.first()).toBeChecked();
  await expect(matches.nth(1)).not.toBeChecked();
  await dialog.getByLabel("Replace with").fill("Mary");
  await dialog.getByRole("button", { name: "Select all" }).press("Enter");
  await matches.last().press("Space");
  await expect(dialog).toContainText("Did Mary say where to meet?");
  await expect(dialog).toContainText("Great, Merry Christmas!");
  await dialog.getByRole("button", { name: "Replace 2 matches" }).click();
  await expect(dialog).toBeHidden();
  await expect(list).toContainText("Mary got us two tickets.");
  await expect(current).toContainText("Did Mary say where to meet?");
  await expect(list).toContainText("Great, Merry Christmas!");
  await expect(slider).toHaveValue("4000");
  const undo = page.getByRole("button", { name: "Undo correction" });
  await undo.click();
  await expect(undo).toBeHidden();
  await expect(list).toContainText("Merry got us two tickets.");
  await expect(current).toContainText("Did Merry say where to meet?");
  await expect(slider).toHaveValue("4000");
  await expect(page.locator("audio")).toHaveJSProperty("paused", true);
  expect(edits).toEqual([
    { runId: 1, revision: "original", correction: { find: "Merry", replace: "Mary", matches: [0, 1] } },
    { runId: 1, revision: "corrected", correction: { undo: true } },
  ]);
  expect(unexpectedRequests).toEqual([]);
  expect(browserErrors).toEqual([]);
});
