import { expect, test } from "./fixtures.js";

test("registers a Perspective viewer without connecting eagerly", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  await page.evaluate(() => {
    document.body.appendChild(document.createElement("perspective-panel"));
  });
  // Perspective 5: the viewer IS the multi-panel workspace element
  await expect(
    page.locator("perspective-panel perspective-viewer"),
  ).toBeAttached();
});

test("loads named tables from a worker the page made", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/dist/index.html");
  const size = await page.evaluate(async () => {
    const worker = await window.psp.worker();
    await worker.table([{ symbol: "NVDA", price: 181.46 }], {
      name: "browser-trades",
    });
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.config = {
      workspace: {
        layout: { type: "tab-layout", tabs: ["browser"] },
        panels: {
          browser: {
            table: "browser-trades",
            plugin: "Datagrid",
            columns: ["symbol", "price"],
          },
        },
      },
    };
    document.body.appendChild(panel);
    await panel.load(worker);
    return (await panel.viewer.getTable({ wait: false })).size();
  });

  expect(size).toBe(1);
  await expect(page.locator("perspective-panel")).toContainText("NVDA");
});

test("the panel is defined only once the viewer is, and takes over earlier properties", async ({
  page,
}) => {
  // hold the viewer's binary back so the page mounts and calls well before it arrives
  await page.route("**/perspective-viewer.wasm", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  });
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.throttle = 250;
    panel.config = { tables: ["early"] };
    document.body.append(panel);
    const before = {
      panel: !!customElements.get("perspective-panel"),
      method: typeof panel.setCommandSchema,
    };
    await customElements.whenDefined("perspective-panel");
    return {
      before,
      inner: typeof panel.viewer.setCommandSchema,
      throttle: panel.throttle,
      config: panel.config,
      own: Object.keys(panel),
    };
  });
  expect(result).toEqual({
    before: { panel: false, method: "undefined" },
    inner: "function",
    throttle: 250,
    config: { tables: ["early"] },
    own: [],
  });
});

test("wait_for_table leaves a panel pending until its table is created", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/dist/index.html");
  const r = await page.evaluate(async () => {
    const config = (name, wait_for_table) => ({
      wait_for_table,
      workspace: {
        layout: { type: "tab-layout", tabs: ["late"] },
        panels: {
          late: { table: name, plugin: "Datagrid", columns: ["symbol"] },
        },
      },
    });
    const mount = (id, cfg) => {
      const panel = document.createElement("perspective-panel");
      panel.id = id;
      panel.style.cssText = "display:block;width:600px;height:300px";
      panel.config = cfg;
      const settled = new Promise((resolve) => {
        panel.addEventListener("perspective-ready", () => resolve("ready"), {
          once: true,
        });
        panel.addEventListener("perspective-error", () => resolve("error"), {
          once: true,
        });
      });
      document.body.appendChild(panel);
      window.psp.worker().then((worker) => panel.load(worker).catch(() => {}));
      return settled;
    };
    await window.psp.worker();
    const strict = await mount("strict", config("never-created", false));
    const waited = await mount("waited", config("late-trades", true));
    const worker = await window.psp.worker();
    await worker.table([{ symbol: "NVDA" }], { name: "late-trades" });
    return { strict, waited };
  });
  expect(r).toEqual({ strict: "error", waited: "ready" });
  await expect(page.locator("#waited")).toContainText("NVDA");
});

test("runs the Python workspace and submits trades", async ({ page }) => {
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const count = page.locator(".metrics article").first().locator("strong");
  await expect(count).not.toHaveText("0");

  await page.getByLabel("Symbol").fill("NVDA");
  await page.getByLabel("Quantity").fill("75");
  await page.getByRole("button", { name: "Add trade" }).click();
  await expect(page.locator(".order-status")).toContainText(
    "Added 75 NVDA shares",
  );
});

test("re-dispatches viewer events from the panel", async ({ page }) => {
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    const panel = document.querySelector("perspective-panel");
    // perspective's own events don't bubble; they arrive only via the panel's re-dispatch
    const seen = [];
    document.addEventListener("perspective-toggle-settings", (event) =>
      seen.push(event.detail),
    );
    const fired = new Promise((resolve, reject) => {
      panel.addEventListener("perspective-toggle-settings", resolve, {
        once: true,
      });
      setTimeout(
        () => reject(new Error("no perspective-toggle-settings within 20s")),
        20000,
      );
    });
    panel.viewer.toggleConfig();
    await fired;
    return seen;
  });
  expect(r).toEqual([true]);
});

