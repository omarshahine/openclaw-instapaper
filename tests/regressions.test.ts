import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { Value } from "@sinclair/typebox/value";
import { CLIRunner } from "../lib/cli-runner.js";
import { handleImport } from "../lib/handler.js";
import { importSchema } from "../lib/schema.js";
import { runCliWithStdin } from "../lib/safe-shell.js";

test("import rejects invalid records before starting the child", async () => {
  for (const url of ["", " ", "https://example.com/a\nhttps://example.com/b", "https://example.com/a\rhttps://example.com/b", "https://example.com/a\n", "https://example.com/a\r\n", "not a URL", "file:///tmp/article", "https://example.com/a b"]) {
    let called = false;
    const cli = { runWithStdin: async () => { called = true; return { success: true }; } } as unknown as CLIRunner;
    assert.equal((await handleImport({ urls: [url] }, cli)).success, false, JSON.stringify(url));
    assert.equal(called, false);
    // The portable schema pattern may accept a final newline; the handler must reject it.
    if (!url.endsWith("\n") && !url.endsWith("\r")) assert.equal(Value.Check(importSchema, { urls: [url] }), false);
  }
  assert.equal(Value.Check(importSchema, { urls: [] }), false);
  const cli = { runWithStdin: async () => { throw new Error("must not run"); } } as unknown as CLIRunner;
  assert.equal((await handleImport({ urls: [] }, cli)).success, false);
  assert.equal((await handleImport({ urls: ["https://"] }, cli)).success, false);
});

test("import preserves one valid URL per stdin record", async () => {
  const urls = ["https://example.com/a", "http://example.com/b?q=one%20two"];
  const cli = { runWithStdin: async (_args: string[], input: string) => {
    assert.equal(input, urls.join("\n"));
    return { success: true };
  } } as unknown as CLIRunner;
  assert.equal(Value.Check(importSchema, { urls }), true);
  assert.equal((await handleImport({ urls }, cli)).count, 2);
});

test("malformed JSON and NDJSON return structured errors without raw output", async () => {
  const cli = new CLIRunner("synthetic", "synthetic");
  cli.run = async () => ({ success: true, stdout: 'private-output{', exitCode: 0 });
  for (const method of ["runJson", "runNdjson"] as const) {
    const result = await cli[method]("list");
    assert.equal(result.success, false);
    assert.ok(result.error?.includes("JSON"));
    assert.ok(!JSON.stringify(result).includes("private-output"));
  }
  cli.run = async () => ({ success: true, stdout: '{"ok":true}\ninvalid', exitCode: 0 });
  assert.deepEqual((await cli.runNdjson("list")).data, []);
  cli.run = async () => ({ success: true, stdout: '{"ok":true}', exitCode: 0 });
  assert.deepEqual((await cli.runJson("list")).data, { ok: true });
});

for (const stream of ["stdout", "stderr"]) {
  test(`stdin runner enforces byte limits on ${stream}`, async () => {
    await assert.rejects(runCliWithStdin(process.execPath, ["-e", `process.${stream}.write('é'.repeat(100)); setInterval(() => {}, 1000)`], "", { maxBuffer: 199, timeout: 2000 }), /maxBuffer/);
  });
  test(`stdin runner defaults to a 10 MiB limit on ${stream}`, async () => {
    await assert.rejects(runCliWithStdin(process.execPath, ["-e", `process.${stream}.write('x'.repeat(10 * 1024 * 1024 + 1)); process.stdin.resume()`], "", { timeout: 2000 }), /maxBuffer/);
  });
}

test("stdin runner preserves UTF-8 split across chunks and accepts the exact limit", async () => {
  const result = await runCliWithStdin(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 30); process.stdin.resume()"], "", { maxBuffer: 2, timeout: 2000 });
  assert.equal(result.stdout, "é");
});

