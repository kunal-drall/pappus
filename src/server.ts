import { getStatus } from './status.ts';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_POLICY, SIMULATED_CORRIDORS, SWAP_ONLY_COINS, isNetworkName, network } from './config.ts';
import { describeError, isUpstreamFailure, PappusError } from './errors.ts';
import { defaultTolerance, getQuote, quoteJson, MAX_FEE_BPS } from './quote.ts';
import { buildPayment, envelopeExpiry, getTransaction, submitTransaction } from './payments.ts';
import { completeDeposit, prepareDeposit, SOURCE_CHAINS } from './cctp.ts';
import { feedsFor, pairLimits } from './oracle.ts';
import { createAccount, getAccount, getAgent, prepareCall, submitCall } from './account.ts';
import { faucet } from './faucet.ts';
import { rememberAccount } from './renew.ts';
import { createGrant, getGrant } from './grants.ts';
import { getCorridors, supportedPairs } from './corridors.ts';
import { getPulse, getProof } from './pulse.ts';
import { RateLimiter, clientKey, withLock } from './limits.ts';
import { getSimulation, runRemittance, setMarket } from './simulation.ts';
import { handleMcp } from './mcp.ts';
import { readQuote } from './tokens.ts';
import { networkOfMode, type RequestContext } from './context.ts';
import { authenticateKey } from './apikeys.ts';
import { checkConsoleOrigin, readSession, requireSession } from './identity.ts';
import { consoleRoutes } from './console.ts';
import { db, get as dbGet, run as dbRun, closeDatabase } from './db.ts';
import { getEvent, listEvents, resealAll, seal, startWebhookWorker, stopWebhookWorker, unseal } from './webhooks.ts';
import { cashoutChallenge, cashoutTransaction, createCashout, getCashout, listAnchors, listCashouts } from './cashout.ts';
import { createLink, getLink, linkPayment, listLinks, updateLink } from './links.ts';
import { buildClaim, buildHedge, buildSettle, getHedge, hedgeMarkets, listHedges, quoteHedge } from './hedge.ts';
import { buildSwap, quoteSwap, swapMarkets } from './swap.ts';
import { getReserves } from './reserve.ts';
import { getTreasury } from './feed.ts';
import { walletOverview } from './wallet.ts';
import {
  getPayment,
  listPayments,
  recordRequest,
  startWatchers,
  stopWatchers,
  trackAccountCall,
  trackAccountCreated,
  trackAgentRefusal,
  trackBuiltPayment,
  trackDeposit,
  trackGrant,
  trackSubmission,
} from './ledger.ts';

export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const STARTED_AT = Date.now();

type Handler = (body: Record<string, unknown>, params: Record<string, string>, query: URLSearchParams, ctx: RequestContext) => unknown;

interface RouteDef {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  limiter?: RateLimiter;
  options: RouteOptions;
}

interface RouteOptions {
  /** At most this many requests per client per hour (ten times that per secret key). */
  perHour?: number;
  /** Requests sharing a lock run one at a time (they sign with the same account). */
  lock?: string;
  /** Where the route reads its network. A key's mode supplies it when absent and must agree when present. */
  network?: 'body' | 'query';
  /** Testnet only for now: live keys are refused. */
  testnetOnly?: boolean;
  /** Publishable keys may call it (it only quotes, builds or submits what the payer signs). */
  publishable?: boolean;
  /** Needs a secret key: the answer is the workspace's own data. */
  secretKey?: boolean;
  /** Runs after a successful call with a key; it records what the workspace should see. Never fails the request. */
  after?: (ctx: RequestContext, body: Record<string, unknown>, params: Record<string, string>, result: unknown) => void;
  /** Like `after`, for a call that failed. */
  failed?: (ctx: RequestContext, body: Record<string, unknown>, params: Record<string, string>, error: PappusError) => void;
  /** Console routes: open ones run without a session. */
  console?: 'session' | 'open';
}

const routes: RouteDef[] = [];
const HOUR_MS = 60 * 60 * 1000;

