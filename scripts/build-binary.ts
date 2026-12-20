import { build } from "esbuild";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "../src/core/runtime.js";
import { bundledNotices } from "./notices.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
if (Number(process.versions.node.split(".")[0]) < 26) throw new Error("Node.js 26+ is required to build single executable applications. The npm package supports Node.js 24+.");
if (!["linux", "darwin"].includes(process.platform)) throw new Error("Binary builds currently target Linux and macOS");
const output = resolve(process.env.WAGLIU_BINARY_DIR ?? join(root, "artifacts"));
mkdirSync(output, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), "wagliu-sea-"));
const binary = join(output, `wagliu-faticat-${APP_VERSION}-${process.platform}-${process.arch}`);
try {
  const bundle = join(temporary, "bundle.mjs");
  const bundled = await build({
    entryPoints: [join(root, "src/cli/main.ts")], absWorkingDir: root, outfile: bundle, bundle: true, metafile: true, platform: "node", target: "node26", format: "esm", logLevel: "warning",
    // Some SDK dependencies publish CommonJS. Only Node builtins remain external after bundling.
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    legalComments: "inline",
  });
  const notices = bundledNotices(root, Object.keys(bundled.metafile.inputs), process.execPath);
  const seaConfig = join(temporary, "sea.json");
  writeFileSync(seaConfig, JSON.stringify({ main: bundle, mainFormat: "module", output: binary, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, execArgvExtension: "none" }));
  execFileSync(process.execPath, [`--build-sea=${seaConfig}`], { stdio: "inherit" });
  chmodSync(binary, 0o755);
  if (process.platform === "darwin") execFileSync("codesign", ["--force", "--sign", "-", binary], { stdio: "inherit" });
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  writeFileSync(`${binary}.NOTICES.txt`, notices);
  writeFileSync(`${binary}.sha256`, `${hash.digest("hex")}  ${binary.split("/").at(-1)}\n`);
  console.log(binary);
} finally { rmSync(temporary, { recursive: true, force: true }); }
