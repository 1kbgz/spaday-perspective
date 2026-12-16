// the guard must execute before the upstream imports register their elements
import { restoreDefine } from "./define-guard.js";
import perspective from "@perspective-dev/client";
import type {
  ExportMethod,
  HTMLPerspectiveViewerElement,
  PerspectiveViewerElementExt,
} from "@perspective-dev/viewer";
import PERSPECTIVE_THEMES from "@perspective-dev/viewer/dist/css/themes.css";
import {
  DEFAULT_COPY_METHOD,
  installClipboard,
  type ClipboardViewer,
} from "./clipboard.js";
import { ICON_STYLES } from "./icons.js";
import { connect, SocketClosed } from "./websocket.js";
import { errorMessage, sameConfig, validateConfig } from "./config.js";
import {
  migrateConfig,
  placesPanels,
  pruneLayout,
  tabStacks,
  validator,
  validatorReady,
  type PanelConfig,
  type Workspace,
} from "./workspace.js";

export {
  migrateLayout,
  migrateWorkspace,
  type MigratedWorkspace,
  type MigrateNotice,
} from "./workspace.js";

export type PerspectiveArchitecture = "server" | "client-server";

export interface ShowTableOptions {
  filter?: [string, string, ...unknown[]][];
}

export interface PerspectiveTableConfig {
  name: string;
  ws_url?: string;
  architecture?: PerspectiveArchitecture;
  index?: string | string[];
  limit?: number;
}

export interface PerspectiveConfig {
  ws_url?: string;
  ws_name?: string;
  local?: boolean;
  tables?: (string | PerspectiveTableConfig)[];
  default_architecture?: PerspectiveArchitecture;
  workspace?: unknown;
  /** Compatibility alias for workspace. */
  layout?: unknown;
  wait_for_table?: boolean;
  panel_defaults?: Record<string, Partial<PanelConfig>>;
  restore_selected_tabs_only?: boolean;
  /** Compatibility alias for panel_defaults. */
  channels?: Record<string, Partial<PanelConfig>>;
  /** Compatibility alias for restore_selected_tabs_only. */
  single_tab?: boolean;
}

type PspClient = Awaited<ReturnType<typeof perspective.websocket>>;
type PspTable = Awaited<ReturnType<PspClient["open_table"]>>;
type PspView = Awaited<ReturnType<PspTable["view"]>>;

declare const __PERSPECTIVE_VERSION__: string;

type Mirror = { view: PspView; table: PspTable };

/* Perspective cannot load twice on a page, so the copy this bundle owns is the page's copy and is
 * shared rather than duplicated: one websocket client per server, one worker per server for its
 * mirrored tables, one worker for the page's own tables, and one copy of any mirrored table. A
 * workspace of four panels on one server pays for one connection and one engine.
 *
 * Every client is named, because a panel config's `client` names the client hosting its `table`: a
 * websocket client by `config.ws_name`, its mirror worker by that name plus `-mirror`, and the
 * page's own worker `local`.
 *
 * Sharing reaches other libraries on the page too: their own @perspective-dev imports resolve to
 * this copy through the package's import map, and `__spadayPerspective` (at the bottom of this file)
 * lends them these same clients rather than new ones. */
type Server = {
  name: string;
  client?: Promise<PspClient>;
  reconnect?: () => Promise<PspClient>;
  listeners: Set<(url: string, error: unknown) => void>;
  mirror?: Promise<PspClient>;
};
const DEFAULT_NAME = "server";
const LOCAL_NAME = "local";
const MIRROR_SUFFIX = "-mirror";
const servers = new Map<string, Server>();
let localWorker: Promise<PspClient> | null = null;
const sharedMirrors = new Map<
  string,
  { mirror: Promise<Mirror>; refs: number }
>();

/* A server's entry by resolved URL. The first caller names it; the names are claimed here, ahead of
 * any client, so a second server asking for a held name fails the same way whichever loads first. */
function server(url: string, name?: string, automatic = false): Server {
  const resolved = wsUrl(url);
  const existing = servers.get(resolved);
  if (existing) {
    if (name !== undefined && name !== existing.name)
      console.warn(
        `perspective-panel: ${resolved} is already the client "${existing.name}"; ws_name "${name}" is ignored`,
      );
    return existing;
  }
  let wanted = name ?? DEFAULT_NAME;
  if (automatic && !name) {
    // Client names belong to the page. Do not expose a URL (possibly signed) in a saved layout.
    let i = 2;
    const used = new Set(Array.from(servers.values(), (entry) => entry.name));
    do wanted = `server-${i++}`;
    while (used.has(wanted) || used.has(wanted + MIRROR_SUFFIX));
  }
  if (wanted === LOCAL_NAME)
    throw new Error(`config.ws_name: "${LOCAL_NAME}" is the page's own worker`);
  const claims = [wanted, wanted + MIRROR_SUFFIX];
  for (const [held, entry] of servers)
    if (
      claims.includes(entry.name) ||
      claims.includes(entry.name + MIRROR_SUFFIX)
    )
      throw new Error(
        `config.ws_name: "${wanted}" is already the client for ${held}`,
      );
  const entry: Server = { name: wanted, listeners: new Set() };
  servers.set(resolved, entry);
  return entry;
}

/* The promise is cached, not the resolved client, so concurrent callers share one connection.
 * All wait on `ready` first: the engine binary has to be instantiated before a client exists, and
 * a caller that skips it gets `Missing perspective-client.wasm`. The panel always awaited it; a
 * borrower reaching for a client directly has no way to, so the registry owns the wait. */
function sharedClient(url: string, name?: string): Promise<PspClient> {
  let entry: Server;
  try {
    entry = server(url, name);
  } catch (error) {
    return Promise.reject(error);
  }
  const resolved = wsUrl(url);
  entry.client ??= ready
    .then(async () => {
      if (entry.reconnect) return entry.reconnect();
      return connect(resolved, entry.name, (error, reconnect) => {
        entry.client = undefined;
        entry.reconnect = reconnect;
        for (const listener of entry.listeners) listener(resolved, error);
      });
    })
    .catch((error) => {
      entry.client = undefined;
      throw error;
    });
  return entry.client;
}

/* Each `worker()` call starts its own engine, so a server's mirrors get one to themselves: two
 * servers hosting one table name can both be mirrored, and neither collides with a page table. */
function mirrorWorker(url: string): Promise<PspClient> {
  let entry: Server;
  try {
    entry = server(url);
  } catch (error) {
    return Promise.reject(error);
  }
  entry.mirror ??= ready.then(() =>
    perspective.worker(undefined, { name: entry.name + MIRROR_SUFFIX }),
  );
  return entry.mirror;
}

function sharedWorker(): Promise<PspClient> {
  localWorker ??= ready.then(() =>
    perspective.worker(undefined, { name: LOCAL_NAME }),
  );
  return localWorker;
}

function mirrorKey(url: string, table: PerspectiveTableConfig): string {
  return JSON.stringify([wsUrl(url), table.name]);
}

