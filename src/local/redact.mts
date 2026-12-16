// docs: Removes secrets from a trace before Improve AI model uploads it (trace-upload.mts): `redactSecrets` walks any JSON value and, in every string and object key, replaces each exact secret value it is given (the keys the CLI can resolve, longest first, 8 characters or more) and then every match of SECRET_PATTERNS (sk- and sk-ant- keys, GitHub ghp_ and github_pat_ tokens, Slack xox*- tokens, AWS AKIA access key ids, Google AIza keys, JSON web tokens, PEM private key blocks, Bearer tokens, the user and password in a URL, and the value of a NAME_KEY, NAME_TOKEN, NAME_SECRET or NAME_PASSWORD=value assignment) with REDACTED. It returns a new value and never changes the one it is given
export const REDACTED = '[REDACTED]';

const SHORTEST_EXACT_SECRET = 8;

type SecretPattern = { pattern: RegExp; replacement: string };

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, replacement: REDACTED },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}/g, replacement: REDACTED },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: REDACTED },
  { pattern: /\bxox[a-z]-[A-Za-z0-9-]{10,}/g, replacement: REDACTED },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: REDACTED },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}/g, replacement: REDACTED },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: REDACTED },
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replacement: `$1${REDACTED}` },
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"'<>]+@/gi, replacement: `$1${REDACTED}@` },
  { pattern: /\b([A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)(["']?)[^\s"'`]+\2/g, replacement: `$1$2${REDACTED}$2` },
];

function escapedForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function exactValuesPattern(exactSecretValues: readonly string[]): RegExp | null {
  const longEnough = [...new Set(exactSecretValues.map((value) => value.trim()))].filter((value) => value.length >= SHORTEST_EXACT_SECRET);
  if (!longEnough.length) return null;
  return new RegExp(longEnough.sort((a, b) => b.length - a.length).map(escapedForRegExp).join('|'), 'g');
}

function redactedText(text: string, exactValues: RegExp | null): string {
  const withoutExactValues = exactValues ? text.replace(exactValues, REDACTED) : text;
  return SECRET_PATTERNS.reduce((redacted, { pattern, replacement }) => redacted.replace(pattern, replacement), withoutExactValues);
}

function redactedValue(value: unknown, exactValues: RegExp | null): unknown {
  if (typeof value === 'string') return redactedText(value, exactValues);
  if (Array.isArray(value)) return value.map((item) => redactedValue(item, exactValues));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactedText(key, exactValues), redactedValue(item, exactValues)]));
}

export function redactSecrets<Value>(value: Value, exactSecretValues: readonly string[]): Value {
  return redactedValue(value, exactValuesPattern(exactSecretValues)) as Value;
}
