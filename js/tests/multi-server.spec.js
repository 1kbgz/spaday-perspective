import { expect, test } from "@playwright/test";

const trades = "ws://127.0.0.1:8015/perspective";
const positions = "ws://127.0.0.1:8016/perspective";

async function setup(page) {
  await page.goto("/dist/index.html");
  await page.evaluate(
    async ({ trades, positions }) => {
      await customElements.whenDefined("perspective-panel");
      const engine = globalThis.__spadayPerspective;
      const panel = document.createElement("perspective-panel");
      panel.style.cssText = "height:400px;width:800px";
      const state = { ready: 0, errors: [] };
      panel.addEventListener("perspective-ready", () => state.ready++);
      panel.addEventListener("perspective-error", ({ detail }) =>
        state.errors.push(detail.ws_url),
      );
      const config = {
        ws_url: trades,
        tables: ["trades", { name: "positions", ws_url: positions }],
        workspace: {
          layout: { type: "tab-layout", tabs: ["a", "b"] },
          panels: { a: { table: "trades" }, b: { table: "positions" } },
        },
      };
      const bound = async (id) =>
        (await panel.viewer.getClient({ panel: id, wait: false })).get_name();
      const mount = (config) => {
        panel.config = config;
        document.body.append(panel);
      };
      window.multi = {
        panel,
        state,
        config,
        mount,
        bound,
        engine,
        trades,
        positions,
      };
    },
    { trades, positions },
  );
}

test("a workspace routes tables and replicas to their servers and restores by name", async ({
  page,
}) => {
  const sockets = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  await setup(page);
  const result = await page.evaluate(async () => {
    const { panel, state, mount, config, engine, positions, trades, bound } =
      window.multi;
    const extra = {
      name: "positions",
      ws_url: positions,
      architecture: "client-server",
    };
    const tables = ["trades", extra, { name: "other", ws_url: positions }];
    mount({ ...config, tables });
    const saved = await panel.saveWorkspace();
    const source = await engine.client(positions);
    const mirror = await engine.mirror(positions);
    const client = await engine.client(trades);
    const expected = [client.get_name(), mirror.get_name()];
    const initial = [await bound("a"), await bound("b")];
    const size = await (await mirror.open_table("positions")).size();
    await panel.closeTablePanels("positions");
    await panel.openTablePanel("positions");
    const reopened = await bound("channel:positions");
    panel.config = {
      ...config,
      tables: tables.toReversed(),
      workspace: JSON.stringify(saved),
    };
    await panel.saveWorkspace();
    const restored = [await bound("a"), await bound("b")];
    panel.config = { ...config, workspace: JSON.stringify(saved) };
    await panel.saveWorkspace();
    return {
      state,
      expected,
      initial,
      size,
      reopened,
      restored,
      direct: await bound("b"),
      server: source.get_name(),
    };
  });
  expect(result.state).toEqual({ ready: 1, errors: [] });
  expect(result.initial).toEqual(result.expected);
  expect(result.size).toBe(3);
  expect(result.reopened).toBe(result.expected[1]);
  expect(result.restored).toEqual(result.expected);
  expect(result.direct).toBe(result.server);
  expect(sockets.sort()).toEqual([trades, positions]);
});

