import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

const legacyLayouts = JSON.parse(
  readFileSync(
    new URL(
      "../../spaday_perspective/tests/fixtures/legacy-layouts.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const WORKSPACE = {
  layout: { type: "tab-layout", tabs: ["quotes", "orders"], selected: 1 },
  panels: {
    quotes: {
      table: "quotes",
      plugin: "Datagrid",
      columns: ["symbol"],
      filter: [["symbol", "==", "NVDA"]],
    },
    orders: { table: "orders", plugin: "Datagrid" },
  },
};

async function mount(page, workspace = WORKSPACE) {
  await page.goto("/dist/index.html");
  await page.evaluate(async (workspace) => {
    const worker = await globalThis.__spadayPerspective.worker();
    for (const name of ["quotes", "orders"]) {
      await worker.table(
        [
          { symbol: "NVDA", price: 181 },
          { symbol: "AAPL", price: 210 },
        ],
        { name },
      );
    }
    const panel = document.createElement("perspective-panel");
    panel.id = "workspace";
    panel.style.cssText = "display:block;width:800px;height:400px";
    window.errors = [];
    panel.addEventListener("perspective-error", (event) =>
      window.errors.push(String(event.detail?.message ?? event.detail)),
    );
    panel.config = { local: true, workspace };
    document.body.appendChild(panel);
    await panel.saveWorkspace();
  }, workspace);
}

test("a saved workspace is Perspective's own and restores every live edit", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    await panel.restore(
      {
        columns: ["price"],
        columns_config: { price: { column_size_override: 180, bold: true } },
      },
      { panel: "quotes" },
    );
    const saved = await panel.saveWorkspace();
    const native = await panel.viewer.saveWorkspace();
    await panel.restore({ columns: ["symbol"] }, { panel: "quotes" });
    await panel.removePanel("orders");
    panel.config = { local: true, workspace: JSON.stringify(saved) };
    return {
      saved,
      native,
      restored: await panel.saveWorkspace(),
      single: await panel.save({ panel: "quotes" }),
    };
  });
  expect(result.saved).toEqual(result.native);
  expect(result.restored).toEqual(result.saved);
  expect(result.saved.panels.quotes).toMatchObject({
    columns: ["price"],
    columns_config: { price: { column_size_override: 180, bold: true } },
    filter: [["symbol", "==", "NVDA"]],
  });
  // `save` is one panel's, as in Perspective
  expect(result.single).toMatchObject({ table: "quotes", columns: ["price"] });
  expect(result.single).not.toHaveProperty("panels");
});

test("closing a panel forgets it, and reopening takes the settings given", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    await panel.restore({ title: "Edited" }, { panel: "quotes" });
    await panel.removePanel("quotes");
    const closed = await panel.saveWorkspace();
    const id = await panel.addPanel({ table: "quotes", columns: ["price"] });
    return { closed, id, reopened: (await panel.saveWorkspace()).panels[id] };
  });
  expect(Object.keys(result.closed.panels)).toEqual(["orders"]);
  expect(JSON.stringify(result.closed)).not.toContain("Edited");
  expect(result.reopened).toMatchObject({ columns: ["price"], filter: [] });
  expect(result.reopened.title ?? null).toBeNull();
});

for (const key of ["retained_panel_configs_by_table", "closed_channels"])
  test(`a workspace saved with ${key} restores without it, and says so`, async ({
    page,
  }) => {
    const warnings = [];
    page.on("console", (message) => {
      if (message.type() === "warning") warnings.push(message.text());
    });
    await mount(page, {
      ...WORKSPACE,
      [key]: { trades: { table: "trades", columns: ["price"] } },
    });
    const result = await page.evaluate(async () => ({
      errors: window.errors,
      saved: await document.querySelector("#workspace").saveWorkspace(),
    }));
    expect(result.errors).toEqual([]);
    expect(Object.keys(result.saved.panels)).toEqual(["orders", "quotes"]);
    expect(result.saved).not.toHaveProperty(key);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          `config.workspace/${key}: closed panels are no longer remembered`,
        ),
      ]),
    );
  });

