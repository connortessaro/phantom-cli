// docs: `phantom feedback` and `phantom bug`: private feedback for the Phantom team, sent with POST /v1/feedback and no key. At a terminal it asks what kind (already Report a bug for `phantom bug`), the message (lines until an empty one, so a pasted error fits), an optional email for a reply, and whether to add the CLI version and system, then shows everything it will send and sends only on yes. A script gives --type, --message, --email and --include-system, and --yes to send. Every word of the message goes through `shown`, so a key pasted by mistake goes out masked. Nothing else is sent: no key, no settings, no conversation
import { createInterface } from 'node:readline';
import { die } from '../core/errors.mts';
import { out, pickIo, type CommandInput } from '../core/helpers.mts';
import { Cancelled, choose, type PickIo } from '../core/pick.mts';
import { answerError, apiBase, fetchAnswer } from '../core/request.mts';
import { colorOn, paint } from '../core/style.mts';
import { VERSION } from '../core/version.mts';
import { shown } from '../local/keys.mts';

const FEEDBACK_TYPES = [
  { value: 'bug', label: 'Report a bug' },
  { value: 'feature', label: 'Request a feature' },
  { value: 'general', label: 'General feedback' },
] as const;

type FeedbackType = (typeof FEEDBACK_TYPES)[number]['value'];

type Feedback = { type: FeedbackType; message: string; email?: string; version?: string; os?: string };

export type Questions = {
  line(question: string): Promise<string>;
  lines(question: string): Promise<string>;
  close(): void;
};

const MAX_MESSAGE_LENGTH = 4000;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SCRIPT_FORM = 'phantom feedback --type bug|feature|general --message <text> [--email <address>] [--include-system] --yes';

const labelOf = (type: FeedbackType) => FEEDBACK_TYPES.find((choice) => choice.value === type)!.label;
const saidYes = (answer: string) => /^\s*y(es)?\s*$/i.test(answer);

function textFlag(flags: CommandInput['flags'], name: string): string | undefined {
  const value = flags[name];
  if (value === true) die(`--${name} needs a value. ${SCRIPT_FORM}`, 'feedback_usage');
  return value;
}

function switchFlag(flags: CommandInput['flags'], name: string): boolean {
  const value = flags[name];
  if (value !== undefined && value !== true) die(`--${name} takes no value. ${SCRIPT_FORM}`, 'feedback_usage');
  return value === true;
}

function typeFlag(flags: CommandInput['flags']): FeedbackType | undefined {
  const value = textFlag(flags, 'type');
  if (value === undefined) return undefined;
  const choice = FEEDBACK_TYPES.find((entry) => entry.value === value);
  if (!choice) die(`--type is bug, feature or general, not "${shown(value)}".`, 'feedback_usage');
  return choice.value;
}

function messageProblem(message: string): string | null {
  if (!message) return 'The message is empty.';
  if (message.length > MAX_MESSAGE_LENGTH) return `The message is ${message.length} characters; the limit is ${MAX_MESSAGE_LENGTH}.`;
  return null;
}

function emailProblem(email: string): string | null {
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) return `"${shown(email)}" is not an email address.`;
  return null;
}

const maskedMessage = (text: string) => shown(text.trim());

function checkedMessage(text: string): string {
  const message = maskedMessage(text);
  const problem = messageProblem(message);
  if (problem) die(problem, 'feedback_usage');
  return message;
}

function checkedEmail(text: string | undefined): string | undefined {
  const email = text?.trim();
  if (!email) return undefined;
  const problem = emailProblem(email);
  if (problem) die(problem, 'feedback_usage');
  return email;
}

const system = () => ({ version: VERSION, os: `${process.platform}-${process.arch}` });

export function terminalQuestions(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Questions {
  const reader = createInterface({ input, output, terminal: true });
  const typedAhead: string[] = [];
  let waiting: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
  let ended = false;
  reader.on('line', (line) => {
    if (!waiting) return void typedAhead.push(line);
    const { resolve } = waiting;
    waiting = null;
    resolve(line);
  });
  const end = () => {
    ended = true;
    waiting?.reject(new Cancelled());
    waiting = null;
  };
  reader.on('SIGINT', end);
  reader.on('close', end);
  const nextLine = (prompt: string): Promise<string> => {
    if (typedAhead.length) return Promise.resolve(typedAhead.shift()!);
    if (ended) return Promise.reject(new Cancelled());
    reader.setPrompt(prompt);
    reader.prompt();
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject };
    });
  };
  return {
    line: (question) => {
      typedAhead.length = 0;
      return nextLine(question);
    },
    lines: async (question) => {
      typedAhead.length = 0;
      const lines: string[] = [];
      for (;;) {
        const line = await nextLine(lines.length ? '    ' : question);
        const pastedLinesFollow = typedAhead.length > 0;
        if (line === '' && !pastedLinesFollow) return lines.join('\n');
        lines.push(line);
      }
    },
    close: () => reader.close(),
  };
}

