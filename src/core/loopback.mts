// docs: What phantom's two servers on 127.0.0.1 share (the phantom router in local/server.mts and the agent proxy in agents/proxy.mts): the run token an agent gets, the check that a request is addressed to 127.0.0.1 or localhost on the server's port, comes from no web page and carries that token (as a Bearer token or x-api-key), and reading a request body of at most 32 MB
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export function runToken(): string {
  return randomBytes(32).toString('base64url');
}

function sameToken(given: string | undefined, token: Buffer): boolean {
  if (!given) return false;
  const b = Buffer.from(given);
  return b.length === token.length && timingSafeEqual(b, token);
}

function bearerToken(authorization: string | undefined): string | undefined {
  const match = /^bearer\s+(.+)$/i.exec(authorization?.trim() ?? '');
  return match?.[1].trim();
}

export type LoopbackRefusal = 'not-loopback' | 'from-web-page' | 'no-token';

export function loopbackRefusal(req: IncomingMessage, port: number, token: Buffer): LoopbackRefusal | null {
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'not-loopback';
  if (req.headers.origin !== undefined) return 'from-web-page';
  const apiKey = req.headers['x-api-key'];
  if (sameToken(bearerToken(req.headers.authorization), token) || sameToken(Array.isArray(apiKey) ? apiKey[0] : apiKey, token)) return null;
  return 'no-token';
}

export const OVER_BODY_CAP = 'over-32-mb';

export async function readCappedBody(req: IncomingMessage): Promise<Buffer | typeof OVER_BODY_CAP> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? OVER_BODY_CAP : Buffer.concat(chunks);
}