test("mirrors client-server tables into the server's worker with the configured index", async ({
  page,
}) => {
  test.setTimeout(120_000); // local engine boot (worker + wasm self-extraction) is slow cold
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    const layout = (name) => ({
      layout: { type: "tab-layout", tabs: [name] },
      panels: {
        [name]: {
          table: "trades",
          plugin: "Datagrid",
          columns: ["symbol", "price"],
        },
      },
    });
    const make = (config) => {
      const panel = document.createElement("perspective-panel");
      panel.style.cssText = "display:block;width:600px;height:300px";
      panel.config = config;
      document.body.appendChild(panel);
      return panel;
    };
    const mirrored = make({
      ws_url: "/perspective",
      tables: [
        { name: "trades", architecture: "client-server", index: "symbol" },
      ],
      workspace: layout("mirrored"),
    });
    const direct = make({
      ws_url: "/perspective",
      tables: ["trades"],
      workspace: layout("direct"),
    });
    const size = async (panel) => {
      // restore re-keys panels to generated ids and binds tables asynchronously; poll the
      // active panel with wait:false (wait:true hangs on the pre-restore empty panel)
      let last;
      for (let i = 0; i < 60; i++) {
        try {
          const table = await panel.viewer.getTable({ wait: false });
          return await table.size();
        } catch (error) {
          last = String(error);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      throw new Error(`table never bound: ${last}`);
    };
    const sizes = {
      mirrored: await size(mirrored),
      direct: await size(direct),
    };
    // the example appends a trade every 1.5s; each row delta the mirror forwards moves the local
    // copy's highest id on
    const lastId = async () => {
      const view = await (
        await mirrored.viewer.getTable({ wait: false })
      ).view({ columns: ["id"] });
      const { id } = await view.to_columns();
      await view.delete();
      return Math.max(...id);
    };
    const firstId = await lastId();
    let laterId = firstId;
    for (let i = 0; i < 20 && laterId === firstId; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      laterId = await lastId();
    }
    return { ...sizes, firstId, laterId };
  });
  // the panel drew from the indexed mirror, not the server's table: one row per symbol
  expect(r.mirrored).toBe(5);
  // the plain-server panel still sees every trade on the websocket table
  expect(r.direct).toBeGreaterThanOrEqual(80);
  // and the local copy keeps following the server
  expect(r.laterId).toBeGreaterThan(r.firstId);
});

test("the inner viewer fills the panel", async ({ page }) => {
  await page.goto("http://127.0.0.1:8015");
  const panel = page.locator("perspective-panel");
  await expect(panel).toBeVisible();
  // perspective-viewer has no intrinsic height; without the panel sizing it, the
  // workspace builds but renders as a 0-height blank
  const sizes = await page.evaluate(() => {
    const panel = document.querySelector("perspective-panel");
    const viewer = panel.querySelector("perspective-viewer");
    return { panel: panel.clientHeight, viewer: viewer.offsetHeight };
  });
  expect(sizes.panel).toBeGreaterThan(0);
  expect(sizes.viewer).toBe(sizes.panel);
});

test("a closed-sidebar layout restore leaves the settings attribute unset", async ({
  page,
}) => {
  // the attribute makes the datagrid render per-column Edit buttons and eat the first settings click
  await page.goto("http://127.0.0.1:8015");
  const panel = page.locator("perspective-panel");
  await expect(panel).toBeVisible();
  await page.waitForFunction(async () => {
    try {
      const table = await document
        .querySelector("perspective-panel")
        .viewer.getTable({ wait: false });
      return (await table.size()) >= 0;
    } catch {
      return false;
    }
  });
  await expect(panel.locator("perspective-viewer")).not.toHaveAttribute(
    "settings",
  );
});

