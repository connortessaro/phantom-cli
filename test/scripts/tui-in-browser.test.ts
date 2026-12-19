import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  childEnvironment,
  createIsolatedFolders,
  DEFAULT_PORT,
  parsePort,
  ttydArguments,
} from "../../scripts/tui-in-browser.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("../../scripts/tui-in-browser.mjs", import.meta.url));
const permissionBits = (file: string) => statSync(file).mode & 0o777;

describe("tui-in-browser: which ports it accepts", () => {
  it.each(["1024", "7681", "65535"])("accepts %s and returns it as a number", (text) => {
    expect(parsePort(text)).toBe(Number(text));
  });

  it.each(["", "0", "80", "1023", "65536", "7681abc", "-1", "76.81", "1e4", " 7681"])(
    "rejects %j with a message that names --port",
    (text) => {
      expect(() => parsePort(text)).toThrow(/--port/);
    },
  );

  it("the default port is one it accepts", () => {
    expect(parsePort(String(DEFAULT_PORT))).toBe(DEFAULT_PORT);
  });
});

describe("tui-in-browser: what it hands to ttyd", () => {
  const environment = childEnvironment({
    executablePath: "/usr/bin:/opt/homebrew/bin",
    homeDirectory: "/tmp/home",
    stateDirectory: "/tmp/state",
  });

  it.each([1024, 7681, 65535])("on port %i it listens on loopback only and checks the page's origin", (port) => {
    const argumentsForTtyd = ttydArguments({ port, workingDirectory: "/cli", bunPath: "/bin/bun", environment });
    expect(argumentsForTtyd[argumentsForTtyd.indexOf("-i") + 1]).toBe("127.0.0.1");
    expect(argumentsForTtyd[argumentsForTtyd.indexOf("-p") + 1]).toBe(String(port));
    expect(argumentsForTtyd).toContain("-O");
  });

  it("never lets the browser choose the command (no -a / --url-arg)", () => {
    const argumentsForTtyd = ttydArguments({ port: 7681, workingDirectory: "/cli", bunPath: "/bin/bun", environment });
    expect(argumentsForTtyd).not.toContain("-a");
    expect(argumentsForTtyd).not.toContain("--url-arg");
  });

  it("gives the browser tab a fixed title, so the command line and PATH never show in it", () => {
    const argumentsForTtyd = ttydArguments({ port: 7681, workingDirectory: "/cli", bunPath: "/bin/bun", environment });
    expect(argumentsForTtyd).toContain("titleFixed=PHANTOM");
  });

  it("starts the TUI through env -i, so nothing from the caller's shell reaches it", () => {
    const argumentsForTtyd = ttydArguments({ port: 7681, workingDirectory: "/cli", bunPath: "/bin/bun", environment });
    const commandStart = argumentsForTtyd.indexOf("/usr/bin/env");
    expect(argumentsForTtyd.slice(commandStart, commandStart + 2)).toEqual(["/usr/bin/env", "-i"]);
    expect(argumentsForTtyd.slice(-2)).toEqual(["/bin/bun", "src/phantom.mts"]);
  });
});

describe("tui-in-browser: what the TUI's environment holds", () => {
  it("is exactly the allowed names, with the keychain off, whatever the caller's shell holds", () => {
    process.env.AI_GATEWAY_API_KEY = "sk-phantom-should-never-pass";
    process.env.ZHIPU_API_KEY = "should-never-pass";
    try {
      const environment = childEnvironment({
        executablePath: "/usr/bin",
        homeDirectory: "/tmp/home",
        stateDirectory: "/tmp/state",
      });
      expect(Object.keys(environment).sort()).toEqual([
        "COLORTERM",
        "DO_NOT_TRACK",
        "HOME",
        "LANG",
        "PATH",
        "PHANTOM_CATALOG_URL",
        "PHANTOM_KEYCHAIN",
        "PHANTOM_STATE_DIR",
        "TERM",
      ]);
      expect(environment.PHANTOM_KEYCHAIN).toBe("0");
      expect(JSON.stringify(environment)).not.toContain("should-never-pass");
    } finally {
      delete process.env.AI_GATEWAY_API_KEY;
      delete process.env.ZHIPU_API_KEY;
    }
  });
});

describe("tui-in-browser: the folders it makes", () => {
  const rootsToRemove: string[] = [];
  afterEach(() => {
    for (const root of rootsToRemove.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("keeps HOME and the state folder private and inside one temporary root", () => {
    const folders = createIsolatedFolders(undefined);
    rootsToRemove.push(folders.rootDirectory);
    expect(folders.homeDirectory.startsWith(folders.rootDirectory)).toBe(true);
    expect(folders.stateDirectory.startsWith(folders.rootDirectory)).toBe(true);
    expect(folders.rootDirectory.startsWith(tmpdir())).toBe(true);
    expect(permissionBits(folders.homeDirectory)).toBe(0o700);
    expect(permissionBits(folders.stateDirectory)).toBe(0o700);
  });

  it("copies a seed state folder, nested files included, byte for byte: files at mode 600, folders at 700, and nothing without a seed", () => {
    const seedFolder = mkdtempSync(path.join(tmpdir(), "phantom-seed-"));
    rootsToRemove.push(seedFolder);
    writeFileSync(path.join(seedFolder, "local.json"), '{"log":true}\n', { mode: 0o644 });
    mkdirSync(path.join(seedFolder, "local"), { mode: 0o755 });
    writeFileSync(path.join(seedFolder, "local", "requests.jsonl"), '{"at":"2026-12-16T00:00:00.000Z"}\n', { mode: 0o666 });

    const seeded = createIsolatedFolders(seedFolder);
    const unseeded = createIsolatedFolders(undefined);
    rootsToRemove.push(seeded.rootDirectory, unseeded.rootDirectory);

    const seededConfig = path.join(seeded.stateDirectory, "local.json");
    const seededLog = path.join(seeded.stateDirectory, "local", "requests.jsonl");
    expect(readFileSync(seededConfig, "utf8")).toBe('{"log":true}\n');
    expect(readFileSync(seededLog, "utf8")).toBe('{"at":"2026-12-16T00:00:00.000Z"}\n');
    expect(permissionBits(seededConfig)).toBe(0o600);
    expect(permissionBits(seededLog)).toBe(0o600);
    expect(permissionBits(path.join(seeded.stateDirectory, "local"))).toBe(0o700);
    expect(() => statSync(path.join(unseeded.stateDirectory, "local.json"))).toThrow();
  });

  it("refuses a seed that is not a folder before it makes any temporary folder", () => {
    expect(() => createIsolatedFolders(path.join(tmpdir(), "phantom-seed-that-does-not-exist"))).toThrow(/--seed-state-dir/);
  });

  it("two runs never share a folder", () => {
    const first = createIsolatedFolders(undefined);
    const second = createIsolatedFolders(undefined);
    rootsToRemove.push(first.rootDirectory, second.rootDirectory);
    expect(first.rootDirectory).not.toBe(second.rootDirectory);
  });
});

describe("tui-in-browser: the command line", () => {
  it("fails fast with a message that names --seed-state-dir when the folder is missing", () => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, "--seed-state-dir", path.join(tmpdir(), "phantom-seed-that-does-not-exist")], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/tui-in-browser: --seed-state-dir must be an existing folder/);
  });

  it("fails fast with a message that names --port, before starting anything", () => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, "--port", "80"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/tui-in-browser: --port must be a whole number/);
  });
});