for (const architecture of ["server", "client-server"]) {
  test(`refusal and later disconnect only retry the affected server (${architecture})`, async ({
    page,
  }) => {
    await page.addInitScript((url) => {
      window.refuse = true;
      window.WebSocket = class extends WebSocket {
        constructor(endpoint, ...args) {
          const affected = String(endpoint) === url;
          super(
            affected && window.refuse ? url + "-missing" : endpoint,
            ...args,
          );
          if (affected) window.secondary = this;
        }
      };
    }, positions);
    const sockets = [];
    page.on("websocket", (ws) => sockets.push(ws.url()));
    await setup(page);
    await page.evaluate(async (architecture) => {
      const { panel, mount, config, engine, trades, positions } = window.multi;
      window.partial = [];
      panel.addEventListener("perspective-partial-ready", ({ detail }) =>
        window.partial.push(detail.failed_urls),
      );
      // Even when the first server also hosts this name, the second must supply the rows.
      const name = "collision-" + crypto.randomUUID();
      const other = await engine.client(positions + "?seed", "seed");
      const source = await other.table([{ id: 1 }], { name, index: "id" });
      await (await engine.client(trades)).table([{ id: 2 }], { name });
      window.multi.source = source;
      config.tables[1] = { name, ws_url: positions, architecture };
      config.workspace.panels.b = { table: name };
      mount(config);
    }, architecture);
    await expect
      .poll(() => page.evaluate(() => window.multi.state.errors[0]))
      .toBe(positions);
    const visible = () =>
      page.evaluate(async () =>
        Object.keys(
          (await window.multi.panel.viewer.saveWorkspace()).panels ?? {},
        ).sort(),
      );
    await expect.poll(visible).toEqual(["a"]);
    expect(await page.evaluate(() => window.multi.state.ready)).toBe(0);
    expect(
      await page.evaluate(
        async () => (await window.multi.panel.saveWorkspace()).layout.tabs,
      ),
    ).toEqual(["a", "b"]);
    await page.evaluate(async () => {
      await window.multi.panel.restorePanel("a", { columns: ["symbol"] });
      window.refuse = false;
    });
    await expect
      .poll(() => page.evaluate(() => window.multi.state.ready), {
        timeout: 15000,
      })
      .toBe(1);
    await expect.poll(visible).toEqual(["a", "b"]);
    const rows = () =>
      page.evaluate(async () =>
        (await window.multi.panel.viewer.getView({ panel: "b" })).to_json(),
      );
    expect(await rows()).toEqual([{ id: 1 }]);
    await page.evaluate(() => {
      window.refuse = true;
      window.secondary.close();
    });
    await expect.poll(visible).toEqual(["a"]);
    await page.evaluate(async () => {
      await window.multi.source.update([{ id: 3 }]);
      window.refuse = false;
    });
    await expect.poll(visible, { timeout: 15000 }).toEqual(["a", "b"]);
    await expect.poll(rows).toEqual([{ id: 1 }, { id: 3 }]);
    await page.evaluate(() => window.multi.source.update([{ id: 4 }]));
    await expect.poll(rows).toEqual([{ id: 1 }, { id: 3 }, { id: 4 }]);
    const result = await page.evaluate(async () => {
      const { state, panel } = window.multi;
      return { state, columns: (await panel.saveWorkspace()).panels.a.columns };
    });
    expect(result.state.ready).toBe(1);
    expect(await page.evaluate(() => window.partial)).toEqual([[positions]]);
    expect(result.columns).toEqual(["symbol"]);
    expect(result.state.errors.every((url) => url === positions)).toBe(true);
    expect(sockets.filter((url) => url === trades)).toHaveLength(1);
  });
}

test("moving a table between servers rebinds the existing layout", async ({
  page,
}) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { mount, panel, engine, trades, positions, state } = window.multi;
    const name = crypto.randomUUID();
    const sources = await Promise.all([
      engine.client(trades),
      engine.client(positions, "private"),
    ]);
    for (const [id, source] of sources.entries())
      await source.table([{ id }], { name });
    const workspace = {
      layout: { type: "tab-layout", tabs: ["rows"] },
      panels: { rows: { table: name } },
    };
    const rows = async () => {
      await panel.saveWorkspace();
      return (await panel.viewer.getView({ panel: "rows" })).to_json();
    };
    mount({ tables: [{ name, ws_url: positions }], workspace });
    const first = await rows();
    const saved = await panel.saveWorkspace();
    panel.config = { ws_url: trades, tables: [name], workspace };
    const second = await rows();
    panel.config = { ...panel.config, workspace: saved };
    const third = await rows();
    return { first, second, third, state };
  });
  expect(result).toEqual({
    first: [{ id: 1 }],
    second: [{ id: 0 }],
    third: [{ id: 0 }],
    state: { ready: 1, errors: [] },
  });
});

test("a refused default server leaves the other server's tabs editable", async ({
  page,
}) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { mount, config, panel, state, trades } = window.multi;
    mount({ ...config, ws_url: trades + "-missing" });
    const first = await panel.saveWorkspace();
    const visible = Object.keys((await panel.viewer.saveWorkspace()).panels);
    await panel.closeTablePanels("positions");
    const closed = await panel.saveWorkspace();
    await panel.openTablePanel("positions");
    const reopened = await panel.saveWorkspace();
    await panel.closeTablePanels("positions");
    const id = await panel.showTable("positions");
    const shown = await panel.saveWorkspace();
    panel.config = {
      tables: [config.tables[1]],
      workspace: {
        layout: { type: "tab-layout", tabs: [id] },
        panels: { [id]: { table: "positions" } },
      },
    };
    await panel.saveWorkspace();
    return {
      first: first.layout.tabs,
      visible,
      closed: closed.layout.tabs,
      reopened: reopened.layout.tabs,
      shown: shown.layout.tabs,
      state,
    };
  });
  expect(result.visible).toEqual(["b"]);
  expect(result.first).toEqual(["a", "b"]);
  expect(result.closed).toEqual(["a"]);
  expect(result.reopened).toEqual(["a", "channel:positions"]);
  expect(result.shown).toEqual(result.reopened);
  expect(result.state.ready).toEqual(1);
  expect(result.state.errors[0]).toBe(trades + "-missing");
});

