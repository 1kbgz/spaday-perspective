import { test as base, expect } from "@playwright/test";

export { expect };

// What a page that holds its own data does, for every test: import `perspective` from the served
// bundle, make a worker, and hand it to a panel's `load()`.
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(() => {
      const once = (make) => {
        let made;
        return () => (made ??= make());
      };
      const bundle = () =>
        import(document.querySelector('script[src$="cdn/index.js"]').src);
      window.psp = {
        bundle,
        /** The page's own engine, once panels are defined. */
        worker: once(async () => {
          const { perspective } = await bundle();
          await customElements.whenDefined("perspective-panel");
          return perspective.worker();
        }),
        /** A connection of the test's own to the page's server, to create and change its tables. */
        server: once(async () => {
          const { perspective } = await bundle();
          await customElements.whenDefined("perspective-panel");
          return perspective.websocket(`ws://${location.host}/perspective`);
        }),
      };
    });
    await use(page);
  },
});
