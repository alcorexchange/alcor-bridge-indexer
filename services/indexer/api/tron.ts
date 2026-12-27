/**
 * A withdrawal's settlement on Tron (services/indexer/api/signed.ts): the
 * vault's releaser (AlcorSignedWithdrawals) pays (`release(data, signature)`) on
 * the `wdlog` data in the EVM 20-byte shape and the NEAR MPC's signature, or
 * after the deadline retires it (`expire`) on the same two — the vault's
 * receipt of that void, reannounced, is what `trongateway::voided` proves.
 */
import { tronAddress, type TronChain } from '../../../src/chains/tron.ts';
import { wdlogData } from '../../../src/sui/withdrawal.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import type { TransferRow } from '../db.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';
import { signedWithdrawalProof } from './signed.ts';

export async function tronWithdrawalProof(deps: Deps, row: TransferRow, artifact: WithdrawalArtifact, chain: TronChain): Promise<Reply> {
  const tron = (deps.cfg.tron ?? []).find((t) => t.chain.domain === chain.domain);
  if (!tron) return fail(404, 'NOT_FOUND', `this instance has no NEAR signer for ${chain.name} (${chain.env}_SIGNER)`);
  const release = artifact.release as any;
  const vault = String(artifact.vault).toLowerCase();
  if (vault !== tron.vault) return fail(500, 'INTERNAL_ERROR', `the withdrawal names vault ${vault}, this instance knows ${tron.vault}`);
  const token = String(release.token).toLowerCase();
  const recipient = String(release.recipient).toLowerCase();
  // The bytes the MPC signs over and the releaser decodes: the `wdlog` in the EVM shape.
  const data = Buffer.from(wdlogData(vault, release, 20)).toString('hex');
  const section = {
    vault, vaultBase58: tronAddress(vault), releaser: tron.releaser, releaserBase58: tronAddress(tron.releaser),
    token, tokenBase58: tronAddress(token), recipient, recipientBase58: tronAddress(recipient), data,
  };
  return signedWithdrawalProof(deps, row, artifact, tron, chain.id, chain.domain, 'tron', section, token, recipient, 20);
}
