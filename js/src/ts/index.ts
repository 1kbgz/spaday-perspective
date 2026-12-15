// the guard must execute before the upstream imports register their elements
import { restoreDefine } from "./define-guard.js";
import perspective from "@perspective-dev/client";
import type {
  ExportMethod,
  HTMLPerspectiveViewerElement,
  PerspectiveViewerElementExt,
} from "@perspective-dev/viewer";
import PERSPECTIVE_THEMES from "@perspective-dev/viewer/dist/css/themes.css";
import { DEFAULT_COPY_METHOD, installClipboard } from "./clipboard.js";
import { ICON_STYLES } from "./icons.js";
import { sameConfig, validateConfig } from "./config.js";
import {
  migrateConfig,
  validatorReady,
  type SavedWorkspace,
  type Workspace,
} from "./workspace.js";

export {
  migrateLayout,
  migrateWorkspace,
  type MigratedWorkspace,
  type MigrateNotice,
} from "./workspace.js";

export type PerspectiveArchitecture = "server" | "client-server";

export interface PerspectiveTableConfig {
  name: string;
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
  wait_for_table?: boolean;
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
function server(url: string, name?: string): Server {
  const resolved = wsUrl(url);
  const existing = servers.get(resolved);
  if (existing) {
    if (name !== undefined && name !== existing.name)
      console.warn(
        `perspective-panel: ${resolved} is already the client "${existing.name}"; ws_name "${name}" is ignored`,
      );
    return existing;
  }
  const wanted = name ?? DEFAULT_NAME;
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
  const entry = { name: wanted };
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
  entry.client ??= ready.then(() =>
    perspective.websocket(wsUrl(url), { name: entry.name }),
  );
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
): Promise<string> {
  const key = mirrorKey(url, config);
  const existing = sharedMirrors.get(key);
  if (existing) {
    existing.refs += 1;
    await existing.mirror;
    return key;
  }
  const mirror = (async (): Promise<Mirror> => {
    const [remote, local] = await Promise.all([
      sharedClient(url),
      mirrorWorker(url),
    ]);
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
  await mirror.table.delete({ lazy: true }).catch(() => {});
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
    injectStyles();
    if (!customElements.get("perspective-panel"))
      customElements.define("perspective-panel", PerspectivePanel);
  });
ready.catch((error) =>
  console.error("perspective-panel: Perspective failed to load", error),
);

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
  "themes",
  "config",
  "autosize",
  "autopause",
  "throttle",
  "copyMethod",
];

// Members of earlier releases. Using one fails with its replacement's name rather than doing nothing.
const REMOVED: Record<string, string> = {
  theme:
    "light and dark follow the page's CSS `color-scheme`; name a theme in config.workspace.theme",
  settings:
    "name the panel whose sidebar is open in config.workspace.active, or call toggleConfig()",
  openTablePanel: "call addPanel(config)",
  openChannel: "call addPanel(config)",
  closeTablePanels: "call removePanel(id)",
  closeChannel: "call removePanel(id)",
  showTable: "call restore({ filter }, { panel: id })",
  restorePanel: "call restore(config, { panel: id })",
  savePortableWorkspace: "call saveWorkspace()",
  saveClean: "call saveWorkspace()",
};

// Perspective's "Pro" theme is both light and dark, and takes the operating system's setting on a
// page that declares no `color-scheme`. Here it takes the page's, which is light when undeclared,
// and spaday's `wa-dark` / `wa-light` page modes declare one. A viewer showing another theme leaves
// a "Pro" panel inside it to Perspective's own rule, since that theme sets the viewer's scheme.
const COLOR_SCHEME_STYLES = `
perspective-panel > perspective-viewer[theme="Pro"],
perspective-panel > perspective-viewer[theme="Pro"] [theme="Pro"] { color-scheme: inherit; }
:where(.wa-dark) { color-scheme: dark; }
:where(.wa-light) { color-scheme: light; }
`;

function injectStyles(): void {
  const style = document.createElement("style");
  style.textContent =
    PERSPECTIVE_THEMES.toString() + COLOR_SCHEME_STYLES + ICON_STYLES;
  document.head.appendChild(style);
}

function wsUrl(url: string): string {
  if (/^wss?:\/\//.test(url)) return url;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${url.startsWith("/") ? "" : "/"}${url}`;
}

// Perspective's own methods, forwarded to the viewer by name.
//
// These act at once: within the user gesture that calls them, or before anything is loaded.
const IMMEDIATE = [
  "agentConfig",
  "agentPrompt",
  "agentReset",
  "copy",
  "export",
  "setCommandSchema",
] as const;

// These take their turn behind the loads and restores already asked for.
const QUEUED = [
  "addPanel",
  "getPanelNames",
  "removePanel",
  "restore",
  "restoreWorkspace",
  "restyleElement",
  "save",
  "setActivePanel",
  "toggleConfig",
  "toggleWorkspaceConfig",
] as const;

// These are the viewer class's own and apply to the whole page. Set them before loading.
const STATIC = [
  "getColumnConfigDefaults",
  "getPluginConfigDefaults",
  "setColumnConfigDefaults",
  "setPluginConfigDefaults",
] as const;

type Queued<T, Name extends keyof T> = {
  [K in Name]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

type Forwarded = Pick<
  HTMLPerspectiveViewerElement,
  (typeof IMMEDIATE)[number]
> &
  Queued<HTMLPerspectiveViewerElement, (typeof QUEUED)[number]> &
  Queued<PerspectiveViewerElementExt, (typeof STATIC)[number]>;

type Client = Parameters<HTMLPerspectiveViewerElement["load"]>[0];

function call(target: object, name: string, args: unknown[]): unknown {
  return (target as Record<string, (...args: unknown[]) => unknown>)[name](
    ...args,
  );
}

// the forwarded methods are defined on the prototype by name, so the base carries their types
class PerspectivePanel extends (HTMLElement as new () => HTMLElement &
  Forwarded) {
  static {
    const forward = (
      names: readonly string[],
      run: (panel: PerspectivePanel, name: string, args: unknown[]) => unknown,
    ) => {
      for (const name of names)
        Object.defineProperty(this.prototype, name, {
          configurable: true,
          value(this: PerspectivePanel, ...args: unknown[]) {
            return run(this, name, args);
          },
        });
    };
    forward(IMMEDIATE, (panel, name, args) => call(panel.#viewer, name, args));
    forward(QUEUED, (panel, name, args) => {
      const sent = structuredClone(args); // the caller's object may change before its turn
      return panel.#enqueue(() =>
        call(panel.#viewer, name, panel.#bindArguments(name, sent)),
      );
    });
    forward(STATIC, (panel, name, args) =>
      panel.#enqueue(() =>
        call(customElements.get("perspective-viewer"), name, args),
      ),
    );
  }

  // `<perspective-panel>` is defined after `<perspective-viewer>`, so this is always a working one
  readonly #viewer = document.createElement("perspective-viewer");
  #config: PerspectiveConfig = {};
  #workspace: Workspace | undefined; // `config.workspace`, in the installed release's form
  #configGeneration = 0;
  #connection: string | null = null;
  #lastWorkspace: string | null = null;
  #lastMirrored: string | null = null;
  #localLoaded = false;
  #loadedMirrorWorkers = new Set<PspClient>();
  #mirrors: string[] = [];
  #loaded = false;
  #readyFired = false;
  #queue: Promise<unknown> = Promise.resolve();
  #themes: string[] | null = null;
  #autosize: boolean | null = null;
  #autopause: boolean | null = null;
  #throttle: number | null = null;
  #copyMethod: ExportMethod = DEFAULT_COPY_METHOD;
  #clipboard: ReturnType<typeof installClipboard> | null = null;
  #unfollowColorScheme: (() => void) | null = null;

  constructor() {
    super();
    // the viewer has no intrinsic height; fill the panel, which the embedder sizes
    this.#viewer.style.height = "100%";
    for (const name of REDISPATCH) {
      (this.#viewer as HTMLElement).addEventListener(name, (event) => {
        if (!event.bubbles) this.#dispatch(name, (event as CustomEvent).detail);
      });
    }
  }

  connectedCallback(): void {
    // properties set before the element was defined shadow its accessors; hand them over
    for (const name of [...PROPERTIES, ...Object.keys(REMOVED)]) {
      if (!Object.prototype.hasOwnProperty.call(this, name)) continue;
      const own = this as unknown as Record<string, unknown>;
      const value = own[name];
      delete own[name];
      try {
        own[name] = value;
      } catch (error) {
        this.#dispatch("perspective-error", error);
      }
    }
    if (this.#viewer.parentNode !== this) {
      this.style.display ||= "block";
      this.appendChild(this.#viewer);
    }
    this.#clipboard ??= installClipboard(
      this,
      this.#viewer,
      () => this.#copyMethod,
    );
    this.#followColorScheme();
    this.#apply();
  }

  disconnectedCallback(): void {
    this.#clipboard?.dispose();
    this.#clipboard = null;
    this.#unfollowColorScheme?.();
    this.#unfollowColorScheme = null;
  }

  #dispatch(name: string, detail?: unknown): void {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  /** The underlying `<perspective-viewer>` — the escape hatch for its imperative/query
   * API (`getTable`, `download`, `getSelection`, ...). */
  get viewer(): HTMLPerspectiveViewerElement {
    return this.#viewer;
  }

  /** Connection, tables and workspace. The one home of everything a workspace holds: changing it
   * while running is `restoreWorkspace()` and the panel methods. */
  set config(config: PerspectiveConfig) {
    validateConfig(config ?? {});
    const { workspace } = config ?? {};
    this.#workspace =
      workspace == null
        ? undefined
        : migrateConfig(workspace, "config.workspace");
    this.#config = config ?? {};
    this.#apply();
  }
  get config(): PerspectiveConfig {
    return this.#config;
  }

  // Viewer options that are not part of a workspace, each a serializable prop.
  set themes(names: string[] | null) {
    if (names != null && !Array.isArray(names))
      throw new TypeError("themes: expected array");
    this.#themes = names ?? null;
    this.#enqueue(() => this.#viewer.resetThemes(this.#themes));
  }
  get themes(): string[] | null {
    return this.#themes;
  }

  set autosize(autosize: boolean) {
    this.#autosize = !!autosize;
    this.#enqueue(() => this.#viewer.setAutoSize(this.#autosize!));
  }
  get autosize(): boolean | null {
    return this.#autosize;
  }

  set autopause(autopause: boolean) {
    this.#autopause = !!autopause;
    this.#enqueue(() => this.#viewer.setAutoPause(this.#autopause!));
  }
  get autopause(): boolean | null {
    return this.#autopause;
  }

  set throttle(val: number | null) {
    this.#throttle = val;
    this.#enqueue(() => this.#viewer.setThrottle(this.#throttle));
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

  /** The viewer's `load`, ahead of the queue: whatever is asked for next waits for the client, and
   * `config.workspace` is restored onto it. Resolves once both are done. */
  load(client: Client): Promise<void> {
    return this.#apply(this.#viewer.load(client));
  }

  /** The viewer's `saveWorkspace`, queued. A panel just added is in the layout only once the viewer
   * has flushed, and every mirrored panel's client is named. */
  saveWorkspace(
    ...args: Parameters<HTMLPerspectiveViewerElement["saveWorkspace"]>
  ): Promise<SavedWorkspace> {
    return this.#enqueue(async () => {
      const viewer = this.#viewer;
      await viewer.flush();
      const workspace = await viewer.saveWorkspace(...args);
      if (!this.#mirrors.length) return workspace;
      // Perspective names a panel's client only once it has seen two host the table. Ask for the
      // actual one, because a panel can be on the server's copy of a mirrored table.
      for (const [id, panel] of Object.entries(workspace.panels)) {
        if (!panel?.table || panel.client || !this.#isMirrored(panel.table))
          continue;
        const client = await viewer.getClient({ panel: id, wait: false });
        panel.client = client.get_name();
      }
      return workspace;
    });
  }

  // Work runs one step at a time, in the order it was asked for; a failed step fails only its caller.
  #enqueue<T>(step: () => T | Promise<T>): Promise<T> {
    const queued = this.#queue.catch(() => {}).then(step);
    this.#queue = queued;
    return queued;
  }

  // A drawn panel keeps the colors it was drawn with until it is restyled. Page modes are classes,
  // and a class can change any ancestor's `color-scheme`, so the one computed here is compared.
  #followColorScheme(): void {
    if (this.#unfollowColorScheme) return;
    const restyle = () => void this.restyleElement();
    let scheme = getComputedStyle(this).colorScheme;
    const observer = new MutationObserver(() => {
      const next = getComputedStyle(this).colorScheme;
      if (next === scheme) return;
      scheme = next;
      restyle();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    });
    const system = matchMedia("(prefers-color-scheme: dark)");
    system.addEventListener("change", restyle);
    this.#unfollowColorScheme = () => {
      observer.disconnect();
      system.removeEventListener("change", restyle);
    };
  }

  // `client-server` tables mirror into their server's worker: open the server table, take a view,
  // and replicate it. The mirror keeps the table's name, so both clients host it and a config's
  // `client` picks one (`#bind`). `server` tables (the default) are hosted by the websocket client
  // alone.
  #mirroredTables(config = this.#config): PerspectiveTableConfig[] {
    if (!config.ws_url) return [];
    return (config.tables ?? [])
      .map((t) => (typeof t === "string" ? { name: t } : t))
      .filter(
        (t) =>
          (t.architecture ?? config.default_architecture ?? "server") ===
          "client-server",
      );
  }

  #isMirrored(table: string, config = this.#config): boolean {
    return this.#mirroredTables(config).some((t) => t.name === table);
  }