function route(method: RouteDef['method'], path: string, handler: Handler, options: RouteOptions = {}) {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, key: string) => (keys.push(key), '([^/]+)'))}$`);
  const limiter = options.perHour ? new RateLimiter(options.perHour, HOUR_MS) : undefined;
  routes.push({ method, path, pattern, keys, handler, limiter, options });
}

/** Every public API route as `METHOD /path/:param`, for the OpenAPI conformance test. */
export const routeList = () => routes.filter((r) => !r.options.console).map((r) => `${r.method} ${r.path}`);

/** Keeps a callback from ever failing the request it follows. */
const quietly = (task: () => void) => {
  try {
    task();
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', msg: 'after-hook failed', error: describeError(error) }));
  }
};

route('GET', '/v1', async () => ({
  name: 'Pappus',
  version: VERSION,
  description: 'One API to move stablecoins into local currency on Stellar, behind an on-chain oracle price guard.',
  authentication: 'Optional on testnet. Send "Authorization: Bearer sk_test_..." or "sk_live_..." from the console at /dashboard for higher limits, logs and webhooks.',
  endpoints: {
    'GET /health': 'liveness, version and database check',
    'GET /v1/status': 'Pappus and the Stellar services it depends on, checked live (cached 30 s)',
    'GET /v1/pulse': 'live mainnet quotes across corridors and sizes (cached 60 s)',
    'GET /v1/proof': 'deployed contracts and demo transactions on testnet',
    'GET /v1/pairs?network=': 'supported stablecoins and the price feeds behind each pair',
    'GET /v1/corridors?network=mainnet': 'local-currency corridors: reference rate, safe on-chain size, anchor cash-out terms',
    'POST /v1/quotes': '{ network, from, to, amount, toleranceBps?, feeBps? } -> routes scored against the oracle reference',
    'POST /v1/payments': '{ ...quote, source, destination?, memo?, feeAccount? } -> unsigned XDR with destMin = guard floor',
    'GET /v1/payments': 'payments your keys built or submitted, with their outcome (secret key)',
    'GET /v1/payments/:id': 'one payment by transaction hash (secret key)',
    'POST /v1/transactions': '{ network, xdr } -> submit a signed transaction',
    'GET /v1/transactions/:hash?network=': 'transaction status',
    'GET /v1/events': 'webhook events for your workspace, newest first (secret key)',
    'GET /v1/events/:id': 'one event (secret key)',
    'GET /v1/anchors?network=': 'anchors that pay out to bank accounts, and the assets and limits they take',
    'POST /v1/cashouts/challenge': '{ network, anchor, account } -> the anchor\'s SEP-10 challenge for the account\'s wallet to sign',
    'POST /v1/cashouts': '{ network, anchor, account, asset, amount?, signedChallenge } -> the anchor\'s page for identity and bank details',
    'GET /v1/cashouts': 'cash-outs your keys started (secret key)',
    'GET /v1/cashouts/:id': 'where a cash-out stands, and what to pay the anchor once it is ready',
    'POST /v1/cashouts/:id/transaction': '{ from? } -> unsigned XDR paying the anchor, with a guarded conversion first when from is another coin',
    'POST /v1/payment_links': '{ label, amount, currency, destination, description?, memo?, returnUrl? } -> a hosted checkout link (secret key)',
    'GET /v1/payment_links': 'your payment links, with what each has been paid (secret key)',
    'GET /v1/payment_links/:id': 'a payment link, as its checkout page shows it',
    'POST /v1/payment_links/:id': '{ active?, label?, description? } -> switch a link off or on, or rename it (secret key)',
    'POST /v1/payment_links/:id/payments': '{ source, from? } -> unsigned XDR paying the link\'s price, from any routable coin',
    'POST /v1/deposits/cctp': '{ sourceChain, amount, recipient } -> EVM calls to send USDC to Stellar via CCTP',
    'POST /v1/deposits/cctp/complete': '{ sourceChain, txHash, submitter? } -> mint_and_forward on Stellar',
    'POST /v1/accounts': '{ ownerPublicKey } -> create a post-quantum smart account (testnet, fee paid)',
    'GET /v1/accounts/:address': 'balances',
    'GET /v1/accounts/:address/agents/:key': 'agent limits, spend this period, allowed recipients and expiry',
    'POST /v1/accounts/:address/calls': '{ action: transfer | swap | add_agent | remove_agent | revoke_all | rotate_owner | set_swaps } -> payload for the owner or an agent to sign',
    'POST /v1/accounts/:address/calls/submit': '{ authEntry, signature, validUntilLedger } -> submitted transaction',
    'POST /v1/faucet': '{ account: G... wallet or C... Pappus Account } -> test USDC, plus test ARS, BRL and MXN minted by Pappus (testnet)',
    'POST /v1/grants': '{ account, agentKey, label, limits, periodHours?, recipients?, expiresInDays?, returnUrl? } -> a link the owner opens to approve an agent key',
    'GET /v1/grants/:id': 'whether the owner approved the agent: pending, approved, changed, revoked or expired',
    'GET /v1/simulations': 'testnet simulator: each corridor\'s market condition and order book',
    'POST /v1/simulations/market': '{ corridor, scenario: healthy | thin | manipulated } -> reset the simulated order book',
    'POST /v1/simulations/remittance': '{ corridor, amount } -> guarded payment on testnet, then a simulated bank payout',
    'GET /v1/hedges/markets?network=testnet': 'rate locks: currencies, spot and forward rates, pool liquidity and limits (testnet)',
    'POST /v1/hedges/quote': '{ currency, side: buy_usd | sell_usd, amount, tenor, capPercent } -> the rate the contract would lock, margin and scenarios',
    'POST /v1/hedges': '{ ...quote, account, maxSlippagePercent? } -> unsigned XDR opening the rate lock, for the business to sign',
    'GET /v1/hedges?account=': 'an account\'s rate locks, newest first, marked at today\'s rate',
    'GET /v1/hedges/:id': 'one rate lock: open, matured, settled or voided, with its fixing and payout',
    'POST /v1/hedges/:id/settle': '{ account } -> unsigned XDR settling a matured rate lock at the oracle fixing (anyone may settle)',
    'POST /v1/hedges/claim': '{ account } -> unsigned XDR sending what a settlement could not deliver (say, while the account had no USDC trustline)',
    'GET /v1/swaps/markets?network=testnet': 'swap pools: the oracle rate, what a dollar buys and costs, reserves, trading limits and breaker status (testnet)',
    'GET /v1/treasury?network=testnet': 'the test Treasury coin (tUSDY): RedStone\'s USDY/USD record from Stellar mainnet, what the FX Feed publishes for the pool, and the pool that buys and sells it',
    'GET /v1/reserves?network=testnet': 'FX Reserves: coins minted against dollars, their backing and ratio, whether the issuer is locked, and the currency exposure netted against rate locks (testnet)',
    'POST /v1/swaps/quote': '{ sell, buy, amount | buyAmount, venue? } -> the best fill now: the pools at the oracle rate less their spread, or the order book above that',
    'POST /v1/swaps': '{ ...quote, account, to?, maxSlippagePercent? } -> unsigned XDR for the account to sign; with to, pays another account in its currency',
    'GET /v1/wallets/:account?network=testnet': 'a Stellar account at a glance: balances valued in dollars at the oracle rate, and recent activity in plain terms',
  },
}));

route('GET', '/health', async () => {
  let database = 'ok';
  try {
    dbGet('SELECT 1 AS one');
  } catch {
    database = 'unavailable';
  }
  return { ok: database === 'ok', version: VERSION, uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000), database };
});
route('GET', '/v1/status', async () => getStatus(), { publishable: true });
route('GET', '/v1/pulse', async () => getPulse(), { publishable: true });
route('GET', '/v1/proof', async () => getProof(), { publishable: true });

route(
  'GET',
  '/v1/pairs',
  async (_body, _params, query) => {
    const name = query.get('network') ?? 'testnet';
    if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
    const net = network(name);
    const coins = Object.values(net.stablecoins);
    return {
      network: net.name,
      guardContract: net.guardContract,
      maxFeeBps: MAX_FEE_BPS,
      stablecoins: coins,
      policy: DEFAULT_POLICY,
      pairs: supportedPairs(net).map(([from, to]) => {
        const [a, b] = [net.stablecoins[from], net.stablecoins[to]];
        return { from, to, feeds: feedsFor(net, a, b), limits: pairLimits(DEFAULT_POLICY, a, b), defaultToleranceBps: defaultTolerance(a, b) };
      }),
      cctpSourceChains: Object.entries(SOURCE_CHAINS)
        .filter(([, chain]) => chain.network === net.name)
        .map(([id, chain]) => ({ id, name: chain.name, domain: chain.domain })),
    };
  },
  { network: 'query', publishable: true },
);

route('POST', '/v1/quotes', async (body) => quoteJson(await getQuote(body)), { perHour: 1200, network: 'body', publishable: true });
route(
  'GET',
  '/v1/corridors',
  async (_body, _params, query) => getCorridors({ network: query.get('network') ?? 'mainnet', toleranceBps: query.get('toleranceBps') ?? undefined }),
  { network: 'query', publishable: true },
);
route('POST', '/v1/payments', async (body) => buildPayment(body), {
  perHour: 600,
  network: 'body',
  publishable: true,
  after: (ctx, body, _params, result) => trackBuiltPayment(ctx.key!, result as Parameters<typeof trackBuiltPayment>[1], body),
});
route(
  'GET',
  '/v1/payments',
  async (_body, _params, query, ctx) =>
    listPayments(ctx.key!.workspaceId, ctx.key!.mode, {
      status: query.get('status') ?? undefined,
      before: query.get('starting_after') ?? query.get('before') ?? undefined,
      limit: query.get('limit') ? Number(query.get('limit')) : undefined,
    }),
  { secretKey: true },
);
route('GET', '/v1/payments/:id', async (_body, params, _query, ctx) => getPayment(ctx.key!.workspaceId, params.id, ctx.key!.mode), { secretKey: true });
route('POST', '/v1/transactions', async (body) => submitTransaction(body), {
  perHour: 300,
  network: 'body',
  publishable: true,
  after: (ctx, body, _params, result) => {
    const r = result as { network: string; hash: string };
    trackSubmission(ctx.key!, r.network, r.hash, envelopeExpiry(r.network, body.xdr));
  },
  failed: (ctx, body, _params, error) => {
    const hash = (error.details as { hash?: string } | undefined)?.hash;
    if (hash && (error.code === 'TRANSACTION_FAILED' || error.code === 'SUBMISSION_PENDING')) {
      trackSubmission(ctx.key!, String(body.network), hash, envelopeExpiry(body.network, body.xdr));
    }
  },
});
route('GET', '/v1/transactions/:hash', async (_body, params, query) => getTransaction(query.get('network') ?? 'testnet', params.hash), {
  network: 'query',
  publishable: true,
});
route(
  'GET',
  '/v1/events',
  async (_body, _params, query, ctx) =>
    listEvents(ctx.key!.workspaceId, ctx.key!.mode, {
      type: query.get('type') ?? undefined,
      before: query.get('starting_after') ?? query.get('before') ?? undefined,
      limit: query.get('limit') ? Number(query.get('limit')) : undefined,
    }),
  { secretKey: true },
);
route('GET', '/v1/events/:id', async (_body, params, _query, ctx) => getEvent(ctx.key!.workspaceId, params.id, ctx.key!.mode), { secretKey: true });
route('GET', '/v1/anchors', async (_body, _params, query) => listAnchors({ network: query.get('network') ?? 'mainnet' }), { network: 'query', publishable: true });
route('POST', '/v1/cashouts/challenge', async (body) => cashoutChallenge(body), { perHour: 120, network: 'body', publishable: true });
route('POST', '/v1/cashouts', async (body, _params, _query, ctx) => createCashout(body, ctx.key), { perHour: 60, network: 'body', publishable: true });
route(
  'GET',
  '/v1/cashouts',
  async (_body, _params, query, ctx) =>
    listCashouts(ctx.key!.workspaceId, ctx.key!.mode, {
      before: query.get('starting_after') ?? query.get('before') ?? undefined,
      limit: query.get('limit') ? Number(query.get('limit')) : undefined,
    }),
  { secretKey: true },
);
route('GET', '/v1/cashouts/:id', async (_body, params, _query, ctx) => getCashout(params.id, ctx.key), { publishable: true });
route('POST', '/v1/payment_links', async (body, _params, _query, ctx) => createLink(ctx.key!, body), { perHour: 120, network: 'body', secretKey: true });
route(
  'GET',
  '/v1/payment_links',
  async (_body, _params, query, ctx) =>
    listLinks(ctx.key!, { before: query.get('starting_after') ?? undefined, limit: query.get('limit') ? Number(query.get('limit')) : undefined }),
  { secretKey: true },
);
route('GET', '/v1/payment_links/:id', async (_body, params, _query, ctx) => getLink(params.id, ctx.key), { publishable: true });
route('POST', '/v1/payment_links/:id', async (body, params, _query, ctx) => updateLink(ctx.key!, params.id, body), { secretKey: true });
// The checkout page's call: the payer's wallet signs what this returns. Keyless, like the page.
route('POST', '/v1/payment_links/:id/payments', async (body, params) => linkPayment(params.id, body), { perHour: 600, publishable: true });
route('POST', '/v1/cashouts/:id/transaction', async (body, params, _query, ctx) => cashoutTransaction(params.id, body, ctx.key), { perHour: 300, publishable: true });
route('POST', '/v1/deposits/cctp', async (body) => prepareDeposit(body), { testnetOnly: true });
// Endpoints the relayer pays for are limited per client and signed one at a time.
route('POST', '/v1/deposits/cctp/complete', async (body) => completeDeposit(body), {
  perHour: 30,
  lock: 'relayer',
  testnetOnly: true,
  after: (ctx, _body, _params, result) => trackDeposit(ctx.key!, result as Record<string, unknown>),
});
// Accounts the relayer creates or carries calls for are kept from being archived (src/renew.ts).
const remembered = <T extends { network: string }>(address: string, result: T): T => {
  rememberAccount(result.network, address);
  return result;
};
route('POST', '/v1/accounts', async (body) => createAccount(body).then((r) => remembered(r.address, r)), {
  perHour: 10,
  lock: 'relayer',
  testnetOnly: true,
  after: (ctx, _body, _params, result) => trackAccountCreated(ctx.key!, result as Record<string, unknown>),
});
route('GET', '/v1/accounts/:address', async (_body, params, query) => getAccount(query.get('network') ?? 'testnet', params.address), { testnetOnly: true });
route('GET', '/v1/accounts/:address/agents/:key', async (_body, params, query) => getAgent(query.get('network') ?? 'testnet', params.address, params.key), {
  testnetOnly: true,
});
route('POST', '/v1/accounts/:address/calls', async (body, params) => prepareCall(params.address, body), { testnetOnly: true });
route('POST', '/v1/accounts/:address/calls/submit', async (body, params) => submitCall(params.address, body).then((r) => remembered(params.address, r)), {
  perHour: 120,
  lock: 'relayer',
  testnetOnly: true,
  after: (ctx, _body, params, result) => trackAccountCall(ctx.key!, params.address, result as Parameters<typeof trackAccountCall>[2]),
  failed: (ctx, _body, params, error) => trackAgentRefusal(ctx.key!, params.address, error),
});
route('POST', '/v1/faucet', async (body) => faucet(body), { perHour: 5, lock: 'relayer', testnetOnly: true });
route('POST', '/v1/grants', async (body) => createGrant(body), {
  perHour: 120,
  testnetOnly: true,
  after: (ctx, body, _params, result) => trackGrant(ctx.key!, { ...(result as { id: string; requestExpiresAt?: string }), label: typeof body.label === 'string' ? body.label : undefined }),
});
route('GET', '/v1/grants/:id', async (_body, params) => getGrant(params.id), { publishable: true });
route('GET', '/v1/simulations', async () => getSimulation(), { publishable: true });
route('POST', '/v1/simulations/market', async (body) => setMarket(body), { perHour: 40, testnetOnly: true });
route('POST', '/v1/simulations/remittance', async (body) => runRemittance(body), { perHour: 60, testnetOnly: true });
// Rate locks. /markets is registered before /:id so it isn't read as an id.
route('GET', '/v1/hedges/markets', async (_body, _params, query) => hedgeMarkets({ network: query.get('network') ?? 'testnet' }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('POST', '/v1/hedges/quote', async (body) => quoteHedge(body), { perHour: 1200, network: 'body', publishable: true, testnetOnly: true });
route('POST', '/v1/hedges', async (body) => buildHedge(body), { perHour: 300, network: 'body', publishable: true, testnetOnly: true });
route('POST', '/v1/hedges/claim', async (body) => buildClaim(body), { perHour: 300, network: 'body', publishable: true, testnetOnly: true });
route('GET', '/v1/hedges', async (_body, _params, query) => listHedges({ network: query.get('network') ?? 'testnet', account: query.get('account') }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('GET', '/v1/hedges/:id', async (_body, params, query) => getHedge(params.id, { network: query.get('network') ?? 'testnet' }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('POST', '/v1/hedges/:id/settle', async (body, params) => buildSettle(params.id, body), { perHour: 300, network: 'body', publishable: true, testnetOnly: true });
// Swaps at the oracle's rate (FX Pool).
route('GET', '/v1/wallets/:account', async (_body, params, query) => walletOverview(params.account, { network: query.get('network') ?? 'testnet' }), {
  perHour: 1200,
  network: 'query',
  publishable: true,
});
route('GET', '/v1/swaps/markets', async (_body, _params, query) => swapMarkets({ network: query.get('network') ?? 'testnet' }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('GET', '/v1/reserves', async (_body, _params, query) => getReserves({ network: query.get('network') ?? 'testnet' }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('GET', '/v1/treasury', async (_body, _params, query) => getTreasury({ network: query.get('network') ?? 'testnet' }), {
  network: 'query',
  publishable: true,
  testnetOnly: true,
});
route('POST', '/v1/swaps/quote', async (body) => quoteSwap(body), { perHour: 1200, network: 'body', publishable: true, testnetOnly: true });
route('POST', '/v1/swaps', async (body) => buildSwap(body), { perHour: 300, network: 'body', publishable: true, testnetOnly: true });

for (const c of consoleRoutes) {
  route(c.method, c.path, async (body, params, query, ctx) => c.handler(body, params, query, ctx), {
    perHour: c.perHour,
    console: c.open ? 'open' : 'session',
  });
}

/** Every client, across all routes, per hour: a backstop under the per-route limits. */
const GLOBAL_LIMIT = { keyless: 3_000, publishable: 6_000, secret: 100_000 };
const globalLimiter = new RateLimiter(GLOBAL_LIMIT.keyless, HOUR_MS);

const MAX_BODY_BYTES = 64 * 1024;

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method !== 'POST') return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new PappusError('BODY_TOO_LARGE', 'request body over 64 KB', 413);
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new PappusError('INVALID_JSON', 'body must be a JSON object');
  }
}

const json = (value: unknown) => JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, idempotency-key, x-pappus-client, mcp-protocol-version, mcp-method, mcp-name',
  'access-control-expose-headers': 'x-request-id, idempotent-replayed, retry-after',
  'access-control-max-age': '600',
};

function send(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}, cors = true, extra: Array<[string, string]> = []) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('x-content-type-options', 'nosniff');
  if (cors) for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  const cookies = extra.filter(([k]) => k === 'set-cookie').map(([, v]) => v);
  if (cookies.length) res.setHeader('set-cookie', cookies);
  for (const [k, v] of extra) if (k !== 'set-cookie') res.setHeader(k, v);
  res.end(status === 204 ? undefined : json(value));
}

interface Result {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

const requestId = () => `req_${randomBytes(9).toString('base64url')}`;

export function errorResult(error: unknown, id: string): Result {
  if (error instanceof PappusError) {
    const retry = (error.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
    return {
      status: error.status,
      body: {
        error: { code: error.code, message: error.message, details: error.details ?? null, requestId: id, docs: 'https://pappus.dev/docs#ref-errors' },
      },
      headers: retry ? { 'retry-after': String(retry) } : {},
    };
  }
  if (isUpstreamFailure(error)) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'upstream unavailable', requestId: id, error: describeError(error) }));
    return {
      status: 502,
      body: {
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'a Stellar service Pappus relies on (Horizon, Soroban RPC or an anchor) was unavailable or answered with an error; try again in a moment',
          details: { retryAfterSec: 5 },
          requestId: id,
          docs: 'https://pappus.dev/docs#ref-errors',
        },
      },
      headers: { 'retry-after': '5' },
    };
  }
  console.error(JSON.stringify({ level: 'error', msg: 'unhandled', requestId: id, error: describeError(error) }));
  return {
    status: 500,
    body: { error: { code: 'INTERNAL', message: 'unexpected error; see server logs', details: null, requestId: id, docs: 'https://pappus.dev/docs#ref-errors' } },
    headers: {},
  };
}

// --- Keys and networks -------------------------------------------------------------

/** Applies the key's rules to a route: what kind of key it needs, and which network a key's mode allows. */
function applyKeyRules(r: RouteDef, ctx: RequestContext, body: Record<string, unknown>, query: URLSearchParams) {
  const key = ctx.key;
  const o = r.options;
  if (!key) {
    if (o.secretKey) throw new PappusError('UNAUTHENTICATED', `${r.method} ${r.path} needs a secret API key: send "Authorization: Bearer sk_test_..."`, 401);
    return;
  }
  if (key.kind === 'publishable' && !o.publishable) {
    throw new PappusError('PUBLISHABLE_KEY_NOT_ALLOWED', `${r.method} ${r.path} needs a secret key (sk_...); publishable keys can quote, build and submit payments`, 403);
  }
  if (o.testnetOnly && key.mode === 'live') {
    throw new PappusError('KEY_MODE_MISMATCH', `${r.method} ${r.path} is testnet only for now; use a test key (sk_test_...)`, 403);
  }
  if (!o.network) return;
  const want = networkOfMode(key.mode);
  let given: unknown = o.network === 'body' ? body.network : query.get('network');
  // A quote id carries its own network, and the payment is built on it whatever
  // the body says, so the key is checked against the quote's network.
  if (o.network === 'body' && typeof body.quoteId === 'string') {
    let quoted: string;
    try {
      quoted = readQuote(body.quoteId).network;
    } catch {
      return; // the handler explains what's wrong with the quote id
    }
    if (given !== undefined && given !== null && given !== '' && given !== quoted) {
      throw new PappusError('INVALID_NETWORK', `the quote is for ${quoted}, and this request names ${String(given)}; leave network out or use the quote's`);
    }
    given = quoted;
  }
  if (given === undefined || given === null || given === '') {
    if (o.network === 'body') body.network = want;
    else query.set('network', want);
    return;
  }
  if (given !== want) {
    throw new PappusError('KEY_MODE_MISMATCH', `${key.mode} keys work on ${want}, and this request is for ${String(given)}; use a ${given === 'mainnet' ? 'live' : 'test'} key`, 403);
  }
}

