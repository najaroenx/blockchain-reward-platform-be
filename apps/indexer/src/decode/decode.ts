import { Indexed, Interface, ParamType } from 'ethers';
import Coupon = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/Coupon.json');
import Marketplace = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/Marketplace.json');
import MarketplaceUpgradeable = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/MarketplaceUpgradeable.json');
import THB = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/THB.json');
import Vault = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/Vault.json');

export const contractInterfaces = {
  Coupon: new Interface(Coupon),
  Marketplace: new Interface(Marketplace),
  MarketplaceUpgradeable: new Interface(MarketplaceUpgradeable),
  THB: new Interface(THB),
  Vault: new Interface(Vault),
};

export const contractAbis = Object.keys(contractInterfaces) as ContractAbi[];
export type ContractAbi = keyof typeof contractInterfaces;

type EventArg = string | boolean | EventArg[];

export type DecodedLog =
  | { status: 'DECODED'; name: string; args: Record<string, EventArg> }
  | { status: 'UNKNOWN' | 'MALFORMED'; name: 'UNKNOWN'; args: null };

function eventArg(param: ParamType, value: unknown): EventArg {
  if (Indexed.isIndexed(value)) return value.hash;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string')
    return param.type === 'address' ? value.toLowerCase() : value;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      eventArg(param.arrayChildren ?? param.components[index], item),
    );
  }
  throw new Error('Unexpected ABI value');
}

export function decodeLog(
  contract: ContractAbi,
  topics: readonly string[],
  data: string,
): DecodedLog {
  const abi = contractInterfaces[contract];
  const event = topics[0] ? abi.getEvent(topics[0]) : null;
  if (!event || event.anonymous)
    return { status: 'UNKNOWN', name: 'UNKNOWN', args: null };

  try {
    const topicCount = 1 + event.inputs.filter((input) => input.indexed).length;
    if (topics.length !== topicCount || (data.length - 2) % 64 !== 0)
      return { status: 'MALFORMED', name: 'UNKNOWN', args: null };

    const values = abi.decodeEventLog(event, data, [...topics]);
    const args = Object.fromEntries(
      event.inputs.map((input, index) => [
        input.name || String(index),
        eventArg(input, values[index]),
      ]),
    );
    const name =
      event.format('sighash') === 'CouponRedeemed(uint256,address,uint256)'
        ? 'MarketplaceCouponRedeemed'
        : event.name;
    return { status: 'DECODED', name, args };
  } catch {
    return { status: 'MALFORMED', name: 'UNKNOWN', args: null };
  }
}
