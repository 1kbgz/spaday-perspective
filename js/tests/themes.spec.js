import { expect, test } from "@playwright/test";

const LIGHT = "rgb(255, 255, 255)";
const DARK = "rgb(36, 37, 38)";

const WORKSPACE = {
  layout: { type: "tab-layout", tabs: ["a", "b"] },
  panels: {
    a: { table: "quotes", plugin: "Datagrid", columns: ["change"] },
    b: { table: "quotes", plugin: "Datagrid", columns: ["change"] },
  },
};

async function mount(page, { workspace = WORKSPACE, css = "" } = {}) {
  await page.goto("/dist/index.html");
  await page.evaluate(
    async ({ workspace, css }) => {
      const worker = await globalThis.__spadayPerspective.worker();
      await worker.table([{ change: -1 }, { change: -2 }], { name: "quotes" });
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const shell = document.createElement("div");
      shell.id = "shell";
      const panel = document.createElement("perspective-panel");
      panel.id = "workspace";
      panel.style.cssText = "display:block;width:800px;height:400px";
      panel.config = { local: true, ...(workspace && { workspace }) };
      const ready = new Promise((resolve, reject) => {
        panel.addEventListener("perspective-ready", resolve, { once: true });
        panel.addEventListener("perspective-error", reject, { once: true });
      });
      shell.append(panel);
      document.body.append(shell);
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
    { workspace, css },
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
    await panel.viewer.restoreWorkspace({ theme: "Pro Dark" });
    await panel.viewer.flush();
    const workspace = await window.themes();
    const drawn = window.shown().background;
    await panel.viewer.restoreWorkspace({ theme: null });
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
    panel.config = { local: true, workspace };
    await panel.saveWorkspace();
    document.documentElement.classList.add("wa-dark");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { columns } = workspace.panels.a;
    panel.config = {
      local: true,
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

test("a page that declares no color-scheme stays light whatever the system prefers", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await mount(page);
  await expectDrawn(page, LIGHT);
});

test("panels are drawn in the color-scheme of an ancestor", async ({
  page,
}) => {
  await mount(page, { css: "#shell { color-scheme: dark; }" });
  await expectDrawn(page, DARK);
});

test("page modes repaint drawn panels, through a class of the page's own too", async ({
  page,
}) => {
  await mount(page, { css: ".night { color-scheme: dark; }" });
  await expectDrawn(page, LIGHT);
  for (const [target, name] of [
    ["html", "wa-dark"],
    ["#shell", "night"],
  ]) {
    const toggle = () =>
      page.evaluate(
        ([target, name]) =>
          document.querySelector(target).classList.toggle(name),
        [target, name],
      );
    await toggle();
    await expectDrawn(page, DARK);
    await toggle();
    await expectDrawn(page, LIGHT);
  }
  // the nearest declaration wins, as for any CSS
  await page.evaluate(() => {
    document.documentElement.classList.add("wa-dark");
    document.querySelector("#shell").classList.add("wa-light");
  });
  await expectDrawn(page, LIGHT);
});

test("a page that follows the system repaints when the system changes", async ({
  page,
}) => {
  await mount(page, { css: ":root { color-scheme: light dark; }" });
  await expectDrawn(page, LIGHT);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectDrawn(page, DARK);
});

test("a color-scheme set by any other means is drawn after restyleElement", async ({
  page,
}) => {
  await mount(page);
  await expectDrawn(page, LIGHT);
  await page.evaluate(() => {
    document.querySelector("#shell").style.colorScheme = "dark";
  });
  // the stylesheet follows at once; what the plugin drew does not
  const stale = await shown(page);
  expect(stale.background).toBe(DARK);
  expect(stale.cell).not.toBe(stale.expected);
  await page.evaluate(() =>
    document.querySelector("#workspace").viewer.restyleElement(),
  );
  await expectDrawn(page, DARK);
});

test("a removed panel stops following the page and catches up when reconnected", async ({
  page,
}) => {
  await mount(page);
  const restyles = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    let restyles = 0;
    const original = panel.viewer.restyleElement.bind(panel.viewer);
    Object.defineProperty(panel.viewer, "restyleElement", {
      value: () => {
        restyles++;
        return original();
      },
    });
    panel.remove();
    document.documentElement.classList.add("wa-dark");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const detached = restyles;
    document.querySelector("#shell").append(panel);
    await new Promise((resolve) => setTimeout(resolve, 100));
    document.documentElement.classList.remove("wa-dark");
    await new Promise((resolve) => setTimeout(resolve, 100));
    document.documentElement.classList.add("wa-dark");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return [detached, restyles];
  });
  expect(restyles).toEqual([0, 2]);
  await expectDrawn(page, DARK);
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
  // neither follows the page
  await page.evaluate(() => document.documentElement.classList.add("wa-dark"));
  await expectDrawn(page, DARK);
  await page.evaluate(() =>
    document.querySelector("#workspace").viewer.setActivePanel("b"),
  );
  await page.evaluate(() =>
    document.documentElement.classList.replace("wa-dark", "wa-light"),
  );
  const again = await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    const saved = await panel.saveWorkspace();
    panel.config = { local: true, workspace: {} };
    panel.config = { local: true, workspace: saved };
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

test("hidden workspaces accept repeated color-scheme changes with auto-pause enabled", async ({
  page,
}) => {
  await mount(page);
  await page.evaluate(async () => {
    const panel = document.querySelector("#workspace");
    panel.autopause = true;
    await panel.saveWorkspace();
    panel.style.display = "none";
  });
  await page.waitForTimeout(200);
  for (const dark of [true, false, true])
    await page.evaluate(
      (dark) => document.documentElement.classList.toggle("wa-dark", dark),
      dark,
    );
  // the panel's queue is not held up by a repaint nobody can see
  expect(await page.evaluate(() => window.themes())).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  await page.evaluate(() => {
    document.querySelector("#workspace").style.display = "block";
  });
  await expectDrawn(page, DARK);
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
      "theme was removed; light and dark follow the page's CSS `color-scheme`",
    );
});
