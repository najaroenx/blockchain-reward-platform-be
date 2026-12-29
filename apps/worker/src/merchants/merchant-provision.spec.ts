import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { hexlify, Transaction, Wallet } from 'ethers';
import {
  couponContractInterface,
  marketplaceContractInterfaces,
} from '../listings/marketplace-chain';
import {
  EvmMerchantProvisionChain,
  MerchantWalletInsufficientGasError,
} from './merchant-provision-chain';

const abi = marketplaceContractInterfaces.Marketplace;
const marketplace = '0x' + '11'.repeat(20);
const coupon = '0x' + '22'.repeat(20);
const merchant = Wallet.createRandom().address.toLowerCase();
const owner = Wallet.createRandom();

type Reply = (params: unknown[]) => unknown;

describe('EvmMerchantProvisionChain', () => {
  let server: Server;
  let url: string;
  let replies: Record<string, Reply>;
  let sent: string[];
  let chain: EvmMerchantProvisionChain | undefined;

  const env = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    RPC_URL: url,
    CHAIN_ID: '31337',
    KMS_REGION: 'ap-southeast-1',
    MARKETPLACE_CONTRACT_ADDRESS: marketplace,
    COUPON_CONTRACT_ADDRESS: coupon,
    MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: owner.privateKey,
    ...overrides,
  });
  const connect = async (overrides?: NodeJS.ProcessEnv) => {
    chain = await EvmMerchantProvisionChain.connect(env(overrides));
    return chain;
  };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { id, method, params } = JSON.parse(
        Buffer.concat(chunks).toString(),
      );
      let body: object;
      try {
        body = { result: replies[method](params) };
      } catch (error: unknown) {
        body = { error: { code: -32000, message: String(error) } };
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    sent = [];
    const results: Record<string, string> = {
      [abi.getFunction('owner').selector]: abi.encodeFunctionResult('owner', [
        owner.address,
      ]),
      [abi.getFunction('couponContract').selector]: abi.encodeFunctionResult(
        'couponContract',
        [coupon],
      ),
    };
    replies = {
      eth_chainId: () => '0x7a69',
      eth_getCode: () => '0x6000',
      eth_call: ([call]) => results[(call as { data: string }).data],
      eth_gasPrice: () => '0x0',
      eth_estimateGas: () => '0xc350',
      eth_getBalance: () => '0x0',
      eth_blockNumber: () => '0x1',
      eth_getTransactionByHash: () => null,
      eth_getTransactionReceipt: () => null,
      eth_sendRawTransaction: ([raw]) => {
        sent.push(raw as string);
        return Transaction.from(raw as string).hash;
      },
    };
  });

  afterEach(() => {
    chain?.close();
    chain = undefined;
  });

  afterAll(() => {
    server.closeAllConnections();
    return new Promise<void>((done) => server.close(() => done()));
  });

  it.each<[string, NodeJS.ProcessEnv, string]>([
    [
      'a key that does not own the Marketplace',
      {
        MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY:
          Wallet.createRandom().privateKey,
      },
      'does not own the Marketplace',
    ],
    [
      'a Coupon the Marketplace is not linked to',
      { COUPON_CONTRACT_ADDRESS: '0x' + '33'.repeat(20) },
      'couponContract() does not match',
    ],
    ['another chain', { CHAIN_ID: '1337' }, 'does not match'],
    [
      'unexpected Marketplace bytecode',
      { MARKETPLACE_CONTRACT_RUNTIME_HASH: '0x' + '00'.repeat(32) },
      'does not match',
    ],
    ['a local key in production', { APP_ENV: 'production' }, 'local'],
    ['a local key on a public chain', { CHAIN_ID: '1' }, 'local'],
    [
      'two owner keys',
      { MERCHANT_PROVISION_OWNER_KMS_KEY_ID: 'kms://owner' },
      'exactly one',
    ],
    [
      'no owner key',
      { MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: undefined },
      'exactly one',
    ],
    ['no KMS region', { KMS_REGION: undefined }, 'KMS_REGION'],
  ])('refuses to start with %s', async (_case, overrides, message) => {
    await expect(connect(overrides)).rejects.toThrow(message);
  });

  it('refuses to start when a contract has no bytecode', async () => {
    replies.eth_getCode = ([address]) => (address === coupon ? '0x' : '0x6000');
    await expect(connect()).rejects.toThrow('does not match');
  });

  it('signs addToWhitelist for the merchant wallet at zero gas as the owner', async () => {
    const signed = await (await connect()).signWhitelist(merchant, 7);
    const transaction = Transaction.from(hexlify(signed.raw));
    const call = abi.parseTransaction({ data: transaction.data });
    expect(transaction).toMatchObject({
      hash: signed.hash,
      from: owner.address,
      nonce: 7,
      gasPrice: 0n,
      chainId: 31337n,
    });
    expect(transaction.to.toLowerCase()).toBe(marketplace);
    expect(call.name).toBe('addToWhitelist');
    expect(call.args[0].toLowerCase()).toBe(merchant);
  });

  it('does not sign when the RPC cannot quote a gas price', async () => {
    const connected = await connect();
    replies.eth_gasPrice = () => {
      throw new Error('unavailable');
    };
    await expect(connected.signWhitelist(merchant, 0)).rejects.toThrow(
      'unavailable',
    );
  });

  it('refuses an approval the merchant wallet cannot pay for', async () => {
    const connected = await connect();
    replies.eth_gasPrice = () => '0x1';
    await expect(
      connected.signApproval(merchant, 0, 'kms://merchant'),
    ).rejects.toThrow(MerchantWalletInsufficientGasError);
  });

  it('expects setApprovalForAll(marketplace, true) from the merchant to the Coupon', async () => {
    const call = (await connect()).approvalCall(merchant);
    const parsed = couponContractInterface.parseTransaction({
      data: call.data,
    });
    expect(call).toMatchObject({ from: merchant, to: coupon });
    expect(parsed.name).toBe('setApprovalForAll');
    expect(parsed.args[0].toLowerCase()).toBe(marketplace);
    expect(parsed.args[1]).toBe(true);
  });

  it('broadcasts the stored bytes and rejects bytes for another merchant', async () => {
    const connected = await connect();
    const signed = await connected.signWhitelist(merchant, 0);
    const other = Wallet.createRandom().address;
    await expect(
      connected.broadcast(signed, connected.whitelistCall(other)),
    ).rejects.toThrow('does not match the expected provisioning call');
    expect(sent).toEqual([]);

    await connected.broadcast(signed, connected.whitelistCall(merchant));
    expect(sent).toEqual([hexlify(signed.raw)]);
  });

  it('treats a rejected resend as success only when the chain knows the hash', async () => {
    const connected = await connect();
    const signed = await connected.signWhitelist(merchant, 0);
    let known = false;
    replies.eth_sendRawTransaction = () => {
      throw new Error('nonce too low');
    };
    replies.eth_getTransactionByHash = ([hash]) =>
      known
        ? {
            hash,
            blockHash: null,
            blockNumber: null,
            transactionIndex: null,
            type: '0x0',
            from: owner.address,
            to: marketplace,
            gas: '0xc350',
            gasPrice: '0x0',
            nonce: '0x0',
            value: '0x0',
            input: '0x',
            chainId: '0x7a69',
            v: '0x1b',
            r: '0x' + '01'.repeat(32),
            s: '0x' + '01'.repeat(32),
          }
        : null;
    const expected = connected.whitelistCall(merchant);
    await expect(connected.broadcast(signed, expected)).rejects.toThrow();
    known = true;
    await connected.broadcast(signed, expected);
  });
});
