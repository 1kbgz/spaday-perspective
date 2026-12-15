// This package's own copy of Perspective, with its elements in a registry of its own. Nothing it
// loads is visible to the rest of the page, which can define or load a `<perspective-viewer>` too.
import perspective from "@perspective-dev/client";
import { defineCustomElements as defineViewer } from "@perspective-dev/viewer/components";
import { defineCustomElements as defineCharts } from "@perspective-dev/viewer-charts/components";
import { defineCustomElements as defineDatagrid } from "@perspective-dev/viewer-datagrid/components";
import { defineCustomElements as defineSummary } from "@perspective-dev/viewer-summary/components";
import type {
  HTMLPerspectiveViewerElement,
  PerspectiveViewerElementExt,
} from "@perspective-dev/viewer";

export { perspective };

// Browsers without scoped registries share the page's, as Perspective's own private elements do.
function createRegistry(): CustomElementRegistry {
  try {
    return new CustomElementRegistry();
  } catch {
    return customElements;
  }
}

const registry = createRegistry();

// The build puts Perspective's binaries beside the bundle. Each is fetched when first needed: the
// viewer's here, and an engine's only by a page that starts a worker.
const binary = (name: string) => () =>
  fetch(new URL(`./perspective/${name}`, import.meta.url));

defineViewer(registry);
defineDatagrid(registry); // the first plugin registered is the default
defineCharts(registry);
defineSummary(registry);

/** Resolves once `<perspective-viewer>` is defined and works. */
export const viewerReady: Promise<void> = perspective.init({
  viewer: binary("perspective-viewer.wasm"),
  migrate: binary("perspective-migrate.wasm"),
  server32: binary("perspective-server.wasm"),
  server64: binary("perspective-server.memory64.wasm"),
});

export function createViewer(): HTMLPerspectiveViewerElement {
  return document.createElement("perspective-viewer", {
    customElementRegistry: registry,
  }) as HTMLPerspectiveViewerElement;
}

/** The `<perspective-viewer>` class, which carries the page-wide settings. */
export function viewerClass(): PerspectiveViewerElementExt {
  return registry.get(
    "perspective-viewer",
  ) as unknown as PerspectiveViewerElementExt;
}
