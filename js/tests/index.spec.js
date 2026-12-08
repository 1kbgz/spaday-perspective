import { expect, test } from "@playwright/test";

test("registers a themed Perspective viewer without connecting eagerly", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  await page.evaluate(() => {
    const panel = document.createElement("perspective-panel");
    panel.theme = "dark";
    document.body.appendChild(panel);
  });

  await expect(page.locator("perspective-panel")).toHaveJSProperty(
    "theme",
    "Pro Dark",
  );
  // Perspective 5: the viewer IS the multi-panel workspace element, and theme is
  // viewer config (applied via restore), not an attribute
  await expect(
    page.locator("perspective-panel perspective-viewer"),
  ).toBeAttached();
});

test("loads named tables from the shared in-browser worker", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/dist/index.html");
  const size = await page.evaluate(async () => {
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ symbol: "NVDA", price: 181.46 }], {
      name: "browser-trades",
    });
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.config = {
      local: true,
      layout: {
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
    await new Promise((resolve, reject) => {
      panel.addEventListener("perspective-ready", resolve, { once: true });
      panel.addEventListener("perspective-error", reject, { once: true });
    });
    return (await panel.viewer.getTable({ wait: false })).size();
  });

  expect(size).toBe(1);
  await expect(page.locator("perspective-panel")).toContainText("NVDA");
});

test("the panel is defined only once the viewer is, and takes over earlier properties", async ({
  page,
}) => {
  // hold the viewer's module back so the page mounts and calls well before it arrives
  await page.route("**/perspective-viewer.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  });
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.theme = "dark";
    panel.config = { local: true };
    document.body.append(panel);
    const before = {
      panel: !!customElements.get("perspective-panel"),
      method: typeof panel.setCommandSchema,
    };
    await customElements.whenDefined("perspective-panel");
    return {
      before,
      viewer: !!customElements.get("perspective-viewer"),
      inner: typeof panel.viewer.setCommandSchema,
      theme: panel.theme,
      config: panel.config,
      own: Object.keys(panel),
    };
  });
  expect(result).toEqual({
    before: { panel: false, method: "undefined" },
    viewer: true,
    inner: "function",
    theme: "Pro Dark",
    config: expect.objectContaining({ local: true }),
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
      local: true,
      wait_for_table,
      layout: {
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
      return settled;
    };
    const strict = await mount("strict", config("never-created", false));
    const waited = await mount("waited", config("late-trades", true));
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ symbol: "NVDA" }], { name: "late-trades" });
    return { strict, waited };
  });
  expect(r).toEqual({ strict: "error", waited: "ready" });
  await expect(page.locator("#waited")).toContainText("NVDA");
});

test("an unthemed panel follows the wa-dark page mode until themed explicitly", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  await page.evaluate(() => {
    document.body.appendChild(document.createElement("perspective-panel"));
  });
  const panel = page.locator("perspective-panel");
  await expect(panel).toHaveJSProperty("theme", "Pro Light");

  await page.evaluate(() => document.documentElement.classList.add("wa-dark"));
  await expect(panel).toHaveJSProperty("theme", "Pro Dark");

  await page.evaluate(() =>
    document.documentElement.classList.remove("wa-dark"),
  );
  await expect(panel).toHaveJSProperty("theme", "Pro Light");

  // an explicit theme takes over: later mode flips no longer apply
  await page.evaluate(() => {
    document.querySelector("perspective-panel").theme = "dark";
    document.documentElement.classList.remove("wa-dark");
  });
  await expect(panel).toHaveJSProperty("theme", "Pro Dark");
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

test("re-dispatches viewer events and drives element options from props", async ({
  page,
}) => {
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    const panel = document.querySelector("perspective-panel");
    // the settings prop drives toggleConfig(force) through the queue; the saved workspace
    // token reflects it (`active` present iff the sidebar is open) and is workspace-shaped
    panel.settings = false;
    const closed = await panel.save(); // save() awaits the queue, then saveWorkspace()
    panel.settings = true;
    const opened = await panel.save();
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
    panel.viewer.toggleConfig(); // the no-arg toggle emits the event (the force form does not in 5.2)
    await fired;
    return {
      seen: seen.length,
      panels: "panels" in closed,
      closedActive: "active" in closed,
      openedActive: "active" in opened,
    };
  });
  expect(r.seen).toBeGreaterThan(0);
  expect(r.panels).toBe(true);
  expect(r.closedActive).toBe(false);
  expect(r.openedActive).toBe(true);
});

