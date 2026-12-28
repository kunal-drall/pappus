import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';
import type { NetworkConfig } from './config.ts';
import { PappusError } from './errors.ts';

const servers = new Map<string, rpc.Server>();

export function rpcServer(net: NetworkConfig): rpc.Server {
  let server = servers.get(net.rpcUrl);
  if (!server) {
    server = new rpc.Server(net.rpcUrl);
    servers.set(net.rpcUrl, server);
  }
  return server;
}

// Read-only calls are simulated, never submitted, so any well-formed source works.
const SIMULATION_SOURCE = Keypair.random().publicKey();

export class SimulationError extends Error {
  /** Contract error number from `Error(Contract, #N)`, if the contract raised one. */
  readonly contractError: number | null;

  constructor(message: string) {
    super(message);
    this.name = 'SimulationError';
    const match = /Error\(Contract, #(\d+)\)/.exec(message);
    this.contractError = match ? Number(match[1]) : null;
  }
}

/** Call a contract function read-only through simulation and decode the result. */
export async function simulateRead(
  net: NetworkConfig,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
    fee: BASE_FEE,
    networkPassphrase: net.passphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await rpcServer(net).simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimulationError(sim.error);
  if (!sim.result) throw new SimulationError(`${method} returned no result`);
  return scValToNative(sim.result.retval);
}

/** Build, simulate and assemble a contract call for `source` to sign. */
export async function prepareContractCall(
  net: NetworkConfig,
  source: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<Transaction> {
  const server = rpcServer(net);
  const account = await server.getAccount(source).catch(() => {
    throw new PappusError('SOURCE_NOT_FOUND', `account ${source} does not exist on ${net.name}`, 404);
  });
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(120)
    .build();
  let sim: rpc.Api.SimulateTransactionResponse;
  try {
    sim = await server.simulateTransaction(tx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PappusError('SIMULATION_FAILED', `${method} would fail: ${message}`, 422);
  }
  if (!rpc.Api.isSimulationSuccess(sim)) {
    const message = rpc.Api.isSimulationError(sim) ? sim.error : 'the ledger entries it needs are archived';
    throw new PappusError('SIMULATION_FAILED', `${method} would fail: ${message}`, 422);
  }
  withHeadroom(sim);
  return rpc.assembleTransaction(tx, sim).build();
}

/**
 * Simulation can undercount what a call writes: when a token transfer fails inside a
 * contract that carries on (a payout held for a missing trustline), the network still
 * meters the bytes the failed transfer wrote. Declare a margin over the simulated
 * resources so such a call doesn't fail with "resources exceed amount specified".
 * The fee ceiling rises with them; the network refunds what goes unused.
 */
export function withHeadroom(sim: rpc.Api.SimulateTransactionSuccessResponse): void {
  const data = sim.transactionData.build();
  const r = data.resources;
  const writeBytes = Math.ceil(r.writeBytes * 1.25) + 1024;
  sim.transactionData.setResources(Math.ceil(r.instructions * 1.15), r.diskReadBytes, writeBytes);
  const fee = BigInt(sim.minResourceFee);
  const padded = (fee * 3n) / 2n + 20_000n;
  sim.transactionData.setResourceFee(padded);
  sim.minResourceFee = padded.toString();
}

/** Sign and submit a prepared Soroban transaction, then wait for the result. */
export async function signAndSubmit(
  net: NetworkConfig,
  tx: Transaction,
  signer: Keypair,
): Promise<{ hash: string; ledger: number; returnValue: unknown }> {
  tx.sign(signer);
  const server = rpcServer(net);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new PappusError('SUBMIT_FAILED', `transaction rejected: ${JSON.stringify(sent.errorResult ?? sent)}`, 502);
  }
  const deadline = Date.now() + 60_000;
  for (;;) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash: sent.hash,
        ledger: result.ledger,
        returnValue: result.returnValue ? scValToNative(result.returnValue) : null,
      };
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new PappusError('TRANSACTION_FAILED', `transaction ${sent.hash} failed`, 502, { hash: sent.hash });
    }
    if (Date.now() > deadline) {
      throw new PappusError('TIMEOUT', `transaction ${sent.hash} not confirmed after 60 s`, 504, { hash: sent.hash });
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}
