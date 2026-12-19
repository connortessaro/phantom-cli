#!/usr/bin/env node
import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const LOOPBACK_ADDRESS = "127.0.0.1";
export const DEFAULT_PORT = 7681;
const LOWEST_UNPRIVILEGED_PORT = 1024;
const HIGHEST_PORT = 65535;
const cliDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parsePort(text) {
  const port = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(port) || port < LOWEST_UNPRIVILEGED_PORT || port > HIGHEST_PORT) {
    throw new Error(`--port must be a whole number from ${LOWEST_UNPRIVILEGED_PORT} to ${HIGHEST_PORT}, got "${text}".`);
  }
  return port;
}

export function childEnvironment({ executablePath, homeDirectory, stateDirectory }) {
  return {
    PATH: executablePath,
    HOME: homeDirectory,
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    PHANTOM_STATE_DIR: stateDirectory,
    PHANTOM_KEYCHAIN: "0",
    DO_NOT_TRACK: "1",
    PHANTOM_CATALOG_URL: "off",
  };
}

export function ttydArguments({ port, workingDirectory, bunPath, environment }) {
  const environmentAssignments = Object.entries(environment).map(([name, value]) => `${name}=${value}`);
  return [
    "-i", LOOPBACK_ADDRESS,
    "-p", String(port),
    "-W",
    "-O",
    "-w", workingDirectory,
    "-t", "titleFixed=PHANTOM",
    "-t", "rendererType=canvas",
    "-t", "fontSize=15",
    "-t", 'theme={"background":"#0b0b0c"}',
    "/usr/bin/env", "-i", ...environmentAssignments,
    bunPath, "src/phantom.mts",
  ];
}

function copySeedFolder(seedFolder, targetFolder) {
  for (const entry of readdirSync(seedFolder, { withFileTypes: true })) {
    const source = path.join(seedFolder, entry.name);
    const target = path.join(targetFolder, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(target, { mode: 0o700 });
      copySeedFolder(source, target);
    } else if (entry.isFile()) {
      copyFileSync(source, target);
      chmodSync(target, 0o600);
    }
  }
}

function requireSeedFolder(seedStateFolder) {
  if (seedStateFolder && !statSync(seedStateFolder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--seed-state-dir must be an existing folder, got "${seedStateFolder}".`);
  }
}

export function createIsolatedFolders(seedStateFolder) {
  requireSeedFolder(seedStateFolder);
  const rootDirectory = mkdtempSync(path.join(tmpdir(), "phantom-tui-in-browser-"));
  const homeDirectory = path.join(rootDirectory, "home");
  const stateDirectory = path.join(rootDirectory, "state");
  for (const directory of [homeDirectory, stateDirectory]) mkdirSync(directory, { mode: 0o700 });
  if (seedStateFolder) copySeedFolder(seedStateFolder, stateDirectory);
  return { rootDirectory, homeDirectory, stateDirectory };
}

function findExecutable(name, searchPath) {
  for (const directory of searchPath.split(path.delimiter)) {
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function runTuiInBrowser() {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: String(DEFAULT_PORT) },
      "seed-state-dir": { type: "string" },
    },
  });
  const port = parsePort(values.port);
  requireSeedFolder(values["seed-state-dir"]);
  const executablePath = process.env.PATH ?? "";
  const ttydPath = findExecutable("ttyd", executablePath);
  if (!ttydPath) throw new Error("ttyd is not installed. Run: brew install ttyd");
  const bunPath = findExecutable("bun", executablePath);
  if (!bunPath) throw new Error("bun is not on PATH. The TUI runs on Bun (version in binary/bun-version.txt).");

  const folders = createIsolatedFolders(values["seed-state-dir"]);
  const environment = childEnvironment({
    executablePath,
    homeDirectory: folders.homeDirectory,
    stateDirectory: folders.stateDirectory,
  });
  const ttyd = spawn(ttydPath, ttydArguments({ port, workingDirectory: cliDirectory, bunPath, environment }), { stdio: "inherit" });
  console.log(`TUI_IN_BROWSER=http://${LOOPBACK_ADDRESS}:${port}`);

  ttyd.once("exit", (exitCode) => {
    rmSync(folders.rootDirectory, { recursive: true, force: true });
    process.exit(exitCode ?? 1);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => ttyd.kill(signal));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runTuiInBrowser();
  } catch (error) {
    console.error(`tui-in-browser: ${error.message}`);
    process.exit(1);
  }
}