test("an emptied workspace saves its layout as {} and restores and reopens from it", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    await panel.restoreWorkspace({ panels: {} });
    const empty = await panel.saveWorkspace();
    panel.config = { local: true, workspace: empty };
    const restored = await panel.saveWorkspace();
    await panel.addPanel({ table: "quotes" });
    return {
      errors: window.errors,
      empty,
      restored,
      reopened: (await panel.saveWorkspace()).layout,
    };
  });
  expect(result.errors).toEqual([]);
  expect(result.empty.layout).toEqual({});
  expect(result.empty.panels).toEqual({});
  expect(result.restored).toEqual(result.empty);
  expect(result.reopened).toMatchObject({
    type: "tab-layout",
    tabs: ["quotes"],
  });
});

test("a failed restore can be retried with the same workspace", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const late = {
      layout: { type: "tab-layout", tabs: ["late"] },
      panels: { late: { table: "late" } },
    };
    panel.config = { local: true, workspace: late };
    // A failed upstream restore may leave a table-less panel that cannot be saved.
    await panel.saveWorkspace().catch(() => undefined);
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ symbol: "MSFT" }], { name: "late" });
    panel.config = { local: true, workspace: late };
    const recovered = await panel.saveWorkspace();
    await panel.addPanel({ table: "quotes" });
    return {
      errors: window.errors,
      recovered,
      final: await panel.getPanelNames(),
    };
  });
  expect(result.errors).toHaveLength(1);
  expect(Object.values(result.recovered.panels).map((p) => p.table)).toEqual([
    "late",
  ]);
  expect(result.final.sort()).toEqual(["late", "quotes"]);
});

test("updates to one panel leave others on its table, and the masters, alone", async ({
  page,
}) => {
  await mount(page, {
    layout: {
      type: "split-layout",
      orientation: "horizontal",
      sizes: [0.25, 0.75],
      children: [
        { type: "tab-layout", tabs: ["master"] },
        { type: "tab-layout", tabs: ["detail", "other"], selected: 1 },
      ],
    },
    masters: ["master"],
    panels: {
      master: { table: "quotes", plugin: "Datagrid", group_by: ["symbol"] },
      detail: { table: "quotes", plugin: "Datagrid" },
      other: { table: "quotes", plugin: "Datagrid", columns: ["price"] },
    },
  });
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const before = await panel.saveWorkspace();
    const plugins = [...panel.querySelectorAll("perspective-viewer-datagrid")];
    const filter = [
      ["symbol", "==", "NVDA"],
      ["price", ">", 100],
    ];
    await panel.restore({ filter }, { panel: "detail" });
    // a filter is replaced as a whole
    await panel.restore({ filter: [["price", "<", 200]] }, { panel: "detail" });
    return {
      before,
      after: await panel.saveWorkspace(),
      kept: plugins.filter((plugin) => plugin.isConnected).length,
      plugins: plugins.length,
    };
  });
  expect(result.after).toEqual({
    ...result.before,
    panels: {
      ...result.before.panels,
      detail: {
        ...result.before.panels.detail,
        filter: [["price", "<", 200]],
      },
    },
  });
  expect(result.after.masters).toEqual(["master"]);
  expect(result.kept).toBe(result.plugins);
});

test("auto-pause stops hidden grid rendering while table updates continue", async ({
  page,
}) => {
  await mount(page);
  await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    panel.autopause = true;
    await panel.saveWorkspace();
    window.renderCalls = 0;
    for (const grid of panel.querySelectorAll("perspective-viewer-datagrid")) {
      for (const method of ["update", "draw"]) {
        const original = grid[method].bind(grid);
        grid[method] = (...args) => {
          window.renderCalls++;
          return original(...args);
        };
      }
    }
    window.streamingTable = await (
      await globalThis.__spadayPerspective.worker()
    ).open_table("orders");
    await window.streamingTable.update([{ symbol: "MSFT", price: 450 }]);
  });
  await expect
    .poll(() => page.evaluate(() => window.renderCalls))
    .toBeGreaterThan(0);
  await page.evaluate(() => {
    document.querySelector("#workspace").style.display = "none";
  });
  await page.waitForTimeout(200);
  await page.evaluate(async () => {
    window.renderCalls = 0;
    await window.streamingTable.update([{ symbol: "GOOG", price: 250 }]);
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.streamingTable.size())).toBe(4);
  expect(await page.evaluate(() => window.renderCalls)).toBe(0);
  await page.evaluate(() => {
    document.querySelector("#workspace").style.display = "block";
  });
  await expect(
    page
      .locator("perspective-viewer-datagrid regular-table tbody td")
      .filter({ hasText: "GOOG" }),
  ).toBeVisible();
});