// --- Idempotency -------------------------------------------------------------
// A POST with an Idempotency-Key runs once per client (or workspace, with a key)
// for 24 hours; a retry gets the first response back. The same key with a
// different body is an error. Finished results are stored, so they survive a restart.

const IDEMPOTENCY_TTL_MS = 24 * HOUR_MS;
const IDEMPOTENCY_MAX = 5_000;
const inFlight = new Map<string, { at: number; fingerprint: string; result: Promise<Result> }>();

function idempotencyKey(req: IncomingMessage): string | null {
  const header = req.headers['idempotency-key'];
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!value) return null;
  if (value.length > 255) throw new PappusError('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be at most 255 characters');
  return value;
}

function storedResult(scope: string): { fingerprint: string; result: Result } | null {
  try {
    const row = dbGet<{ fingerprint: string; status: number; body: string; headers: string; created_at: number }>('SELECT * FROM idempotency WHERE scope = ?', scope);
    if (!row || Date.now() - row.created_at > IDEMPOTENCY_TTL_MS) return null;
    const body = row.body.startsWith(SEALED) ? unseal(row.body.slice(SEALED.length)) : row.body;
    return { fingerprint: row.fingerprint, result: { status: row.status, body: JSON.parse(body), headers: JSON.parse(row.headers) } };
  } catch {
    return null;
  }
}

