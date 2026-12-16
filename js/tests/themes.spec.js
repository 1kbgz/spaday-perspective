import { expect, test } from "./fixtures.js";

const LIGHT = "rgb(255, 255, 255)";
const DARK = "rgb(36, 37, 38)";

const WORKSPACE = {
  layout: { type: "tab-layout", tabs: ["a", "b"] },
  panels: {
    a: { table: "quotes", plugin: "Datagrid", columns: ["change"] },
    b: { table: "quotes", plugin: "Datagrid", columns: ["change"] },
  },
};

async function mount(page, { workspace = WORKSPACE } = {}) {
  await page.goto("/dist/index.html");
  await page.evaluate(
    async ({ workspace }) => {
      const worker = await window.psp.worker();
      await worker.table([{ change: -1 }, { change: -2 }], { name: "quotes" });
      const panel = document.createElement("perspective-panel");
      panel.id = "workspace";
      panel.style.cssText = "display:block;width:800px;height:400px";
      panel.config = { ...(workspace && { workspace }) };
      const ready = new Promise((resolve, reject) => {
        panel.addEventListener("perspective-ready", resolve, { once: true });
        panel.addEventListener("perspective-error", reject, { once: true });
      });
      document.body.append(panel);
      await panel.load(worker);
      await ready;
      const rgb = (color) => {
        const probe = document.createElement("i");
        probe.style.color = color;
        document.body.append(probe);
        const resolved = getComputedStyle(probe).color;
        probe.remove();
        return resolved;
      };
      // `background` is the stylesheet's, which is never stale; `cell` is a color the datagrid
      // wrote into a cell when it drew, and `expected` the one it would write now
      window.shown = () => {
        const grid = [
          ...panel.querySelectorAll("perspective-viewer-datagrid"),
        ].find((grid) => grid.checkVisibility());
        const cell = grid?.shadowRoot
          .querySelector("regular-table")
          ?.querySelector("tbody td");
        if (!cell) return null;
        const style = getComputedStyle(grid);
        return {
          background: style.backgroundColor,
          cell: rgb(cell.style.color),
          expected: rgb(
            style.getPropertyValue("--psp-datagrid--neg-cell--color"),
          ),
        };
      };
      window.themes = async () => {
        const saved = await panel.saveWorkspace();
        return [
          saved.theme,
          ...Object.values(saved.panels).map((entry) => entry.theme),
        ];
      };
    },
    { workspace },
  );
}

const shown = (page) => page.evaluate(() => window.shown());

// the grid's background, with its cells drawn in the colors that go with it
async function expectDrawn(page, background) {
  await expect
    .poll(async () => {
      const state = await shown(page);
      return state && [state.background, state.cell === state.expected];
    })
    .toEqual([background, true]);
}

// Perspective keeps a theme on a panel only when that panel was given one. The wrapper relies on
// it: light and dark come from the page's CSS, which a recorded panel theme would override.
test("a panel restored without a theme saves without one and follows the workspace theme", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const unset = await window.themes();
    await panel.restoreWorkspace({ theme: "Pro Dark" });
    const workspace = await window.themes();
    const drawn = window.shown().background;
    await panel.restoreWorkspace({ theme: null });
    return { unset, workspace, drawn, reset: await window.themes() };
  });
  expect(result.unset).toEqual([undefined, undefined, undefined]);
  expect(result.workspace).toEqual(["Pro Dark", undefined, undefined]);
  expect(result.drawn).toBe(DARK);
  expect(result.reset).toEqual([undefined, undefined, undefined]);
});

test("the wrapper never sends the viewer a theme the configuration does not name", async ({
  page,
}) => {
  await mount(page, { workspace: null });
  const calls = await page.evaluate(async (workspace) => {
    const panel = document.querySelector("#workspace");
    const calls = [];
    for (const method of ["restoreWorkspace", "restore"]) {
      const original = panel.viewer[method].bind(panel.viewer);
      Object.defineProperty(panel.viewer, method, {
        value: (...args) => {
          calls.push(JSON.stringify(args));
          return original(...args);
        },
      });
    }
    panel.config = { workspace };
    await panel.saveWorkspace();
    const { columns } = workspace.panels.a;
    panel.config = {
      workspace: {
        ...workspace,
        theme: "Pro Light",
        panels: { a: { table: "quotes", columns }, b: workspace.panels.b },
      },
    };
    await panel.saveWorkspace();
    return calls;
  }, WORKSPACE);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.filter((call) => call.includes("theme"))).toEqual([
    expect.stringContaining('"theme":"Pro Light"'),
  ]);
});

