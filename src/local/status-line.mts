// docs: What `phantom pi` shows inside pi for each request, sent as the relay's headers: one footer line (the tier, the model and account that answered, and why, in plain words), and a message to show loudly when something went wrong (an account failed, Phantom's server gave no tier, an image the answering model can't read, the request log or a trace couldn't be saved). Both are header-safe text with no key and no message text
import type { TierPick } from './decide.mts';
import { shown } from './keys.mts';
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
};

const TIER_NAMES = { standard: 'Standard', frontier: 'Frontier' } as const;

export function statusLine(answered: Answered): string {
  return headerSafe(`phantom: ${TIER_NAMES[answered.pick.tier]}, ${where(answered)}, ${whyInWords(answered.pick)}`);
}

export function problemNotice(answered: Answered): string | null {
  const problems: string[] = [];
  const tier = TIER_NAMES[answered.pick.tier];
  if (answered.pick.reason === 'router:unavailable') {
    problems.push("phantom got no tier from Phantom AI, so it picked Frontier. Check that you are online and signed in (phantom login).");
  }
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

function whyInWords(pick: TierPick): string {
  switch (pick.reason) {
    case 'helper':
      return 'a helper agent';
    case 'said-failed':
      return 'you said it failed';
    case 'agent-failed':
      return 'the agent said it failed';
    case 'too-large':
      return 'chat too long to move up';
    case 'router:unavailable':
      return 'no tier from Phantom AI';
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
      return pick.reason;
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