const SEALED = 'sealed:';

/** `sensitive` results (an anchor's session URL) are kept encrypted, like other secrets at rest. */
function remember(scope: string, fingerprint: string, result: Promise<Result>, sensitive = false) {
  // Full: drop only the oldest entries (a Map keeps insertion order), so a burst
  // can't wipe every running request and let their retries run twice.
  for (const k of inFlight.keys()) {
    if (inFlight.size < IDEMPOTENCY_MAX) break;
    inFlight.delete(k);
  }
  inFlight.set(scope, { at: Date.now(), fingerprint, result });
  void result.then((r) => {
    inFlight.delete(scope);
    // Failures that a retry might fix are not kept: server errors and rate limits.
    if (r.status >= 500 || r.status === 429) return;
    try {
      dbRun(
        'INSERT OR REPLACE INTO idempotency (scope, fingerprint, status, body, headers, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        scope,
        fingerprint,
        r.status,
        sensitive ? `${SEALED}${seal(json(r.body))}` : json(r.body),
        JSON.stringify(r.headers),
        Date.now(),
      );
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', msg: 'idempotency store failed', error: String(error) }));
    }
  });
}

// ---------------------------------------------------------------------------
// Website: web/ (pages and assets) and the browser build of @noble/post-quantum.
// ---------------------------------------------------------------------------

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const VENDOR_ROOT = fileURLToPath(new URL('../node_modules/@noble/', import.meta.url));
const METAMASK_ROOT = fileURLToPath(new URL('../node_modules/@metamask/', import.meta.url));
const SDK_ROOT = fileURLToPath(new URL('../sdk/', import.meta.url));
/** The SDK files served at /sdk/v1/, for browsers without a build step. */
const SDK_FILES = new Set(['index.js', 'index.d.ts', 'node.js', 'node.d.ts', 'README.md', 'package.json']);
const PAGES: Record<string, string> = {
  '/': 'index.html',
  '/dashboard': 'dashboard.html',
  '/docs': 'docs.html',
  '/openapi.json': 'openapi.json',
  '/llms.txt': 'llms.txt',
  '/widget': 'widget.html',
  '/app': 'app.html',
  '/approve': 'approve.html',
  '/status': 'status.html',
  '/privacy': 'privacy.html',
  '/security': 'security.html',
  '/robots.txt': 'robots.txt',
  '/sitemap.xml': 'sitemap.xml',
  '/.well-known/security.txt': 'security.txt',
};
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};
const VENDOR_PACKAGES = new Set(['post-quantum', 'hashes', 'curves']);
/** MetaMask's Stellar adapter (SEP-43) and the multichain client it talks to the extension with. */
const METAMASK_PACKAGES = new Set(['connect-stellar', 'multichain-api-client']);

