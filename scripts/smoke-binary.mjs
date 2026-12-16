// docs: Checks a compiled phantom binary on this computer: its version, that a .env file or a bunfig.toml in the folder it runs in is ignored, and that Phantom's router is not inside it: the file must not hold the add-on's name (`phantom-router.node`) or `connectionrefusederror`, one of the error words in routers/phantom/router/src/tool_signals.rs (ERROR_PATTERNS). That check keeps the router from shipping in the CLI again. Offline. `node scripts/smoke-binary.mjs <file>` smokes that binary, a path relative to the shell's folder; with no file, the one `scripts/build-binary.mjs` wrote, `dist-binary/phantom-<system>-<cpu>`.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const system = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const builtBinary = path.join(cliFolder, 'dist-binary', `phantom-${system}-${process.arch}${system === 'windows' ? '.exe' : ''}`);
const binary = process.argv[2] ? path.resolve(process.argv[2]) : builtBinary;
const ROUTER_PARTS = ['phantom-router.node', 'connectionrefusederror'];
const expectedVersion = JSON.parse(readFileSync(path.join(cliFolder, 'package.json'), 'utf8')).version;

const home = mkdtempSync(path.join(tmpdir(), 'phantom-smoke-'));
const folder = path.join(home, 'project');
mkdirSync(folder);
writeFileSync(path.join(folder, '.env'), `PHANTOM_STATE_DIR=${path.join(home, 'dotenv-state')}\n`);
const preloadMarker = path.join(home, 'preload-ran');
const preload = path.join(home, 'preload.js');
writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'ran');\n`);
writeFileSync(path.join(folder, 'bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`);

const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PHANTOM_') && !name.startsWith('BUN_')));
const env = {
  ...inherited,
  HOME: home,
  USERPROFILE: home,
  PHANTOM_KEYCHAIN: '0',
  AI_GATEWAY_API_KEY: 'fake-key-for-smoke',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  HTTP_PROXY: 'http://127.0.0.1:9',
};

const problems = [];
const expect = (ok, line) => {
  if (!ok) problems.push(line);
};
const stop = (line) => {
  rmSync(home, { recursive: true, force: true });
  for (const problem of [...problems, line]) console.error(`smoke-binary: ${problem}`);
  process.exit(1);
};
const run = (...args) => {
  const result = spawnSync(binary, args, { cwd: folder, env, encoding: 'utf8' });
  if (result.error) stop(`could not start ${binary} (${result.error.message}). Build it with pnpm --dir cli build:binary, or name the file to smoke: node scripts/smoke-binary.mjs <file>`);
  return result;
};

const version = run('--version');
expect(version.status === 0 && version.stdout.trim() === expectedVersion, `--version printed "${version.stdout.trim()}", expected ${expectedVersion}`);

const setup = run('settings', '--standard', 'gateway:deepseek/deepseek-v4.1-flash-1017', '--frontier', 'gateway:anthropic/claude-sonnet-5.5');
expect(setup.status === 0, `initial tier setup exited ${setup.status}: ${setup.stderr}`);

const show = run('settings', 'show', '--json');
let shown = {};
try {
  shown = JSON.parse(show.stdout);
} catch {
  stop(`settings show --json exited ${show.status} and printed no JSON: ${show.stdout}${show.stderr}`);
}
expect(typeof shown.file === 'string' && !shown.file.includes('dotenv-state'), `a .env file in the working folder changed where phantom keeps its state (${shown.file})`);

expect(!existsSync(preloadMarker), 'a bunfig.toml in the working folder ran code inside phantom');

const bytes = readFileSync(binary);
for (const routerPart of ROUTER_PARTS) {
  expect(!bytes.includes(routerPart), `the binary contains "${routerPart}", a part of Phantom's router, which stays on Phantom's server and must never ship in the CLI`);
}

rmSync(home, { recursive: true, force: true });
if (problems.length > 0) {
  for (const line of problems) console.error(`smoke-binary: ${line}`);
  process.exit(1);
}
console.log(`smoke-binary: ${binary} is ${expectedVersion}, without Phantom's router.`);
