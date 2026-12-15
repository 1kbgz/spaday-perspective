import { expect, test } from "@playwright/test";

const DARK = "rgb(36, 37, 38)";

// Perspective keeps a theme on a panel only when that panel was given one. The wrapper relies on
// it: light and dark come from the page's CSS, which a recorded panel theme would override.
test("a panel restored without a theme saves without one and follows the workspace theme", async ({
  page,
}) => {
  await page.goto("/dist/index.html");
  const result = await page.evaluate(async () => {
    const worker = await globalThis.__spadayPerspective.worker();
    await worker.table([{ symbol: "NVDA", price: 181 }], { name: "quotes" });
    const panel = document.createElement("perspective-panel");
    panel.style.cssText = "display:block;width:800px;height:400px";
    panel.config = { local: true };
    const ready = new Promise((resolve, reject) => {
      panel.addEventListener("perspective-ready", resolve, { once: true });
      panel.addEventListener("perspective-error", reject, { once: true });
    });
    document.body.append(panel);
    await ready;
    const { viewer } = panel;
    const themes = async () => {
      await viewer.flush();
      const { theme, panels } = await viewer.saveWorkspace();
      return [theme, ...Object.values(panels).map((entry) => entry.theme)];
    };
    await viewer.restoreWorkspace({
      theme: null,
      layout: { type: "tab-layout", tabs: ["a", "b"] },
      panels: {
        a: { table: "quotes", plugin: "Datagrid" },
        b: { table: "quotes", plugin: "Datagrid" },
      },
    });
    const unset = await themes();
    await viewer.restoreWorkspace({ theme: "Pro Dark" });
    const workspace = await themes();
    const drawn = [
      ...panel.querySelectorAll("perspective-viewer-datagrid"),
    ].map((grid) => getComputedStyle(grid).backgroundColor);
    await viewer.restoreWorkspace({ theme: null });
    return { unset, workspace, drawn, reset: await themes() };
  });
  expect(result.unset).toEqual([undefined, undefined, undefined]);
  expect(result.workspace).toEqual(["Pro Dark", undefined, undefined]);
  expect(new Set(result.drawn)).toEqual(new Set([DARK]));
  expect(result.reset).toEqual([undefined, undefined, undefined]);
});
