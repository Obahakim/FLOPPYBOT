import { readFile } from 'node:fs/promises';
import { Keyring } from '@polkadot/keyring';
import { base58Encode, cryptoWaitReady } from '@polkadot/util-crypto';

export type AgentIdentity = { address: string; did: string };

export async function inspectAgentIdentity(path: string, password: string): Promise<AgentIdentity> {
  await cryptoWaitReady();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('Could not read the configured agent identity keystore.');
  }

  const encoding = json.encoding as { content?: unknown; type?: unknown } | undefined;
  const content = Array.isArray(encoding?.content) ? encoding.content : [];
  if (!content.includes('ed25519')) {
    throw new Error('The agent identity keystore must use Ed25519 so it can form a did:key identifier. Create a separate identity keystore; existing keys are not overwritten.');
  }

  try {
    const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
    const pair = keyring.addFromJson(json as never);
    pair.decodePkcs8(password);
    const publicKey = pair.publicKey;
    if (publicKey.length !== 32) throw new Error('unexpected Ed25519 public key length');
    const did = `did:key:z${base58Encode(new Uint8Array([0xed, 0x01, ...publicKey]))}`;
    return { address: pair.address, did };
  } catch {
    throw new Error('Could not unlock the Ed25519 agent identity keystore with the configured password.');
  }
}
