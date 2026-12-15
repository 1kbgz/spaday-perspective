import perspective from "@perspective-dev/client";
import type { Validator } from "@perspective-dev/client";
import type {
  WorkspaceConfig,
  WorkspaceConfigUpdate,
} from "@perspective-dev/viewer";
import { errorMessage } from "./config.js";

/** What `config.workspace` and `restoreWorkspace()` take. */
export type Workspace = WorkspaceConfigUpdate;

/** What `saveWorkspace()` resolves to. */
export type SavedWorkspace = WorkspaceConfig;

export type MigrateNotice = ReturnType<Validator["migrate"]>["notices"][number];

export interface MigratedWorkspace {
  value: Workspace;
  notices: MigrateNotice[];
}

export function describeNotice(notice: MigrateNotice): string {
  if (notice.kind === "Dropped")
    return `dropped by ${notice.step}, no current form for ${JSON.stringify(notice.value)}`;
  // a newer patch of this minor passes through unmigrated
  if (notice.kind === "NewerPatch")
    return `written by Perspective ${notice.version}, newer than this release; not migrated`;
  return `${notice.reason} (${notice.step})`;
}

declare const __PERSPECTIVE_VERSION__: string;

// `migrate()` takes an unstamped layout as written by 2.0.0, which would rewrite a hand-written
// current layout as a two-decade-old token (a chart's `plugin_config` emptied as pre-d3fc
// leftovers). Only a Perspective 4 envelope is left to that default; its panels carry their own
// stamps when they were ever saved.
function writtenBy(layout: Record<string, unknown>): string | undefined {
  if ("version" in layout || ("viewers" in layout && !("panels" in layout)))
    return undefined;
  return __PERSPECTIVE_VERSION__;
}

// Releases before 0.13 remembered closed panels in the workspaces they saved. Perspective does not
// know these keys, and nothing reads them any more.
const CLOSED_PANELS = ["retained_panel_configs_by_table", "closed_channels"];

// Perspective's schema check needs its `migrate` binary. Awaited at the top level, the fetch would
// hold the bundle back past the page's `load`; instead `ready` in the entry waits on it, so a panel
// that exists can check a workspace as soon as its `config` is set.
let validator: Validator | undefined;
export const validatorReady: Promise<void> = perspective
  .create_validator()
  .then(
    (loaded) => {
      validator = loaded;
    },
    (error: unknown) => {
      console.warn("perspective-panel: schema validation unavailable", error);
    },
  );

function migrateNow(workspace: unknown): MigratedWorkspace {
  const parsed: unknown =
    typeof workspace === "string" ? JSON.parse(workspace) : workspace;
  const value = structuredClone(parsed) as Record<string, unknown>;
  const forgotten: MigrateNotice[] = [];
  const plain = value && typeof value === "object" && !Array.isArray(value);
  if (plain)
    for (const key of CLOSED_PANELS) {
      if (!(key in value)) continue;
      delete value[key];
      forgotten.push({
        kind: "Approximated",
        pointer: `/${key}`,
        reason: "closed panels are no longer remembered",
        step: "spaday-perspective 0.13",
      });
    }
  if (!validator) return { value, notices: forgotten };
  const migrated = validator.migrate<Workspace>(
    "workspace",
    value,
    plain ? writtenBy(value) : undefined,
  );
  return {
    value: migrated.value,
    notices: [...forgotten, ...migrated.notices],
  };
}

export async function migrateWorkspace(
  workspace: unknown,
): Promise<MigratedWorkspace> {
  await validatorReady;
  return migrateNow(workspace);
}

export async function migrateLayout(layout: unknown): Promise<Workspace> {
  const { value, notices } = await migrateWorkspace(layout);
  for (const notice of notices)
    console.warn(`layout${notice.pointer}: ${describeNotice(notice)}`);
  return value;
}

// Earlier releases of this wrapper wrote the application's theme onto every panel, and since
// Perspective 5.13 onto the workspace, so what they saved would pin one appearance for good. A
// saved workspace whose themes are all that stamp loses them. Perspective before 5.13 had no
// workspace theme, so its absence only counts in a workspace that old; in a newer one it means the
// panels were themed by hand. A layout nobody saved (it has no `version`) is kept as written.
function dropThemeStamp(value: Workspace, source: unknown): void {
  const { version, viewers } = (
    typeof source === "string" ? JSON.parse(source) : source
  ) as { version?: string; viewers?: unknown };
  if (version === undefined && viewers === undefined) return;
  const [major, minor] = (version ?? "4.0").split(".").map(Number);
  const panels = Object.values(value.panels ?? {});
  const stamp = panels[0]?.theme;
  if (stamp !== "Pro Light" && stamp !== "Pro Dark") return;
  const unthemed = major < 5 || (major === 5 && minor < 13);
  if (value.theme !== stamp && !(unthemed && value.theme === undefined)) return;
  if (panels.some((panel) => panel?.theme !== stamp)) return;
  delete value.theme;
  for (const panel of panels) delete panel!.theme;
}

export function migrateConfig(workspace: unknown, path: string): Workspace {
  let migrated: MigratedWorkspace;
  try {
    migrated = migrateNow(workspace);
  } catch (error) {
    throw new TypeError(`${path}: ${errorMessage(error)}`);
  }
  const dropped = migrated.notices.filter((n) => n.kind === "Dropped");
  if (dropped.length)
    throw new TypeError(
      dropped
        .map((n) => `${path}${n.pointer}: ${describeNotice(n)}`)
        .join("; "),
    );
  for (const notice of migrated.notices)
    console.warn(`${path}${notice.pointer}: ${describeNotice(notice)}`);
  dropThemeStamp(migrated.value, workspace);
  return migrated.value;
}
