import { describe, it, expect } from 'vitest';
import { REDACTED, redactSecrets } from '../../src/local/redact.mts';
import { shown } from '../../src/local/keys.mts';

const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const UPPERCASE_AND_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const fakeSecret = (length: number, alphabet = ALPHANUMERIC) => Array.from({ length }, (_, index) => alphabet[(index * 7 + 3) % alphabet.length]).join('');
const base64Of = (text: string) => Buffer.from(text).toString('base64');
const deterministicBytes = (length: number) => Buffer.from(Array.from({ length }, (_, index) => (index * 151 + 7) % 256));

const anthropicKey = 'sk-' + 'ant-api03-' + fakeSecret(40);
const awsAccessKeyId = 'AK' + 'IA' + fakeSecret(16, UPPERCASE_AND_DIGITS);
const awsSecretAccessKey = fakeSecret(18) + '/' + fakeSecret(9) + '+' + fakeSecret(11);
const githubToken = 'gh' + 'p_' + fakeSecret(36);
const jsonWebToken = 'ey' + 'JhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0In0' + '.' + fakeSecret(30);
const privateKeyBody = fakeSecret(64);
const privateKeyBlock = (label: string) => `-----BEGIN ${label}-----\n${privateKeyBody}\n-----END ${label}-----`;
const basicCredentials = base64Of('user:' + fakeSecret(16));

type SecretCase = { name: string; text: string; secret: string };

const SECRET_CORPUS: SecretCase[] = [
  { name: 'OpenAI sk-proj key', text: `key ${'sk-' + 'proj-' + fakeSecret(40)}`, secret: 'sk-' + 'proj-' + fakeSecret(40) },
  { name: 'short sk- key', text: `key ${'sk-' + fakeSecret(20)}`, secret: 'sk-' + fakeSecret(20) },
  { name: 'Anthropic key', text: `key ${anthropicKey}`, secret: anthropicKey },
  { name: 'AWS AKIA access key id', text: `id ${awsAccessKeyId}`, secret: awsAccessKeyId },
  { name: 'AWS ASIA temporary key id', text: `id ${'AS' + 'IA' + fakeSecret(16, UPPERCASE_AND_DIGITS)}`, secret: 'AS' + 'IA' + fakeSecret(16, UPPERCASE_AND_DIGITS) },
  { name: 'AWS secret key alone', text: `aws ${awsSecretAccessKey}`, secret: awsSecretAccessKey },
  { name: 'AWS secret in ~/.aws/credentials', text: `[default]\naws_secret_access_key = ${awsSecretAccessKey}`, secret: awsSecretAccessKey },
  { name: 'AWS secret in the environment', text: `AWS_SECRET_ACCESS_KEY=${awsSecretAccessKey}`, secret: awsSecretAccessKey },
  { name: 'GitHub ghp_ token', text: `t ${githubToken}`, secret: githubToken },
  { name: 'GitHub gho_ token', text: `t ${'gh' + 'o_' + fakeSecret(36)}`, secret: 'gh' + 'o_' + fakeSecret(36) },
  { name: 'Slack xoxb- token', text: `slack ${'xo' + 'xb-1234567890-1234567890123-' + fakeSecret(24)}`, secret: 'xo' + 'xb-1234567890-1234567890123-' + fakeSecret(24) },
  { name: 'Stripe sk_live_ key', text: `k ${'sk' + '_live_' + fakeSecret(24)}`, secret: 'sk' + '_live_' + fakeSecret(24) },
  { name: 'Stripe rk_live_ restricted key', text: `k ${'rk' + '_live_' + fakeSecret(24)}`, secret: 'rk' + '_live_' + fakeSecret(24) },
  { name: 'Stripe whsec_ webhook secret', text: `w ${'wh' + 'sec_' + fakeSecret(32)}`, secret: 'wh' + 'sec_' + fakeSecret(32) },
  { name: 'JSON web token', text: `t ${jsonWebToken}`, secret: jsonWebToken },
  { name: 'PEM RSA private key', text: privateKeyBlock('RSA ' + 'PRIVATE KEY'), secret: privateKeyBody },
  { name: 'PEM OPENSSH private key', text: privateKeyBlock('OPENSSH ' + 'PRIVATE KEY'), secret: privateKeyBody },
  { name: 'PEM encrypted private key', text: privateKeyBlock('ENCRYPTED ' + 'PRIVATE KEY'), secret: privateKeyBody },
  { name: 'PGP private key block', text: privateKeyBlock('PGP ' + 'PRIVATE KEY BLOCK'), secret: privateKeyBody },
  { name: '.env API_KEY', text: `API_KEY=${fakeSecret(20)}`, secret: fakeSecret(20) },
  { name: '.env quoted value with a space', text: `DB_PASSWORD="correct ${fakeSecret(12)}"`, secret: fakeSecret(12) },
  { name: '.env DB_PASS', text: `DB_PASS=${fakeSecret(14)}`, secret: fakeSecret(14) },
  { name: '.env bare SECRET', text: `SECRET=${fakeSecret(14)}`, secret: fakeSecret(14) },
  { name: 'YAML NEXTAUTH_SECRET', text: `NEXTAUTH_SECRET: ${fakeSecret(14)}`, secret: fakeSecret(14) },
  { name: 'YAML password', text: `db:\n  password: ${fakeSecret(14)}`, secret: fakeSecret(14) },
  { name: 'JSON apiKey', text: `{"apiKey": "${fakeSecret(24)}"}`, secret: fakeSecret(24) },
  { name: 'lowercase api_key', text: `api_key=${fakeSecret(24)}`, secret: fakeSecret(24) },
  { name: 'export with single quotes', text: `export OPENAI_API_KEY='${fakeSecret(30)}'`, secret: fakeSecret(30) },
  { name: 'DATABASE_URL password', text: `DATABASE_URL=postgres://app:${fakeSecret(16)}@db.example.com/x`, secret: fakeSecret(16) },
  { name: 'Bearer header', text: `Authorization: Bearer ${fakeSecret(30)}`, secret: fakeSecret(30) },
  { name: 'Basic auth header', text: `Authorization: Basic ${basicCredentials}`, secret: basicCredentials },
  { name: 'x-api-key header', text: `x-api-key: ${fakeSecret(30)}`, secret: fakeSecret(30) },
  { name: 'URL password', text: `https://bob:${fakeSecret(16)}@example.com/x`, secret: fakeSecret(16) },
  { name: 'URL password holding /', text: `postgres://bob:ab/${fakeSecret(16)}@db.example.com/x`, secret: fakeSecret(16) },
  { name: 'URL password holding @', text: `postgres://bob:ab@${fakeSecret(16)}@db.example.com/x`, secret: fakeSecret(16) },
  { name: 'URL query access_token', text: `https://api.example.com/v1?access_token=${fakeSecret(30)}`, secret: fakeSecret(30) },
  { name: 'key after a URL-encoded =', text: `q=key%3D${anthropicKey}`, secret: anthropicKey },
  { name: 'key glued to a word with _', text: `token_${anthropicKey}`, secret: anthropicKey },
];