  // A mirrored table is hosted twice under one name, and a config's `client` says which copy it
  // means. The declared architecture is the default: a `client-server` table with no `client` is
  // its mirror. The mirror's name on a table that is no longer mirrored becomes the server's, so a
  // layout saved before the table moved back to `server` still restores. Naming the server, where
  // dropping `client` would not, keeps the panel off a mirror that is still being released.
  #bind<T extends { table?: unknown; client?: unknown }>(
    panel: T,
    config = this.#config,
  ): T {
    const server = config.ws_url && servers.get(wsUrl(config.ws_url))?.name;
    if (!server || typeof panel?.table !== "string") return panel;
    const mirrored = this.#isMirrored(panel.table, config);
    if (mirrored && panel.client === undefined)
      return { ...panel, client: server + MIRROR_SUFFIX };
    if (!mirrored && panel.client === server + MIRROR_SUFFIX)
      return { ...panel, client: server };
    return panel;
  }

  #bindWorkspace(workspace: Workspace, config = this.#config): Workspace {
    for (const section of [workspace?.panels, workspace?.derived_tables])
      for (const [id, entry] of Object.entries(section ?? {}))
        if (entry)
          (section as Record<string, unknown>)[id] = this.#bind(entry, config);
    return workspace;
  }

  // The one thing added to a forwarded call: the client name of a mirrored table.
  #bindArguments(name: string, args: unknown[]): unknown[] {
    const [first, ...rest] = args;
    if (name === "addPanel" || name === "restore")
      return [this.#bind(first as object), ...rest];
    if (name === "restoreWorkspace")
      return [this.#bindWorkspace(first as Workspace), ...rest];
    return args;
  }

  // `workspace` is already current: the `config` setter migrated it.
  async #restoreWorkspace(
    workspace: Workspace,
    config: PerspectiveConfig,
  ): Promise<void> {
    const prepared = this.#bindWorkspace(structuredClone(workspace), config);
    // a saved workspace omits `active` when its sidebar is closed, where an update would keep it open
    prepared.active ??= null;
    // Supplying `panels` replaces every plugin in Perspective 5.6, including
    // hidden tabs. Compare LIVE state so restoring a saved workspace resets user edits.
    // Only complete saved configs on the same tables/plugins can be applied as
    // updates. Plugin/style buckets merge on restore, so changes there must
    // retain replacement semantics too.
    const panels = prepared.panels;
    if (panels && Object.keys(panels).length) {
      const live = await this.#viewer.saveWorkspace().catch(() => null);
      if (
        live?.panels &&
        sameConfig(
          Object.keys(panels).sort(),
          Object.keys(live.panels).sort(),
        ) &&
        sameConfig(prepared.derived_tables, live.derived_tables) &&
        Object.entries(panels).every(([id, panel]) => {
          const current = live.panels[id]!;
          return (
            sameConfig(
              Object.keys(panel!).sort(),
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
            ).every((key) =>
              sameConfig(
                panel![key],
                (current as unknown as Record<string, unknown>)[key],
              ),
            )
          );
        })
      ) {
        for (const [id, panel] of Object.entries(panels)) {
          if (!sameConfig(panel, live.panels[id]))
            await this.#viewer.restore(panel!, { panel: id });
        }
        delete prepared.panels;
      }
    }
    await this.#viewer.restoreWorkspace(prepared, {
      wait_for_table: !!config.wait_for_table,
    });
    await this.#viewer.flush();
  }

  // Connect and restore whatever the latest `config` asks for, after `loading` if a client was
  // handed to the panel. A step overtaken by a later one leaves the work to it.
  #apply(loading?: Promise<void>): Promise<void> {
    const config = this.#config;
    const generation = ++this.#configGeneration;
    loading?.catch(() => {}); // reported by the step below once its turn comes
    return this.#enqueue(async () => {
      try {
        if (loading) {
          await loading;
          this.#loaded = true;
        }
        if (
          this.#viewer.parentNode !== this ||
          generation !== this.#configGeneration
        )
          return;
        if (config.ws_url) await this.#connect(config, config.ws_url);
        if (config.local && !this.#localLoaded) {
          this.#localLoaded = true;
          await this.#viewer.load(await sharedWorker());
          this.#loaded = true;
        }
        if (generation !== this.#configGeneration) return;
        const workspace = JSON.stringify(config.workspace);
        if (
          this.#loaded &&
          this.#workspace &&
          workspace !== this.#lastWorkspace
        ) {
          this.#lastWorkspace = null; // a failed restore may be retried with the same workspace
          await this.#restoreWorkspace(this.#workspace, config);
          this.#lastWorkspace = workspace;
        }
        if (generation !== this.#configGeneration) return;
        await this.#notifyReady();
      } catch (error) {
        // surface (don't swallow) apply failures; the queue itself stays alive,
        // and hosts can swap a loader for an error state
        console.error("perspective-panel: config apply failed", error);
        this.#dispatch("perspective-error", error);
        throw error;
      }
    });
  }

  async #connect(config: PerspectiveConfig, url: string): Promise<void> {
    const mirrored = this.#mirroredTables(config);
    const mirroredKey = JSON.stringify(mirrored);
    const connection = JSON.stringify([url, config.ws_name ?? null]);
    if (connection === this.#connection && mirroredKey === this.#lastMirrored)
      return;
    this.#connection = connection;
    this.#lastMirrored = mirroredKey;
    for (const key of this.#mirrors.splice(0)) await releaseMirror(key);
    const remote = await sharedClient(url, config.ws_name);
    if (mirrored.length) {
      const worker = await mirrorWorker(url);
      for (const t of mirrored) this.#mirrors.push(await acquireMirror(url, t));
      if (!this.#loadedMirrorWorkers.has(worker)) {
        this.#loadedMirrorWorkers.add(worker);
        await this.#viewer.load(worker);
      }
    }
    await this.#viewer.load(remote);
    this.#loaded = true;
  }

  // One-shot readiness: connected, tables loaded, and the initial workspace (when the config
  // carries one) applied and rendered — the stable signal a branded startup overlay can key off,
  // unlike perspective-config-update, which describes config changes and never fires when
  // initialization fails.
  async #notifyReady(): Promise<void> {
    const pending = () =>
      !this.#readyFired &&
      this.isConnected &&
      this.#loaded &&
      !(this.#config.workspace && this.#lastWorkspace === null);
    if (!pending()) return;
    await this.#viewer.flush();
    if (!pending()) return;
    this.#readyFired = true;
    this.#dispatch("perspective-ready");
  }
}

for (const [name, instead] of Object.entries(REMOVED)) {
  const removed = () => {
    throw new TypeError(`perspective-panel: ${name} was removed; ${instead}`);
  };
  Object.defineProperty(PerspectivePanel.prototype, name, {
    get: removed,
    set: removed,
    configurable: true,
  });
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