test("tools recover when the CLI is installed after registration and cache success", async () => {
  const bundle = await build({ entryPoints: ["src/index.ts"], bundle: true, write: false, platform: "node", format: "esm", plugins: [{ name: "mock-sdk", setup(b) {
    b.onResolve({ filter: /^openclaw\/plugin-sdk\/plugin-entry$/ }, () => ({ path: "sdk", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const definePluginEntry = value => value;", loader: "js" }));
  } }] });
  const plugin = (await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`)).default;
  const dir = mkdtempSync(join(tmpdir(), "instapaper-discovery-"));
  const oldPath = process.env.PATH;
  const tools: any[] = [];
  try {
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    plugin.register({ pluginConfig: { consumerKey: "synthetic", consumerSecret: "synthetic" }, registerTool: (tool: any) => tools.push(tool) });
    const tool = tools.find(t => t.name === "instapaper_tags_list");
    const execute = async () => JSON.parse((await tool.execute()).content[0].text);
    assert.equal((await execute()).success, false);
    writeFileSync(join(dir, "instapaper-cli"), `#!${process.execPath}\nprocess.stdout.write('');\n`, { mode: 0o755 });
    assert.equal((await execute()).success, true);
    process.env.PATH = dir; // No `which` available: successful lookup must be cached.
    assert.equal((await execute()).success, true);
  } finally {
    process.env.PATH = oldPath;
  }
});

test("inspector scripts and CI use the exact locked local dependency", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const version = pkg.devDependencies["@openclaw/plugin-inspector"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages["node_modules/@openclaw/plugin-inspector"].version, version);
  for (const name of ["plugin:check", "plugin:ci"]) assert.match(pkg.scripts[name], /^plugin-inspector /);
  const workflow = readFileSync(".github/workflows/plugin-inspector.yml", "utf8");
  assert.match(workflow, /run: npm ci/);
  assert.match(workflow, /run: npm run plugin:ci/);
  assert.ok(!readFileSync(".gitignore", "utf8").split("\n").includes("package-lock.json"));
});

test("release workflow rejects mismatched committed manifests without rewriting them", () => {
  const workflow = readFileSync(".github/workflows/publish-clawhub.yml", "utf8");
  const step = workflow.match(/      - name: (?:Sync|Verify) manifest version[^\n]*\n        run: \|\n([\s\S]*?)(?=\n      - name:)/)?.[1];
  assert.ok(step);
  const command = step.replace(/^          /gm, "").replaceAll('${{ steps.version.outputs.version }}', "1.2.3");
  for (const mismatch of [null, "package.json", "openclaw.plugin.json", ".claude-plugin/plugin.json", "marketplace.json"]) {
    const dir = mkdtempSync(join(tmpdir(), "instapaper-release-"));
    mkdirSync(join(dir, ".claude-plugin"));
    mkdirSync(join(dir, "scripts"));
    if (readFileSync(".github/workflows/publish-clawhub.yml", "utf8").includes("check-release-version.mjs")) {
      writeFileSync(join(dir, "scripts/check-release-version.mjs"), readFileSync("scripts/check-release-version.mjs"));
    }
    const files = ["package.json", "openclaw.plugin.json", ".claude-plugin/plugin.json"];
    for (const file of files) writeFileSync(join(dir, file), JSON.stringify({ version: file === mismatch ? "1.2.2" : "1.2.3" }));
    files.push("marketplace.json");
    writeFileSync(join(dir, "marketplace.json"), JSON.stringify({ plugins: [{ name: "instapaper-cli", version: mismatch === "marketplace.json" ? "1.2.2" : "1.2.3" }] }));
    const before = files.map(file => readFileSync(join(dir, file), "utf8"));
    const result = spawnSync("bash", ["-e", "-c", command], { cwd: dir, env: { ...process.env, GITHUB_REF_NAME: "v1.2.3" }, encoding: "utf8" });
    assert.equal(result.status === 0, mismatch === null, `${mismatch}: ${result.stderr}`);
    assert.deepEqual(files.map(file => readFileSync(join(dir, file), "utf8")), before);
  }
  assert.ok(workflow.indexOf("Verify manifest version") < workflow.indexOf("Install clawhub CLI"));
});

test("release validation accepts optional versionless manifests and rejects a missing package version", () => {
  const dir = mkdtempSync(join(tmpdir(), "instapaper-version-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(join(dir, "openclaw.plugin.json"), JSON.stringify({ id: "synthetic" }));
  const script = join(process.cwd(), "scripts/check-release-version.mjs");
  assert.equal(spawnSync(process.execPath, [script, "v1.2.3"], { cwd: dir }).status, 0);
  writeFileSync(join(dir, "package.json"), "{}");
  assert.notEqual(spawnSync(process.execPath, [script, "v1.2.3"], { cwd: dir }).status, 0);
});

test("import validates arguments when schema validation is bypassed", async () => {
  const cli = { runWithStdin: async () => { throw new Error("must not run"); } } as unknown as CLIRunner;
  for (const args of [{}, { urls: null }, { urls: "https://example.com" }, { urls: [42] }, { urls: [null] }]) {
    assert.equal((await handleImport(args as unknown as Parameters<typeof handleImport>[0], cli)).success, false);
  }
});

test("import schema avoids lookaround unsupported by model providers", () => {
  assert.ok(!importSchema.properties.urls.items.pattern?.includes("(?"));
});

for (const code of [0, 7]) {
  test(`stdin EPIPE respects child exit code ${code}`, async () => {
    const result = runCliWithStdin(process.execPath, ["-e", `process.stdin.destroy(); process.stdout.write("done"); process.stderr.write("diagnostic"); setTimeout(() => process.exit(${code}), 30)`], "x".repeat(4 * 1024 * 1024), { timeout: 2000 });
    if (code === 0) await assert.rejects(result, /stdin write incomplete/);
    else await assert.rejects(result, (error: any) => error.code === code && error.stderr === "diagnostic");
  });
}

test("import does not claim a count after an incomplete stdin write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "instapaper-incomplete-"));
  const binary = join(dir, "instapaper-cli");
  writeFileSync(binary, `#!${process.execPath}\nprocess.stdin.destroy(); process.stdout.write("done"); process.stderr.write("progress detail"); setTimeout(() => process.exit(0), 30);\n`, { mode: 0o755 });
  const cli = new CLIRunner("synthetic", "synthetic", binary);
  const result = await handleImport({ urls: ["https://example.com/" + "x".repeat(4 * 1024 * 1024)] }, cli);
  assert.equal(result.success, false);
  assert.match(String(result.error), /^stdin write incomplete/);
  assert.match(String(result.error), /progress detail/);
  assert.equal(result.count, undefined);
});
