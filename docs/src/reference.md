# API reference

## `PerspectiveViewer`

Tag: `<perspective-panel>`. `PerspectiveViewer` aliases the existing validated `PerspectivePanel`
class; both imports serialize to the same tag. The wrapper connects Perspective's multi-panel
`<perspective-viewer>` to a server and restores a workspace into it; everything after that is
Perspective's own.

| State                                                                                | Where it lives                                               | Changing it while running                                                                     |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| The workspace: layout, theme, open sidebar, global filters, masters, and every panel | `config.workspace`                                           | `restoreWorkspace(update)`                                                                    |
| One panel                                                                            | `config.workspace.panels[id]`                                | `restore(update, {"panel": id})`, `addPanel(config)`, `removePanel(id)`, `setActivePanel(id)` |
| Viewer options that a workspace does not save                                        | `themes`, `autosize`, `autopause`, `throttle`, `copy_method` | Set the property                                                                              |
| Server connection and mirrored tables                                                | The other `config` keys                                      | Set `config`                                                                                  |
| Tables held in the browser                                                           | A worker the page creates                                    | `load(client)`; see [Tables held in the browser](#tables-held-in-the-browser)                 |

| Prop          | Type        | Description                                                                                            |
| ------------- | ----------- | ------------------------------------------------------------------------------------------------------ |
| `config`      | mapping     | Connection, tables, and the workspace. See [Configuration](#configuration).                            |
| `themes`      | `list[str]` | Perspective theme names offered by the status-bar picker. See [Themes](#themes).                       |
| `autosize`    | `bool`      | Auto-size mode (on by default).                                                                        |
| `autopause`   | `bool`      | Pause rendering while not visible (on by default).                                                     |
| `throttle`    | `int`       | Render throttle in milliseconds; unset restores adaptive throttling.                                   |
| `copy_method` | `str`       | The `ExportMethod` Ctrl+C / Cmd+C in a grid copies with; `plugin` by default. See [Methods](#methods). |

```{eval-rst}
.. autoclass:: spaday_perspective.PerspectiveViewer
   :members:
```

## Configuration defaults

The following are the viewer's static configuration-default methods, forwarded with their
arguments unchanged. They are instance methods here so that `Invoke` can reach them, and they
return promises: each runs through the panel's queue, so a `Sequence` can order a setter before a
config.

| Method                                        | Arguments                                    | Result                                       |
| --------------------------------------------- | -------------------------------------------- | -------------------------------------------- |
| `setPluginConfigDefaults(defaults, options?)` | Mapping or `null`; optional `{plugin}`       | No value                                     |
| `getPluginConfigDefaults()`                   | None                                         | List of `{defaults, plugin?}` entries        |
| `setColumnConfigDefaults(defaults, options?)` | Mapping or `null`; optional `{plugin, type}` | No value                                     |
| `getColumnConfigDefaults()`                   | None                                         | List of `{defaults, plugin?, type?}` entries |

Defaults apply to **every Perspective viewer on the page**, including viewers outside this wrapper.
Set them before assigning connection/workspace config or restoring any viewer. Separate wrappers
have separate lifecycle queues; the application must finish initialization before loading them.
Removing a wrapper does not remove defaults. Saved workspaces omit defaults and do not contain the
application's defaults registry.

Each setter merges values for the same options. A `null` value removes a key at any depth;
`defaults=null` removes all defaults for those options. Column types are `integer`, `float`,
`string`, `boolean`, `date`, and `datetime`. Perspective validates arguments and applies scope
precedence and format merging. See its [configuration defaults reference](https://perspective-dev.github.io/guide/how_to/javascript/config_defaults.html).

`find` and `openFind` are not wrapper APIs. The market-monitor example implements its Find dialog
with Python components and the viewer's `restore` method.

## Migrating from 0.12

0.13 keeps one home for state, `config.workspace`, and one set of methods, Perspective's. A removed
property, config key or method fails with an error that names its replacement, in Python where Python
can see it and in the browser otherwise.

| Removed                                                                                   | Use instead                                                                                                                           |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `theme` property, its `light` / `dark` shorthands, `THEMES`, `Theme.LIGHT` / `Theme.DARK` | `config.workspace.theme`, or `config.workspace.panels[id].theme` for one panel, with Perspective's own names: `Pro Light`, `Pro Dark` |
| `settings` property                                                                       | `config.workspace.active` at load, `toggleConfig()` afterwards                                                                        |
| `config.layout`                                                                           | `config.workspace`                                                                                                                    |
| `config.panel_defaults`, `config.channels`                                                | `config.workspace.panels[id]`                                                                                                         |
| `config.restore_selected_tabs_only`, `config.single_tab`                                  | Nothing; `config.workspace` names the panels to open                                                                                  |
| `config.ws_url`, `config.ws_name`                                                         | `config.clients`, as `{ws_name: ws_url}`. The name was `server` when unset; keep it for workspaces already saved                      |
| `config.local`                                                                            | Leave `clients` out and call `load(client)`                                                                                           |
| `openTablePanel(name)`, `openChannel(name)`                                               | `addPanel(config)`                                                                                                                    |
| `closeTablePanels(name)`, `closeChannel(name)`                                            | `removePanel(id)`                                                                                                                     |
| `showTable(name, {filter})`                                                               | `restore({filter}, {panel: id})`, and `setActivePanel(id)` to point the sidebar at it                                                 |
| `restorePanel(id, config)`                                                                | `restore(config, {panel: id})`                                                                                                        |
| `saveClean()`, `savePortableWorkspace()`                                                  | `saveWorkspace()`                                                                                                                     |
| `save()` returning the whole workspace                                                    | `saveWorkspace()`. `save()` is now Perspective's: one panel                                                                           |
| The page's import map for `@perspective-dev/*`, `globalThis.__spadayPerspective`          | A copy of Perspective of your own; see [`package`](#package)                                                                          |

Some behavior changes with them:

- Panels are addressed by id, not by table name. `addPanel` resolves to the id it generated.
- Closing a panel forgets it. To reopen it, add a panel with the settings wanted.
- Setting a filter replaces the panel's whole filter; `showTable` merged it by column.
- A panel's own theme is kept. The application's theme used to overwrite it.
- `config.tables` matters only for mirrored tables. The viewer lists whatever the server hosts.
- `<perspective-viewer>` is not defined on the page, so `document.createElement("perspective-viewer")`
  in application code makes an inert element. Use the panel's `viewer`.
- The agent's `perspective-docs.json` moved; see [Methods](#methods).

Workspaces saved by earlier releases still restore. Those releases wrote the application's theme onto
every panel, so a saved workspace that is uniformly `Pro Light` or `Pro Dark` loses those themes and
takes the one you configure; one that mixes themes keeps them. `retained_panel_configs_by_table` and
`closed_channels`, the memory of closed panels, are dropped with a warning.

## Configuration

| Key                    | Type             | Description                                                                                                                                                                                                           |
| ---------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clients`              | mapping          | Perspective clients by name, as `{name: websocket URL}`. Each is loaded into the viewer, and a panel config's `client` names one. Relative URLs use the current host. Without any the panel waits for `load(client)`. |
| `tables`               | `list`           | The tables to mirror, as `{name, client, architecture, index, limit}` mappings, or names (`str`) that take `default_architecture`. `client` is the one of `clients` that hosts the table, the first when omitted.     |
| `default_architecture` | `str`            | `server` (default) or `client-server`, applied to `tables` entries without their own `architecture`.                                                                                                                  |
| `workspace`            | mapping or `str` | Perspective's workspace config, as `saveWorkspace()` returns it and `restoreWorkspace()` accepts it, or the same as a JSON string.                                                                                    |
| `wait_for_table`       | `bool`           | Leave a panel whose `table` no loaded client hosts yet empty and pending until it is created, instead of erroring (the default).                                                                                      |

A **table** holds data. A **view** defines a query over a table. A **panel** displays a view in a
workspace. A **workspace** contains the layout tree and the panels, keyed by id:

```python
workspace = {
    "layout": {"type": "tab-layout", "tabs": ["blotter", "by_symbol"], "selected": 0},
    "active": "blotter",  # the panel whose settings sidebar is open; leave out for a closed sidebar
    "panels": {
        "blotter": {"table": "trades", "columns": ["symbol", "price"]},
        "by_symbol": {"table": "trades", "plugin": "Y Bar", "group_by": ["symbol"], "columns": ["price"]},
    },
}
```

Assigning a different `workspace` restores the whole
of it with one `restoreWorkspace()` call, resetting what the user changed.
The wrapper queues asynchronous changes in assignment order.

Client names belong to the page, as in Perspective: panels that name the same client share its
connection, and naming it with another URL is an error. The panel loads all of its clients or none. If
one cannot connect, `perspective-error` reports it and nothing is drawn, because Perspective draws a
panel whose `client` is missing from any other client hosting a table of that name.

For a `client-server` mirror, omitted `index` and `limit` options are inherited from the source table.
Explicit options apply to the local copy, except that `limit` is ignored with a warning when the
source table is indexed. Composite indexes are supported.

### Validation and enums

The public `spaday_perspective.PerspectiveViewer` validates literal configuration when serialized
with `to_node()` (including through `serve()` or a widget). This includes `.prop("config", ...)`
updates. `validate_config(config)` performs the same check explicitly and raises `ValueError`
with a path such as `config.tables[0].name`. Browser property setters
validate reactive config updates before accepting them. Computed expressions are checked when
their result reaches the browser, not while authoring the expression.

The wrapper checks its own settings: flags, table descriptors, and keys that earlier releases had.
Perspective's `migrate` checks the workspace against its schema ahead of time, naming the offending
value by JSON pointer, such as
`` config.workspace: migrated config is invalid at `/panels/grid`: … ``. Information an upgrade
would drop is rejected the same way. Plugin settings, theme names, and table and column names are
the viewer's to check when the workspace is applied; it reports through `perspective-error`, for
example `` Invalid `plugin_config.edit_mode`: … ``. The Python enums below are checked against the
installed Datagrid's declarations.

Without `perspective-python` installed, as in the Pyodide example, the Python check passes
workspaces through to the browser.

Python string enums are exported for configuration:

- `EditMode`: `EDIT`, `READ_ONLY`, `SELECT_ROW`, `SELECT_COLUMN`, `SELECT_REGION`, `SELECT_ROW_TREE`.
- `Alignment`: `TOP_LEFT`, `TOP`, `TOP_RIGHT`, `LEFT`, `CENTER`, `RIGHT`, `BOTTOM_LEFT`, `BOTTOM`, `BOTTOM_RIGHT`.
- `Theme`: `PRO`, `PRO_LIGHT`, `PRO_DARK`.

Enum members serialize to Perspective's string values. Plain strings remain accepted.
Application-defined theme names remain valid. The scroll setting is `plugin_config.scroll_lock`, a
boolean, not an enum.

Perspective 4 workspace envelopes (`viewers`, `detail`, `master`) are migrated before restoration.
Migration preserves panel configuration, selected tabs, master panels, and split proportions. Missing
or empty split sizes use equal shares; a missing master/detail split uses 25/75. Version 5 layouts are
unchanged by migration, which checks the result against Perspective's schema.

`spaday_perspective.migrate_layout(layout)` accepts a mapping or JSON string and returns the same
representation without modifying the input. Existing v5 layouts and invalid JSON strings pass
through unchanged. The browser bundle exports the mapping-only equivalent, `migrateLayout(layout)`,
which returns a promise.

## Themes

`config.workspace.theme` names the theme of the viewer and of every panel without one of its own, and
`config.workspace.panels[id].theme` that of one panel. `restoreWorkspace({"theme": ...})` and
`restore({"theme": ...}, {"panel": id})` change them while running. The names are Perspective's, such as
`Pro Light` and `Pro Dark`, or those of an application's own themes whose CSS is on the page. A saved
workspace contains the themes that are set.

With none set the theme is `Pro`, which Perspective draws light or dark to match the page's CSS
`color-scheme`, or the operating system when the page declares none. Perspective reads that when it
draws, so call `restyleElement()` after changing it.

`themes` lists the names in the status-bar picker. Include `Pro`: the viewer shows the first theme
listed when the workspace names none. A map chart's tiles are its `plugin_config.map_tile_provider`
and follow neither the theme nor the page.

## Tables held in the browser

A config without `clients` connects to nothing. The page creates its own worker with `perspective`,
Perspective's client module, exported from the bundle, and hands it to the panel:

```html
<script type="module">
  import { perspective } from "/components/perspective/cdn/index.js";
  const worker = await perspective.worker();
  await worker.table([{ symbol: "NVDA", price: 181.46 }], { name: "trades" });
  await customElements.whenDefined("perspective-panel");
  await document.querySelector("perspective-panel").load(worker);
</script>
```

`load(client)` restores `config.workspace`, whether it was set before or is set later, and resolves once
that is drawn. Panels given the same client share it. A panel that also has `clients` shows tables of
them all; a panel config's `client` names one when they host the same table. Python cannot send a client, so
this is for page scripts and browser-only hosts such as the bundled Pyodide example; normal Python
deployments should keep bulk data on Perspective's websocket.

## Table architectures

A `server` table (the default) reads over the websocket: every scroll, sort, and filter round-trips
to the Python server. A `client-server` table mirrors into a Web Worker engine: the wrapper
opens a view of the server table and passes it to the worker's `table(view, options)` API.
Reads are then local; the server stays authoritative for writes. Set architectures in the
initial `config` — changing the mirrored set later reconnects.

Perspective's native mirroring maintains the replica through source updates, removals, clear, and
replace operations. Wrappers using the same connection, table, and mirror options share a local
table and subscription. A mirror inherits the server table's column descriptions but not the
table's own. The server architecture keeps the data on the server; a client-server
mirror stores a copy in browser memory.

## Commands

`setCommandSchema(schema, options?)` is the viewer's own method, forwarded unchanged. `schema`
is a synchronous function from Perspective's command context to `{commands}`, or `null` to remove
it; `options.scopes` lists the surfaces it is evaluated for: `context-menu` (the default),
`datagrid-row`, `datagrid-cell` and `chart-tooltip`. It can be called as soon as
`<perspective-panel>` is defined, before the panel is connected or loaded. See Perspective's
[custom commands guide](https://perspective-dev.github.io/guide/how_to/javascript/commands.html)
for the context, `hit` and `CommandSpec`.

The schema is a function, so it is set from a script on the page; Python cannot author it. Python
handles the result:

```html
<script type="module">
  const commands = [{ kind: "Command", key: "delete", label: "", icon: "delete", title: "Delete order" }];
  // a grouped row's `id` is its group path and the total row's is empty; neither is an order
  const schema = ({ table, hit }) => ({
    commands: table === "orders" && hit?.id?.length && !hit.row_path.length ? commands : [],
  });
  await customElements.whenDefined("perspective-panel");
  let panel;
  while (!(panel = document.querySelector("#orders"))) await new Promise(requestAnimationFrame);
  await panel.setCommandSchema(schema, { scopes: ["datagrid-row"] });
</script>
```

Pass the script to `serve(head=...)`. `icon` names a `--psp-icon--<name>--mask-image` property on
the viewer: Perspective's themes define `copy`, `close`, `export` and others, and this package adds
`delete`, `add` and `share`. An empty `label` with an `icon` gives an icon-only button whose
`title` is its tooltip and accessible name.

Picking a command fires `perspective-command`, re-dispatched from the panel, with `{key, context}`:

```python
panel.on(
    "perspective-command",
    CallEndpoint("POST", "/orders/delete", obj({"id": event_prop("detail.context.hit.id")})),
)
```

`detail.context.hit.id` is a list of the table's index values, `[7]` for an order whose `id` is 7
and the key tuple in index order for a composite index.
The application owns authorization, confirmation and mutation; nothing changes automatically. A
handler that changes state the schema reads calls `viewer.invalidate()` to redraw the buttons.

The Datagrid places its command column by `plugin_config.command_column` (`left` by default,
`right`, `tree` after the group columns, or `none`) and shows cell buttons while
`plugin_config.command_cells` is true. Both are per-panel plugin config in `config.workspace`,
saved by Perspective. The Datagrid accepts them only once it has drawn with the scope declared, so
they are dropped from the workspace a page loads with; apply them afterwards with `restore`.
The schema itself is not saved and survives restores.

Migrating from `row_actions`, removed in 0.9.0:

| `row_actions`                                                  | Commands                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| the `row_actions` prop                                         | a page script calling `setCommandSchema`                                               |
| table name key                                                 | test `context.table` in the schema                                                     |
| indexed column key                                             | scope `datagrid-cell`, testing `hit.column_names`                                      |
| `@` dedicated column with `position`                           | scope `datagrid-row`; the side is `plugin_config.command_column`                       |
| `header`                                                       | gone; the command column has no header text                                            |
| `action`                                                       | `key`                                                                                  |
| `label`                                                        | `title`                                                                                |
| `text`                                                         | `label`, empty for an icon-only button                                                 |
| disabled on grouped, split or unindexed rows                   | return no commands unless `hit.id` is non-empty and `hit.row_path` is empty            |
| `perspective-row-action` `{action, panel, table, column, key}` | `perspective-command` `{key, context}`; the row key is `context.hit.id`, always a list |
| `TOKENS` and `--spa-perspective-action-*`                      | gone; buttons follow the Perspective theme                                             |

## Events

The viewer's observational events reach the panel as bubbling DOM events usable from spaday's
`.on(...)`; the panel re-dispatches the ones Perspective does not bubble itself: `perspective-click`, `perspective-select`,
`perspective-global-filter`, `perspective-global-filter-update`, `perspective-config-update`,
`perspective-toggle-settings`, `perspective-toggle-workspace-settings`,
`perspective-statusbar-pointerdown`, `perspective-table-delete`,
`perspective-active-panel-update`, `perspective-command`, and `perspective-agent-tool`.
`perspective-config-update` fires on user edits (layout drags, view changes, filters). A handler can
call `saveWorkspace()` to capture the whole workspace for persistence; the event payload is not a
workspace token. Two wrapper lifecycle events complete the picture:
`perspective-ready` fires once, after the panel has connected, loaded its tables, and applied and
rendered its initial workspace config — the signal to dismiss a branded startup overlay — and
`perspective-error` fires when a config apply fails (connection, mirror, or restore), with the error
in `detail`, so a host can swap its loader for an error state. The cancelable `*-before` events are not re-dispatched; attach to
the viewer directly for those.

## Methods

Every method is the viewer's own, forwarded by name with its arguments unchanged; see
[Perspective's reference](https://perspective-dev.github.io/guide/). Python dispatches them with
`Invoke`, and `result=` stores what they resolve to.

| Method                                                                                                                                                                                                                                     | When it runs                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `copy`, `export`, `setCommandSchema`, `agentConfig`, `agentPrompt`, `agentReset`                                                                                                                                                           | At once, within the user gesture that calls it or before anything is loaded |
| `load(client)`                                                                                                                                                                                                                             | At once; later calls wait for it                                            |
| `addPanel`, `removePanel`, `setActivePanel`, `getPanelNames`, `restore`, `save`, `restoreWorkspace`, `saveWorkspace`, `restyleElement`, `toggleConfig`, `toggleWorkspaceConfig`, and the [configuration defaults](#configuration-defaults) | In turn, behind the loads and restores already asked for                    |

Queued methods return promises and take a snapshot of their arguments. A call that fails rejects
without holding up the next. The wrapper adds one thing: a config for a [mirrored](#table-architectures)
table that names no `client` gets the mirror's, and `saveWorkspace()` names it.

`config.workspace` is what to open; these change what is open:

```python
from spaday import Invoke, Sequence, by_id, element

grid = by_id("workspace")
element("button").text("Buy trades").on(
    "click", Invoke(grid, "restore", {"filter": [["side", "==", "Buy"]]}, {"panel": "blotter"})
)
element("button").text("New blotter").on("click", Invoke(grid, "addPanel", {"table": "trades"}, result="panel_id"))
element("button").text("Close").on("click", Invoke(grid, "removePanel", "blotter"))
```

- `restore(update, {panel})` changes the keys it is given and leaves the rest; without `panel` it acts
  on the active panel. A key's value is replaced as a whole, a filter included. An id that is not open
  is created when the update has a `table`, and rejected otherwise.
- `addPanel(config)` requires `table`, opens the panel in a split of its own beside the others, and
  resolves to its generated id. To place it, restore a `layout` that names it.
- `removePanel(id)` closes a panel, the last one too. An id that is not open is ignored.
- `setActivePanel(id)` points the sidebar and toolbar at a panel. It does not bring a tab to the front;
  `restoreWorkspace({"layout": ...})` with that tab `selected` does, and keeps the panels as they are.
- `restoreWorkspace(update)` changes the keys it is given, and `None` resets one. `panels` is the
  whole set, so naming it replaces every panel.
- `saveWorkspace()` resolves to everything `config.workspace` accepts, once pending work has finished.
  Storage and downloads are the application's. `save({panel})` resolves to one panel's config.

`copy(options?)` and `export(options?)` address one panel.
`options` is Perspective's `ExportOptions`, `{method?, panel?}`: `method` is an `ExportMethod`
(`csv` by default; `csv-selected`, `json`, `json-selected`, `arrow`, `plugin`, ...) and `panel`
defaults to the active panel. `export` resolves to the data in that method's type, a string for the
CSV methods and an object of columns for the JSON ones; it is what the example's **Export CSV**
button downloads. `copy` writes the
data to the clipboard from within a user gesture, so call it directly from a click handler. It
rejects when the write fails or is denied, and a `-selected` method rejects with
"Nothing is selected" when the panel has no selection. Copying needs a secure context (HTTPS or
localhost); there is no fallback.

Two button patterns follow. A whole-view button calls `copy()` and is always enabled. A
selected-view button calls `copy({"method": "csv-selected"})` and is disabled until
`perspective-select` reports a non-null detail, re-reading `viewer.getSelection()` when
`perspective-active-panel-update` fires, since both address the active panel. A copy snapshots the
selection when called, so later selection, focus or config changes do not alter what is written.
Clicking a panel's body activates it, so a button outside the panel needs no focus tracking.

Ctrl+C and Cmd+C inside a grid call `copy({"method": <copy_method>, "panel": <that grid>})`.
`copy_method` (`copyMethod` in JavaScript) is any `ExportMethod` and defaults to `plugin`: the
Datagrid's own text for the selection, tab-separated and formatted as displayed with no header row,
or for the whole view when nothing is selected. Set `copy_method="csv-selected"` for the selection
as CSV with a header, which was the behavior through 0.10. It is read at each keypress, so changing
it restores nothing, and unsetting it returns to the default. The panel adds no selection guard and
no method list of its own, so Perspective's rejections (nothing selected for a `-selected` method,
an unknown method, a denied clipboard) are reported as `perspective-copy-error` with
`{message, error}`; the application owns notifications. Inputs, editable content, and ordinary
browser text selections keep native copying.

`toggleConfig(force?)` opens or closes the settings sidebar of the active panel, and
`config.workspace.active` is its saved state. `toggleWorkspaceConfig(force?)` opens or closes the viewer's workspace panel (its tables, the workspace as JSON, and the agent chat), and
toggles when `force` is omitted. `perspective-toggle-workspace-settings` reports the new state as a
boolean `detail`. The state is not saved with the workspace, so there is no prop for it.

`agentConfig(config)`, `agentPrompt(prompt)` and `agentReset()` drive the viewer's embedded LLM
agent; see Perspective's documentation for `config`. All
three take JSON, so Python dispatches them with `Invoke`, and `agentPrompt` resolves with the
agent's reply for `result=`. `agentConfig` throws on an invalid `config`; otherwise its promise
resolves once `config.docs` has loaded and rejects if it fails to. `perspective-agent-tool` is re-dispatched from the panel for each tool
the agent calls. The agent's `docs` bundle is served at
`components/perspective/cdn/perspective/perspective-docs.json`. Limits:

- `config.engine`, and `config.docs` as a `Response` or a promise, are in-page objects; set those
  from a page script calling `panel.agentConfig(...)`. From Python, pass `docs` as the parsed bundle.
- An `apiKey` passed from Python is visible in the page. Point `url` at a same-origin proxy that
  adds the key on the server.
- A failed `agentPrompt` rejects with an error carrying `retry()`, which `Invoke` cannot reach;
  invoke `agentPrompt` again.
- The `perspective-agent-tool` detail is a JSON string of `{name, args}`, so `event_prop("detail")`
  is that string and `detail.name` does not resolve.
- The configuration is not saved with the workspace, and `agentConfig` replaces the conversation.

`viewer` returns the underlying `<perspective-viewer>` element — the escape hatch for the rest of its
API (`getTable`, `getSelection`, `download`, ...), typically from a `NamedJs` handler.

## `package`

`spaday_perspective.package` is named `perspective`. Its browser asset, `cdn/index.js`, is one bundle
of `<perspective-panel>` and the Perspective it was built with: client, viewer, Datagrid, charts,
Summary and themes. Beside it, `cdn/perspective/` holds Perspective's WebAssembly binaries, fetched when
first needed, and the agent's `perspective-docs.json`. A page that only connects to a server never
fetches an engine. `components` contains `PerspectiveViewer`; `catalog` returns the wrapper's property,
event, and slot schema.

The bundle registers Perspective's elements in a registry of its own, so `<perspective-panel>` is the
only element it defines on the page. A library that uses Perspective brings its own copy, from the same
`major.minor` release: Perspective's binaries are shared across a page, and it refuses to load two
releases. A page that makes a client with `@perspective-dev/client` alone must load this bundle first.
Browsers without
[scoped registries](https://developer.mozilla.org/en-US/docs/Web/API/CustomElementRegistry/CustomElementRegistry)
use the page's registry, where two copies on one page are not supported.

## Restoring saved workspaces

Config updates skip superseded work that has not started. An already-running restore finishes before
the newest config applies. Methods remain queued in order.