test("Python routes serve shared positions and a different orders replica for each session", async ({
  browser,
}) => {
  const url = "http://127.0.0.1:8016";
  const read = async (session) => {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ url, name: "session", value: session }]);
      const page = await context.newPage();
      await page.goto(url + "/accounts/");
      return await page.locator("#accounts").evaluate(async (panel) => {
        await customElements.whenDefined("perspective-panel");
        await panel.saveWorkspace();
        const view = (id) => panel.viewer.getView({ panel: id });
        return {
          shared: await (await view("positions")).num_rows(),
          private: await (await view("orders")).to_json(),
        };
      });
    } finally {
      await context.close();
    }
  };
  expect(await Promise.all([read("s1"), read("s2")])).toEqual([
    { shared: 3, private: [{ owner: "Alice" }] },
    { shared: 3, private: [{ owner: "Bob" }] },
  ]);
});

test("a close while Perspective creates the client retries without losing its name", async ({
  page,
}) => {
  await page.addInitScript((url) => {
    window.WebSocket = class extends WebSocket {
      constructor(endpoint, ...args) {
        super(endpoint, ...args);
        if (String(endpoint) === url) window.secondary = this;
      }
    };
  }, positions);
  await setup(page);
  await page.evaluate(async () => {
    const { mount, config, engine, trades } = window.multi;
    await engine.client(trades);
    const { default: perspective } = await import("@perspective-dev/client");
    const make = perspective.make_client;
    perspective.make_client = async (...args) => {
      perspective.make_client = make;
      const closed = new Promise((resolve) =>
        window.secondary.addEventListener("close", resolve, { once: true }),
      );
      window.secondary.close();
      await closed;
      return make(...args);
    };
    mount(config);
  });
  await expect
    .poll(() => page.evaluate(() => window.multi.state), { timeout: 6000 })
    .toEqual({ ready: 1, errors: [positions] });
  expect(
    await page.evaluate(async () =>
      (await window.multi.panel.viewer.getView({ panel: "b" })).num_rows(),
    ),
  ).toBe(3);
});

test("a policy denial is reported once and only shared tabs become usable", async ({
  page,
}) => {
  const url = "ws://127.0.0.1:8016/mine";
  await page.clock.install();
  const attempts = [];
  page.on("websocket", (ws) => {
    if (ws.url() === url) attempts.push(url);
  });
  await page.addInitScript(() => {
    window.events = [];
    document.addEventListener("perspective-error", ({ detail }) =>
      window.events.push({ code: detail.code, url: detail.ws_url }),
    );
    document.addEventListener("perspective-partial-ready", ({ detail }) =>
      window.events.push({ partial: detail.failed_urls }),
    );
    document.addEventListener("perspective-ready", () =>
      window.events.push("ready"),
    );
  });
  await page.goto("http://127.0.0.1:8016/accounts/");
  await expect
    .poll(() => page.evaluate(() => window.events))
    .toEqual([{ code: 1008, url }, { partial: [url] }]);
  const result = await page.locator("#accounts").evaluate(async (panel) => {
    const saved = await panel.saveWorkspace();
    panel.config = { ...panel.config, workspace: saved };
    await panel.saveWorkspace();
    return {
      saved: saved.layout.tabs,
      live: (await panel.viewer.saveWorkspace()).layout.tabs,
    };
  });
  expect(result).toEqual({
    saved: ["positions", "orders"],
    live: ["positions"],
  });
  // Advance beyond the longest retry interval.
  await page.clock.fastForward(31_000);
  expect(attempts).toHaveLength(1);
  expect(await page.evaluate(() => window.events)).toEqual([
    { code: 1008, url },
    { partial: [url] },
  ]);

  // Re-adding the URL after a login is an explicit new attempt.
  await page
    .context()
    .addCookies([
      { url: "http://127.0.0.1:8016", name: "session", value: "s1" },
    ]);
  const orders = await page.locator("#accounts").evaluate(async (panel) => {
    const original = panel.config;
    panel.config = {
      tables: [original.tables[0]],
      workspace: {
        layout: { type: "tab-layout", tabs: ["positions"] },
        panels: { positions: { table: "positions" } },
      },
    };
    await panel.saveWorkspace();
    panel.config = original;
    await panel.saveWorkspace();
    return (await panel.viewer.getView({ panel: "orders" })).to_json();
  });
  expect(orders).toEqual([{ owner: "Alice" }]);
  expect(attempts).toHaveLength(2);
});

test("a denied direct table never signals full readiness", async ({ page }) => {
  await setup(page);
  const url = "ws://127.0.0.1:8016/mine";
  await page.evaluate((url) => {
    const { config, mount, panel } = window.multi;
    window.partials = [];
    panel.addEventListener("perspective-partial-ready", ({ detail }) =>
      window.partials.push(detail.failed_urls),
    );
    config.tables[1] = { name: "orders", ws_url: url };
    config.workspace.panels.b.table = "orders";
    mount(config);
  }, url);
  await expect
    .poll(() => page.evaluate(() => window.partials))
    .toEqual([[url]]);
  expect(await page.evaluate(() => window.multi.state)).toEqual({
    ready: 0,
    errors: [url],
  });
});
