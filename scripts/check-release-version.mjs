import { existsSync, readFileSync } from "node:fs";

const tag = process.argv[2];
if (!tag || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
  throw new Error("Expected a version tag such as v1.2.3");
}
const version = tag.slice(1);
for (const file of ["package.json", "openclaw.plugin.json", ".claude-plugin/plugin.json"]) {
  if (!existsSync(file) && file !== "package.json") continue;
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  // The OpenClaw manifest may omit a version; package.json must declare one.
  if (file !== "package.json" && !("version" in manifest)) continue;
  if (manifest.version !== version) {
    throw new Error(`${file} version must match the release tag`);
  }
}

if (existsSync("marketplace.json")) {
  const marketplace = JSON.parse(readFileSync("marketplace.json", "utf8"));
  for (const plugin of marketplace.plugins ?? []) {
    if (plugin.name === "instapaper-cli" && plugin.version !== version) {
      throw new Error("marketplace.json plugin version must match the release tag");
    }
  }
}