/**
 * The adapter imports its client by bare name, which a browser can't resolve without a build step
 * or an import map on every page; point it at the vendored copy instead.
 */
function vendorModule(body: Buffer): Buffer {
  return Buffer.from(
    body
      .toString('utf8')
      .replaceAll('"@metamask/multichain-api-client"', '"/vendor/@metamask/multichain-api-client/dist/index.mjs"')
      .replace(/^\/\/# sourceMappingURL=.*$/m, ''),
  );
}

/** Resolve a request path inside `root`, refusing anything that escapes it. */
function inside(root: string, relative: string): string | null {
  const full = normalize(root + relative);
  return full.startsWith(root) && !relative.split('/').some((part) => part.startsWith('.')) ? full : null;
}

/** Inline scripts allowed by hash, per page, so the CSP needs no 'unsafe-inline' for scripts. */
const inlineHashes = new Map<string, string[]>();

function scriptHashes(file: string, html: string): string[] {
  const cached = inlineHashes.get(file);
  if (cached) return cached;
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`,
  );
  if (process.env.NODE_ENV === 'production') inlineHashes.set(file, hashes);
  return hashes;
}

function securityHeaders(secure: boolean, hashes: string[] = []): Record<string, string> {
  return {
    'content-security-policy': [
      "default-src 'self'",
      `script-src 'self' ${hashes.join(' ')}`.trim(),
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
    'x-frame-options': 'DENY',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'cross-origin-opener-policy': 'same-origin',
    ...(secure ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
  };
}

async function serveStatic(pathname: string, res: ServerResponse, secure: boolean, onAppHost = false): Promise<boolean> {
  let file: string | null = null;
  if (onAppHost && pathname === '/') file = WEB_ROOT + 'app.html';
  else if (PAGES[pathname]) file = WEB_ROOT + PAGES[pathname];
  else if (/^\/t\/[0-9a-f]{64}$/.test(pathname)) file = WEB_ROOT + 'receipt.html';
  else if (/^\/pay\/pl_[A-Za-z0-9]{16}$/.test(pathname)) file = WEB_ROOT + 'pay.html';
  else if (pathname.startsWith('/assets/')) file = inside(WEB_ROOT, pathname.slice(1));
  else if (pathname.startsWith('/widget/') && pathname.endsWith('.js')) file = inside(WEB_ROOT, pathname.slice(1));
  else if (pathname.startsWith('/sdk/v1/') && SDK_FILES.has(pathname.slice('/sdk/v1/'.length))) {
    file = SDK_ROOT + pathname.slice('/sdk/v1/'.length);
  } else if (pathname.startsWith('/vendor/@noble/')) {
    const rest = pathname.slice('/vendor/@noble/'.length);
    if (VENDOR_PACKAGES.has(rest.split('/')[0]) && rest.endsWith('.js')) file = inside(VENDOR_ROOT, rest.split('/').join(sep));
  } else if (pathname.startsWith('/vendor/@metamask/')) {
    const rest = pathname.slice('/vendor/@metamask/'.length);
    const [pkg, dir] = rest.split('/');
    if (METAMASK_PACKAGES.has(pkg) && dir === 'dist' && rest.endsWith('.mjs')) file = inside(METAMASK_ROOT, rest.split('/').join(sep));
  }
  if (!file) return false;
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch {
    return false;
  }
  if (pathname.startsWith('/vendor/@metamask/')) body = vendorModule(body);
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  const html = type.startsWith('text/html');
  res.writeHead(200, {
    'content-type': type,
    'cache-control':
      pathname.startsWith('/assets/fonts/') || pathname.startsWith('/vendor/')
        ? 'public, max-age=86400'
        : pathname.startsWith('/widget/') || pathname.startsWith('/sdk/')
          ? 'public, max-age=300'
          : 'no-cache',
    'x-content-type-options': 'nosniff',
    ...(html ? securityHeaders(secure, scriptHashes(file, body.toString('utf8'))) : { 'access-control-allow-origin': '*' }),
  });
  res.end(body);
  return true;
}

async function serveNotFound(res: ServerResponse, secure: boolean) {
  const file = WEB_ROOT + '404.html';
  try {
    const body = await readFile(file);
    res.writeHead(404, { 'content-type': TYPES['.html'], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...securityHeaders(secure) });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

/** Describes the simulator's test assets, so explorers show them as worthless test assets. */
function serveStellarToml(res: ServerResponse) {
  const testnet = network('testnet');
  const coins = [...Object.values(testnet.stablecoins).filter((c) => c.simulated), ...Object.values(testnet.swapCoins)];
  const names: Record<string, string> = Object.fromEntries([...SIMULATED_CORRIDORS, ...SWAP_ONLY_COINS].map((c) => [c.code, c.currency]));
  const body = [
    'VERSION="2.0.0"',
    'NETWORK_PASSPHRASE="Test SDF Network ; September 2015"',
    '',
    '[DOCUMENTATION]',
    'ORG_NAME="Pappus"',
    'ORG_URL="https://pappus.dev"',
    'ORG_DESCRIPTION="Stablecoin payments on Stellar behind an on-chain price guard."',
    ...coins.flatMap((c) => [
      '',
      '[[CURRENCIES]]',
      `code="${c.code}"`,
      `issuer="${c.issuer}"`,
      'status="test"',
      'display_decimals=2',
      `name="Test ${names[c.code] ?? c.code} (Pappus testnet)"`,
      'desc="A test asset on Stellar testnet for the Pappus simulator and swap pools. It has no value and cannot be redeemed."',
      'is_asset_anchored=false',
    ]),
    '',
  ].join('\n');
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(body);
}

/**
 * The remote MCP server (Streamable HTTP, POST only: there is no server-to-client
 * stream, so GET is 405 as the spec allows). The raw body goes to handleMcp so bad
 * JSON gets JSON-RPC's parse error. A key is optional; with one, the workspace's own
 * tools work and each tool call lands in the workspace's request log.
 */
async function serveMcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    res.writeHead(405, { ...CORS, allow: 'POST, OPTIONS' });
    return res.end();
  }
  const ctx = contextFor(req, requestId());
  try {
    ctx.key = authenticateKey(req.headers.authorization, ctx.origin);
  } catch (error) {
    const e = error instanceof PappusError ? error : new PappusError('INVALID_API_KEY', 'the API key could not be checked', 401);
    res.writeHead(e.status, {
      'content-type': 'application/json; charset=utf-8',
      ...CORS,
      ...(e.status === 401 ? { 'www-authenticate': 'Bearer realm="pappus", error="invalid_token"' } : {}),
    });
    return res.end(json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `${e.code}: ${e.message}`, data: { code: e.code } } }));
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request body over 64 KB' } });
      chunks.push(chunk as Buffer);
    }
  } catch {
    return res.destroy(); // the client hung up mid-body
  }
  const key = ctx.key;
  // The same client identity and hourly budget as the REST API, charged per tool call.
  const client = key ? (key.kind === 'secret' ? `key:${key.id}` : `pk:${key.id}:${ctx.ip}`) : ctx.ip;
  const result = await handleMcp(Buffer.concat(chunks).toString('utf8'), req.headers, {
    client,
    charge: () => globalLimiter.take(client, Date.now(), key ? GLOBAL_LIMIT[key.kind] : GLOBAL_LIMIT.keyless),
    key,
    record: (call) =>
      recordRequest(
        { ...ctx, requestId: requestId() },
        {
          method: 'MCP',
          path: '/mcp',
          route: call.tool,
          status: call.status,
          durationMs: call.durationMs,
          errorCode: call.errorCode,
          requestBody: call.args,
          responseBody: call.result,
        },
      ),
  });
  res.writeHead(result.status, { 'content-type': 'application/json; charset=utf-8', ...CORS, ...result.headers });
  res.end(result.body === null ? undefined : json(result.body));
}

const trustProxy = () => process.env.PAPPUS_TRUST_PROXY === '1';

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() || null;
}

function contextFor(req: IncomingMessage, id: string): RequestContext {
  const ip = clientKey(req);
  const secure = trustProxy() ? headerValue(req, 'x-forwarded-proto') === 'https' : Boolean((req.socket as { encrypted?: boolean }).encrypted);
  return {
    requestId: id,
    client: ip,
    ip,
    origin: headerValue(req, 'origin'),
    userAgent: headerValue(req, 'user-agent'),
    secure,
    key: null,
    session: null,
    responseHeaders: [],
  };
}

/** The rate-lock app's own host (PAPPUS_APP_HOST). Unset, the app lives at /app on every host. */
function appHost(): string | null {
  return process.env.PAPPUS_APP_HOST?.trim().toLowerCase() || null;
}

/** The app's own paths on the app host; every other page lives on the canonical host. */
const APP_PATHS = /^\/(?:$|assets\/|vendor\/|robots\.txt$|\.well-known\/security\.txt$)/;

/**
 * Pages move to the canonical host (PAPPUS_CANONICAL_HOST) once it is set, and the
 * rate-lock app to its own host; the API answers on every host.
 */
function canonicalRedirect(req: IncomingMessage, url: URL, res: ServerResponse): boolean {
  const canonical = process.env.PAPPUS_CANONICAL_HOST?.trim();
  if (!canonical || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const host = headerValue(req, 'host')?.toLowerCase();
  if (!host || host.startsWith('localhost') || host.startsWith('127.0.0.1')) return false;
  if (url.pathname.startsWith('/v1') || url.pathname.startsWith('/console/') || url.pathname === '/mcp' || url.pathname === '/health') return false;
  const app = appHost();
  let target: string | null = null;
  if (host === app) target = APP_PATHS.test(url.pathname) ? null : `https://${canonical}${url.pathname}${url.search}`;
  else if (url.pathname === '/app' && app) target = `https://${app}/${url.search}`;
  else if (host !== canonical) target = `https://${canonical}${url.pathname}${url.search}`;
  if (!target) return false;
  res.writeHead(301, { location: target });
  res.end();
  return true;
}

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PappusError('NOT_FOUND', `"${value}" is not a valid path segment`, 404);
  }
}

