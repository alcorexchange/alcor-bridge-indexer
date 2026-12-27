/**
 * A withdrawal's settlement on Solana (services/indexer/api/signed.ts): the
 * program pays (`Release`) on the `wdlog` data in the 32-byte shape and the NEAR
 * MPC's signature, or after the deadline posts it void (`Expire`) on the same two.
 */
import { solanaAddress, type SolanaChain } from '../../../src/chains/solana.ts';
import { wdlogData } from '../../../src/sui/withdrawal.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import type { TransferRow } from '../db.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';
import { signedWithdrawalProof } from './signed.ts';

export async function solanaWithdrawalProof(deps: Deps, row: TransferRow, artifact: WithdrawalArtifact, chain: SolanaChain): Promise<Reply> {
  const solana = (deps.cfg.solana ?? []).find((s) => s.chain.domain === chain.domain);
  if (!solana) return fail(404, 'NOT_FOUND', `this instance has no NEAR signer for ${chain.name} (${chain.env}_SIGNER)`);
  const release = artifact.release as any;
  const program = solanaAddress(String(artifact.vault));
  const token = solanaAddress(String(release.token));
  const recipient = solanaAddress(String(release.recipient));
  // The bytes the MPC signs over and the program decodes: the `wdlog` in the 32-byte shape, as Sui's.
  const data = Buffer.from(wdlogData(String(artifact.vault), release)).toString('hex');
  const section = { network: chain.network, program, token, recipient, data };
  return signedWithdrawalProof(deps, row, artifact, solana, chain.id, chain.domain, 'solana', section, token, recipient, 32);
}
