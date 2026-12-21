import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approveConnection, folderConnections, projectLearningContext, reviewConnection } from '../../src/bridge/connection.mts';
import { projectConfig, projectRoot } from '../../src/bridge/project.mts';
import { localConfigPath, readLocalConfig } from '../../src/local/config.mts';
import { readWorkspace } from '../../src/workspace/data.mts';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';
import { PLANS, plansEnv } from '../workspace/helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanDirs();
});

function writePreferences(folder: string, body: string) {
  const dir = path.join(folder, '.agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'phantom.toml'), body);
}

describe('project routing', () => {
  it('inherits defaults, overrides individual fields and keeps the editable settings separate', () => {
    const env = plansEnv();
    const root = realpathSync(tmp());
    const child = path.join(root, 'src');
    mkdirSync(child);
    writePreferences(env.HOME!, 'standard = "zai:glm-5.3"\nsensitivity = "conservative"');
    writePreferences(root, 'frontier = "gateway:anthropic/claude-sonnet-4.6"\nsensitivity = "strict"');
    vi.spyOn(process, 'cwd').mockReturnValue(child);
    expect(projectRoot(env)).toBe(root);
    const review = reviewConnection(env, 'pi', true);
    expect(review).toMatchObject({ project: root, sensitivity: 'strict', standard: 'zai:glm-5.3', frontier: 'gateway:anthropic/claude-sonnet-4.6' });
    expect(readWorkspace(env)).toMatchObject({ projectOverrides: true, saved: { sensitivity: 'balanced' }, routing: { sensitivity: 'strict' } });
    approveConnection(env, review);
    expect(readLocalConfig(env)).toEqual(PLANS);
    writePreferences(root, 'sensitivity = "balanced"');
    expect(folderConnections(env).needsReview).toHaveLength(4);
    expect(() => approveConnection(env, reviewConnection(env, 'pi'))).toThrow('changed project');
    expect(() => approveConnection(env, review)).toThrow('settings changed');
    writePreferences(child, 'sensitivity = "strict"');
    expect(projectRoot(env)).toBe(child);
    expect(folderConnections(env).approvedHere).toEqual([]);
  });

  it.each(['sensitivity = "wrong"', 'standard = true', 'frontier = "unknown:model"', 'standard = "zai:"', 'frontier = "missing"', 'standard = "zai:two words"', 'improveAiModel = true', 'token = "private"', 'invalid toml', 'x'.repeat(8193)])('rejects an invalid preference without echoing its value %#', (body) => {
    const env = plansEnv();
    const root = realpathSync(tmp());
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    writePreferences(root, body);
    expect(() => projectConfig(env, root, PLANS)).toThrow(/phantom.toml/);
    expect(readWorkspace(env).projectProblem).not.toContain(body);
  });

  it('shares an approved plain folder, keeps sibling folders separate and supports individual disconnect', async () => {
    const env = plansEnv();
    const root = realpathSync(tmp());
    const child = path.join(root, 'src');
    mkdirSync(child);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    expect((await cli(['connect', '--project', '--confirm', '--json'], env)).json().agents).toHaveLength(4);
    cwd.mockReturnValue(child);
    expect(folderConnections(env).approvedHere).toHaveLength(4);
    await cli(['disconnect', 'pi'], env);
    expect(folderConnections(env).approvedHere).toEqual(['opencode', 'claude', 'codex']);
    cwd.mockReturnValue(realpathSync(tmp()));
    expect(folderConnections(env).approvedHere).toEqual([]);
  });

  it('never promotes a legacy approval to another agent or a child folder', () => {
    const env = plansEnv();
    const root = realpathSync(tmp());
    mkdirSync(path.join(root, '.git'));
    const child = path.join(root, 'shared');
    mkdirSync(child);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    approveConnection(env, reviewConnection(env, 'pi'));
    expect(folderConnections(env).approvedHere).toEqual(['pi']);
    cwd.mockReturnValue(child);
    expect(folderConnections(env).approvedHere).toEqual([]);
  });

  it('keeps a project override from silently changing the defaults the user will save', async () => {
    const env = tenv({ OPENAI_API_KEY: 'synthetic-key' });
    const root = realpathSync(tmp());
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    writePreferences(root, 'frontier = "openai:gpt-5.5"');
    expect(readWorkspace(env).projectProblem).toContain('default models');
    expect((await cli(['connect', '--project', '--confirm'], env)).error().code).toBe('project_defaults');
    expect(existsSync(localConfigPath(env))).toBe(false);
    expect(folderConnections(env).approvedHere).toEqual([]);
  });

  it('only saves an account reference and compatible model defaults after confirmation', async () => {
    const env = tenv({ OPENAI_API_KEY: 'synthetic-key-value' });
    const preview = await cli(['connect', '--project', '--json'], env);
    expect(preview.json()).toMatchObject({ approved: false, standard: 'openai:gpt-5.4-mini', frontier: 'openai:gpt-5.4' });
    expect(existsSync(localConfigPath(env))).toBe(false);
    const args = ['connect', '--project', '--confirm', '--table'];
    expect((await cli(args, env)).out).toContain('Save these models');
    expect((await cli(args, env)).code).toBe(0);
    expect(readFileSync(localConfigPath(env), 'utf8')).not.toContain(env.OPENAI_API_KEY);
    expect(readLocalConfig(env).accounts.openai.signIn).toEqual({ from: 'env', name: 'OPENAI_API_KEY' });
    expect(folderConnections(env).approvedHere).toHaveLength(4);
  });
});

it('binds learning consent to the project review and keeps worker-only approvals distinct', () => {
  const env = plansEnv();
  const review = reviewConnection(env, 'codex', true);
  expect(review.adaptiveChecks).toBe(true);
  env.PHANTOM_LEARNING = '0';
  expect(() => approveConnection(env, review)).toThrow('Routing settings changed');
  const fixed = reviewConnection(env, 'codex', true);
  expect(fixed.adaptiveChecks).toBe(false);
  approveConnection(env, fixed);
  const file = path.join(env.PHANTOM_STATE_DIR!, 'connections', 'project-' + folderConnections(env).projectKey, 'codex');
  const original = readFileSync(file, 'utf8');
  expect(original).toContain(':workers-v1:');
  approveConnection(env, fixed);
  expect(readFileSync(file, 'utf8')).toBe(original);
  delete env.PHANTOM_LEARNING;
  approveConnection(env, review);
  expect(readFileSync(file, 'utf8')).toContain(':adaptive-v1:');
  expect(reviewConnection(plansEnv({}, { ...PLANS, log: false }), 'codex', true).adaptiveChecks).toBe(false);
  expect(reviewConnection(plansEnv({}, { ...PLANS, sensitivity: 'strict' }), 'codex', true).adaptiveChecks).toBe(false);
});

it.each(['opencode', 'claude', 'pi'] as const)('records approval for %s workers when a project is reviewed again', (agent) => {
  const env = plansEnv();
  const review = reviewConnection(env, agent, true);
  approveConnection(env, review);
  const directory = path.join(env.PHANTOM_STATE_DIR!, 'connections', 'project-' + folderConnections(env).projectKey);
  const file = path.join(directory, agent);
  const codex = path.join(directory, 'codex');
  const codexApproval = readFileSync(codex, 'utf8');
  const marker = ':' + agent + '-workers-v1:';
  const previousFormat = readFileSync(file, 'utf8').replace(marker, ':');
  writeFileSync(file, previousFormat);
  expect(folderConnections(env).needsReview).toEqual([agent]);
  expect(projectLearningContext(env).approved).toContain(agent);
  expect(folderConnections(env).approvedHere).toEqual(['pi', 'opencode', 'claude', 'codex'].filter(name => name !== agent));
  expect(() => approveConnection(env, reviewConnection(env, agent))).toThrow('phantom connect --project');
  expect(readFileSync(file, 'utf8')).toBe(previousFormat);
  approveConnection(env, review);
  const updated = readFileSync(file, 'utf8');
  expect(updated).toContain(marker);
  expect(updated).not.toBe(previousFormat);
  expect(folderConnections(env).needsReview).toEqual([]);
  approveConnection(env, review);
  expect(readFileSync(file, 'utf8')).toBe(updated);
  expect(readFileSync(codex, 'utf8')).toBe(codexApproval);
});

it.each(['pi', 'codex', 'opencode', 'claude', '--project'])('discloses only the workers covered by connect %s', async (selection) => {
  const env = plansEnv();
  const covered = (agent: string) => selection === '--project' || agent === selection;
  const preview = await cli(['connect', selection, '--json'], env);
  expect(preview.json()).toMatchObject({
    approved: false, route_codex_workers: covered('codex'), route_opencode_workers: covered('opencode'),
    route_claude_workers: covered('claude'), route_pi_workers: covered('pi'),
  });
  const text = (await cli(['connect', selection, '--table'], env)).out;
  expect(text.includes('Claude Code')).toBe(covered('claude'));
  expect(text).toContain('Parallel calls');
  expect(folderConnections(env).approvedHere).toEqual([]);
});

it('keeps an old Codex parent enabled and calls out missing worker review until reconfirmed', async () => {
  const env = plansEnv();
  const review = reviewConnection(env, 'codex', true);
  approveConnection(env, review);
  const file = path.join(env.PHANTOM_STATE_DIR!, 'connections', 'project-' + folderConnections(env).projectKey, 'codex');
  writeFileSync(file, review.fingerprint + ':0:legacy');
  expect(folderConnections(env)).toMatchObject({ approvedHere: ['pi','opencode','claude'], needsReview: ['codex'] });
  const status = async () => (await cli(['status','--local','--json'],env)).json();
  expect(await status()).toMatchObject({ enabled_here: ['pi','opencode','claude','codex'], worker_review_here: ['codex'] });
  approveConnection(env, review);
  expect(await status()).toMatchObject({ needs_review_here: [], worker_review_here: [] });
});
