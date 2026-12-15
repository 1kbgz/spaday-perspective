// Validation of the wrapper's own settings. Perspective's — panel configs, layouts, plugin settings,
// themes — are checked by Perspective: `migrate` ahead of time (schema), the viewer when applied.
type Dict = Record<string, unknown>;
export function sameConfig(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Dict;
  const right = b as Dict;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameConfig(left[key], right[key]),
    )
  );
}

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
  layout: "use config.workspace",
  panel_defaults: "configure each panel in config.workspace.panels",
  channels: "configure each panel in config.workspace.panels",
  restore_selected_tabs_only: "config.workspace names the panels to open",
  single_tab: "config.workspace names the panels to open",
};

export function validateConfig(value: unknown): void {
  object(value, "config");
  for (const [key, instead] of Object.entries(REMOVED))
    if (key in value)
      throw new TypeError(`config.${key}: was removed; ${instead}`);
  for (const key of ["local", "wait_for_table"])
    if (key in value && typeof value[key] !== "boolean")
      throw new TypeError(`config.${key}: expected boolean`);
  if (value.ws_url != null) string(value.ws_url, "config.ws_url");
  if (value.ws_name != null) {
    string(value.ws_name, "config.ws_name");
    if (value.ws_name === "local")
      throw new TypeError("config.ws_name: local is the page's own worker");
  }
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
