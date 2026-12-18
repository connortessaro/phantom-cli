export const REDACTED = '[REDACTED]';

const SHORTEST_EXACT_SECRET = 8;

const JSON_ESCAPED_WHITESPACE = String.raw`\\[nrt]`;
const TOKEN_BOUNDARY = String.raw`(?:^|[^A-Za-z0-9]|${JSON_ESCAPED_WHITESPACE}|%[0-9A-Fa-f]{2})`;
const escapedOrBareQuote = (quote: string) => String.raw`\\*${quote}`;
const ENV_SECRET_NAME = String.raw`${TOKEN_BOUNDARY}(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD)?)`;
const CODE_SECRET_NAME = String.raw`(?:(?:[aA]pi|[aA]ccess|[sS]ecret|[pP]rivate)[_-]?[kK]ey|[sS]ecret|[pP]ass(?:word|wd)|[tT]oken)`;
const NAMED_VALUE_SEPARATOR = String.raw`(?:${escapedOrBareQuote(`["']`)})?\s*[:=]\s*`;
const UNQUOTED_VALUE_END = String.raw`(?=[\s"'\x60,;\\)\]}>]|$)`;
const SHORTEST_UNQUOTED_CODE_SECRET = 8;

const quotedValue = (quote: string) =>
  String.raw`(?<=(?:${ENV_SECRET_NAME}|${CODE_SECRET_NAME})${NAMED_VALUE_SEPARATOR}${escapedOrBareQuote(quote)})(?:(?!${escapedOrBareQuote(quote)}|${JSON_ESCAPED_WHITESPACE})[^${quote}\r\n])+`;
const unquotedValue = (name: string, shortest: number) =>
  String.raw`(?<=${name}${NAMED_VALUE_SEPARATOR})[^\s"'\x60,;\\=:(){}[\]<>][^\s"'\x60,;\\(){}<>]{${shortest - 1},}${UNQUOTED_VALUE_END}`;

const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const PREFIXED_TOKEN_PATTERN = new RegExp(
  String.raw`(?<=${TOKEN_BOUNDARY})(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16}(?![A-Za-z0-9])|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})`,
  'g',
);
const AWS_SECRET_ACCESS_KEY_PATTERN = new RegExp(
  String.raw`(?<=^|[^A-Za-z0-9/+=]|${JSON_ESCAPED_WHITESPACE})(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*[0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])`,
  'g',
);
const BEARER_AUTHORIZATION_PATTERN = /(?<=Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
const BASIC_AUTHORIZATION_PATTERN = /(?<=Authorization[\s\\"':=]+Basic\s+)[A-Za-z0-9+/]{4,}={0,2}/gi;
const URL_USERINFO_PATTERN = /(?<=:\/\/)[^\s/?#@"'<>\\:]+(?::[^\s?"'<>\\]*[^\s?"'<>\\/])?(?=@)/g;
const DOUBLE_QUOTED_NAMED_SECRET_PATTERN = new RegExp(quotedValue('"'), 'g');
const SINGLE_QUOTED_NAMED_SECRET_PATTERN = new RegExp(quotedValue("'"), 'g');
const ENV_NAMED_SECRET_PATTERN = new RegExp(unquotedValue(ENV_SECRET_NAME, 1), 'g');
const CODE_NAMED_SECRET_PATTERN = new RegExp(unquotedValue(CODE_SECRET_NAME, SHORTEST_UNQUOTED_CODE_SECRET), 'g');

const SECRET_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY_BLOCK_PATTERN,
  PREFIXED_TOKEN_PATTERN,
  AWS_SECRET_ACCESS_KEY_PATTERN,
  BEARER_AUTHORIZATION_PATTERN,
  BASIC_AUTHORIZATION_PATTERN,
  URL_USERINFO_PATTERN,
  DOUBLE_QUOTED_NAMED_SECRET_PATTERN,
  SINGLE_QUOTED_NAMED_SECRET_PATTERN,
  ENV_NAMED_SECRET_PATTERN,
  CODE_NAMED_SECRET_PATTERN,
];

export function replaceSecrets(text: string, replacement: (secret: string) => string): string {
  return SECRET_PATTERNS.reduce((replaced, pattern) => replaced.replace(pattern, replacement), text);
}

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
  return replaceSecrets(withoutExactValues, () => REDACTED);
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

const SHORTEST_SECRET_SHOWING_ITS_START = 16;
const maskedForPrinting = (secret: string) => (secret.length >= SHORTEST_SECRET_SHOWING_ITS_START ? `${secret.slice(0, 4)}****` : '****');
const countOf = (pattern: RegExp, text: string) => text.match(pattern)?.length ?? 0;

export function shown(name: string): string {
  const masked = replaceSecrets(name.replace(/sk-phantom-[A-Za-z0-9_-]+/g, 'sk-phantom-****').replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-****'), maskedForPrinting);
  const randomLooking = (part: string) => part.length >= 12 && /[0-9]/.test(part) && /[A-Za-z]/.test(part);
  const randomLookingBase64 = (word: string) => /[+/=]/.test(word) && countOf(/[0-9]/g, word) >= 2 && countOf(/[A-Z]/g, word) >= 2 && /[a-z]/.test(word);
  return masked
    .replace(/[A-Za-z0-9+/]{24,}={0,2}/g, (word) => (randomLookingBase64(word) ? maskedForPrinting(word) : word))
    .replace(/[A-Za-z0-9._-]{24,}/g, (word) => (word.split(/[-.]/).some(randomLooking) ? maskedForPrinting(word) : word));
}
