import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENTS } from '../agents/command.mts';
import { die } from '../core/errors.mts';
import { loopbackRefusal, OVER_BODY_CAP, readCappedBody, runToken } from '../core/loopback.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { VERSION } from '../core/version.mts';
import { RESPONSES } from '../local/responses-api.mts';
import { LOCAL_MODEL } from '../local/server.mts';

const run = promisify(execFile);

export async function checkCodex(env: Env, notify: (message: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), 'phantom-check-'));
  const home = path.join(dir, 'codex');
  const clean = { PATH: env.PATH, HOME: dir, CODEX_HOME: home, TMPDIR: dir, PHANTOM_STATE_DIR: dir, TERM: 'dumb', DO_NOT_TRACK: '1' };
  const cache = path.join(stateDir(env), 'codex-check');
  const token = runToken();
  let port = 0;
  const marker = 'PHANTOM_LOCAL_OK_' + runToken();
  const server = createServer(async (req, res) => {
    if (loopbackRefusal(req, port, Buffer.from(token)) || req.method !== 'POST' || req.url !== '/v1/responses') return void res.writeHead(403).end();
    try {
      const bytes = await readCappedBody(req);
      if (bytes === OVER_BODY_CAP) return void res.writeHead(413).end();
      const { chat, writer } = RESPONSES.request(JSON.parse(bytes.toString()));
      if (chat.model !== LOCAL_MODEL || !writer.stream || !Array.isArray(chat.tools) || !chat.tools.length) return void res.writeHead(400).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(writer.write({ id: 'chatcmpl-check', created: 1, model: LOCAL_MODEL, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: marker }, finish_reason: 'stop' }] }));
      res.end(writer.end());
    } catch {
      res.destroy();
    }
  });
  try {
    mkdirSync(home);
    writeFileSync(path.join(home, 'config.toml'), 'check_for_update_on_startup=false\ncli_auth_credentials_store="file"\nweb_search="disabled"\n[analytics]\nenabled=false\n');
    const result = await run('codex', ['--version'], { cwd: dir, env: clean, timeout: 3000 });
    const version = result.stdout.trim().match(/^codex(?:-cli)? (\d+\.\d+\.\d+[a-zA-Z0-9.-]*)$/)?.[1];
    if (!version) throw new Error();
    const checked = VERSION + '/' + version;
    if (existsSync(cache) && readFileSync(cache, 'utf8') === checked) return version;
    notify('Checking Codex ' + version + ' with a simulated local reply…\n');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
    const launch = AGENTS.codex.launch('http://127.0.0.1:' + port, ['--no-daemon', '--strict-config', 'exec', '--ephemeral', '--skip-git-repo-check', '--no-subagents', '--sandbox', 'read-only', '--json', 'Return the fixture value only.'], clean, dir, token);
    const checking = run('codex', launch.args, { cwd: dir, env: launch.env, timeout: 12000 });
    checking.child.stdin?.end();
    const { stdout } = await checking;
    if (!stdout.trim().split('\n').some((line) => {
      const event = JSON.parse(line);
      return event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text === marker;
    })) throw new Error();
    writePrivate(env, cache, checked);
    return version;
  } catch {
    return die('Codex could not verify its connection to PHANTOM. Check that Codex is installed and up to date. No session started.', 'codex_incompatible');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