/* Perspective folds a one-column list into the column itself, so hints compare that way too. */
function normalizeIndex(
  index: string | string[] | undefined,
): string | string[] | undefined {
  return Array.isArray(index) && index.length === 1 ? index[0] : index;
}

/* A `client-server` table mirrored into its server's worker, refcounted by that key: two panels
 * showing the same mirrored table share one local copy and one update subscription instead of
 * racing to register the same table name in the one worker. Returns the key to release later. */
async function acquireMirror(
  url: string,
  config: PerspectiveTableConfig,
  remote: PspClient,
  local: PspClient,
): Promise<string> {
  const key = mirrorKey(url, config);
  const existing = sharedMirrors.get(key);
  if (existing) {
    existing.refs += 1;
    await existing.mirror;
    return key;
  }
  const mirror = (async (): Promise<Mirror> => {
    const serverTable = await remote.open_table(config.name);
    const sourceIndex = normalizeIndex(await serverTable.get_index());
    const view = await serverTable.view();
    const limit = sourceIndex === undefined ? config.limit : undefined;
    if (config.limit !== undefined && limit === undefined)
      console.warn(
        `perspective-panel: ${config.name} mirrors an indexed server table; the configured limit ${config.limit} is ignored`,
      );
    let table: PspTable;
    try {
      // 5.7.0's typings list the data forms only; the runtime accepts a View (`TableData::View`).
      table = await local.table(
        view as unknown as Parameters<PspClient["table"]>[0],
        { name: config.name, index: config.index, limit },
      );
    } catch (error) {
      await view.delete().catch(() => {});
      throw error;
    }
    return { view, table };
  })();
  sharedMirrors.set(key, { mirror, refs: 1 });
  try {
    await mirror;
  } catch (error) {
    sharedMirrors.delete(key); // a failed mirror must not be handed to the next caller
    throw error;
  }
  return key;
}

async function releaseMirror(key: string): Promise<void> {
  const entry = sharedMirrors.get(key);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  sharedMirrors.delete(key);
  const mirror = await entry.mirror.catch(() => null);
  if (!mirror) return;
  const worker = await mirror.table.get_client();
  const name = await mirror.table.get_name();
  try {
    await mirror.table.delete({ lazy: true });
  } catch {
    // A disconnected source cannot unsubscribe its view. Delete through a
    // worker-side handle without the source subscription before recreating it.
    const replica = await worker.open_table(name);
    await replica.delete({ lazy: true });
  }
  await mirror.view.delete().catch(() => {});
}

// Perspective's CDN builds initialize themselves from their own URLs. The viewer instantiates the
// client binary with a top-level await and then defines `<perspective-viewer>`, which is where the
// client looks for it; imported statically, that await would hold this whole module back, including
// the engine it lends. So the viewer and its plugins load dynamically, and `<perspective-panel>` is
// defined only once they have: a defined panel always holds a working viewer. A panel the page
// mounted earlier is upgraded then, taking the properties already set on it. The define-guard stays
// up until the viewer's elements are registered. The client only registers the server binary; it is
// fetched on the first `worker()` call (a `client-server` table architecture), so `server`-only
// pages never pay for it.
const ready = Promise.all([
  import("@perspective-dev/viewer"),
  import("@perspective-dev/viewer-datagrid"),
  import("@perspective-dev/viewer-charts"),
  import("@perspective-dev/viewer-summary"),
  validatorReady,
])
  .finally(() =>
    restoreDefine(`@perspective-dev/client ${__PERSPECTIVE_VERSION__}`, [
      "perspective-viewer",
      "perspective-viewer-datagrid",
      "perspective-viewer-datagrid-toolbar",
    ]),
  )
  .then(() => customElements.whenDefined("perspective-viewer"))
  .then(() => {
    if (!customElements.get("perspective-panel"))
      customElements.define("perspective-panel", PerspectivePanel);
  });
ready.catch((error) =>
  console.error("perspective-panel: Perspective failed to load", error),
);

const THEMES: Record<string, string> = {
  light: "Pro Light",
  dark: "Pro Dark",
};

// Perspective's events do not bubble out of `<perspective-viewer>`; re-dispatch the
// observational set from the panel (bubbling + composed) so spaday's declarative
// `.on("perspective-config-update", ...)` works. The cancelable `-before` events are
// deliberately not re-dispatched — a re-dispatched copy cannot cancel the original.
const REDISPATCH = [
  "perspective-click",
  "perspective-select",
  "perspective-global-filter",
  "perspective-global-filter-update",
  "perspective-config-update",
  "perspective-toggle-settings",
  "perspective-toggle-workspace-settings",
  "perspective-statusbar-pointerdown",
  "perspective-table-delete",
  "perspective-active-panel-update",
  "perspective-command",
  "perspective-agent-tool",
];

// the panel's writable properties, which a page may set before the element is defined
const PROPERTIES = [
  "theme",
  "themes",
  "config",
  "autosize",
  "autopause",
  "throttle",
  "settings",
  "copyMethod",
];

let stylesInjected = false;

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function injectStyles(): void {
  if (stylesInjected || typeof document === "undefined") return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.textContent = PERSPECTIVE_THEMES.toString() + ICON_STYLES;
  document.head.appendChild(style);
}

