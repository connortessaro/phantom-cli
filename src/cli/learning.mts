import { projectLearningContext } from '../bridge/connection.mts';
import { die } from '../core/errors.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import type { LearningChange } from '../local/learning-store.mts';

function changeFor(argv: string[]): LearningChange | undefined {
  const args = argv.slice(1).filter(arg => arg !== '--json' && arg !== '--table');
  const [action, id, result] = args;
  if (!args.length) return;
  if ((action === 'off' || action === 'on') && args.length === 1) return { action };
  if (action === 'reset' && args.length === 2 && args[1] === '--confirm') return { action };
  if (id && /^[a-f0-9]{16}$/.test(id) && args.at(-1) === '--confirm') {
    if (action === 'forget' && args.length === 3) return { action, id };
    if (action === 'correct' && args.length === 4 && (result === 'pass' || result === 'fail')) return { action, id, result };
  }
  return die('Use phantom learning --help. Correct, forget and reset require --confirm.', 'learning_usage');
}

function age(seconds: number) {
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
  return Math.floor(seconds / 86400) + 'd ago';
}

export async function learningCommand({ argv, env, table, io }: CommandInput) {
  const change = changeFor(argv);
  const { store, approved, blocked } = projectLearningContext(env);
  const now = Date.now();
  let state;
  try {
    if (change) store.update(change, now);
    state = store.inspect(now);
  } catch (error) {
    if (error instanceof Error && error.message === 'missing-observation') {
      return die('That observation is unavailable. Run phantom learning to see current IDs.', 'learning_observation');
    }
    return die('Could not access project learning. Check the PHANTOM state folder and try again.', 'learning_unavailable');
  }
  const reason = state.enabled ? blocked : 'Learning is off for this project. Run phantom learning on to resume.';
  const eligibleAgents = reason ? [] : approved;
  const report = { ...state, eligibleAgents, reason };
  out(report, table, () => [
    'PHANTOM  ·  Local learning  ·  Project ' + state.scope,
    ...(change ? [change.action === 'reset' ? 'Project history reset.' : change.action === 'correct' ? 'Check result corrected.'
      : change.action === 'forget' ? 'Observation removed.' : 'Project learning ' + change.action + '.'] : []),
    reason ?? 'Eligible on the next launch  ·  ' + eligibleAgents.join(', '),
    'Repeated checks after Standard  ·  Last 30 days  ·  Current model settings',
    ...state.groups.flatMap(group => Object.entries(group.categories).filter(([, category]) => category.recent).map(([name, category]) =>
      '  ' + (group.agent ?? 'Older history') + (group.conditions ? '  ' + group.conditions : '') + '  ·  ' + name +
      '  ' + category.failedAgain + '/' + category.recent + ' failed again' +
      (!group.agent || !group.conditions || reason ? '  ·  inactive' : category.favorsFrontier ? '  ·  favors Frontier' : ''))),
    ...(state.observations.length ? [
      '  ID                Agent  ·  Check  ·  Result  ·  Age  ·  Settings',
      ...state.observations.map(row => '  ' + row.id + '  ' + (row.agent ?? 'older') + '  ·  ' + row.category + '  ·  ' + row.result +
        (row.corrected ? ' (corrected)' : '') + '  ·  ' + age(row.ageSeconds) + (row.conditions ? '  ·  ' + row.conditions : '')),
      'Use phantom learning --help to correct a result or reset this project.',
    ] : ['No repeated checks recorded for these settings.']),
  ].join('\n'), io.stdout);
  return 0;
}
