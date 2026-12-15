import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("the Python example exports the view through the viewer's export", async ({
  page,
}) => {
  await page.goto("http://127.0.0.1:8015");
  await expect(
    page
      .getByRole("button", { name: "Copy trade to form", exact: true })
      .first(),
  ).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("trades.csv");
  const csv = await readFile(await file.path(), "utf8");
  expect(csv.split("\n")[0]).toContain('"id"');
  expect(csv.split("\n").length).toBeGreaterThan(80);
});

/* A downstream component library on the same page as `<perspective-panel>`.
 *
 * The library ships its own element built on Perspective, importing Perspective by the bare
 * specifiers spaday-perspective publishes in the page's import map and borrowing the engine it
 * lends; and it has no Python of its own, binding through spaday's
 * package surface. These check that the whole arrangement works in a browser, not just that each
 * half does on its own. See spaday_perspective/tests/integration.py.
 */

const PAGE = "http://127.0.0.1:8016";

test("a workspace keeps its tabs and fills the panel", async ({ page }) => {
  await page.goto(PAGE);
  const result = await page.locator("#panel").evaluate(async (panel) => {
    // the panel is defined once the viewer has loaded, which the page's `load` does not wait for
    await customElements.whenDefined("perspective-panel");
    panel.config = {
      ...panel.config,
      workspace: {
        layout: { type: "tab-layout", tabs: ["first", "second"], selected: 1 },
        panels: {
          first: { table: "positions", plugin: "Datagrid", title: "First" },
          second: { table: "positions", plugin: "Datagrid", title: "Second" },
        },
      },
    };
    const saved = await panel.saveWorkspace();
    return {
      saved,
      panelHeight: panel.clientHeight,
      viewerHeight: panel.viewer.offsetHeight,
    };
  });
  expect(result.viewerHeight).toBe(result.panelHeight);
  expect(result.saved.layout.selected).toBe(1);
  expect(
    Object.values(result.saved.panels).map((panel) => panel.title),
  ).toEqual(["First", "Second"]);
});

test("both libraries render on one page with no collision", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(PAGE);

  await expect(page.locator("#panel perspective-viewer")).toBeAttached({
    timeout: 60000,
  });
  await expect(page.locator("#grid perspective-viewer")).toBeAttached({
    timeout: 60000,
  });
  await expect(page.locator("perspective-viewer-datagrid")).toHaveCount(2, {
    timeout: 60000,
  });
  // a second copy of Perspective would have thrown from customElements.define
  expect(errors).toEqual([]);
  // and the downstream element records any failure of its own rather than rendering nothing
  expect(await page.locator("#grid").getAttribute("data-error")).toBeNull();
});

test("the downstream library's Perspective imports resolve to the page's copy", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto(PAGE);
  await expect(page.locator("#grid perspective-viewer")).toBeAttached({
    timeout: 60000,
  });
  const same = await page.evaluate(async () => {
    const datagrid = await import("@perspective-dev/viewer-datagrid");
    return (
      customElements.get("perspective-viewer-datagrid") ===
      datagrid.HTMLPerspectiveViewerDatagridPluginElement
    );
  });
  // the module a library gets by name is the one that registered the element, not a second copy
  expect(same).toBe(true);
});

test("the downstream grid borrows the engine rather than loading its own", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const sockets = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  await page.goto(PAGE);
  await expect(page.locator("#grid perspective-viewer")).toBeAttached({
    timeout: 60000,
  });

  const r = await page.evaluate(async () => {
    const grid = document.querySelector("#grid");
    const lent = await globalThis.__spadayPerspective.worker();
    return {
      borrowed: (await grid.borrowedWorker()) === lent,
      version: grid.dataset.engineVersion,
      published: globalThis.__spadayPerspective.version,
    };
  });
  // the grid's engine is the page's engine, not a second one
  expect(r.borrowed).toBe(true);
  expect(r.version).toBe(r.published);
  expect(r.version).toMatch(/^\d+\.\d+\.\d+/);
  // only the panel talks to the server; the grid's rows never leave the page
  expect(sockets.filter((url) => url.includes("/perspective"))).toHaveLength(1);
});

test("the downstream rows and the server-held table both render their data", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto(PAGE);
  await expect(page.locator("perspective-viewer-datagrid")).toHaveCount(2, {
    timeout: 60000,
  });
  // NVDA is in the rows handed to the grid in the page and in the table held by the server
  await expect(page.locator("#grid")).toContainText("NVDA", { timeout: 60000 });
  await expect(page.locator("#panel")).toContainText("NVDA", {
    timeout: 60000,
  });
});

test("the downstream bundle satisfies the Python surface it is bound to", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // the check is generated from the schemas the downstream package carries, so this fails if the
  // bundle stops registering the tag or drops the rows property
  await page.goto(PAGE);
  const script = await (
    await page.request.get(`${PAGE}/conformance.js`)
  ).text();
  await expect(page.locator("#grid perspective-viewer")).toBeAttached({
    timeout: 60000,
  });
  expect(await page.evaluate(script)).toEqual([]);
});

test("Python controls open a panel and update a filter without resetting grouping", async ({
  page,
}) => {
  await page.goto("http://127.0.0.1:8015");
  const workspace = page.locator("#market-grid");
  const panels = () =>
    workspace.evaluate(async (panel) => (await panel.saveWorkspace()).panels);
  const market = async () => (await panels()).market;
  await expect(
    page
      .getByRole("button", { name: "Copy trade to form", exact: true })
      .first(),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Group by symbol", exact: true })
    .click();
  await expect
    .poll(async () => (await market()).group_by)
    .toEqual(["symbol", "side"]);
  await page.getByRole("button", { name: "Buy trades", exact: true }).click();
  await expect
    .poll(async () => (await market()).filter)
    .toEqual([["side", "==", "Buy"]]);
  expect((await market()).group_by).toEqual(["symbol", "side"]);
  await page.getByRole("button", { name: "Open trades", exact: true }).click();
  await expect.poll(async () => Object.keys(await panels()).length).toBe(2);
  const [opened] = Object.entries(await panels()).find(
    ([id]) => id !== "market",
  );
  expect((await panels())[opened]).toMatchObject({
    table: "trades",
    title: "Live market activity",
    filter: [],
  });
  await page.getByRole("button", { name: "All trades", exact: true }).click();
  await expect
    .poll(async () => (await market()).filter)
    .toEqual([["side", "in", ["Buy", "Sell"]]]);
  expect((await market()).group_by).toEqual(["symbol", "side"]);
  // the new panel is its own: what was done to the other did not reach it
  expect((await panels())[opened].filter).toEqual([]);
});