test("restores chart plugins alongside the datagrid", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    const requested = ["Datagrid", "X Bar", "Treemap"];
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:900px;height:300px";
    panel.config = {
      ws_url: "/perspective",
      tables: ["trades"],
      workspace: {
        layout: { type: "tab-layout", tabs: ["grid", "bar", "tree"] },
        panels: {
          grid: {
            table: "trades",
            plugin: "Datagrid",
            columns: ["symbol", "price"],
          },
          bar: {
            table: "trades",
            plugin: "X Bar",
            group_by: ["symbol"],
            columns: ["price"],
          },
          tree: {
            table: "trades",
            plugin: "Treemap",
            group_by: ["symbol"],
            columns: ["quantity", "price"],
          },
        },
      },
    };
    document.body.appendChild(panel);
    const plugins = async () => {
      const token = await panel.saveWorkspace();
      return Object.values(token.panels ?? {})
        .map((p) => p.plugin)
        .sort();
    };
    let saved = await plugins();
    for (let i = 0; i < 60 && saved.length !== 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      saved = await plugins();
    }
    return { saved, requested: requested.sort() };
  });
  expect(r.saved).toEqual(r.requested); // no Datagrid fallback: chart plugins registered
});

test("fires perspective-ready once and perspective-error on failure", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    const seen = { ready: 0, error: 0 };
    const layout = (tabs) => ({
      layout: { type: "tab-layout", tabs: Object.keys(tabs) },
      panels: tabs,
    });
    const good = document.createElement("perspective-panel");
    // count at document level (bubbling proof) but scope to the test panels — the
    // page's own panel also fires perspective-ready with this bundle
    document.addEventListener("perspective-ready", (event) => {
      if (event.target === good) seen.ready++;
    });
    document.addEventListener("perspective-error", () => seen.error++);
    good.style.cssText = "display:block;width:600px;height:300px";
    good.config = {
      ws_url: "/perspective",
      tables: ["trades"],
      workspace: layout({
        one: { table: "trades", plugin: "Datagrid", columns: ["symbol"] },
      }),
    };
    const readyOnce = new Promise((resolve, reject) => {
      good.addEventListener("perspective-ready", resolve, { once: true });
      setTimeout(() => reject(new Error("no perspective-ready in 30s")), 30000);
    });
    document.body.appendChild(good);
    await readyOnce;
    // a later config change must not re-fire ready
    good.config = {
      ...good.config,
      workspace: layout({
        two: { table: "trades", plugin: "Datagrid", columns: ["price"] },
      }),
    };
    await good.saveWorkspace(); // drain the queue
    const bad = document.createElement("perspective-panel");
    bad.config = { ws_url: "/does-not-exist", ws_name: "missing" };
    const errored = new Promise((resolve, reject) => {
      bad.addEventListener("perspective-error", resolve, { once: true });
      setTimeout(() => reject(new Error("no perspective-error in 30s")), 30000);
    });
    document.body.appendChild(bad);
    await errored;
    return seen;
  });
  expect(r.ready).toBe(1); // one-shot, bubbled to document
  expect(r.error).toBeGreaterThanOrEqual(1);
});

test("two panels on one server share a single websocket connection", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // each panel used to open its own client, so a workspace of N panels on one server paid for N
  // connections and N engines
  const sockets = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  await page.goto("/dist/index.html");
  await page.evaluate(() => {
    for (const id of ["one", "two"]) {
      const panel = document.createElement("perspective-panel");
      panel.id = id;
      panel.style.cssText = "display:block;width:400px;height:200px";
      panel.config = {
        ws_url: "ws://127.0.0.1:8015/perspective",
        tables: ["trades"],
        workspace: {
          layout: { type: "tab-layout", tabs: ["t"] },
          panels: { t: { table: "trades", plugin: "Datagrid" } },
        },
      };
      document.body.appendChild(panel);
    }
  });
  await expect(page.locator("perspective-viewer-datagrid")).toHaveCount(2, {
    timeout: 60000,
  });
  expect(sockets.filter((url) => url.includes("/perspective"))).toHaveLength(1);
});

