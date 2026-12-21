import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';

export const taskIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const projectFingerprint = () => createHash('sha256').update(realpathSync(process.cwd())).digest('hex');
