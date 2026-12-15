import { bundle } from "./tools/bundle.mjs";
import { bundle_css } from "./tools/css.mjs";

import fs from "fs";
import cpy from "cpy";

// The version bundled, read from the resolved dependency rather than the declared range.
const PERSPECTIVE_VERSION = JSON.parse(
  fs.readFileSync("node_modules/@perspective-dev/client/package.json", "utf8"),
).version;

// Perspective is bundled with the wrapper. What stays a file of its own goes beside the bundle: the
// engine binaries, fetched as they are needed (src/ts/perspective.ts), and the agent's `docs`, fetched
// by applications that configure it.
const PERSPECTIVE_FILES = [
  "viewer/dist/wasm/perspective-viewer.wasm",
  "viewer/dist/docs/perspective-docs.json",
  "client/dist/wasm/perspective-migrate.wasm",
  "server/dist/wasm/perspective-server.wasm",
  "server/dist/wasm/perspective-server.memory64.wasm",
];

async function build() {
  fs.rmSync("dist", { recursive: true, force: true });
  fs.rmSync("../spaday_perspective/extension", {
    recursive: true,
    force: true,
  });

  // Bundle css
  await bundle_css();

  // Copy HTML
  await cpy("src/html/*", "dist/");

  // Copy images
  if (fs.existsSync("src/img")) {
    fs.mkdirSync("dist/img", { recursive: true });
    await cpy("src/img/*", "dist/img");
  }

  await bundle({
    entryPoints: ["src/ts/index.ts"],
    outfile: "dist/cdn/index.js",
    define: { __PERSPECTIVE_VERSION__: JSON.stringify(PERSPECTIVE_VERSION) },
  }).catch(() => process.exit(1));

  await cpy(
    PERSPECTIVE_FILES.map((file) => `node_modules/@perspective-dev/${file}`),
    "dist/cdn/perspective",
    { flat: true },
  );

  // the exact version of every library this package serves, read by the Python package as its
  // ComponentPackage.provides, so spaday can reconcile it with the other packages on a page
  const { dependencies = {} } = JSON.parse(
    fs.readFileSync("package.json", "utf8"),
  );
  const served = Object.fromEntries(
    Object.keys(dependencies).map((name) => [
      name,
      JSON.parse(fs.readFileSync(`node_modules/${name}/package.json`, "utf8"))
        .version,
    ]),
  );
  fs.writeFileSync(
    "dist/versions.json",
    `${JSON.stringify(served, null, 2)}\n`,
  );

  // Copy servable assets to python extension
  fs.mkdirSync("../spaday_perspective/extension", { recursive: true });
  await cpy("dist/**/*", "../spaday_perspective/extension");
}

await build();