function accessLog(entry: Record<string, unknown>) {
  if (process.env.PAPPUS_ACCESS_LOG === '0') return;
  console.log(JSON.stringify({ level: 'info', msg: 'request', ...entry }));
}

export async function handle(req: IncomingMessage, res: ServerResponse) {
  const started = performance.now();
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    // A request target such as "//" or "//[" is not a URL: refuse it rather than throw.
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Bad request\n');
  }
  if (canonicalRedirect(req, url, res)) return;
  if (req.method === 'OPTIONS') {
    if (url.pathname.startsWith('/console/')) {
      res.writeHead(204);
      return res.end();
    }
    return send(res, 204, null);
  }
  if (url.pathname === '/mcp') return serveMcp(req, res);
  if (req.method === 'GET' && url.pathname === '/.well-known/stellar.toml') return serveStellarToml(res);

  const id = requestId();
  const ctx = contextFor(req, id);
  const isApi = url.pathname.startsWith('/v1') || url.pathname.startsWith('/console/api') || url.pathname === '/health';
  if ((req.method === 'GET' || req.method === 'HEAD') && !isApi) {
    const onAppHost = !!appHost() && headerValue(req, 'host')?.toLowerCase() === appHost();
    if (await serveStatic(url.pathname, res, ctx.secure, onAppHost)) return;
    if (String(req.headers.accept ?? '').includes('text/html')) return serveNotFound(res, ctx.secure);
  }

  const isConsole = url.pathname.startsWith('/console/');
  let match: { r: RouteDef; m: RegExpExecArray } | undefined;
  let body: Record<string, unknown> = {};
  let outcome: Result | null = null;
  const respond = (r: Result, extra: Record<string, string> = {}) => {
    outcome = r;
    send(
      res,
      r.status,
      r.body,
      { ...r.headers, ...extra, 'x-request-id': id, ...(isConsole ? { 'cache-control': 'no-store' } : {}) },
      !isConsole,
      ctx.responseHeaders,
    );
  };

  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.pattern.exec(url.pathname);
      if (m) {
        match = { r, m };
        break;
      }
    }
    if (!match) throw new PappusError('NOT_FOUND', `${req.method} ${url.pathname} is not an endpoint`, 404);
    const { r, m } = match;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeParam(m[i + 1])]));

    if (r.options.console) {
      checkConsoleOrigin(req, ctx);
      ctx.session = readSession(req, ctx.secure);
      if (r.options.console === 'session') requireSession(ctx);
    } else {
      ctx.key = authenticateKey(req.headers.authorization, ctx.origin);
      if (ctx.key) ctx.client = ctx.key.kind === 'secret' ? `key:${ctx.key.id}` : `pk:${ctx.key.id}:${ctx.ip}`;
    }
    body = await readBody(req);
    applyKeyRules(r, ctx, body, url.searchParams);

    const factor = ctx.key?.kind === 'secret' ? 10 : ctx.key ? 2 : 1;
    const run = async (): Promise<Result> => {
      try {
        globalLimiter.take(ctx.client, Date.now(), ctx.key ? GLOBAL_LIMIT[ctx.key.kind] : GLOBAL_LIMIT.keyless);
        if (r.limiter) {
          r.limiter.take(ctx.client, Date.now(), r.limiter.limit * factor);
          // Routes that spend the relayer's funds are also capped per address, so many
          // free keys from one place get no more than one secret key would.
          if (ctx.key && r.options.lock === 'relayer') r.limiter.take(`ip:${ctx.ip}`, Date.now(), r.limiter.limit * 10);
        }
        const call = () => Promise.resolve(r.handler(body, params, url.searchParams, ctx));
        const value = await (r.options.lock ? withLock(r.options.lock, call) : call());
        if (ctx.key && r.options.after) quietly(() => r.options.after!(ctx, body, params, value));
        return { status: 200, body: value, headers: {} };
      } catch (error) {
        if (ctx.key && r.options.failed && error instanceof PappusError) quietly(() => r.options.failed!(ctx, body, params, error));
        return errorResult(error, id);
      }
    };
    const idem = req.method === 'POST' && !r.options.console ? idempotencyKey(req) : null;
    if (!idem) return respond(await run());

    // A publishable key is public, so its retries are kept apart from the secret key's.
    const scope = ctx.key ? `${ctx.key.workspaceId}:${ctx.key.mode}:${ctx.key.kind === 'publishable' ? `${ctx.key.id}:` : ''}${idem}` : `${ctx.ip}:${idem}`;
    const fingerprint = createHash('sha256').update(`${req.method} ${url.pathname} `).update(json(body)).digest('hex');
    const running = inFlight.get(scope);
    if (running && running.fingerprint === fingerprint) {
      throw new PappusError('IDEMPOTENCY_IN_PROGRESS', 'a request with this Idempotency-Key is still running; retry shortly', 409, { retryAfterSec: 1 });
    }
    const prior = running ? { fingerprint: running.fingerprint, result: null } : storedResult(scope);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new PappusError('IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used with a different request', 422);
      }
      if (prior.result) return respond(prior.result, { 'idempotent-replayed': 'true' });
    }
    const result = run();
    remember(scope, fingerprint, result, r.path === '/v1/cashouts');
    respond(await result);
  } catch (error) {
    respond(errorResult(error, id));
  } finally {
    const done = outcome as Result | null;
    const ms = performance.now() - started;
    const errorCode = done && done.status >= 400 ? ((done.body as { error?: { code?: string } })?.error?.code ?? null) : null;
    accessLog({ id, method: req.method, path: url.pathname, status: done?.status ?? 0, ms: Math.round(ms), key: ctx.key?.id, ws: ctx.key?.workspaceId ?? ctx.session?.workspaceId, error: errorCode ?? undefined });
    if (ctx.key && match && done) {
      quietly(() =>
        recordRequest(ctx, {
          method: req.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
          route: match!.r.path,
          status: done.status,
          durationMs: ms,
          errorCode,
          requestBody: req.method === 'POST' ? body : null,
          responseBody: done.body,
        }),
      );
    }
  }
}