function preview(pick: PickIo, feedback: Feedback): string {
  const p = paint(pick.env, colorOn(pick.env, true));
  const row = (name: string, value: string) => `    ${p.dim(name.padEnd(9))}${value.split('\n').join(`\n${' '.repeat(13)}`)}`;
  return [
    '',
    `  ${p.bold('This is everything phantom will send to the Phantom team:')}`,
    '',
    row('Type', labelOf(feedback.type)),
    row('Message', feedback.message),
    ...(feedback.email ? [row('Email', feedback.email)] : []),
    ...(feedback.version ? [row('Version', feedback.version)] : []),
    ...(feedback.os ? [row('System', feedback.os)] : []),
    '',
    '',
  ].join('\n');
}

async function askFeedback(input: CommandInput, pick: PickIo, presetType: FeedbackType | undefined): Promise<Feedback | null> {
  const { flags, io } = input;
  const p = paint(pick.env, colorOn(pick.env, true));
  const question = (words: string) => `  ${p.lime('?')} ${p.bold(words)} `;
  const note = (words: string) => io.stderr(`    ${p.dim(words)}\n`);

  const type = presetType ?? (await choose(pick, "What's on your mind?", [...FEEDBACK_TYPES]));
  if (!type) {
    io.stderr('  Nothing was sent.\n');
    return null;
  }
  const questions: Questions = io.ask ? { line: io.ask, lines: io.ask, close: () => {} } : terminalQuestions(process.stdin, process.stderr);

  const askMessage = async (): Promise<string> => {
    note('An empty line ends the message.');
    for (;;) {
      const message = maskedMessage(await questions.lines(question('Message:')));
      const problem = messageProblem(message);
      if (!problem) return message;
      note(problem);
    }
  };

  const askEmail = async (): Promise<string | undefined> => {
    for (;;) {
      const email = (await questions.line(question(`Email (optional): ${p.dim("Only used if you'd like a reply.")}`))).trim();
      if (!email) return undefined;
      const problem = emailProblem(email);
      if (!problem) return email;
      note(`${problem} Leave it empty for no reply.`);
    }
  };

  try {
    const message = flags.message === undefined ? await askMessage() : checkedMessage(textFlag(flags, 'message')!);
    const email = flags.email === undefined ? await askEmail() : checkedEmail(textFlag(flags, 'email'));
    const includeSystem = switchFlag(flags, 'include-system') || saidYes(await questions.line(question('Include your CLI version and system (such as darwin-arm64)? (y/N)')));
    const feedback: Feedback = { type, message, ...(email ? { email } : {}), ...(includeSystem ? system() : {}) };
    io.stderr(preview(pick, feedback));
    if (saidYes(await questions.line(question('Send feedback? (y/N)')))) return feedback;
    io.stderr('  Nothing was sent.\n');
    return null;
  } finally {
    questions.close();
  }
}

function feedbackFromFlags(flags: CommandInput['flags'], presetType: FeedbackType | undefined): Feedback {
  const message = textFlag(flags, 'message');
  if (!presetType || message === undefined) die(`With --yes, phantom feedback needs --type and --message: ${SCRIPT_FORM}`, 'feedback_usage');
  const email = checkedEmail(textFlag(flags, 'email'));
  return { type: presetType, message: checkedMessage(message), ...(email ? { email } : {}), ...(switchFlag(flags, 'include-system') ? system() : {}) };
}

async function sendFeedback(feedback: Feedback, baseUrl: string | undefined): Promise<void> {
  const { res, answer } = await fetchAnswer(
    `${apiBase(baseUrl)}/feedback`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(feedback) },
    'POST /feedback',
  );
  if (!res.ok) throw answerError(res.status, answer);
}

export async function feedbackCommand(input: CommandInput): Promise<number> {
  const { flags, io } = input;
  const sendWithoutAsking = switchFlag(flags, 'yes');
  const pick = pickIo(input);
  const presetType = input.argv[0] === 'bug' ? 'bug' : typeFlag(flags);

  let feedback: Feedback | null;
  try {
    if (sendWithoutAsking) feedback = feedbackFromFlags(flags, presetType);
    else if (pick) feedback = await askFeedback(input, pick, presetType);
    else return die(`phantom feedback asks its questions at a terminal. In a script, run: ${SCRIPT_FORM}`, 'feedback_usage');
  } catch (err) {
    if (err instanceof Cancelled) io.stderr('\n  Nothing was sent.\n');
    throw err;
  }
  if (!feedback) return 0;
  await sendFeedback(feedback, input.baseUrl);
  out({ sent: true, feedback }, input.table, () => '  Sent. Thank you for the feedback.', io.stdout);
  return 0;
}
