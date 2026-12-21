import type { Tier } from './config.mts';
import type { TierPick } from './decide.mts';
import { shown } from './redact.mts';
import type { Outcome } from './request-log.mts';

export type Answered = {
  pick: TierPick;
  account: string;
  model: string;
  status: number;
  outcome?: Outcome;
  advice?: string;
  code?: string;
  saveProblems?: string[];
  imagesLeftOut?: boolean;
  keyRefusedBy?: KeyRefusal;
};

export type KeyRefusal = { account: string; tier: Tier; status: number };

const TIER_NAMES = { standard: 'Standard', frontier: 'Frontier' } as const;

export const KEY_FIX = 'Run phantom doctor to see which key is wrong, then phantom settings to set it.';

export function keyRefusedNote(refusal: KeyRefusal, answeringAccount: string): string {
  const answeringTier = TIER_NAMES[refusal.tier === 'standard' ? 'frontier' : 'standard'];
  return `${TIER_NAMES[refusal.tier]}'s account "${shown(refusal.account)}" refused its key (HTTP ${refusal.status}), so ${answeringTier}'s account "${shown(answeringAccount)}" answered. ${KEY_FIX}`;
}

export function statusLine(answered: Answered): string {
  return headerSafe(`phantom: ${TIER_NAMES[answered.pick.tier]}, ${where(answered)}, ${whyInWords(answered.pick)}`);
}

export function problemNotice(answered: Answered): string | null {
  const problems: string[] = [];
  const tier = TIER_NAMES[answered.pick.tier];
  const { noTier } = answered.pick;
  if (noTier) problems.push(`phantom got no tier from PHANTOM, so this request went to ${tier}. ${noTier.sentence}`);
  else if (answered.pick.reason === 'router:unavailable') problems.push(`PHANTOM's router failed on this request, so it went to ${tier}.`);
  if (answered.keyRefusedBy) problems.push(keyRefusedNote(answered.keyRefusedBy, answered.account));
  if (answered.imagesLeftOut) {
    problems.push(`${where(answered)} can't read images, so it was told it can't see your image and answered from your text.`);
  }
  if (answered.status >= 400) {
    problems.push(answered.advice ? `${tier} (${where(answered)}): ${answered.advice}` : `${tier} (${where(answered)}) ${failureInWords(answered)}`);
  }
  problems.push(...(answered.saveProblems ?? []));
  return problems.length === 0 ? null : headerSafe(`phantom: ${problems.join(' ')}`);
}

function where(answered: Answered): string {
  return `${shown(answered.model)} on ${shown(answered.account)}`;
}

export function whyInWords(pick: TierPick, fallback = pick.reason): string {
  switch (pick.reason) {
    case 'helper':
      return 'a helper agent';
    case 'retry-choice':
      return 'your retry choice';
    case 'said-failed':
      return 'you said it failed';
    case 'agent-failed':
      return 'the agent said it failed';
    case 'too-large':
      return 'chat too long to move up';
    case 'router:unavailable':
      return 'no tier from PHANTOM';
    case 'router:capable_hold':
      return 'staying on Frontier after a move up';
    case 'router:override':
      return 'a hard reason';
    case 'router:dimensions':
      return pick.tier === 'frontier' ? 'a hard step' : 'a routine step';
    case 'router:fall_open':
      return 'a routine step';
    case 'image':
      return `an image ${pick.tier === 'frontier' ? 'Standard' : 'Frontier'}'s model can't read`;
    default:
      return fallback;
  }
}

function failureInWords(answered: Answered): string {
  if (answered.outcome === 'unreachable') return `couldn't be reached${answered.code ? ` (${answered.code})` : ''}.`;
  if (answered.outcome === 'not-signed-in') return 'has no usable ChatGPT sign-in. Run phantom settings chatgpt login.';
  return `answered ${answered.status}.`;
}

function headerSafe(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?');
}


// Only successful, non-helper responses establish the last displayed model.
export function switchNotices(write: (text: string) => void) {
  let last: { tier: Tier; model: string } | undefined;
  return (record: Pick<import('./request-log.mts').RequestRecord, 'picked' | 'model' | 'reason' | 'outcome'>) => {
    const {picked: tier, model, reason} = record;
    if (record.outcome !== 'ok' || reason === 'helper' || (last?.tier === tier && last.model === model)) return;
    const from = last ? TIER_NAMES[last.tier] + ' -> ' : '';
    last = {tier, model};
    write(headerSafe(`PHANTOM | ${from}${TIER_NAMES[tier]} | ${shown(model)} | ${whyInWords({tier,reason},'router decision')}`) + '\n');
  };
}