const asToolCallArguments = (text: string) => JSON.stringify({ path: '.env', content: `A=1\n${text}\nB=2\n` });
const asNestedToolCallArguments = (text: string) => JSON.stringify({ command: 'write', input: asToolCallArguments(text) });
const redacted = (text: string) => redactSecrets({ text }, []).text;

describe('redactSecrets: the secret corpus', () => {
  it.each(SECRET_CORPUS)('removes $name', ({ text, secret }) => {
    const output = redacted(text);
    expect(output).not.toContain(secret);
    expect(output).toContain(REDACTED);
  });

  it.each(SECRET_CORPUS)('removes $name at the start of a line in tool-call arguments, where a newline is \\n', ({ text, secret }) => {
    const output = redacted(asToolCallArguments(text));
    expect(output).not.toContain(secret);
    expect(output).toContain(REDACTED);
  });

  it.each(SECRET_CORPUS)('removes $name inside JSON nested in a JSON string', ({ text, secret }) => {
    const output = redacted(asNestedToolCallArguments(text));
    expect(output).not.toContain(secret);
    expect(output).toContain(REDACTED);
  });

  it.each([anthropicKey, awsAccessKeyId, awsSecretAccessKey, githubToken, jsonWebToken, 'Bearer ' + fakeSecret(30)])('removes %s when it starts a line in tool-call arguments', (lineStart) => {
    const output = redacted(asToolCallArguments(lineStart));
    expect(output).not.toContain(lineStart.replace('Bearer ', ''));
    expect(output).toContain(REDACTED);
  });

  it('keeps the variable name, the quotes and the next line of a .env file', () => {
    const envFile = `DB_PASSWORD="correct ${fakeSecret(12)}"\nNEXT_PUBLIC_SITE=https://example.com`;
    expect(redacted(envFile)).toBe(`DB_PASSWORD="${REDACTED}"\nNEXT_PUBLIC_SITE=https://example.com`);
    expect(redacted(asToolCallArguments(envFile))).toBe(asToolCallArguments(`DB_PASSWORD="${REDACTED}"\nNEXT_PUBLIC_SITE=https://example.com`));
  });

  it('keeps the host of a URL whose password holds / and @', () => {
    expect(redacted(`postgres://bob:ab/c@${fakeSecret(16)}@db.example.com/app`)).toBe(`postgres://${REDACTED}@db.example.com/app`);
  });
});