function wsUrl(url: string): string {
  if (/^wss?:\/\//.test(url)) return url;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${url.startsWith("/") ? "" : "/"}${url}`;
}

// Perspective 5's `<perspective-viewer>` is the multi-panel workspace element
// (the separate `<perspective-workspace>` is gone): `load(client)` binds every
// server table, `restoreWorkspace`/`saveWorkspace` carry the whole-element
// config (the single-panel `restore`/`save` are the per-panel forms). Theme is
// viewer config now, not an attribute; the element auto-sizes, so no manual
// resize plumbing.
type Viewer = ClipboardViewer &
  Pick<
    HTMLPerspectiveViewerElement,
    | "export"
    | "getClient"
    | "setCommandSchema"
    | "agentConfig"
    | "agentPrompt"
    | "agentReset"
    | "toggleWorkspaceConfig"
  > & {
    load(client: unknown): Promise<void>;
    restore(
      config: unknown,
      options?: { panel?: string; wait_for_table?: boolean },
    ): Promise<void>;
    removePanel(id: string): Promise<unknown>;
    restoreWorkspace(
      config: unknown,
      options?: { wait_for_table?: boolean },
    ): Promise<void>;
    saveWorkspace(): Promise<unknown>;
    flush(): Promise<unknown>;
    resetThemes(themes?: string[] | null): Promise<unknown>;
    setAutoSize(autosize: boolean): void;
    setAutoPause(autopause: boolean): Promise<unknown>;
    setThrottle(val?: number | null): void;
    toggleConfig(force?: boolean | null): Promise<unknown>;
  };

function migrateConfigured(authored: PerspectiveConfig): Workspace | undefined {
  const field = authored.workspace != null ? "workspace" : "layout";
  const workspace = authored[field];
  return workspace == null
    ? undefined
    : migrateConfig(workspace, `config.${field}`);
}

class PerspectivePanel extends HTMLElement {
  #viewer: Viewer | null = null;
  #config: PerspectiveConfig = {};
  #authoredConfig: PerspectiveConfig = {};
  #connections = new Map<string, { mirrors: string[]; spec: string }>();
  #observed = new Set<string>();
  #failures = new Map<
    string,
    { timer?: number; delay: number; denied?: boolean }
  >();
  #interrupted?: Workspace;
  #routes = new Map<string, string>();
  #lastWorkspace: string | null = null;
  #workspace: Workspace | undefined;
  #configGeneration = 0;
  #lastSelectedTabsOnly = false;
  #localLoaded = false;
  #loadedMirrorWorkers = new Set<PspClient>();
  #loaded = false;
  #unchecked = false;
  #readyFired = false;
  #partialReadyFired = false;
  #theme = "Pro Light";
  #explicitTheme = false;
  #modeObserver: MutationObserver | null = null;
  #themes: string[] | null = null;
  #autosize: boolean | null = null;
  #autopause: boolean | null = null;
  #throttle: number | null = null;
  #settings: boolean | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #retainedPanelConfigsByTable = new Map<string, PanelConfig>();
  #clipboard: ReturnType<typeof installClipboard> | null = null;
  #copyMethod: ExportMethod = DEFAULT_COPY_METHOD;
  #pendingCommandSchema: Parameters<
    HTMLPerspectiveViewerElement["setCommandSchema"]
  > | null = null;

  connectedCallback(): void {
    injectStyles();
    // properties set before the element was defined shadow its accessors; hand them over
    for (const name of PROPERTIES) {
      if (!hasOwn(this, name)) continue;
      const value = (this as unknown as Record<string, unknown>)[name];
      delete (this as unknown as Record<string, unknown>)[name];
      try {
        (this as unknown as Record<string, unknown>)[name] = value;
      } catch (error) {
        this.dispatchEvent(
          new CustomEvent("perspective-error", {
            detail: error,
            bubbles: true,
            composed: true,
          }),
        );
      }
    }
    if (!this.#viewer) {
      this.style.display ||= "block";
      this.#viewer = document.createElement("perspective-viewer") as Viewer;
      // the viewer has no intrinsic height; fill the panel, which the embedder sizes
      this.#viewer.style.height = "100%";
      this.appendChild(this.#viewer);
      this.#viewer.addEventListener("perspective-config-update", (event) => {
        // Perspective releases this callback after dispatch; read it synchronously.
        const config = (
          event as CustomEvent<{
            getConfig?: () => PanelConfig & { settings?: boolean };
          }>
        ).detail?.getConfig?.();
        if (
          config &&
          this.#hasTable(config.table) &&
          this.#isConfigured(config, config.table)
        ) {
          // The event carries the element-level config; `settings` is the sidebar state, which a
          // per-panel config may not name (5.7 rejects unknown keys on restore).
          delete config.settings;
          this.#retainedPanelConfigsByTable.set(
            config.table,
            structuredClone(config),
          );
        }
      });
      for (const name of REDISPATCH) {
        this.#viewer.addEventListener(name, (event) => {
          if (event.bubbles) return;
          this.dispatchEvent(
            new CustomEvent(name, {
              detail: (event as CustomEvent).detail,
              bubbles: true,
              composed: true,
            }),
          );
        });
      }
    }
    this.#clipboard ??= installClipboard(
      this,
      this.#viewer,
      () => this.#copyMethod,
    );
    this.#followPageMode();
    this.#apply();
  }

  /** The underlying `<perspective-viewer>` — the escape hatch for its imperative/query
   * API (`getTable`, `download`, `copy`, `getSelection`, agent methods, ...). */
  get viewer(): HTMLElement | null {
    return this.#viewer;
  }

  disconnectedCallback(): void {
    this.#clipboard?.dispose();
    this.#clipboard = null;
    this.#modeObserver?.disconnect();
    this.#modeObserver = null;
    // A synchronous DOM move retains its clients and mirrors.
    queueMicrotask(() => {
      if (this.isConnected) return;
      this.#configGeneration++;
      for (const url of this.#observed) this.#forget(url);
      void this.#enqueue(async () => {
        if (this.isConnected) return;
        for (const url of this.#connections.keys()) await this.#release(url);
      });
    });
  }

  /** Page-wide Perspective defaults; set before loading/restoring any workspace. */
  setPluginConfigDefaults(
    ...args: Parameters<PerspectiveViewerElementExt["setPluginConfigDefaults"]>
  ): Promise<
    ReturnType<PerspectiveViewerElementExt["setPluginConfigDefaults"]>
  > {
    return this.#enqueue(() => {
      const Viewer = customElements.get(
        "perspective-viewer",
      ) as unknown as PerspectiveViewerElementExt;
      return Viewer.setPluginConfigDefaults(...args);
    });
  }

  /** Page-wide Perspective defaults; set before loading/restoring any workspace. */
  getPluginConfigDefaults(
    ...args: Parameters<PerspectiveViewerElementExt["getPluginConfigDefaults"]>
  ): Promise<
    ReturnType<PerspectiveViewerElementExt["getPluginConfigDefaults"]>
  > {
    return this.#enqueue(() => {
      const Viewer = customElements.get(
        "perspective-viewer",
      ) as unknown as PerspectiveViewerElementExt;
      return Viewer.getPluginConfigDefaults(...args);
    });
  }

  /** Page-wide Perspective defaults; set before loading/restoring any workspace. */
  setColumnConfigDefaults(
    ...args: Parameters<PerspectiveViewerElementExt["setColumnConfigDefaults"]>
  ): Promise<
    ReturnType<PerspectiveViewerElementExt["setColumnConfigDefaults"]>
  > {
    return this.#enqueue(() => {
      const Viewer = customElements.get(
        "perspective-viewer",
      ) as unknown as PerspectiveViewerElementExt;
      return Viewer.setColumnConfigDefaults(...args);
    });
  }

  /** Page-wide Perspective defaults; set before loading/restoring any workspace. */
  getColumnConfigDefaults(
    ...args: Parameters<PerspectiveViewerElementExt["getColumnConfigDefaults"]>
  ): Promise<
    ReturnType<PerspectiveViewerElementExt["getColumnConfigDefaults"]>
  > {
    return this.#enqueue(() => {
      const Viewer = customElements.get(
        "perspective-viewer",
      ) as unknown as PerspectiveViewerElementExt;
      return Viewer.getColumnConfigDefaults(...args);
    });
  }

  /** The viewer's `setCommandSchema`. Called before the panel is connected, the schema is held and
   * set ahead of the first restore. */
  setCommandSchema(
    ...args: Parameters<HTMLPerspectiveViewerElement["setCommandSchema"]>
  ): ReturnType<HTMLPerspectiveViewerElement["setCommandSchema"]> {
    if (this.#viewer) {
      this.#pendingCommandSchema = null;
      return this.#viewer.setCommandSchema(...args);
    }
    this.#pendingCommandSchema = args;
    return Promise.resolve();
  }

  /** The viewer's `agentConfig`. */
  agentConfig(
    ...args: Parameters<HTMLPerspectiveViewerElement["agentConfig"]>
  ): ReturnType<HTMLPerspectiveViewerElement["agentConfig"]> {
    if (!this.#viewer) throw new Error("Perspective panel is not connected");
    return this.#viewer.agentConfig(...args);
  }

  /** The viewer's `agentPrompt`. */
  agentPrompt(
    ...args: Parameters<HTMLPerspectiveViewerElement["agentPrompt"]>
  ): ReturnType<HTMLPerspectiveViewerElement["agentPrompt"]> {
    return this.#viewer
      ? this.#viewer.agentPrompt(...args)
      : Promise.reject(new Error("Perspective panel is not connected"));
  }

  /** The viewer's `agentReset`. */
  agentReset(
    ...args: Parameters<HTMLPerspectiveViewerElement["agentReset"]>
  ): ReturnType<HTMLPerspectiveViewerElement["agentReset"]> {
    return this.#viewer
      ? this.#viewer.agentReset(...args)
      : Promise.reject(new Error("Perspective panel is not connected"));
  }

  /** The viewer's `toggleWorkspaceConfig`. */
  toggleWorkspaceConfig(
    ...args: Parameters<HTMLPerspectiveViewerElement["toggleWorkspaceConfig"]>
  ): ReturnType<HTMLPerspectiveViewerElement["toggleWorkspaceConfig"]> {
    return this.#viewer
      ? this.#viewer.toggleWorkspaceConfig(...args)
      : Promise.reject(new Error("Perspective panel is not connected"));
  }

  /** The viewer's `copy`: a panel's view to the clipboard, called from within a user gesture. */
  copy(
    ...args: Parameters<HTMLPerspectiveViewerElement["copy"]>
  ): ReturnType<HTMLPerspectiveViewerElement["copy"]> {
    return this.#viewer
      ? this.#viewer.copy(...args)
      : Promise.reject(new Error("Perspective panel is not connected"));
  }

  /** The viewer's `export`: a panel's view as data in the method's format. */
  export(
    ...args: Parameters<HTMLPerspectiveViewerElement["export"]>
  ): ReturnType<HTMLPerspectiveViewerElement["export"]> {
    return this.#viewer
      ? this.#viewer.export(...args)
      : Promise.reject(new Error("Perspective panel is not connected"));
  }

  set theme(name: string) {
    this.#explicitTheme = true;
    this.#modeObserver?.disconnect();
    this.#modeObserver = null;
    this.#theme = THEMES[name] ?? name;
    this.#applyTheme();
  }
  get theme(): string {
    return this.#theme;
  }

  // With no explicit `theme`, follow spaday's page-mode convention: the nearest
  // `wa-dark`/`wa-light` ancestor (root class set by `bind_root_class("wa-dark", ...)`)
  // picks Pro Dark / Pro Light, and a MutationObserver tracks class changes live.
  // Setting `theme` at any point takes over permanently.
  #pageMode(): string {
    const scope = this.closest(".wa-dark, .wa-light");
    const dark = scope
      ? scope.classList.contains("wa-dark")
      : document.documentElement.classList.contains("wa-dark");
    return dark ? THEMES.dark : THEMES.light;
  }

  #followPageMode(): void {
    if (this.#explicitTheme || this.#modeObserver) return;
    const apply = () => {
      const next = this.#pageMode();
      if (next !== this.#theme) {
        this.#theme = next;
        this.#applyTheme();
      }
    };
    apply();
    this.#modeObserver = new MutationObserver(apply);
    this.#modeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    });
  }

  set config(config: PerspectiveConfig) {
    validateConfig(config ?? {}, validator);
    // until the bundle has Perspective's validator, the schema check waits for `ready` in
    // `#apply` and reports through `perspective-error`
    const unchecked = validator === undefined;
    const workspace = unchecked ? undefined : migrateConfigured(config ?? {});
    this.#authoredConfig = config || {};
    this.#config = {
      ...config,
      workspace: config?.workspace ?? config?.layout,
      panel_defaults: config?.panel_defaults ?? config?.channels,
      restore_selected_tabs_only:
        config?.restore_selected_tabs_only ?? config?.single_tab,
    };
    this.#unchecked = unchecked;
    this.#workspace = workspace;
    this.#apply();
  }
  get config(): PerspectiveConfig {
    return this.#authoredConfig;
  }

  // Element-level options, each a serializable prop queued behind wasm init.
  set themes(names: string[] | null) {
    if (names != null && !Array.isArray(names))
      throw new TypeError("themes: expected array");
    this.#themes = names?.map((name) => THEMES[name] ?? name) ?? null;
    this.#enqueue(() => this.#viewer?.resetThemes(this.#themes));
  }
  get themes(): string[] | null {
    return this.#themes;
  }

  set autosize(autosize: boolean) {
    this.#autosize = !!autosize;
    this.#enqueue(() => this.#viewer?.setAutoSize(this.#autosize!));
  }
  get autosize(): boolean | null {
    return this.#autosize;
  }

  set autopause(autopause: boolean) {
    this.#autopause = !!autopause;
    this.#enqueue(() => this.#viewer?.setAutoPause(this.#autopause!));
  }
  get autopause(): boolean | null {
    return this.#autopause;
  }

  set throttle(val: number | null) {
    this.#throttle = val;
    this.#enqueue(() => this.#viewer?.setThrottle(this.#throttle));
  }
  get throttle(): number | null {
    return this.#throttle;
  }

  /** The `ExportMethod` Ctrl+C and Cmd+C in a grid pass to the viewer's `copy`; unset restores
   * the default, `plugin`. Read at each keypress, so it restores nothing when set. */
  set copyMethod(method: ExportMethod | null) {
    this.#copyMethod = method ?? DEFAULT_COPY_METHOD;
  }
  get copyMethod(): ExportMethod {
    return this.#copyMethod;
  }

  set settings(open: boolean) {
    this.#settings = !!open;
    this.#enqueue(() => {
      // skip no-op forced toggles: in Perspective 5.2 they still flip the
      // persisted settings flag + host attribute (see the restoreWorkspace
      // heal in #apply), desyncing the flag from the sidebar
      if (
        !this.#viewer ||
        this.#viewer.hasAttribute("settings") === this.#settings
      ) {
        return;
      }
      return this.#viewer.toggleConfig(this.#settings!);
    });
  }
  get settings(): boolean | null {
    return this.#settings;
  }

  #enqueue<T>(step: () => T | Promise<T>): Promise<T> {
    const queued = this.#queue
      .catch(() => {})
      .then(async () => {
        await ready;
        return await step();
      });
    this.#queue = queued;
    return queued;
  }

  // Theme rides viewer config in 5.x; queue it behind wasm init and any
  // in-flight load/restore. Before the first `load` there is nothing to theme —
  // and restore on an empty element creates a deferred table-less panel whose
  // config-update dispatch errors ("Panel has no `table`") — so pre-load themes
  // just park in #theme, which #apply restores after loading.
  #applyTheme(): void {
    if (!this.#loaded) return;
    this.#enqueue(() => this.#restoreTheme());
  }

  // Perspective 5.13 separates the workspace interface from each panel, including inactive tabs.
  async #restoreTheme(): Promise<void> {
    if (!this.#viewer) return;
    const viewer = this.#viewer;
    const theme = this.#theme;
    const ws = (await viewer.saveWorkspace()) as Workspace;
    await viewer.restoreWorkspace({ theme });
    await Promise.all(
      Object.keys(ws.panels ?? {}).map((id) =>
        viewer.restore({ theme }, { panel: id }),
      ),
    );
  }

  // The application theme replaces saved panel themes before restored plugins render.
  #themedWorkspace(workspace: Workspace): Workspace {
    const cloned = structuredClone(workspace);
    cloned.theme = this.#theme;
    for (const panel of Object.values(cloned.panels ?? {}))
      panel.theme = this.#theme;
    return cloned;
  }

  #hasTable(name: string, config = this.#config): boolean {
    return (
      hasOwn(config.panel_defaults ?? {}, name) ||
      (config.tables ?? []).some(
        (table) => (typeof table === "string" ? table : table.name) === name,
      )
    );
  }

  #url(table: string, config = this.#config): string | undefined {
    return this.#routes.get(table) ?? (config.ws_url && wsUrl(config.ws_url));
  }

  #clientNames(table: string, config = this.#config) {
    const url = this.#url(table, config);
    const name = url && servers.get(url)?.name;
    return name ? { server: name, mirror: name + MIRROR_SUFFIX } : undefined;
  }

  #isMirrored(table: string, config = this.#config): boolean {
    const spec = config.tables?.find(
      (t) => (typeof t === "string" ? t : t.name) === table,
    );
    return (
      spec !== undefined &&
      ((typeof spec === "string" ? undefined : spec.architecture) ??
        config.default_architecture) === "client-server"
    );
  }

  // Client names are page-local. Resolve saved panels by table on every restore,
  // including after a table moves back to the default server. A mirrored table
  // may still explicitly select its server copy.
  #bind<T extends { table?: unknown; client?: unknown }>(
    panel: T,
    config = this.#config,
  ): T {
    if (typeof panel.table !== "string" || panel.client === LOCAL_NAME)
      return panel;
    const names = this.#clientNames(panel.table, config);
    if (!names || !this.#hasTable(panel.table, config)) return panel;
    const client =
      this.#isMirrored(panel.table, config) && panel.client !== names.server
        ? names.mirror
        : names.server;
    return { ...panel, client };
  }

  // Whether a panel shows the configured copy of a table. One opened on the other copy is the
  // user's own and is left to the viewer.
  #isConfigured(
    panel: { table?: string; client?: string },
    table: string,
    config = this.#config,
  ): boolean {
    if (panel.table !== table) return false;
    const names = this.#clientNames(table, config);
    if (!names || panel.client === undefined) return true;
    return (
      panel.client ===
      (this.#isMirrored(table, config) ? names.mirror : names.server)
    );
  }

  #rememberPanelConfigs(workspace: Workspace, config = this.#config): void {
    for (const panel of Object.values(workspace.panels ?? {})) {
      if (
        this.#hasTable(panel.table, config) &&
        this.#isConfigured(panel, panel.table, config)
      ) {
        this.#retainedPanelConfigsByTable.set(
          panel.table,
          structuredClone(panel),
        );
      }
    }
  }

  // `workspace` is already current: a configured layout is migrated by the `config` setter and a
  // live one is the viewer's own.
  async #restoreWorkspace(
    workspace: Workspace,
    config = this.#config,
  ): Promise<void> {
    if (!this.#viewer) return;
    this.#interrupted = this.#failures.size
      ? structuredClone(workspace)
      : undefined;
    const prepared = this.#themedWorkspace(workspace);
    for (const [name, cached] of Object.entries(
      prepared.retained_panel_configs_by_table ??
        prepared.closed_channels ??
        {},
    )) {
      if (this.#hasTable(name, config)) {
        this.#retainedPanelConfigsByTable.set(name, structuredClone(cached));
      }
    }
    delete prepared.retained_panel_configs_by_table;
    delete prepared.closed_channels;
    for (const [id, panel] of Object.entries(prepared.panels ?? {}))
      prepared.panels![id] = this.#bind(panel, config);
    for (const [name, derived] of Object.entries(prepared.derived_tables ?? {}))
      if (derived) prepared.derived_tables![name] = this.#bind(derived, config);
    this.#rememberPanelConfigs(prepared, config);
    if (
      prepared.panels &&
      (config.restore_selected_tabs_only || this.#failures.size)
    ) {
      // An unloaded client name makes Perspective fall back to another server
      // hosting the same table. Omit unavailable panels until their own URL recovers.
      const keep = new Set(
        Object.keys(prepared.panels).filter(
          (id) => !this.#unavailable(prepared.panels![id].table),
        ),
      );
      if (config.restore_selected_tabs_only) {
        for (const stack of tabStacks(prepared.layout)) {
          const selected = stack.tabs[stack.selected ?? 0];
          const active = keep.has(selected)
            ? selected
            : stack.tabs.find((id) => keep.has(id));
          for (const id of stack.tabs) if (id !== active) keep.delete(id);
        }
      }
      prepared.layout = pruneLayout(prepared.layout, keep);
      prepared.panels = Object.fromEntries(
        Object.entries(prepared.panels).filter(([id]) => keep.has(id)),
      );
      if (prepared.masters)
        prepared.masters = prepared.masters.filter((id) => keep.has(id));
      if (prepared.active && !keep.has(prepared.active)) prepared.active = null;
    }
    // Supplying `panels` replaces every plugin in Perspective 5.6, including
    // hidden tabs. Compare LIVE state so restoring a saved workspace resets user edits.
    // Only complete saved configs on the same tables/plugins can be applied as
    // updates. Plugin/style buckets merge on restore, so changes there must
    // retain replacement semantics too.
    if (prepared.panels && Object.keys(prepared.panels).length) {
      const live = (await this.#viewer
        .saveWorkspace()
        .catch(() => null)) as Workspace | null;
      if (
        live &&
        live.panels &&
        sameConfig(
          Object.keys(prepared.panels).sort(),
          Object.keys(live.panels).sort(),
        ) &&
        sameConfig(prepared.derived_tables, live.derived_tables) &&
        Object.entries(prepared.panels).every(([id, panel]) => {
          const current = live.panels![id];
          return (
            sameConfig(
              Object.keys(panel).sort(),
              Object.keys(current).sort(),
            ) &&
            (
              [
                "table",
                "client",
                "plugin",
                "version",
                "plugin_config",
                "columns_config",
              ] as const
            ).every((key) => sameConfig(panel[key], current[key]))
          );
        })
      ) {
        for (const [id, panel] of Object.entries(prepared.panels)) {
          if (!sameConfig(panel, live.panels[id]))
            await this.#viewer.restore(panel, { panel: id });
        }
        delete prepared.panels;
      }
    }
    await this.#viewer.restoreWorkspace(prepared, {
      wait_for_table: !!config.wait_for_table,
    });
    await this.#viewer.flush();
    if (
      this.#settings !== true &&
      !prepared.active &&
      this.#viewer.hasAttribute("settings")
    ) {
      await this.#viewer.toggleConfig();
    }
  }

  async #restoreTabs(layout: Workspace["layout"]): Promise<void> {
    if (this.#interrupted) {
      this.#interrupted.layout = layout;
      const live = (await this.#viewer!.saveWorkspace()) as Workspace;
      layout = pruneLayout(layout, new Set(Object.keys(live.panels ?? {})));
    }
    await this.#viewer!.restoreWorkspace({ layout });
  }

  /** Open or select a table panel using its retained configuration or defaults. */
  openTablePanel(name: string): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#hasTable(name)) throw new Error(`Unknown table: ${name}`);
      if (this.#unavailable(name))
        throw new Error(`Table unavailable: ${name}`);
      if (!this.#loaded || !this.#viewer)
        throw new Error("Perspective panel is not ready");
      const workspace = await this.#snapshot();
      this.#rememberPanelConfigs(workspace);
      const existing = Object.entries(workspace.panels ?? {}).find(
        ([, panel]) => this.#isConfigured(panel, name),
      )?.[0];
      if (existing) {
        for (const stack of tabStacks(workspace.layout)) {
          if (stack.tabs.includes(existing))
            stack.selected = stack.tabs.indexOf(existing);
        }
        await this.#restoreTabs(workspace.layout);
        return;
      }
      const panels = (workspace.panels ??= {});
      let id = `channel:${name}`;
      while (hasOwn(panels, id)) id += ":";
      panels[id] = structuredClone(
        this.#retainedPanelConfigsByTable.get(name) ?? {
          ...(hasOwn(this.#config.panel_defaults ?? {}, name)
            ? this.#config.panel_defaults![name]
            : { plugin: "Datagrid" }),
          table: name,
        },
      );
      const stack = tabStacks(workspace.layout).find((tabs) =>
        tabs.tabs.some((tab) => !workspace.masters?.includes(tab)),
      );
      if (stack) {
        stack.tabs.push(id);
        stack.selected = stack.tabs.length - 1;
      } else if (placesPanels(workspace.layout)) {
        workspace.layout = {
          type: "split-layout",
          orientation: "horizontal",
          sizes: [0.25, 0.75],
          children: [workspace.layout, { type: "tab-layout", tabs: [id] }],
        };
      } else {
        workspace.layout = { type: "tab-layout", tabs: [id] };
      }
      await this.#restoreWorkspace(workspace);
    });
  }

  /** Select a detail panel and replace filters on the supplied columns. */
  async showTable(
    name: string,
    options: ShowTableOptions = {},
  ): Promise<string> {
    const patch = structuredClone(options);
    return this.#enqueue(async () => {
      if (!this.#hasTable(name)) throw new Error(`Unknown table: ${name}`);
      if (this.#unavailable(name))
        throw new Error(`Table unavailable: ${name}`);
      if (!this.#loaded || !this.#viewer)
        throw new Error("Perspective panel is not ready");
      if (!patch || typeof patch !== "object" || Array.isArray(patch))
        throw new TypeError("options: expected object");
      if (
        patch.filter !== undefined &&
        (!Array.isArray(patch.filter) ||
          patch.filter.some(
            (clause) =>
              !Array.isArray(clause) ||
              clause.length < 2 ||
              typeof clause[0] !== "string" ||
              typeof clause[1] !== "string",
          ))
      )
        throw new TypeError("options.filter: expected filter clauses");
      const workspace = await this.#snapshot();
      const panels = workspace.panels ?? {};
      let id = Object.keys(panels).find(
        (id) =>
          this.#isConfigured(panels[id], name) &&
          !workspace.masters?.includes(id),
      );
      const existing = id !== undefined;
      if (!id) {
        id = `channel:${name}`;
        while (hasOwn(panels, id)) id += ":";
      }
      const config = existing
        ? panels[id]
        : this.#bind({
            plugin: "Datagrid",
            ...(hasOwn(this.#config.panel_defaults ?? {}, name)
              ? structuredClone(this.#config.panel_defaults![name])
              : {}),
            table: name,
            theme: this.#theme,
          });
      const update: Partial<PanelConfig> = existing ? {} : config;
      if (patch.filter?.length) {
        const columns = new Set(patch.filter.map((clause) => clause[0]));
        // a clause's term may be omitted; the declared `Filter` tuple does not say so
        update.filter = [
          ...(config.filter ?? []).filter((clause) => !columns.has(clause[0])),
          ...patch.filter,
        ] as PanelConfig["filter"];
      }
      if (Object.keys(update).length) {
        try {
          await this.#viewer.restore(update, {
            panel: id,
            wait_for_table: this.#config.wait_for_table,
          });
        } catch (error) {
          if (!existing) await this.#viewer.removePanel(id);
          throw error;
        }
      }
      // Finish the initial panel render before restoring its tab placement.
      await this.#viewer.flush();
      let stack = tabStacks(workspace.layout).find((stack) =>
        stack.tabs.includes(id),
      );
      if (!stack) {
        stack = tabStacks(workspace.layout).find((stack) =>
          stack.tabs.some((tab) => !workspace.masters?.includes(tab)),
        );
        if (stack) stack.tabs.push(id);
        else {
          stack = { type: "tab-layout", tabs: [id] };
          workspace.layout = placesPanels(workspace.layout)
            ? {
                type: "split-layout",
                orientation: "horizontal",
                sizes: [1, 3],
                children: [workspace.layout, stack],
              }
            : stack;
        }
      }
      stack.selected = stack.tabs.indexOf(id);
      await this.#restoreTabs(workspace.layout);
      await this.#viewer.flush();
      this.#rememberPanelConfigs(
        (await this.#viewer.saveWorkspace()) as Workspace,
      );
      return id;
    });
  }

  /** Close every panel for a table, retaining the last configuration for reopening. */
  closeTablePanels(name: string): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#hasTable(name)) throw new Error(`Unknown table: ${name}`);
      if (this.#unavailable(name))
        throw new Error(`Table unavailable: ${name}`);
      if (!this.#loaded || !this.#viewer)
        throw new Error("Perspective panel is not ready");
      const workspace = await this.#snapshot();
      this.#rememberPanelConfigs(workspace);
      const panels = Object.fromEntries(
        Object.entries(workspace.panels ?? {}).filter(
          ([, panel]) => !this.#isConfigured(panel, name),
        ),
      );
      const keep = new Set(Object.keys(panels));
      workspace.panels = panels;
      workspace.layout = pruneLayout(workspace.layout, keep);
      if (workspace.masters)
        workspace.masters = workspace.masters.filter((id) => keep.has(id));
      if (workspace.active && !keep.has(workspace.active))
        workspace.active = null;
      await this.#restoreWorkspace(workspace);
    });
  }

  /** Compatibility alias for openTablePanel(). */
  openChannel(name: string): Promise<void> {
    return this.openTablePanel(name);
  }

  /** Compatibility alias for closeTablePanels(). */
  closeChannel(name: string): Promise<void> {
    return this.closeTablePanels(name);
  }

  /** Apply a partial viewer configuration to one panel through the lifecycle queue. */
  async restorePanel(id: string, config: Partial<PanelConfig>): Promise<void> {
    const patch = structuredClone(config);
    return this.#enqueue(async () => {
      try {
        validator?.validate("viewer", patch);
      } catch (error) {
        throw new TypeError(`config: ${errorMessage(error)}`);
      }
      if (!this.#loaded || !this.#viewer)
        throw new Error("Perspective panel is not ready");
      const workspace = (await this.#viewer.saveWorkspace()) as Workspace;
      if (!hasOwn(workspace.panels ?? {}, id))
        throw new Error(`Unknown panel: ${id}`);
      if (typeof patch.table === "string" && this.#unavailable(patch.table))
        throw new Error(`Table unavailable: ${patch.table}`);
      await this.#viewer.restore(this.#bind(patch), { panel: id });
      await this.#viewer.flush();
      this.#rememberPanelConfigs(
        (await this.#viewer.saveWorkspace()) as Workspace,
      );
    });
  }

  #unavailable(name: string): boolean {
    const url = this.#url(name);
    return !!url && this.#failures.has(url);
  }

  #forget(url: string): void {
    servers.get(url)?.listeners.delete(this.#lost);
    this.#observed.delete(url);
    clearTimeout(this.#failures.get(url)?.timer);
    this.#failures.delete(url);
  }

  async #release(url: string): Promise<void> {
    const connection = this.#connections.get(url);
    this.#connections.delete(url);
    for (const key of connection?.mirrors ?? []) await releaseMirror(key);
  }

  #lost = (url: string, error: unknown) => {
    this.#failed(url, error);
    this.#apply();
  };

  #failed(url: string, error: unknown): void {
    if (!this.isConnected || !this.#observed.has(url)) return;
    const previous = this.#failures.get(url);
    const code = error instanceof SocketClosed ? error.code : undefined;
    if (previous?.denied) return;
    if (code === 1008) {
      clearTimeout(previous?.timer);
      this.#failures.set(url, { delay: 0, denied: true });
    } else {
      if (previous?.timer !== undefined) return;
      const delay = Math.min((previous?.delay ?? 250) * 2, 30000);
      const timer = window.setTimeout(() => {
        // Reconnect outside the viewer queue. Other servers can keep rendering
        // and accepting commands while the handshake is pending.
        const attempt = { delay };
        this.#failures.set(url, attempt);
        sharedClient(url).then(
          () => {
            if (this.#failures.get(url) === attempt) this.#apply();
          },
          (failure) => {
            if (this.#failures.get(url) === attempt) this.#failed(url, failure);
          },
        );
      }, delay);
      this.#failures.set(url, { timer, delay });
    }
    this.dispatchEvent(
      new CustomEvent("perspective-error", {
        detail: Object.assign(new Error(`${url}: ${errorMessage(error)}`), {
          ws_url: url,
          code,
        }),
        bubbles: true,
        composed: true,
      }),
    );
  }

  async #connect(
    config: PerspectiveConfig,
    generation: number,
  ): Promise<boolean> {
    const groups = new Map<string, PerspectiveTableConfig[]>();
    const routes = new Map<string, string>();
    const primary = config.ws_url && wsUrl(config.ws_url);
    if (primary) groups.set(primary, []);
    for (const item of config.tables ?? []) {
      const table = typeof item === "string" ? { name: item } : item;
      const url = table.ws_url ? wsUrl(table.ws_url) : primary;
      if (!url) continue;
      if (table.ws_url) routes.set(table.name, url);
      if (!groups.has(url)) groups.set(url, []);
      if (
        (table.architecture ?? config.default_architecture) === "client-server"
      )
        groups.get(url)!.push(table);
    }
    let changed = !sameConfig(
      Object.fromEntries(routes),
      Object.fromEntries(this.#routes),
    );
    this.#routes = routes;
    for (const url of this.#observed) {
      if (!groups.has(url)) this.#forget(url);
    }
    for (const [url, connection] of this.#connections) {
      if (
        connection.spec === JSON.stringify(groups.get(url)) &&
        !this.#failures.has(url)
      )
        continue;
      await this.#release(url);
      changed = true;
    }
    const clients = await Promise.all(
      Array.from(groups, async ([url, mirrors]) => {
        if (!this.isConnected || generation !== this.#configGeneration) return;
        const entry = server(
          url,
          url === primary ? config.ws_name : undefined,
          url !== primary,
        );
        entry.listeners.add(this.#lost);
        this.#observed.add(url);
        const failure = this.#failures.get(url);
        if (
          this.#connections.has(url) ||
          failure?.denied ||
          failure?.timer !== undefined
        )
          return;
        try {
          return { url, mirrors, client: await sharedClient(url) };
        } catch (error) {
          this.#failed(url, error);
        }
      }),
    );
    for (const result of clients) {
      if (!result || !this.isConnected || generation !== this.#configGeneration)
        continue;
      const { url, mirrors, client } = result;
      const keys: string[] = [];
      try {
        if (mirrors.length) {
          const worker = await mirrorWorker(url);
          if (generation !== this.#configGeneration) return changed;
          for (const table of mirrors)
            keys.push(await acquireMirror(url, table, client, worker));
          if (!this.#loadedMirrorWorkers.has(worker)) {
            await this.#viewer!.load(worker);
            this.#loadedMirrorWorkers.add(worker);
          }
        }
        await this.#viewer!.load(client);
        this.#connections.set(url, {
          mirrors: keys,
          spec: JSON.stringify(mirrors),
        });
        if (generation === this.#configGeneration) this.#failures.delete(url);
        changed = true;
      } catch (error) {
        for (const key of keys) await releaseMirror(key);
        this.#failed(url, error);
      }
    }
    return changed;
  }

  #apply(): void {
    const config = this.#config;
    const generation = ++this.#configGeneration;
    this.#queue = this.#queue
      .catch(() => {})
      .then(async () => {
        await ready;
        if (
          !this.isConnected ||
          !this.#viewer ||
          generation !== this.#configGeneration
        )
          return;
        try {
          const commands = this.#pendingCommandSchema;
          this.#pendingCommandSchema = null;
          if (commands) await this.#viewer.setCommandSchema(...commands);
          if (this.#unchecked) {
            validateConfig(this.#authoredConfig, validator);
            this.#workspace = migrateConfigured(this.#authoredConfig);
            this.#unchecked = false;
          }
          const changed = await this.#connect(config, generation);
          this.#loaded = this.#connections.size > 0 || this.#localLoaded;
          if (config.local && !this.#localLoaded) {
            this.#localLoaded = true;
            await this.#viewer.load(await sharedWorker());
            this.#loaded = true;
          }
          if (generation !== this.#configGeneration) return;
          if (changed && !this.#workspace && this.#readyFired) {
            // Applications can also build a workspace entirely with showTable().
            const next = await this.#snapshot();
            if (next.panels) await this.#restoreWorkspace(next, config);
          } else if (
            (this.#loaded || this.#lastWorkspace !== null) &&
            this.#workspace
          ) {
            const workspace = JSON.stringify(config.workspace);
            if (workspace !== this.#lastWorkspace || changed) {
              // Perspective 5.5 errors on a `table` no loaded client hosts; `wait_for_table`
              // restores the earlier behavior, a pending panel that fills once it is created
              let next = this.#workspace;
              if (workspace !== this.#lastWorkspace) {
                this.#retainedPanelConfigsByTable.clear();
              } else if (this.#failures.size || this.#interrupted) {
                next = await this.#snapshot();
              }
              this.#lastWorkspace = null;
              await this.#restoreWorkspace(next, config);
              this.#lastWorkspace = workspace;
            } else if (
              !!config.restore_selected_tabs_only !== this.#lastSelectedTabsOnly
            ) {
              await this.#restoreWorkspace(await this.#snapshot(), config);
            }
          } else if (this.#loaded && !this.#readyFired) {
            // A client can load before the application opens its first table.
            await this.#viewer.restoreWorkspace({ theme: this.#theme });
          }
          if (generation !== this.#configGeneration) return;
          this.#lastSelectedTabsOnly = !!config.restore_selected_tabs_only;
          await this.#notifyReady(generation);
        } catch (error) {
          // surface (don't swallow) apply failures; the queue itself stays alive,
          // and hosts can swap a loader for an error state
          console.error("perspective-panel: config apply failed", error);
          this.dispatchEvent(
            new CustomEvent("perspective-error", {
              detail: error,
              bubbles: true,
              composed: true,
            }),
          );
          throw error;
        }
      });
  }

  async #notifyReady(generation: number): Promise<void> {
    if (
      this.#readyFired ||
      !this.isConnected ||
      !this.#loaded ||
      (this.#failures.size > 0 && this.#partialReadyFired) ||
      !this.#viewer ||
      (this.#config.workspace && this.#lastWorkspace === null)
    )
      return;
    await this.#viewer.flush();
    if (generation !== this.#configGeneration || !this.isConnected) return;
    if (this.#failures.size) {
      this.#partialReadyFired = true;
      this.dispatchEvent(
        new CustomEvent("perspective-partial-ready", {
          detail: { failed_urls: [...this.#failures.keys()] },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }
    this.#readyFired = true;
    this.dispatchEvent(
      new CustomEvent("perspective-ready", { bubbles: true, composed: true }),
    );
  }

  // Keep unavailable tabs in saved layouts and overlay edits made on healthy servers.
  async #snapshot(): Promise<Workspace> {
    const live = (await this.#viewer!.saveWorkspace()) as Workspace;
    if (!this.#interrupted) return live;
    const complete = structuredClone(this.#interrupted);
    complete.panels = { ...complete.panels, ...live.panels };
    return complete;
  }

  /** The whole-element workspace config (layout tree + per-panel viewer configs). */
  async saveWorkspace(): Promise<unknown> {
    await this.#queue.catch(() => {});
    const viewer = this.#viewer;
    if (!viewer) return undefined;
    const workspace = await this.#snapshot();
    // Perspective can omit the client before it sees both hosts for a mirrored table.
    // Read the actual binding because a panel can explicitly select the server copy.
    if (this.#loadedMirrorWorkers.size) {
      for (const [id, panel] of Object.entries(workspace.panels ?? {})) {
        if (
          panel.client === undefined &&
          this.#isMirrored(panel.table) &&
          !this.#unavailable(panel.table)
        ) {
          const client = await viewer.getClient({ panel: id, wait: false });
          panel.client = client.get_name();
        }
      }
    }
    this.#rememberPanelConfigs(workspace);
    const open = new Set(
      Object.values(workspace.panels ?? {})
        .filter((panel) => this.#isConfigured(panel, panel.table))
        .map((panel) => panel.table),
    );
    const closed = Object.fromEntries(
      [...this.#retainedPanelConfigsByTable].filter(
        ([name]) => this.#hasTable(name) && !open.has(name),
      ),
    );
    if (Object.keys(closed).length)
      workspace.retained_panel_configs_by_table = structuredClone(closed);
    return workspace;
  }

  /** Compatibility workspace save using the historical closed_channels metadata key. */
  async save(): Promise<unknown> {
    const workspace = (await this.saveWorkspace()) as Workspace | undefined;
    if (workspace?.retained_panel_configs_by_table) {
      workspace.closed_channels = workspace.retained_panel_configs_by_table;
      delete workspace.retained_panel_configs_by_table;
    }
    return workspace;
  }

  /** Compatibility alias for `saveWorkspace()`. */
  savePortableWorkspace(): Promise<unknown> {
    return this.saveWorkspace();
  }

  /** Compatibility alias for `save()`. */
  saveClean(): Promise<unknown> {
    return this.save();
  }
}

/* Lend the page's one Perspective engine to any other library on the page.
 *
 * Perspective registers global custom element names, so a second copy on the page throws from
 * `customElements.define` and the two engines cannot coexist. A library that accepts an injected
 * client can skip its own `@perspective-dev` imports entirely, which is what avoids the second copy
 * -- but it needs a client to inject, and this bundle previously exported nothing to the page.
 *
 * `client(url, name?)` hands back the same websocket client `<perspective-panel>` uses for that
 * server, `mirror(url)` the worker holding that server's mirrored tables, and `worker()` the page's
 * own engine, not new ones. All stay lazy, so a page using only the borrower never starts an engine
 * it does not need, and neither does a page using only the panel.
 *
 * `version` is the Perspective version actually bundled here: a consumer resolving its own
 * `^5.3.0` can end up a patch ahead, so it should compare and refuse rather than half-work. */
Object.defineProperty(globalThis, "__spadayPerspective", {
  value: Object.freeze({
    version: __PERSPECTIVE_VERSION__,
    client: (url: string, name?: string): Promise<PspClient> =>
      sharedClient(url, name),
    mirror: (url: string): Promise<PspClient> => mirrorWorker(url),
    worker: (): Promise<PspClient> => sharedWorker(),
  }),
  configurable: true,
  enumerable: false,
  writable: false,
});

export { PerspectivePanel };