export function startServer(port: number) {
  return new Promise<Server>((resolve) => {
    const server = createServer((req, res) => {
      handle(req, res).catch((error) => {
        // A client that hangs up mid-request is routine, not an error.
        const aborted = (error as NodeJS.ErrnoException)?.code === 'ECONNRESET' || (error as Error)?.message === 'aborted';
        if (!aborted) console.error(JSON.stringify({ level: 'error', msg: 'request failed', error: describeError(error) }));
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(aborted ? 400 : 500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(aborted ? 'Bad request\n' : 'Internal error\n');
        } else res.destroy();
      });
    });
    // Longer than the proxy's idle timeout, so it never reuses a socket we just closed.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.listen(port, () => resolve(server));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 8787);
  db(); // open and migrate before taking traffic
  const sealed = resealAll(); // move secrets sealed with a retired data key onto the current one
  if (sealed.resealed || sealed.unreadable) console.log(JSON.stringify({ level: sealed.unreadable ? 'warn' : 'info', msg: 'sealed secrets', ...sealed }));
  const server = await startServer(port);
  startWebhookWorker();
  startWatchers();
  console.log(JSON.stringify({ level: 'info', msg: 'listening', url: `http://localhost:${port}`, version: VERSION }));

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
    setTimeout(() => process.exit(1), 10_000).unref();
    // Stop taking connections, let requests in progress finish, then close the database.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    stopWatchers();
    await stopWebhookWorker();
    await closed;
    closeDatabase();
    process.exit(0);
  };
  // A rejection nothing handled is logged, not fatal: one bad request must not take the service down.
  process.on('unhandledRejection', (reason) => {
    console.error(JSON.stringify({ level: 'error', msg: 'unhandled rejection', error: describeError(reason) }));
  });
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
