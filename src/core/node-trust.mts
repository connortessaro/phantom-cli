// docs: Warns at start when Node 24 is older than 24.22.1, which still trusts certificates from eMudhra's compromised CA keys
/**
 * Node before 24.22.1 still trusts certificates chained to the eMudhra CA
 * keys found guessable in October 2026, so on a network someone controls, a
 * forged phantom.codes could read the key this CLI sends. 24.22.1 rejects
 * those chains ("tls: reject chains containing blocked public keys").
 */

const FIXED = [24, 22, 1] as const;

export function nodeTrustWarning(version: string): string | null {
  const [major, minor, patch] = version.split('.').map(Number);
  if (major !== FIXED[0]) return null;
  if (minor > FIXED[1] || (minor === FIXED[1] && patch >= FIXED[2])) return null;
  return (
    `phantom: Node ${version} still trusts certificates from eMudhra's compromised CA keys, ` +
    `so on an untrusted network a forged phantom.codes could read your key. ` +
    `Update to Node ${FIXED.join('.')} or newer (nvm install 24), or reinstall with ` +
    `curl -fsSL https://phantom.codes/install | sh, which brings its own.\n`
  );
}
