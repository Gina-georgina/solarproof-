import { Contract, Interface, JsonRpcProvider, Wallet, type Log } from 'ethers'
import type { BridgeConfig, EnergyWebIssuer, IssuanceRequest, IssuanceResult } from './types'

/**
 * Minimal ERC-1888 (Transferable Certificate) surface used by the bridge.
 * `issue` mints a certificate of `_value` Wh under `_topic`; the registry emits
 * `IssuanceSingle` carrying the new certificate id.
 */
export const ERC1888_ABI = [
  'function issue(address _to, bytes _validityData, uint256 _topic, uint256 _value, bytes _data) returns (uint256 id)',
  'event IssuanceSingle(address indexed _issuer, uint256 indexed _topic, uint256 _id, uint256 _value)',
] as const

export class IssuerError extends Error {}

/** Find the minted token id in a transaction receipt's logs. */
export function extractTokenId(
  logs: ReadonlyArray<Pick<Log, 'topics' | 'data'>>,
  iface: Interface = new Interface(ERC1888_ABI)
): string {
  for (const log of logs) {
    let parsed
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data })
    } catch {
      continue // not one of ours
    }
    if (parsed?.name === 'IssuanceSingle') {
      return (parsed.args._id as bigint).toString()
    }
  }
  throw new IssuerError('IssuanceSingle event not found in transaction receipt')
}

/** ethers-backed issuer talking to Energy Web Chain. */
export function createEthersIssuer(config: BridgeConfig): EnergyWebIssuer & { address: string } {
  const provider = new JsonRpcProvider(config.rpcUrl)
  const wallet = new Wallet(config.issuerPrivateKey, provider)
  const contract = new Contract(config.issuanceContract, ERC1888_ABI, wallet)

  return {
    address: wallet.address,
    async issue(request: IssuanceRequest): Promise<IssuanceResult> {
      const tx = await contract.issue(
        request.to,
        request.validityData,
        request.topic,
        request.value,
        request.data
      )
      const receipt = await tx.wait(config.confirmations)
      if (!receipt || receipt.status !== 1) {
        throw new IssuerError(`issuance transaction ${tx.hash} did not succeed`)
      }
      return { tokenId: extractTokenId(receipt.logs, contract.interface), txHash: receipt.hash as string }
    },
  }
}
