import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

type Package = { root: string; name: string; version: string; license?: string };

function packageFor(root: string, input: string): Package | undefined {
  const dependencyRoot = join(root, "node_modules");
  let directory = dirname(resolve(root, input));
  if (!directory.startsWith(`${dependencyRoot}/`)) return undefined;
  while (directory !== dependencyRoot) {
    const metadata = join(directory, "package.json");
    if (existsSync(metadata)) {
      const value = JSON.parse(readFileSync(metadata, "utf8")) as Partial<Package>;
      if (value.name && value.version) return { root: directory, name: value.name, version: value.version, license: value.license };
    }
    directory = dirname(directory);
  }
  return undefined;
}

export function bundledNotices(root: string, inputs: string[], runtime: string): string {
  const nodeLicense = [join(dirname(runtime), "..", "LICENSE"), "/usr/share/licenses/nodejs/LICENSE", "/usr/share/doc/nodejs/copyright"].find((path) => existsSync(path));
  if (!nodeLicense) throw new Error("Node runtime license file not found. Use an official Node distribution with its LICENSE file.");
  const packages = new Map<string, Package>();
  for (const input of inputs) {
    const pkg = packageFor(root, input);
    if (pkg) packages.set(pkg.root, pkg);
  }
  const sections = ["wagliu-faticat bundled executable notices", readFileSync(join(root, "LICENSE"), "utf8"), `Node.js ${process.version}\n${readFileSync(nodeLicense, "utf8")}`];
  for (const pkg of [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
    const files = readdirSync(pkg.root).filter((file) => /^(license|licence|copying|notice)(\..*)?$/i.test(file) && statSync(join(pkg.root, file)).isFile());
    const texts = files.map((file) => `${file}\n${readFileSync(join(pkg.root, file), "utf8")}`);
    if (!texts.length) throw new Error(`Bundled package license text missing: ${pkg.name}@${pkg.version} (${relative(root, pkg.root)})`);
    sections.push(`${pkg.name}@${pkg.version} (${pkg.license ?? "see license"})\n${texts.join("\n")}`);
  }
  return sections.join("\n\n" + "=".repeat(72) + "\n\n") + "\n";
}
