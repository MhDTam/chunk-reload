import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const nodeCmd = process.execPath;

function checkImports(cwd, lines) {
  execFileSync(nodeCmd, ["--input-type=module", "-e", lines.join("\n")], { cwd, stdio: "inherit" });
}

const cases = [
  { name: "no-vite", vite: null },
  { name: "vite-5", vite: "5" },
  { name: "vite-6", vite: "6" },
  { name: "vite-7", vite: "7" },
  { name: "vite-8", vite: "8" },
  {
    name: "webpack-5",
    bundler: "webpack",
    dependencies: ["webpack@5", "html-webpack-plugin@5"],
    htmlImport: 'import HtmlPlugin from "html-webpack-plugin";',
  },
  {
    name: "rspack",
    bundler: "@rspack/core",
    dependencies: ["@rspack/core"],
    htmlImport: 'import { HtmlRspackPlugin as HtmlPlugin } from "@rspack/core";',
  },
  { name: "react-18", react: 18 },
  { name: "react-19", react: 19 },
];

const tempRoot = mkdtempSync(join(tmpdir(), "chunk-reload-pack-"));
try {
  // Pack the built package into tempRoot so the repo working tree stays clean.
  const packOutput = execFileSync(
    npmCmd,
    ["pack", "--pack-destination", tempRoot, "--silent"],
    { cwd: repoRoot, encoding: "utf8", shell: process.platform === "win32" },
  ).trim();
  const tarball = join(tempRoot, packOutput.split(/\r?\n/).pop());
  assert.ok(tarball.endsWith(".tgz"), `expected tarball name, got: ${packOutput}`);

  for (const scenario of cases) {
    const dir = join(tempRoot, scenario.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: `smoke-${scenario.name}`, private: true, type: "module" }, null, 2),
    );

    const deps = [tarball];
    if (scenario.react) {
      deps.push(`react@${scenario.react}`);
    } else if (scenario.vite) {
      deps.push(`vite@${scenario.vite}`);
    } else {
      deps.push("typescript@^5.7.2", ...(scenario.dependencies ?? []));
      if (scenario.bundler) deps.push("@types/node@22");
    }

    // Plain npm install: no --force or --legacy-peer-deps.
    execFileSync(npmCmd, ["install", "--no-audit", "--no-fund", ...deps], {
      cwd: dir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });

    if (scenario.name === "no-vite") {
      // Inspect the installed tarball, not the build output in this checkout.
      for (const file of [
        "dist/angular.js",
        "dist/angular.d.ts",
        "dist/react.js",
        "dist/react.d.ts",
        "dist/sw.js",
        "dist/sw.d.ts",
        "dist/svelte.js",
        "dist/svelte.d.ts",
      ]) {
        assert.ok(statSync(join(dir, "node_modules", "chunk-reload", file)).isFile(), file);
      }
      checkImports(dir, [
        'import assert from "node:assert/strict";',
        'import { handleRouteChunkError } from "chunk-reload/react-router";',
        'assert.throws(() => import.meta.resolve("react"), { code: "ERR_MODULE_NOT_FOUND" });',
        'assert.throws(() => import.meta.resolve("@sveltejs/kit"), { code: "ERR_MODULE_NOT_FOUND" });',
        'assert.throws(() => import.meta.resolve("react-router"), { code: "ERR_MODULE_NOT_FOUND" });',
        'assert.equal(handleRouteChunkError(new Error("Failed to fetch dynamically imported module")), false);',
      ]);
      checkImports(dir, [
        'import assert from "node:assert/strict";',
        'import { createAngularChunkErrorHandler } from "chunk-reload/angular";',
        'assert.throws(() => import.meta.resolve("@angular/core"), { code: "ERR_MODULE_NOT_FOUND" });',
        'const seen = [];',
        'const handler = createAngularChunkErrorHandler({',
        '  onError: error => seen.push(error),',
        '  onBeforeReload: () => assert.fail("unexpected reload"),',
        '});',
        'const errors = [new Error("Failed to fetch dynamically imported module"), new Error("boom")];',
        'for (const error of errors) handler.handleError(error);',
        '// Without a window, each original error goes to onError.',
        'assert.equal(seen.length, errors.length);',
        'errors.forEach((error, index) => assert.equal(seen[index], error));',
      ]);
    }

    if (scenario.react) {
      checkImports(dir, [
        'import assert from "node:assert/strict";',
        'import React from "react";',
        'import { useChunkReload, ChunkReloadBoundary } from "chunk-reload/react";',
        `assert.equal(React.version.split(".")[0], "${scenario.react}");`,
        'assert.equal(typeof useChunkReload, "function");',
        'assert.equal(typeof ChunkReloadBoundary, "function");',
      ]);
      console.log(`PASS ${scenario.name} (install + packed adapter exports)`);
      continue;
    }

    // Both entrypoints must import cleanly in Node without a window global.
    execFileSync(
      nodeCmd,
      [
        "--input-type=module",
        "-e",
        [
          'import { installChunkReload } from "chunk-reload";',
          'import "chunk-reload/install";',
          'import { startVersionCheck } from "chunk-reload/version";',
          'import { createSvelteKitHooks } from "chunk-reload/svelte";',
          'const hooks = createSvelteKitHooks();',
          'hooks.init();',
          'if (hooks.reloadOnError({ error: "Loading chunk" })) throw new Error("expected no SSR recovery");',
          'import { installServiceWorkerChunkReload, updateServiceWorkers } from "chunk-reload/sw";',
          'const off = installChunkReload();',
          'if (typeof off !== "function") throw new Error("expected noop uninstall function");',
          "off();",
          'const stopVersion = startVersionCheck({ onUpdateAvailable: () => {} });',
          'if (typeof stopVersion !== "function") throw new Error("expected noop stop function");',
          "stopVersion();",
          'if (typeof installServiceWorkerChunkReload !== "function") throw new Error("expected installServiceWorkerChunkReload");',
          'if (typeof updateServiceWorkers !== "function") throw new Error("expected updateServiceWorkers");',
          "const offSw = installServiceWorkerChunkReload();",
          'if (typeof offSw !== "function") throw new Error("expected noop service worker cleanup function");',
          "offSw();",
          "await updateServiceWorkers();",
        ].join("\n"),
      ],
      { cwd: dir, stdio: "inherit" },
    );

    if (!scenario.vite) {
      // Type-check the package exports with skipLibCheck off and no Vite installed.
      const webpackCheck = scenario.bundler
        ? [
            `import type { Configuration } from "${scenario.bundler}";`,
            'import { chunkReloadWebpackPlugin } from "chunk-reload/webpack";',
            'const config: Configuration = { plugins: [chunkReloadWebpackPlugin()] };',
          ].join("\n")
        : "";
      writeFileSync(
        join(dir, "check.ts"),
        [
          'import { installChunkReload } from "chunk-reload";',
          'import { createSvelteKitHooks } from "chunk-reload/svelte";',
          'import type { ChunkReloadOptions } from "chunk-reload";',
          'import { handleRouteChunkError } from "chunk-reload/react-router";',
          'import { createAngularChunkErrorHandler } from "chunk-reload/angular";',
          'import type { AngularChunkErrorHandlerOptions } from "chunk-reload/angular";',
          'import {',
          '  startVersionCheck,',
          '  type VersionCheckOptions,',
          '  type VersionUpdate,',
          '} from "chunk-reload/version";',
          "const stop: () => void = installChunkReload();",
          "stop();",
          "const onUpdateAvailable = (_update: VersionUpdate) => {};",
          "const versionOptions: VersionCheckOptions = { onUpdateAvailable };",
          "const stopVersion: () => void = startVersionCheck(versionOptions);",
          "stopVersion();",
          "type Input = { error: unknown; event: { url: URL } };",
          "type RequiredErrorResult = { incident: string };",
          "const hooks = createSvelteKitHooks({ handleError: (input: Input) => ({ message: input.event.url.pathname }) });",
          "const handleError: (input: Input) => { message: string } | void = hooks.handleError;",
          "const requiredError: (input: Input) => RequiredErrorResult = input => {",
          '  if (hooks.reloadOnError(input)) return { incident: "chunk-reload" };',
          '  return { incident: "app-error" };',
          "};",
          "const routeOptions: ChunkReloadOptions = {",
          "  match: (error: unknown) => error instanceof Error,",
          "  onBeforeReload: (context) => {",
          "    const nextDeployId: string | null = context.nextDeployId;",
          "    void nextDeployId;",
          "  },",
          "};",
          'handleRouteChunkError(new Error("Failed to fetch dynamically imported module"), routeOptions);',
          "const angularOptions: AngularChunkErrorHandlerOptions = {",
          "  ...routeOptions,",
          "  onError: (error: unknown) => { void error; },",
          "};",
          "const angularHandler: { handleError(error: unknown): void } =",
          "  createAngularChunkErrorHandler(angularOptions);",
          'angularHandler.handleError(new Error("boom"));',
          "",
        ].join("\n") + webpackCheck,
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              noEmit: true,
              strict: true,
              module: "NodeNext",
              moduleResolution: "NodeNext",
              types: scenario.bundler ? ["node"] : [],
              skipLibCheck: false,
            },
            files: ["check.ts"],
          },
          null,
          2,
        ),
      );
      execFileSync(
        nodeCmd,
        [join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"],
        { cwd: dir, stdio: "inherit" },
      );
      if (!scenario.bundler) {
        console.log(`PASS ${scenario.name} (install + SSR import + tsc --skipLibCheck=false)`);
        continue;
      }

      // Use the real bundler's Node API in production mode, with no manual installer import.
      writeFileSync(join(dir, "entry.js"), 'console.log("smoke");');
      execFileSync(
        nodeCmd,
        [
          "--input-type=module",
          "-e",
          [
            scenario.bundler === "webpack"
              ? 'import build from "webpack";'
              : 'import { rspack as build } from "@rspack/core";',
            scenario.htmlImport,
            'import { chunkReloadWebpackPlugin } from "chunk-reload/webpack";',
            'await new Promise((resolve, reject) => {',
            '  const compiler = build({',
            '    mode: "production", entry: "./entry.js",',
            '    output: { filename: "bundle.js" },',
            '    plugins: [new HtmlPlugin(), chunkReloadWebpackPlugin()],',
            '  });',
            '  compiler.run((error, stats) => {',
            '    compiler.close(closeError => {',
            '      if (error || closeError) reject(error || closeError);',
            '      else if (stats.hasErrors()) reject(new Error(stats.toString()));',
            '      else resolve();',
            '    });',
            '  });',
            '});',
          ].join("\n"),
        ],
        { cwd: dir, stdio: "inherit" },
      );
      const html = readFileSync(join(dir, "dist", "index.html"), "utf8");
      // Bundlers may reorder attributes or omit their quotes in production.
      const deployTag = html.match(/<meta\b[^>]*\sname=(?:"deploy-id"|'deploy-id'|deploy-id)(?=\s|\/?>)[^>]*>/i);
      assert.ok(deployTag, `${scenario.name}: missing deploy-id meta tag`);
      assert.match(deployTag[0], /\scontent=(?:"[^"]+"|'[^']+'|[^\s"'<>]+)(?=\s|\/?>)/, `${scenario.name}: empty deploy-id`);
      const bundle = readFileSync(join(dir, "dist", "bundle.js"), "utf8");
      assert.match(bundle, /addEventListener\(["']unhandledrejection["']/, `${scenario.name}: missing reload listener`);
      assert.match(bundle, /chunk-reload:once/, `${scenario.name}: missing reload guard`);
      console.log(`PASS ${scenario.name} (install + SSR import + tsc + production build)`);
      continue;
    }

    // Vite production build check: HTML must contain a deploy-id meta tag.
    writeFileSync(
      join(dir, "index.html"),
      '<!doctype html><html><head></head><body><script type="module" src="/entry.js"></script></body></html>',
    );
    writeFileSync(join(dir, "entry.js"), 'console.log("smoke");');
    execFileSync(
      nodeCmd,
      [
        "--input-type=module",
        "-e",
        [
          'import { build } from "vite";',
          'import { chunkReloadPlugin } from "chunk-reload/vite";',
          'await build({ logLevel: "silent", plugins: [chunkReloadPlugin()], build: { outDir: "dist" } });',
        ].join("\n"),
      ],
      { cwd: dir, stdio: "inherit" },
    );
    const html = readFileSync(join(dir, "dist", "index.html"), "utf8");
    assert.match(html, /<meta name="deploy-id" content="[^"]+"/, `${scenario.name}: missing deploy-id meta tag`);
    console.log(`PASS ${scenario.name} (install + SSR import + Vite build)`);
  }
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
