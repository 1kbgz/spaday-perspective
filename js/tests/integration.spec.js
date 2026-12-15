import { expect, test } from "./fixtures.js";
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

test("the Python example's theme button repaints the grid with the page", async ({
  page,
}) => {
  await page.goto("http://127.0.0.1:8015");
  const grid = page.locator("perspective-viewer-datagrid").first();
  await expect(grid).toHaveCSS("background-color", "rgb(255, 255, 255)");
  const toggle = page.getByRole("button", { name: "Toggle theme" });
  await toggle.click();
  await expect(grid).toHaveCSS("background-color", "rgb(36, 37, 38)");
  await toggle.click();
  await expect(grid).toHaveCSS("background-color", "rgb(255, 255, 255)");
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