test("config.workspace.theme is the theme drawn, and restoreWorkspace changes it alone", async ({
  page,
}) => {
  await mount(page, { workspace: { ...WORKSPACE, theme: "Pro Light" } });
  await expectDrawn(page, LIGHT);
  await page.evaluate((workspace) => {
    document.querySelector("#workspace").config = {
      workspace: { ...workspace, theme: "Pro Dark" },
    };
  }, WORKSPACE);
  await expectDrawn(page, DARK);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const plugins = [...panel.querySelectorAll("perspective-viewer-datagrid")];
    await panel.restore({ title: "Edited" }, { panel: "a" });
    await panel.restoreWorkspace({ theme: "Pro Light" });
    const saved = await panel.saveWorkspace();
    return {
      theme: saved.theme,
      title: saved.panels.a.title,
      kept: plugins.every((plugin) => plugin.isConnected),
    };
  });
  expect(result).toEqual({ theme: "Pro Light", title: "Edited", kept: true });
  await expectDrawn(page, LIGHT);
});

test("a workspace theme and one panel's own theme survive a restore and a save", async ({
  page,
}) => {
  await mount(page, {
    workspace: {
      ...WORKSPACE,
      theme: "Pro Light",
      panels: {
        ...WORKSPACE.panels,
        a: { ...WORKSPACE.panels.a, theme: "Pro Dark" },
      },
    },
  });
  const themes = ["Pro Light", "Pro Dark", undefined];
  expect(await page.evaluate(() => window.themes())).toEqual(themes);
  await expectDrawn(page, DARK);
  const again = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const saved = await panel.saveWorkspace();
    panel.config = { workspace: {} };
    panel.config = { workspace: saved };
    return window.themes();
  });
  expect(again).toEqual(themes);
});

// What 0.12 and earlier saved carries the application's theme on every panel.
const stamped = (version, theme, ...panels) => ({
  ...WORKSPACE,
  ...(version && { version }),
  ...(theme && { theme }),
  panels: Object.fromEntries(
    panels.map((theme, i) => {
      const id = "ab"[i];
      return [id, { ...WORKSPACE.panels[id], ...(theme && { theme }) }];
    }),
  ),
});
for (const [name, workspace, themes] of [
  [
    "stamped by 0.12 restores without themes",
    stamped("5.13.0", "Pro Dark", "Pro Dark", "Pro Dark"),
    [undefined, undefined, undefined],
  ],
  [
    "stamped before Perspective had a workspace theme restores without themes",
    stamped("5.12.0", undefined, "Pro Dark", "Pro Dark"),
    [undefined, undefined, undefined],
  ],
  [
    "whose panels were themed by hand keeps them",
    stamped("5.13.0", undefined, "Pro Dark", "Pro Dark"),
    [undefined, "Pro Dark", "Pro Dark"],
  ],
  [
    "with one theme that differs keeps them all",
    stamped("5.13.0", "Pro Dark", "Pro Dark", "Pro Light"),
    ["Pro Dark", "Pro Dark", "Pro Light"],
  ],
  [
    "in a theme the wrapper never applied keeps it",
    stamped("5.13.0", "Dracula", "Dracula", "Dracula"),
    ["Dracula", "Dracula", "Dracula"],
  ],
  [
    "that was written rather than saved keeps its themes",
    stamped(undefined, "Pro Dark", "Pro Dark", "Pro Dark"),
    ["Pro Dark", "Pro Dark", "Pro Dark"],
  ],
])
  test(`a workspace ${name}`, async ({ page }) => {
    await mount(page, { workspace });
    expect(await page.evaluate(() => window.themes())).toEqual(themes);
  });

test("the removed theme property names its replacement", async ({ page }) => {
  await page.goto("/dist/index.html");
  const errors = await page.evaluate(async () => {
    const early = document.createElement("perspective-panel");
    early.theme = "dark";
    const reported = new Promise((resolve) =>
      early.addEventListener("perspective-error", (event) =>
        resolve(event.detail.message),
      ),
    );
    document.body.append(early);
    await customElements.whenDefined("perspective-panel");
    let thrown;
    try {
      document.createElement("perspective-panel").theme = "dark";
    } catch (error) {
      thrown = error.message;
    }
    return [await reported, thrown];
  });
  for (const error of errors)
    expect(error).toContain(
      "theme was removed; name a Perspective theme in config.workspace.theme",
    );
});