test("a second server on the page needs its own ws_name", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    await customElements.whenDefined("perspective-panel");
    // the page's own panel is on `/perspective`, as the client `server`
    const second = "ws://127.0.0.1:8015/perspective?second";
    const mount = (config) => {
      const panel = document.createElement("perspective-panel");
      panel.style.cssText = "display:block;width:400px;height:200px";
      const settled = new Promise((resolve) => {
        panel.addEventListener("perspective-ready", () => resolve("ready"), {
          once: true,
        });
        panel.addEventListener(
          "perspective-error",
          (event) => resolve(String(event.detail)),
          { once: true },
        );
      });
      panel.config = {
        ws_url: second,
        workspace: {
          layout: { type: "tab-layout", tabs: ["trades"] },
          panels: { trades: { table: "trades" } },
        },
        ...config,
      };
      document.body.appendChild(panel);
      return settled;
    };
    const unnamed = await mount({});
    const named = await mount({ ws_name: "second" });
    const names = [];
    for (const panel of [
      document.querySelector("#market-grid"),
      document.body.lastElementChild,
    ])
      names.push((await panel.viewer.getClient()).get_name());
    return { unnamed, named, names };
  });
  expect(r.unnamed).toContain(
    'config.ws_name: "server" is already the client for ws://127.0.0.1:8015/perspective',
  );
  expect(r.named).toBe("ready");
  expect(r.names).toEqual(["server", "second"]);
});

test("toggleWorkspaceConfig passes through and its event re-dispatches from the panel", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  const r = await page.evaluate(async () => {
    const worker = await window.psp.worker();
    await worker.table([{ id: 1 }], { name: "drawer" });
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.config = {};
    const ready = new Promise((resolve, reject) => {
      panel.addEventListener("perspective-ready", resolve, { once: true });
      panel.addEventListener("perspective-error", reject, { once: true });
    });
    document.body.append(panel);
    await panel.load(worker);
    await ready;
    const seen = [];
    // the viewer's event does not bubble; the document hears only the panel's copy
    document.addEventListener(
      "perspective-toggle-workspace-settings",
      (event) => seen.push([event.target === panel, event.detail]),
    );
    await panel.toggleWorkspaceConfig(true);
    await panel.toggleWorkspaceConfig(false);
    return seen;
  });
  expect(r).toEqual([
    [true, true],
    [true, false],
  ]);
});

test("a stored workspace with unknown keys is rejected by the config setter", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const worker = await window.psp.worker();
    await worker.table([{ id: 1 }], { name: "unknown-keys" });
    const panel = document.createElement("perspective-panel");
    panel.config = {};
    document.body.append(panel);
    await panel.load(worker);
    const errors = [];
    panel.addEventListener("perspective-error", (event) =>
      errors.push(String(event.detail)),
    );
    let rejected;
    try {
      panel.config = {
        workspace: {
          layout: { type: "tab-layout", tabs: ["main"] },
          panels: { main: { table: "unknown-keys", bogus: true } },
        },
      };
    } catch (error) {
      rejected = error.message;
    }
    await panel.saveWorkspace().catch(() => {});
    return { rejected, errors, config: panel.config };
  });
  // Perspective's schema check runs in the setter, so the viewer is never asked
  expect(result.rejected).toContain(
    "config.workspace: migrated config is invalid",
  );
  expect(result.rejected).toContain("Unknown config keys");
  expect(result.errors).toEqual([]);
  expect(result.config).toEqual({});
});

test("config.workspace.active is the open sidebar, and a workspace without it closes the sidebar", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const worker = await window.psp.worker();
    await worker.table([{ id: 1 }], { name: "sidebar" });
    const workspace = {
      layout: { type: "tab-layout", tabs: ["a", "b"] },
      panels: { a: { table: "sidebar" }, b: { table: "sidebar" } },
    };
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:900px;height:300px";
    const states = [];
    const apply = async (workspace) => {
      panel.config = { workspace };
      const saved = await panel.saveWorkspace();
      states.push([saved.active, panel.viewer.hasAttribute("settings")]);
    };
    document.body.append(panel);
    await panel.load(worker);
    await apply(workspace);
    await apply({ ...workspace, active: "b" });
    await apply(workspace);
    // opened by the user, so only the viewer knows
    await panel.toggleConfig(true);
    await apply({ ...workspace, masters: [] });
    let error;
    try {
      panel.settings = true;
    } catch (thrown) {
      error = thrown.message;
    }
    return { states, error };
  });
  expect(result.states).toEqual([
    [undefined, false],
    ["b", true],
    [undefined, false],
    [undefined, false],
  ]);
  expect(result.error).toContain(
    "settings was removed; name the panel whose sidebar is open in config.workspace.active",
  );
});
