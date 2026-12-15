import { expect, test } from "@playwright/test";

async function mount(page, count = 48) {
  await page.goto("/dist/index.html");
  await page.waitForFunction(() => !!globalThis.__spadayPerspective);
  await page.evaluate(async (count) => {
    const client = await globalThis.__spadayPerspective.worker();
    await client.table(
      Array.from({ length: 200 }, (_, id) => ({ id, value: id * 2 })),
      { name: "rows" },
    );
    const panel = document.createElement("perspective-panel");
    panel.id = "workspaces";
    panel.style.cssText = "width:1000px;height:500px";
    const names = Array.from({ length: count }, (_, i) => `panel-${i}`);
    panel.config = {
      local: true,
      workspace: {
        layout: { type: "tab-layout", tabs: names, selected: 0 },
        panels: Object.fromEntries(
          names.map((id) => [
            id,
            { table: "rows", title: id, plugin: "Datagrid" },
          ]),
        ),
      },
    };
    document.body.append(panel);
    await panel.saveWorkspace();
  }, count);
}

test("superseded queued workspaces are skipped, and the last is one restoreWorkspace call", async ({
  page,
}) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspaces");
    const base = await panel.saveWorkspace();
    const calls = [];
    for (const method of ["restoreWorkspace", "restore"]) {
      const original = panel.viewer[method].bind(panel.viewer);
      Object.defineProperty(panel.viewer, method, {
        value: (config, ...args) => {
          calls.push([method, config.layout?.selected]);
          return original(config, ...args);
        },
      });
    }
    for (const selected of [1, 2, 3])
      panel.config = {
        local: true,
        workspace: { ...base, layout: { ...base.layout, selected } },
      };
    const final = await panel.saveWorkspace();
    return { calls, selected: final.layout.selected };
  });
  expect(result.calls).toEqual([["restoreWorkspace", 3]]);
  expect(result.selected).toBe(3);
});

test("an in-flight workspace finishes but queued intermediate workspaces are skipped", async ({
  page,
}) => {
  await mount(page, 3);
  await page.evaluate(async () => {
    const panel = document.querySelector("#workspaces");
    const base = await panel.saveWorkspace();
    window.workspaceCalls = [];
    const restore = panel.viewer.restoreWorkspace.bind(panel.viewer);
    Object.defineProperty(panel.viewer, "restoreWorkspace", {
      value: async (config, ...args) => {
        window.workspaceCalls.push(config.layout.selected);
        if (window.workspaceCalls.length === 1)
          await new Promise((resolve) => {
            window.releaseWorkspace = resolve;
          });
        return restore(config, ...args);
      },
    });
    window.workspaceBase = base;
    panel.config = {
      local: true,
      workspace: { ...base, layout: { ...base.layout, selected: 1 } },
    };
  });
  await expect
    .poll(() => page.evaluate(() => !!window.releaseWorkspace))
    .toBe(true);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspaces");
    for (const selected of [0, 2])
      panel.config = {
        local: true,
        workspace: {
          ...window.workspaceBase,
          layout: { ...window.workspaceBase.layout, selected },
        },
      };
    window.releaseWorkspace();
    return { saved: await panel.saveWorkspace(), calls: window.workspaceCalls };
  });
  expect(result.calls).toEqual([1, 2]);
  expect(result.saved.layout.selected).toBe(2);
});

test("restoring a saved workspace resets live edits", async ({ page }) => {
  await mount(page, 3);
  const result = await page.evaluate(async () => {
    const panel = document.querySelector("#workspaces");
    const original = await panel.saveWorkspace();
    await panel.restore(
      {
        filter: [["id", "==", 7]],
        sort: [["value", "desc"]],
        group_by: ["value"],
        expressions: { doubled: '"id" * 2' },
        columns: ["id", "doubled"],
        aggregates: { id: "avg" },
      },
      { panel: "panel-1" },
    );
    const edited = await panel.saveWorkspace();
    panel.config = { local: true, workspace: original };
    return { edited, original, saved: await panel.saveWorkspace() };
  });
  expect(result.edited).not.toEqual(result.original);
  expect(result.saved).toEqual(result.original);
});