const ORDINARY_TEXT: { name: string; text: string }[] = [
  {
    name: 'TypeScript',
    text: [
      "import { createHash } from 'node:crypto';",
      'export async function login(password: string, token: string | undefined): Promise<Session> {',
      '  if (token == null) throw new Error("missing token");',
      '  const session = await getToken();',
      "  const digest = createHash('sha256').update(password).digest('hex');",
      '  return { digest, maxTokens: 4096, max_tokens: 4096, key: item.id };',
      '}',
    ].join('\n'),
  },
  { name: 'Python', text: 'def get_secret(name: str) -> str:\n    secret = os.environ.get(name)\n    return secret or ""' },
  { name: 'shell', text: 'curl -s -H "Content-Type: application/json" https://api.example.com/v1/models | jq .data' },
  { name: 'dev server URLs', text: 'GET http://localhost:5173/@vite/client 200\nGET http://localhost:5173/@fs/Users/me/app/src/main.tsx 200' },
  { name: 'email address', text: 'Write to support@phantom.codes or git@github.com:org/repo.git' },
  { name: 'model ids', text: 'anthropic/claude-sonnet-4.5 accounts/fireworks/models/qwen3-235b-a22b google/gemini-3.1-flash-lite-preview' },
];

const longBase64File = deterministicBytes(3000).toString('base64');
const wrappedBase64File = longBase64File.match(/.{1,76}/g)!.join('\n');

describe('redactSecrets: ordinary text', () => {
  it.each(ORDINARY_TEXT)('leaves $name unchanged', ({ text }) => {
    expect(redacted(text)).toBe(text);
    expect(redacted(asToolCallArguments(text))).toBe(asToolCallArguments(text));
  });

  it.each([
    'commit 90d9dc5d3f1e2a4b6c8d0e1f2a3b4c5d6e7f8a9b\nMerge: 103f3ca9 d1bd3900\n    fix: keep the main checkout on origin/main',
    'workspace 550e8400-e29b-41d4-a716-446655440000 run 6ba7b810-9dad-11d1-80b4-00c04fd430c8',
  ])('leaves git SHAs and UUIDs unchanged: %s', (ids) => {
    expect(redacted(ids)).toBe(ids);
    expect(redacted(asToolCallArguments(ids))).toBe(asToolCallArguments(ids));
  });

  it('leaves long base64 file contents unchanged, on one line or wrapped', () => {
    expect(longBase64File).toMatch(/[+/]/);
    for (const file of [longBase64File, wrappedBase64File]) {
      expect(redacted(file)).toBe(file);
      expect(redacted(asToolCallArguments(file))).toBe(asToolCallArguments(file));
    }
  });
});

describe('shown: the secret corpus', () => {
  it.each(SECRET_CORPUS)('never prints $name whole', ({ text, secret }) => {
    expect(shown(text)).not.toContain(secret);
  });

  it('masks a pasted base64 secret that holds / or +', () => {
    const base64Secret = deterministicBytes(33).toString('base64');
    expect(base64Secret).toMatch(/[+/]/);
    expect(shown(`my key ${base64Secret}`)).toBe(`my key ${base64Secret.slice(0, 4)}****`);
  });

  it('keeps the first characters of a long key and masks a short password whole', () => {
    expect(shown(`key ${anthropicKey}`)).toBe('key sk-ant-****');
    expect(shown(`key ${githubToken}`)).toBe('key ghp_****');
    expect(shown(`DB_PASS=${fakeSecret(10)}`)).toBe('DB_PASS=****');
  });

  it.each(ORDINARY_TEXT)('leaves $name unchanged', ({ text }) => {
    expect(shown(text)).toBe(text);
  });
});
