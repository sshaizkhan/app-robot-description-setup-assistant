#!/usr/bin/env node
/**
 * Batch-render catalog robots to transparent PNGs.
 *
 * Drives the headless capture page (capture.html) in Puppeteer-controlled
 * Chrome against a running RDSA app, screenshots the transparent canvas, and
 * writes one PNG per robot plus a manifest.json describing successes/failures.
 *
 * Prereqs: the app must be running and serving capture.html on --base-url.
 *   - Backend serving the built frontend (default):  ./run.sh  -> :8000
 *   - Or the Vite dev server (proxies /api):          npm run dev -> :5173
 *
 * Usage:
 *   node scripts/render-robots.mjs [options]
 *
 * Options:
 *   --base-url <url>     App origin. Default http://localhost:8000
 *   --out <dir>         Output dir. Default ../docs/renders (repo docs/renders)
 *   --size <px>         Square image size. Default 1024
 *   --seed <n>          Seed for reproducible poses (per-robot derived). Omit
 *                       for fresh random poses each run.
 *   --pose <mode>       random (default) | home
 *   --only <ids|file>   Comma-separated robot ids, or a path to a file with one
 *                       id per line. Default: every catalog entry.
 *   --limit <n>         Render at most n robots (after --only filtering).
 *   --concurrency <n>   Parallel pages. Default 1 (low-RAM friendly).
 *   --timeout <ms>      Per-robot render timeout. Default 60000.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) out[a.slice(2)] = argv[++i] ?? "true";
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const baseUrl = (args["base-url"] ?? "http://localhost:8000").replace(/\/$/, "");
const outDir = resolve(
  __dirname,
  "..",
  args.out ?? "../docs/renders",
);
const size = Number(args.size ?? 1024);
const seed = args.seed; // string | undefined
const pose = args.pose ?? "random";
const limit = args.limit ? Number(args.limit) : Infinity;
const concurrency = Math.max(1, Number(args.concurrency ?? 1));
const timeout = Number(args.timeout ?? 60000);

async function resolveOnlyList(only) {
  if (!only) return null;
  if (existsSync(only) && !only.includes(",")) {
    const text = await readFile(only, "utf8");
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  return only.split(",").map((s) => s.trim()).filter(Boolean);
}

async function fetchRobotIds() {
  const onlyList = await resolveOnlyList(args.only);
  if (onlyList) return onlyList;
  const resp = await fetch(`${baseUrl}/api/robots`);
  if (!resp.ok) throw new Error(`GET /api/robots -> ${resp.status}`);
  const robots = await resp.json();
  return robots.map((r) => r.id);
}

async function preflight() {
  try {
    const resp = await fetch(`${baseUrl}/api/health`);
    if (!resp.ok) throw new Error(String(resp.status));
  } catch (e) {
    throw new Error(
      `App not reachable at ${baseUrl} (${e}). Start it with ./run.sh ` +
        `(serves :8000) or 'npm run dev' (then --base-url http://localhost:5173).`,
    );
  }
}

function captureUrl(id) {
  const p = new URLSearchParams({ robot: id, size: String(size), pose });
  if (seed !== undefined) p.set("seed", String(seed));
  return `${baseUrl}/capture.html?${p.toString()}`;
}

async function renderOne(browser, id) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.goto(captureUrl(id), { waitUntil: "domcontentloaded", timeout });
    await page.waitForFunction(
      () => window.__capture && window.__capture.status !== "loading",
      { timeout, polling: 200 },
    );
    const state = await page.evaluate(() => window.__capture);
    if (state.status === "error") {
      return { id, ok: false, error: state.error ?? "unknown", meshErrors: [] };
    }
    const canvas = await page.$("#capture-canvas");
    if (!canvas) return { id, ok: false, error: "no canvas", meshErrors: [] };
    await canvas.screenshot({
      path: join(outDir, `${id}.png`),
      omitBackground: true,
    });
    return { id, ok: true, meshErrors: state.meshErrors ?? [] };
  } catch (e) {
    return { id, ok: false, error: String(e), meshErrors: [] };
  } finally {
    await page.close();
  }
}

/** Run tasks with a fixed-size worker pool. */
async function runPool(items, worker, size) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) break;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  await preflight();
  let ids = await fetchRobotIds();
  if (ids.length > limit) ids = ids.slice(0, limit);
  if (ids.length === 0) {
    console.error("No robots to render.");
    process.exit(1);
  }

  await mkdir(outDir, { recursive: true });
  console.log(
    `Rendering ${ids.length} robot(s) -> ${outDir} ` +
      `(size=${size}, pose=${pose}, concurrency=${concurrency}` +
      `${seed !== undefined ? `, seed=${seed}` : ""})`,
  );

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--no-sandbox"],
  });

  let done = 0;
  const results = await runPool(
    ids,
    async (id) => {
      const r = await renderOne(browser, id);
      done++;
      const tag = r.ok ? "ok" : `FAIL: ${r.error}`;
      const warn = r.meshErrors?.length ? ` (${r.meshErrors.length} mesh err)` : "";
      console.log(`[${done}/${ids.length}] ${id} ${tag}${warn}`);
      return r;
    },
    concurrency,
  );

  await browser.close();

  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const manifest = {
    generatedFrom: baseUrl,
    size,
    pose,
    seed: seed ?? null,
    total: results.length,
    succeeded: ok.length,
    failed: failed.length,
    results,
  };
  await writeFile(
    join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );

  console.log(
    `\nDone: ${ok.length} ok, ${failed.length} failed. ` +
      `Manifest: ${join(outDir, "manifest.json")}`,
  );
  if (failed.length) {
    console.log("Failed ids:", failed.map((r) => r.id).join(", "));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
