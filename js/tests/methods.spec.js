import { expect, test } from "./fixtures.js";

// Perspective's methods are called on the panel by their own names. These check that each reaches
// the viewer, in order, and that the panel adds nothing beyond the client of a mirrored table.
async function mount(page, config = {}) {
  await page.goto("/dist/index.html");
  await page.evaluate(async (config) => {
    const worker = await window.psp.worker();
    for (const name of ["quotes", "orders"])
      await worker.table(
        [
          { symbol: "NVDA", price: 181 },
          { symbol: "AAPL", price: 210 },
        ],
        { name },
      );
    const panel = document.createElement("perspective-panel");
    panel.id = "workspace";
    panel.style.cssText = "display:block;width:800px;height:400px";
    panel.config = config;
    document.body.append(panel);
    window.worker = worker;
    window.workspace = panel;
    // a layout as "a|*b / c": tabs, the selected one starred, and splits
    window.tabs = ({ layout }) => {
      const describe = (node) =>
        node.type === "tab-layout"
          ? node.tabs
              .map((id, i) => (i === (node.selected ?? 0) ? `*${id}` : id))
              .join("|")
          : node.children.map(describe).join(" / ");
      return layout?.type ? describe(layout) : "";
    };
  }, config);
}

const WORKSPACE = {
  layout: { type: "tab-layout", tabs: ["a", "b"] },
  panels: {
    a: { table: "quotes", title: "A" },
    b: { table: "orders", title: "B" },
  },
};

test("every forwarded method reaches the viewer with its own arguments", async ({
  page,
}) => {
  await mount(page);
  const calls = {
    agentConfig: [{ url: "/chat" }],
    agentPrompt: ["hello"],
    agentReset: [],
    copy: [{ method: "csv" }],
    export: [{ method: "json", panel: "a" }],
    setCommandSchema: [null, { scopes: ["datagrid-row"] }],
    addPanel: [{ table: "quotes" }, { wait_for_table: true }],
    getPanelNames: [],
    removePanel: ["a"],
    restore: [{ columns: ["price"] }, { panel: "a" }],
    restoreWorkspace: [{ theme: "Pro Dark" }, { wait_for_table: true }],
    restyleElement: [],
    save: [{ panel: "a" }],
    saveWorkspace: [{ full_palette: true }],
    setActivePanel: ["a"],
    toggleConfig: [true],
    toggleWorkspaceConfig: [false],
    load: ["client"],
  };
  const seen = await page.evaluate(async (calls) => {
    const { workspace: panel } = window;
    const seen = {};
    for (const name of Object.keys(calls))
      Object.defineProperty(panel.viewer, name, {
        value: async (...args) => {
          seen[name] = args;
          return { panels: {}, from: name };
        },
      });
    const results = {};
    for (const [name, args] of Object.entries(calls))
      results[name] = (await panel[name](...args))?.from;
    return { seen, results };
  }, calls);
  expect(seen.seen).toEqual(calls);
  for (const name of Object.keys(calls))
    expect(seen.results[name]).toBe(name === "load" ? undefined : name);
});

test("queued calls run in order, with the arguments they were called with", async ({
  page,
}) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async () => {
    const { workspace: panel, worker } = window;
    // nothing is awaited until the end: each call waits for the ones before it
    const loading = panel.load(worker);
    const filter = { filter: [["symbol", "==", "NVDA"]] };
    const restored = panel.restore(filter, { panel: "a" });
    filter.filter[0][2] = "AAPL";
    const sorted = panel.restore({ sort: [["price", "desc"]] }, { panel: "a" });
    const added = panel.addPanel({ table: "orders", title: "Added" });
    const names = panel.getPanelNames();
    const saved = await panel.saveWorkspace();
    await Promise.all([loading, restored, sorted]);
    return { saved, added: await added, names: await names };
  });
  expect(result.saved.panels.a.filter).toEqual([["symbol", "==", "NVDA"]]);
  expect(result.saved.panels.a.sort).toEqual([["price", "desc"]]);
  expect(result.saved.panels.b.filter).toEqual([]);
  expect(result.saved.panels[result.added].title).toBe("Added");
  expect(result.names.sort()).toEqual(["a", "b", result.added].sort());
});

test("a failed call rejects without holding up the next", async ({ page }) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async () => {
    const { workspace: panel, worker } = window;
    await panel.load(worker);
    const message = (error) => String(error.message ?? error);
    return [
      await panel.addPanel({ title: "no table" }).catch(message),
      await panel.addPanel({ table: "missing" }).catch(message),
      await panel
        .restore({ columns: ["price"] }, { panel: "missing" })
        .catch(message),
      await panel.getPanelNames(),
    ];
  });
  expect(result[0]).toContain("table");
  expect(result[1]).toContain("missing");
  expect(result[2]).toContain("Cannot create a panel without a `table`");
  expect(result[3]).toEqual(["a", "b"]);
});

