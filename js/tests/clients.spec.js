import { expect, test } from "./fixtures.js";

// `config.clients` is Perspective's own model: named clients, each loaded into the viewer, and a
// panel config's `client` to pick one. The servers are the example's and the tests' own.
const SERVERS = {
  market: "ws://127.0.0.1:8015/perspective",
  desk: "ws://127.0.0.1:8016/perspective",
};

async function setup(page) {
  await page.goto("/dist/index.html");
  await page.evaluate(async (servers) => {
    const { perspective } = await window.psp.bundle();
    await customElements.whenDefined("perspective-panel");
    // one table name on both servers, so only `client` tells the panels apart
    const name = `both-${crypto.randomUUID()}`;
    const sources = {};
    for (const [key, url] of Object.entries(servers)) {
      const client = await perspective.websocket(url);
      sources[key] = await client.table([{ id: 1, host: key }], {
        name,
        index: "id",
      });
    }
    const mount = (config) => {
      const panel = document.createElement("perspective-panel");
      panel.style.cssText = "display:block;width:800px;height:300px";
      const settled = new Promise((resolve) => {
        panel.addEventListener("perspective-ready", () => resolve("ready"));
        panel.addEventListener("perspective-error", (event) =>
          resolve(String(event.detail?.message ?? event.detail)),
        );
      });
      panel.config = config;
      document.body.append(panel);
      return { panel, settled };
    };
    const hosts = async (panel) => {
      const hosts = {};
      for (const id of (await panel.getPanelNames()).sort()) {
        const view = await panel.viewer.getView({ panel: id });
        hosts[id] = (await view.to_json()).map((row) => row.host).join();
      }
      return hosts;
    };
    const workspace = {
      layout: {
        type: "split-layout",
        orientation: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          { type: "tab-layout", tabs: ["a"] },
          { type: "tab-layout", tabs: ["b"] },
        ],
      },
      panels: {
        a: { table: name, client: "market" },
        b: { table: name, client: "desk" },
      },
    };
    window.clients = { name, sources, mount, hosts, workspace, servers };
  }, SERVERS);
}

test("panels draw from the clients they name, and a save restores them there", async ({
  page,
}) => {
  const sockets = [];
  await setup(page);
  page.on("websocket", (ws) => sockets.push(ws.url()));
  const result = await page.evaluate(async () => {
    const { mount, hosts, workspace, servers, name } = window.clients;
    const first = mount({ clients: servers, workspace });
    const settled = await first.settled;
    const added = await first.panel.addPanel({ table: name, client: "desk" });
    const drawn = await hosts(first.panel);
    const saved = await first.panel.saveWorkspace();
    const second = mount({
      clients: servers,
      workspace: JSON.stringify(saved),
    });
    await second.settled;
    return { settled, added, drawn, restored: await hosts(second.panel) };
  });
  expect(result.settled).toBe("ready");
  expect(result.drawn).toEqual({
    a: "market",
    b: "desk",
    [result.added]: "desk",
  });
  expect(result.restored).toEqual(result.drawn);
  // both panels share the page's two connections
  expect(sockets.sort()).toEqual(Object.values(SERVERS).sort());
});

test("a table is mirrored from the client it names", async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { mount, hosts, workspace, servers, name, sources } = window.clients;
    const { panel, settled } = mount({
      clients: servers,
      tables: [{ name, client: "desk", architecture: "client-server" }],
      workspace: {
        ...workspace,
        panels: { a: workspace.panels.a, b: { table: name } },
      },
    });
    const ready = await settled;
    const bound = async (id) =>
      (await panel.viewer.getClient({ panel: id })).get_name();
    const clients = [await bound("a"), await bound("b")];
    await sources.desk.update([{ id: 1, host: "desk updated" }]);
    for (let i = 0; i < 100; i++) {
      if ((await hosts(panel)).b === "desk updated") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { ready, clients, hosts: await hosts(panel) };
  });
  expect(result).toEqual({
    ready: "ready",
    clients: ["market", "desk-mirror"],
    hosts: { a: "market", b: "desk updated" },
  });
});

// Perspective would draw `b` from `market`, which hosts a table of that name too.
test("a client that cannot connect is an error, and no panel draws from another", async ({
  page,
}) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { mount, workspace, servers } = window.clients;
    const { panel, settled } = mount({
      clients: { ...servers, desk: "ws://127.0.0.1:8016/missing" },
      workspace,
    });
    return { settled: await settled, panels: await panel.getPanelNames() };
  });
  expect(result.settled).not.toBe("ready");
  expect(result.panels).toEqual([]);
});

test("a client name means one server on a page", async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { mount, workspace, servers } = window.clients;
    await mount({ clients: servers, workspace }).settled;
    const other = mount({ clients: { market: servers.desk } });
    return other.settled;
  });
  expect(result).toBe(
    `config.clients.market: already the client for ${SERVERS.market}`,
  );
});
