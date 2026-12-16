// Validation of the wrapper's own settings. Perspective's — panel configs, layouts, plugin settings,
// themes — are checked by Perspective: `migrate` ahead of time (schema), the viewer when applied.
type Dict = Record<string, unknown>;
function object(value: unknown, path: string): asserts value is Dict {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${path}: expected object`);
}
function string(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError(`${path}: expected string`);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Keys of earlier releases. Any other unknown key is ignored, so without this an old configuration
// would load an empty viewer and say nothing.
const REMOVED: Record<string, string> = {
  ws_url: "name the connection in config.clients, as { server: url }",
  ws_name: "name the connection in config.clients, as { [ws_name]: url }",
  layout: "use config.workspace",
  panel_defaults: "configure each panel in config.workspace.panels",
  channels: "configure each panel in config.workspace.panels",
  restore_selected_tabs_only: "config.workspace names the panels to open",
  single_tab: "config.workspace names the panels to open",
  local:
    "call load(client) on the panel, with a worker from the bundle's `perspective`",
};

export function validateConfig(value: unknown): void {
  object(value, "config");
  for (const [key, instead] of Object.entries(REMOVED))
    if (key in value)
      throw new TypeError(`config.${key}: was removed; ${instead}`);
  if ("wait_for_table" in value && typeof value.wait_for_table !== "boolean")
    throw new TypeError("config.wait_for_table: expected boolean");
  if (value.clients != null) object(value.clients, "config.clients");
  const clients = (value.clients ?? {}) as Dict;
  for (const [name, url] of Object.entries(clients))
    string(url, `config.clients.${name}`);
  if (
    "default_architecture" in value &&
    !["server", "client-server"].includes(value.default_architecture as string)
  )
    throw new TypeError(
      "config.default_architecture: expected server or client-server",
    );
  if ("tables" in value) {
    if (!Array.isArray(value.tables))
      throw new TypeError("config.tables: expected array");
    value.tables.forEach((table, i) => {
      const path = `config.tables[${i}]`;
      if (typeof table === "string") return string(table, path);
      object(table, path);
      string(table.name, `${path}.name`);
      if (
        table.client !== undefined &&
        !Object.keys(clients).includes(table.client as string)
      )
        throw new TypeError(`${path}.client: expected one of config.clients`);
      if (
        "architecture" in table &&
        !["server", "client-server"].includes(table.architecture as string)
      )
        throw new TypeError(
          `${path}.architecture: expected server or client-server`,
        );
    });
  }
  if (value.workspace == null) return;
  let workspace = value.workspace;
  if (typeof workspace === "string") {
    try {
      workspace = JSON.parse(workspace);
    } catch {
      throw new TypeError("config.workspace: invalid JSON");
    }
  }
  object(workspace, "config.workspace");
}
