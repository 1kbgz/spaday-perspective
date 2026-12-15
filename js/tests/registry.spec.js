import { expect, test } from "./fixtures.js";

// The package bundles its own Perspective and registers its elements privately, so what else a page
// defines or loads does not matter to it, and it does not matter to them.

test("the engine is fetched only for a worker, and no socket is opened unasked", async ({
  page,
}) => {
  const sockets = [];
  const binaries = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  page.on("request", (request) => {
    const name = request.url().match(/cdn\/perspective\/(.+)\.wasm$/)?.[1];
    if (name) binaries.push(name);
  });
  await page.goto("/dist/index.html");
  await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    document.body.append(document.createElement("perspective-panel"));
  });
  expect(binaries.sort()).toEqual([
    "perspective-migrate",
    "perspective-viewer",
  ]);
  await page.evaluate(() => window.psp.worker());
  expect(binaries).toHaveLength(3);
  expect(binaries[2]).toMatch(/^perspective-server/);
  expect(sockets).toEqual([]);
});

test("works on a page with its own perspective-viewer and plugin elements, without a warning", async ({
  page,
}) => {
  const scoped = await page.evaluate(() => {
    try {
      return !!new CustomElementRegistry();
    } catch {
      return false;
    }
  });
  test.skip(!scoped, "This browser shares the page's registry");
  const tags = [
    "perspective-viewer",
    "perspective-viewer-plugin",
    "perspective-viewer-tab",
    "perspective-viewer-datagrid",
    "perspective-viewer-datagrid-toolbar",
    "perspective-viewer-charts-y-bar",
    "perspective-viewer-summary",
    "regular-layout",
    "regular-layout-frame",
    "regular-layout-tab",
    "regular-table",
  ];
  const logged = [];
  page.on("pageerror", (error) => logged.push(error.message));
  page.on("console", (message) => {
    if (["warning", "error"].includes(message.type()))
      logged.push(message.text());
  });
  await page.addInitScript((tags) => {
    window.own = Object.fromEntries(
      tags.map((tag) => [tag, class extends HTMLElement {}]),
    );
    for (const [tag, element] of Object.entries(window.own))
      customElements.define(tag, element);
  }, tags);
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const worker = await window.psp.worker();
    await worker.table([{ symbol: "NVDA", price: 181 }], { name: "own" });
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:900px;height:300px";
    panel.config = {
      workspace: {
        layout: {
          type: "split-layout",
          orientation: "horizontal",
          sizes: [0.5, 0.5],
          children: [
            { type: "tab-layout", tabs: ["grid"] },
            { type: "tab-layout", tabs: ["bar"] },
          ],
        },
        panels: {
          grid: { table: "own", plugin: "Datagrid" },
          bar: {
            table: "own",
            plugin: "Y Bar",
            group_by: ["symbol"],
            columns: ["price"],
          },
        },
      },
    };
    document.body.append(panel);
    await panel.load(worker);
    const { panels } = await panel.saveWorkspace();
    return {
      plugins: Object.values(panels).map((entry) => entry.plugin),
      // the page's definitions are still the page's, and what the panel made is none of them
      kept: Object.entries(window.own).every(
        ([tag, element]) => customElements.get(tag) === element,
      ),
      borrowed: [panel.viewer, ...panel.viewer.children].filter((element) =>
        Object.values(window.own).some((own) => element instanceof own),
      ).length,
    };
  });
  expect(result).toEqual({
    plugins: ["Y Bar", "Datagrid"],
    kept: true,
    borrowed: 0,
  });
  await expect(page.locator("perspective-viewer-datagrid")).toContainText(
    "NVDA",
  );
  expect(logged.filter((text) => !text.includes("Unknown browser"))).toEqual(
    [],
  );
});

test("leaves the page's own registry to the page", async ({ page }) => {
  await page.goto("/dist/index.html");
  const defined = await page.evaluate(async () => {
    await window.psp.worker();
    return {
      tags: [
        "perspective-panel",
        "perspective-viewer",
        "perspective-viewer-datagrid",
      ].filter((tag) => customElements.get(tag)),
      importMap: !!document.querySelector('script[type="importmap"]'),
      global: "__spadayPerspective" in globalThis,
    };
  });
  expect(defined).toEqual({
    tags: ["perspective-panel"],
    importMap: false,
    global: false,
  });
});

// Perspective's own CDN builds register globally and start on import, as another library's would.
for (const order of ["before", "after"])
  test(`shares a page with another copy of Perspective loaded ${order} it`, async ({
    page,
  }) => {
    const cdn = (name, file) =>
      `/node_modules/@perspective-dev/${name}/dist/cdn/${file}.js`;
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/other.html", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><body></body>",
      }),
    );
    await page.goto("/other.html");
    await page.evaluate(
      async ({ order, client, viewer, datagrid }) => {
        const rows = {
          layout: { type: "tab-layout", tabs: ["rows"] },
          panels: { rows: { table: "rows", plugin: "Datagrid" } },
        };
        const style = "display:block;width:600px;height:200px";
        const other = async () => {
          const { default: perspective } = await import(client);
          await Promise.all([import(viewer), import(datagrid)]);
          await customElements.whenDefined("perspective-viewer");
          const worker = await perspective.worker();
          await worker.table([{ symbol: "THEIRS" }], { name: "rows" });
          const element = document.createElement("perspective-viewer");
          element.id = "theirs";
          element.style.cssText = style;
          document.body.append(element);
          await element.load(worker);
          await element.restoreWorkspace(rows);
        };
        const ours = async () => {
          const { perspective } = await import("/dist/cdn/index.js");
          await customElements.whenDefined("perspective-panel");
          const worker = await perspective.worker();
          await worker.table([{ symbol: "OURS" }], { name: "rows" });
          const panel = document.createElement("perspective-panel");
          panel.id = "ours";
          panel.style.cssText = style;
          panel.config = { workspace: rows };
          document.body.append(panel);
          await panel.load(worker);
        };
        for (const load of order === "before" ? [other, ours] : [ours, other])
          await load();
      },
      {
        order,
        client: cdn("client", "perspective"),
        viewer: cdn("viewer", "perspective-viewer"),
        datagrid: cdn("viewer-datagrid", "perspective-viewer-datagrid"),
      },
    );
    await expect(page.locator("#theirs regular-table td").first()).toHaveText(
      "THEIRS",
    );
    await expect(page.locator("#ours regular-table td").first()).toHaveText(
      "OURS",
    );
    expect(errors).toEqual([]);
  });
