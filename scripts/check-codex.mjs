import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = mkdtempSync(path.join(tmpdir(), 'phantom-compat-'));
const state = path.join(root, 'state');
const project = path.join(root, 'example');
const home = path.join(root, 'codex');
const binary = path.resolve(process.argv[2] ?? 'dist-binary/phantom-' + (process.platform === 'darwin' ? 'macos' : process.platform) + '-' + process.arch);
const env = {
  PATH: root + ':' + process.env.PATH,
  TERM: 'dumb',
  HOME: root,
  TMPDIR: root,
  CODEX_HOME: home,
  PHANTOM_STATE_DIR: state,
  PHANTOM_CATALOG_URL: 'off',
  PHANTOM_BASE_URL: 'https://127.0.0.1:9/v1',
  PHANTOM_KEYCHAIN: '0',
  DO_NOT_TRACK: '1',
  FIXTURE_API_KEY: 'fixture-placeholder',
};
const options = { cwd: project, env, timeout: 25000 };
const cli = async (...args) => (await run(binary, args, options)).stdout;
let requests = 0;
let live;
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + env.FIXTURE_API_KEY);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, 'fixture');
    assert(body.tools.length > 0);
    assert.equal(body.stream, true);
    requests++;
    live = JSON.parse(await cli('status', '--local'));
    const chunk = { id: 'chatcmpl-local', object: 'chat.completion.chunk', model: 'fixture', created: 42, choices: [{ index: 0, delta: { content: 'PHANTOM_FIXTURE_OK' }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  } catch {
    res.writeHead(400).end();
  }
});
try {
  for (const directory of [project, home, path.join(state, 'catalog')]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const host = 'http://127.0.0.1:' + provider.address().port;
  const model = { id: 'fixture', name: 'Fixture', type: 'chat', api: { 'chat-completions': { base_url: host + '/v1' } } };
  const catalog = { local: { id: 'local', name: 'Local', env: ['FIXTURE_API_KEY'], models: { fixture: model } } };
  const target = { account: 'mock', model: 'fixture' };
  writeFileSync(path.join(state, 'catalog', 'models-dev.json'), JSON.stringify({ fetchedAt: Date.now(), etag: null, catalog }));
  writeFileSync(path.join(state, 'local.json'), JSON.stringify({ accounts: { mock: { kind: 'local', key: { from: 'env', name: 'FIXTURE_API_KEY' }, host } }, tiers: { standard: target, frontier: target } }));
  const config = path.join(home, 'config.toml');
  const preferences = 'check_for_update_on_startup=false\ncli_auth_credentials_store="file"\nweb_search="disabled"\n[analytics]\nenabled=false\n';
  writeFileSync(config, preferences);
  symlinkSync(binary, path.join(root, 'phantom'));
  await cli('connect', 'codex', '--confirm');
  const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
  const launch = run(shell, ['-c', 'eval "$(phantom shell)" && codex exec --ephemeral --skip-git-repo-check --no-subagents --sandbox read-only --json "Return the fixture value."'], options);
  launch.child.stdin.end();
  const { stdout } = await launch;
  assert(stdout.includes('PHANTOM_FIXTURE_OK'));
  assert.equal(requests, 1);
  assert.equal(live.sessions.length, 1);
  assert.equal(live.sessions[0].pending, 1);
  assert.equal(live.sessions[0].agent, 'codex');
  assert(!JSON.stringify(live).includes('fixture-placeholder'));
  assert.deepEqual(JSON.parse(await cli('status', '--local')).sessions, []);
  await cli('disconnect', 'codex');
  assert.deepEqual(JSON.parse(await cli('status', '--local')).enabled_here, []);
  assert.equal(readFileSync(config, 'utf8'), preferences);
  console.log('Codex ' + live.sessions[0].version + ' passed the shell, streaming, activity and disconnect checks.');
} finally {
  provider.closeAllConnections();
  provider.close();
  rmSync(root, { recursive: true, force: true });
}