test("mirrors client-server tables into the server's worker with the configured index", async ({
  page,
}) => {
  test.setTimeout(120_000); // local engine boot (worker + wasm self-extraction) is slow cold
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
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
      layout: layout("mirrored"),
    });
    const direct = make({
      ws_url: "/perspective",
      tables: ["trades"],
      layout: layout("direct"),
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

test("a pre-load theme does not error the config-update dispatch", async ({
  page,
}) => {
  // spaday applies the theme prop before config, so the panel used to call
  // viewer.restore({theme}) on the empty element — creating a deferred panel with
  // no `table`, whose perspective-config-update dispatch logs
  // "[config-update dispatch] Panel has no `table`"
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  // wait until the workspace is actually bound (past the load/restore window)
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
  await page.waitForTimeout(1000);
  expect(errors.filter((e) => e.includes("Panel has no"))).toEqual([]);
});

test("a closed-sidebar layout restore leaves the settings attribute unset", async ({
  page,
}) => {
  // Perspective 5.2's forced no-op settings toggle (restoreWorkspace with no
  // `active`) flips the persisted flag + host `settings` attribute, making the
  // datagrid render per-column Edit buttons and eat the first settings click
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

test("theme applies to every panel, not just the active one", async ({
  page,
}) => {
  // Perspective 5 records a concrete theme per panel at creation and a bare
  // restore({theme}) restyles only the ACTIVE panel — unthemed background panels
  // would render the registry default (light) forever. save() is no witness (it
  // falls back to the element-level selected theme), so assert the RENDERED
  // background of every panel's datagrid.
  await page.goto("/dist/index.html");
  await page.evaluate(() => {
    const layout = {
      layout: { type: "tab-layout", tabs: ["a", "b"] },
      panels: {
        a: { table: "trades", plugin: "Datagrid" },
        b: { table: "trades", plugin: "Datagrid" },
      },
    };
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.theme = "dark";
    panel.config = {
      ws_url: "ws://127.0.0.1:8015/perspective",
      tables: ["trades"],
      layout,
    };
    document.body.appendChild(panel);
  });
  const grids = page.locator("perspective-viewer-datagrid");
  await expect(grids).toHaveCount(2, { timeout: 30000 });
  const backgrounds = async () =>
    page.evaluate(() =>
      [...document.querySelectorAll("perspective-viewer-datagrid")].map(
        (g) => getComputedStyle(g).backgroundColor,
      ),
    );
  await expect(async () => {
    const dark = await backgrounds();
    expect(dark[0]).toBe(dark[1]);
    expect(dark[0]).not.toBe("rgb(255, 255, 255)");
  }).toPass({ timeout: 15000 });
  await page.evaluate(() => {
    document.querySelector("perspective-panel").theme = "light";
  });
  await expect(async () => {
    const light = await backgrounds();
    expect(light[0]).toBe(light[1]);
    expect(light[0]).toBe("rgb(255, 255, 255)");
  }).toPass({ timeout: 15000 });
});

test("stamps the theme onto every panel of a multi-panel workspace", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    const panels = Object.fromEntries(
      ["a", "b", "c"].map((name) => [
        name,
        { table: "trades", plugin: "Datagrid", columns: ["symbol", "price"] },
      ]),
    );
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:900px;height:300px";
    panel.config = {
      ws_url: "/perspective",
      tables: ["trades"],
      layout: { layout: { type: "tab-layout", tabs: ["a", "b", "c"] }, panels },
    };
    document.body.appendChild(panel);
    const themes = async () => {
      const token = await panel.save(); // drains the queue first
      return Object.values(token.panels ?? {}).map((p) => p.theme);
    };
    // wait for the initial workspace (3 panels) to settle
    for (let i = 0; i < 60 && (await themes()).length !== 3; i++)
      await new Promise((resolve) => setTimeout(resolve, 500));
    panel.theme = "dark"; // concurrent per-panel restores, live tables still streaming
    // immediately queue a layout replacement behind the theme work
    panel.config = {
      ...panel.config,
      layout: { layout: { type: "tab-layout", tabs: ["a", "b"] }, panels },
    };
    let saved = await themes();
    for (let i = 0; i < 60 && saved.length !== 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      saved = await themes();
    }
    return saved;
  });
  expect(r.length).toBe(2); // the queued layout replacement landed after the theme work
  for (const theme of r) expect(theme).toBe("Pro Dark");
});

test("restores chart plugins alongside the datagrid", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
    const requested = ["Datagrid", "X Bar", "Treemap"];
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:900px;height:300px";
    panel.config = {
      ws_url: "/perspective",
      tables: ["trades"],
      layout: {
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
      const token = await panel.save();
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
      layout: layout({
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
      layout: layout({
        two: { table: "trades", plugin: "Datagrid", columns: ["price"] },
      }),
    };
    await good.save(); // drain the queue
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

test("survives another bundle registering shared engines first", async ({
  page,
}) => {
  await page.goto("http://127.0.0.1:8015");
  const r = await page.evaluate(async () => {
    // simulate spaday-regular-layout / spaday-regular-table having won the registration
    // race for the engines this bundle also registers; the rig carries the page's import map,
    // which the bundle's own Perspective imports resolve through
    const rig = document.createElement("iframe");
    rig.srcdoc = document.querySelector('script[type="importmap"]').outerHTML;
    await new Promise((resolve) => {
      rig.onload = resolve;
      document.body.appendChild(rig);
    });
    const win = rig.contentWindow;
    const errors = [];
    win.addEventListener("error", (e) => errors.push(String(e.message)));
    win.addEventListener("unhandledrejection", (e) =>
      errors.push(String(e.reason)),
    );
    for (const tag of [
      "regular-layout",
      "regular-layout-frame",
      "regular-layout-tab",
      "regular-table",
    ]) {
      win.customElements.define(tag, class extends win.HTMLElement {});
    }
    let imported = true;
    try {
      await win.eval(
        `import("${location.origin}/components/perspective/cdn/index.js")`,
      );
    } catch (error) {
      imported = false;
      errors.push(String(error));
    }
    // the viewer and its plugins load after the bundle itself, and the guard stays up until they have
    const restored = () =>
      String(win.customElements.define).includes("native code");
    const deadline = Date.now() + 30_000;
    while (!restored() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // the panel is defined last, once the viewer it wraps is
    const panelDefined = await Promise.race([
      win.customElements.whenDefined("perspective-panel").then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 30_000)),
    ]);
    return {
      imported,
      panelDefined,
      viewerDefined: !!win.customElements.get("perspective-viewer"),
      defineRestored: restored(),
      errors,
    };
  });
  expect(r.errors).toEqual([]);
  expect(r.imported).toBe(true); // the bundle no longer dies on duplicate defines
  expect(r.panelDefined).toBe(true); // defined once the viewer is, despite the rivals
  expect(r.viewerDefined).toBe(true); // and the engine's own modules survived the rivals too
  expect(r.defineRestored).toBe(true); // the guard did not leak past the upstream modules
  expect(r.errors).toEqual([]);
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
        layout: {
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

test("lends the same client and worker the panel itself uses", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/dist/index.html");
  const r = await page.evaluate(async () => {
    const url = "ws://127.0.0.1:8015/perspective";
    const lent = await globalThis.__spadayPerspective.client(url);
    const again = await globalThis.__spadayPerspective.client(url);
    const worker = await globalThis.__spadayPerspective.worker();
    const workerAgain = await globalThis.__spadayPerspective.worker();

    // a panel connecting to the same server must reuse that client, not open a second one
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:400px;height:200px";
    panel.config = { ws_url: url, tables: ["trades"] };
    document.body.appendChild(panel);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const afterPanel = await globalThis.__spadayPerspective.client(url);
    const mirror = await globalThis.__spadayPerspective.mirror(url);

    return {
      sameClient: lent === again,
      sameWorker: worker === workerAgain,
      sameMirror: mirror === (await globalThis.__spadayPerspective.mirror(url)),
      names: [lent.get_name(), mirror.get_name(), worker.get_name()],
      panelSharesIt: lent === afterPanel,
      version: globalThis.__spadayPerspective.version,
      // the borrower can actually use it
      tables: await lent.get_hosted_table_names(),
    };
  });
  expect(r.sameClient).toBe(true);
  expect(r.sameWorker).toBe(true);
  expect(r.sameMirror).toBe(true);
  // a panel config's `client` names one of these
  expect(r.names).toEqual(["server", "server-mirror", "local"]);
  expect(r.panelSharesIt).toBe(true);
  expect(r.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(r.tables).toContain("trades");
});

test("a second server on the page needs its own ws_name", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("http://127.0.0.1:8015");
  await expect(page.locator("perspective-panel")).toBeVisible();
  const r = await page.evaluate(async () => {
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
      panel.config = { ws_url: second, tables: ["trades"], ...config };
      document.body.appendChild(panel);
      return settled;
    };
    const unnamed = await mount({});
    const named = await mount({ ws_name: "second" });
    const engine = globalThis.__spadayPerspective;
    return {
      unnamed,
      named,
      names: [
        (await engine.client("/perspective")).get_name(),
        (await engine.client(second)).get_name(),
      ],
    };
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
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ id: 1 }], { name: "drawer" });
    const unconnected = await document
      .createElement("perspective-panel")
      .toggleWorkspaceConfig()
      .catch((error) => error.message);
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:600px;height:300px";
    panel.config = { local: true };
    const ready = new Promise((resolve, reject) => {
      panel.addEventListener("perspective-ready", resolve, { once: true });
      panel.addEventListener("perspective-error", reject, { once: true });
    });
    document.body.append(panel);
    await ready;
    const seen = [];
    // the viewer's event does not bubble; the document hears only the panel's copy
    document.addEventListener(
      "perspective-toggle-workspace-settings",
      (event) => seen.push([event.target === panel, event.detail]),
    );
    await panel.toggleWorkspaceConfig(true);
    await panel.toggleWorkspaceConfig(false);
    return { unconnected, seen };
  });
  expect(r.unconnected).toBe("Perspective panel is not connected");
  expect(r.seen).toEqual([
    [true, true],
    [true, false],
  ]);
});

test("starts no engine until something asks for one", async ({ page }) => {
  // a page using only the borrower must not pay for an engine it never touches, and neither must a
  // page that only loads the bundle
  const sockets = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  await page.goto("/dist/index.html");
  const exposed = await page.evaluate(
    () => typeof globalThis.__spadayPerspective?.client === "function",
  );
  expect(exposed).toBe(true);
  expect(sockets.filter((url) => url.includes("/perspective"))).toHaveLength(0);
});

test("warns, naming what it serves, when another copy registered its elements first", async ({
  page,
}) => {
  // the page keeps the first registration, so the loser says which elements are not its own
  const warnings = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  await page.addInitScript(() => {
    customElements.define("perspective-viewer", class extends HTMLElement {});
  });
  await page.goto("/dist/index.html");
  await expect
    .poll(() => warnings.find((text) => text.includes("<perspective-viewer>")))
    .toMatch(/ \d+\.\d+\.\d+\S*: another copy on the page already registered /);
  expect(
    warnings.find((text) => text.includes("<perspective-viewer>")),
  ).toContain("@perspective-dev/client ");
});

test("a stored layout with unknown keys is rejected by the config setter", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  await page.waitForFunction(() => !!globalThis.__spadayPerspective);
  const result = await page.evaluate(async () => {
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ id: 1 }], { name: "unknown-keys" });
    const panel = document.createElement("perspective-panel");
    panel.config = { local: true };
    document.body.append(panel);
    await new Promise((resolve) =>
      panel.addEventListener("perspective-ready", resolve, { once: true }),
    );
    const errors = [];
    panel.addEventListener("perspective-error", (event) =>
      errors.push(String(event.detail)),
    );
    let rejected;
    try {
      panel.config = {
        local: true,
        layout: {
          layout: { type: "tab-layout", tabs: ["main"] },
          panels: { main: { table: "unknown-keys", bogus: true } },
        },
      };
    } catch (error) {
      rejected = error.message;
    }
    await panel.save().catch(() => {});
    return { rejected, errors, config: panel.config };
  });
  // Perspective's schema check runs in the setter, so the viewer is never asked
  expect(result.rejected).toContain(
    "config.layout: migrated config is invalid",
  );
  expect(result.rejected).toContain("Unknown config keys");
  expect(result.errors).toEqual([]);
  expect(result.config).toEqual({ local: true });
});