for (const fixture of legacyLayouts) {
  test(`migrates ${fixture.name} through the real workspace`, async ({
    page,
  }) => {
    await mount(page, fixture.input);
    const result = await page.evaluate(async (input) => {
      const { migrateLayout } = await import("/dist/cdn/index.js");
      const panel = document.querySelector("#workspace");
      const converted = await migrateLayout(input);
      const saved = await panel.saveWorkspace();
      panel.config = { local: true, workspace: saved };
      return {
        converted,
        saved,
        roundtrip: await panel.saveWorkspace(),
        unchanged:
          JSON.stringify(await migrateLayout(converted)) ===
          JSON.stringify(converted),
      };
    }, fixture.input);
    expect(result.converted.layout).toEqual(fixture.layout);
    expect(result.unchanged).toBe(true);
    expect(result.converted.panels).toEqual(fixture.input.viewers);
    expect(result.converted.masters ?? []).toEqual(fixture.masters);
    expect(Object.keys(result.saved.panels).sort()).toEqual(
      Object.keys(fixture.input.viewers).sort(),
    );
    for (const [id, viewer] of Object.entries(fixture.input.viewers))
      expect(result.saved.panels[id]).toMatchObject(viewer);
    expect(result.saved.masters ?? []).toEqual(fixture.masters);
    expect(result.roundtrip).toEqual(result.saved);
    if (fixture.input.sizes?.length)
      expect(result.saved.layout.sizes).toEqual(fixture.input.sizes);
  });
}

test("information a layout upgrade would drop is rejected by pointer and the current workspace stays", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const before = await panel.saveWorkspace();
    let rejected;
    try {
      panel.config = {
        local: true,
        workspace: {
          viewers: { grid: { table: "quotes", linked: true } },
          detail: {
            main: { type: "tab-area", widgets: ["grid"], currentIndex: 0 },
          },
          mode: "linked",
        },
      };
    } catch (error) {
      rejected = error.message;
    }
    const after = await panel.saveWorkspace();
    return { errors: window.errors, rejected, before, after };
  });
  // the setter rejects it synchronously, before the viewer is touched
  expect(result.errors).toEqual([]);
  expect(result.rejected).toContain(
    "config.workspace/mode: dropped by ws.drop_linked",
  );
  expect(result.rejected).toContain("config.workspace/viewers/grid/linked");
  expect(result.after).toEqual(result.before);
});

test("removed methods name their replacement", async ({ page }) => {
  await page.goto("/dist/index.html");
  const messages = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    const panel = document.createElement("perspective-panel");
    const messages = {};
    for (const name of [
      "openTablePanel",
      "openChannel",
      "closeTablePanels",
      "closeChannel",
      "showTable",
      "restorePanel",
      "savePortableWorkspace",
      "saveClean",
    ])
      try {
        panel[name]("quotes");
      } catch (error) {
        messages[name] = error.message.split("; ")[1];
      }
    return messages;
  });
  expect(messages).toEqual({
    openTablePanel: "call addPanel(config)",
    openChannel: "call addPanel(config)",
    closeTablePanels: "call removePanel(id)",
    closeChannel: "call removePanel(id)",
    showTable: "call restore({ filter }, { panel: id })",
    restorePanel: "call restore(config, { panel: id })",
    savePortableWorkspace: "call saveWorkspace()",
    saveClean: "call saveWorkspace()",
  });
});