// Perspective documents neither of these, and the documentation here does.
test("an added panel opens in a split of its own, and a save that follows includes it", async ({
  page,
}) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async () => {
    const { workspace: panel, worker, tabs } = window;
    await panel.load(worker);
    await panel.addPanel({ table: "orders" });
    const added = tabs(await panel.saveWorkspace());
    await panel.removePanel("b");
    const removed = tabs(await panel.saveWorkspace());
    return { added, removed };
  });
  expect(result.added).toBe("*a|b / *orders");
  expect(result.removed).toBe("*a / *orders");
});

test("restore opens a panel under the id it is given, once, and every panel can be closed", async ({
  page,
}) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async () => {
    const { workspace: panel, worker } = window;
    await panel.load(worker);
    const orders = { table: "orders", title: "Orders" };
    await panel.restore(orders, { panel: "mine" });
    await panel.restore({ columns: ["price"] }, { panel: "mine" });
    await panel.restore(orders, { panel: "mine" });
    const names = await panel.getPanelNames();
    const kept = (await panel.save({ panel: "mine" })).columns;
    for (const name of ["a", "b", "mine"]) await panel.removePanel(name);
    return { names, kept, left: await panel.getPanelNames() };
  });
  expect(result.names.sort()).toEqual(["a", "b", "mine"]);
  expect(result.kept).toEqual(["price"]);
  // the viewer's own description says the last panel stays; it does not
  expect(result.left).toEqual([]);
});

test("setActivePanel retargets the sidebar, and a layout update selects a tab", async ({
  page,
}) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async () => {
    const { workspace: panel, worker, tabs } = window;
    await panel.load(worker);
    const plugins = [...panel.querySelectorAll("perspective-viewer-datagrid")];
    await panel.setActivePanel("b");
    await panel.toggleConfig(true);
    const active = await panel.saveWorkspace();
    await panel.restoreWorkspace({
      layout: { ...active.layout, selected: 1 },
    });
    const selected = await panel.saveWorkspace();
    return {
      active: [active.active, tabs(active)],
      selected: tabs(selected),
      kept: plugins.filter((plugin) => plugin.isConnected).length,
      plugins: plugins.length,
    };
  });
  expect(result.active).toEqual(["b", "*a|b"]);
  expect(result.selected).toBe("a|*b");
  expect(result.kept).toBe(result.plugins);
});

test("load restores the workspace configured before it, and panels share a client", async ({
  page,
}) => {
  await mount(page, { workspace: WORKSPACE });
  const result = await page.evaluate(async (workspace) => {
    const { workspace: panel, worker } = window;
    const ready = [];
    panel.addEventListener("perspective-ready", () => ready.push("first"));
    await panel.saveWorkspace();
    const before = [await panel.getPanelNames(), ready.length];
    await panel.load(worker);
    const after = [await panel.getPanelNames(), ready.length];
    // configured after loading, and never given clients
    const second = document.createElement("perspective-panel");
    second.style.cssText = panel.style.cssText;
    document.body.append(second);
    await second.load(worker);
    second.config = { workspace };
    const names = await second.getPanelNames();
    const clients = await Promise.all(
      [panel, second].map((panel) => panel.viewer.getClient({ panel: "a" })),
    );
    return {
      before,
      after,
      names,
      clients: clients.map((client) => client.get_name()),
      worker: worker.get_name(),
    };
  }, WORKSPACE);
  expect(result.before).toEqual([[], 0]);
  expect(result.after).toEqual([["a", "b"], 1]);
  expect(result.names).toEqual(["a", "b"]);
  expect(result.clients).toEqual([result.worker, result.worker]);
});

test("load on a detached panel restores its workspace once it is connected", async ({
  page,
}) => {
  await mount(page);
  const names = await page.evaluate(async (workspace) => {
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:800px;height:400px";
    panel.config = { workspace };
    await panel.load(window.worker);
    const detached = await panel.getPanelNames();
    document.body.append(panel);
    return [detached, await panel.getPanelNames()];
  }, WORKSPACE);
  expect(names).toEqual([[], ["a", "b"]]);
});

test("a client that fails to load is reported and rejected", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const { workspace: panel } = window;
    const errors = [];
    panel.addEventListener("perspective-error", (event) =>
      errors.push(String(event.detail.message ?? event.detail)),
    );
    const rejected = await panel
      .load(Promise.reject(new Error("no engine")))
      .catch((error) => String(error.message ?? error));
    return { rejected, errors };
  });
  expect(result.rejected).toContain("no engine");
  expect(result.errors).toEqual([result.rejected]);
});
