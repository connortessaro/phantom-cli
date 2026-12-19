import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wantedBun = readFileSync(path.join(cliFolder, 'binary/bun-version.txt'), 'utf8').trim();

const stop = (line) => {
  console.error(`build-binary: ${line}`);
  process.exit(1);
};

const system = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
if (!system) stop(`no binary is built for ${process.platform}.`);

let bunVersion;
try {
  bunVersion = execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
} catch {
  stop(`Bun ${wantedBun} is not installed.`);
}
if (bunVersion !== wantedBun) stop(`Bun ${bunVersion} is installed and binary/bun-version.txt asks for ${wantedBun}. A binary carries the Bun that built it, so the version is pinned.`);

const outFolder = path.join(cliFolder, 'dist-binary');
mkdirSync(outFolder, { recursive: true });
const outFile = path.join(outFolder, `phantom-${system}-${process.arch}${system === 'windows' ? '.exe' : ''}`);

const menu = path.join(outFolder, 'menu.bin');
if (process.platform === 'darwin') {
  const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  execFileSync('xcrun', ['swiftc', '-O', '-target', `${architecture}-apple-macos13.0`, 'binary/menu/Activity.swift', 'binary/menu/Menu.swift', 'binary/menu/main.swift', '-o', menu], { cwd: cliFolder, stdio: 'inherit' });
} else {
  writeFileSync(menu, '');
}

execFileSync(
  'bun',
  ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--external', '*/devtools.js', 'binary/entry.mts', '--outfile', outFile],
  { cwd: cliFolder, stdio: 'inherit' },
);
console.log(`built ${outFile}`);
