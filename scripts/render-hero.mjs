#!/usr/bin/env node
/**
 * render-hero: docs/images/pi-context-mode-hero.html -> docs/images/pi-context-mode-hero.png
 *
 * The README hero is generated, not hand-edited: change the HTML, run this
 * script, and commit both files. Canvas is 1280x720 CSS px; deviceScaleFactor
 * 1.25 lands the PNG at 1600x900 (2x density for HiDPI rendering on GitHub).
 *
 * Uses a local Chrome/Chromium binary; no repo dependency is required.
 * Override the binary with CHROME_BIN=/path/to/chrome.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(REPO_ROOT, "docs/images/pi-context-mode-hero.html");
const OUT = resolve(REPO_ROOT, "docs/images/pi-context-mode-hero.png");

const candidates = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
].filter(Boolean);

function findChrome() {
  for (const candidate of candidates) {
    if (candidate.includes("/")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync("which", [candidate], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.trim() !== "") return probe.stdout.trim();
  }
  throw new Error(
    "No Chrome/Chromium found. Set CHROME_BIN to the browser binary and run again.",
  );
}

const chrome = findChrome();
rmSync(OUT, { force: true });
const result = spawnSync(
  chrome,
  [
    "--headless",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-device-scale-factor=1.25",
    "--window-size=1280,720",
    "--virtual-time-budget=4000",
    `--screenshot=${OUT}`,
    `file://${SRC}`,
  ],
  { encoding: "utf8" },
);

if (result.status !== 0 || !existsSync(OUT)) {
  if (result.stderr) console.error(result.stderr.trim());
  console.error("render-hero: Chrome failed to write " + OUT);
  process.exit(result.status || 1);
}
console.log("rendered " + OUT);
