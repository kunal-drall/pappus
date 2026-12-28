// Model Context Protocol server: Pappus as tools for AI agents, at POST /mcp.
//
// Transport: Streamable HTTP without sessions or SSE. One POST carries one JSON-RPC
// message and gets one JSON response (202 with no body for a notification).
//
// Protocol versions:
//   2026-07-28 (current): stateless. Every request names its version in
//     params._meta["io.modelcontextprotocol/protocolVersion"], mirrored in the
//     MCP-Protocol-Version, Mcp-Method and Mcp-Name headers. There is no initialize;
//     server/discover describes the server.
//   2025-11-25, 2025-06-18, 2025-03-26 (legacy): initialize negotiates the version,
//     later requests carry it in MCP-Protocol-Version (absent means 2025-03-26, the
//     only one of these that allows JSON-RPC batches). No session id is minted, so
//     every request is served on its own.
//
// Tools call the same functions as the HTTP API. Payments come back unsigned: nothing
// here signs or submits a user's transaction, and no relayer-paid action is exposed.
//
// Keys: most tools need none. A connection that sends "Authorization: Bearer sk_..."
// also gets the workspace's own tools (create and list payment links). The tool list is
// the same for everyone; a call to a workspace tool without a secret key is a tool error
// that says how to add one.

import { readFileSync } from 'node:fs';
import { DEFAULT_POLICY, DEFAULT_TOLERANCE_BPS } from './config.ts';
import { isUpstreamFailure, PappusError } from './errors.ts';
import { fromStroops, parseStroops } from './amount.ts';
import { getQuote, quoteJson } from './quote.ts';
import { buildPayment, getTransaction } from './payments.ts';
import { getCorridors } from './corridors.ts';
import { getPulse } from './pulse.ts';
import { getAgent } from './account.ts';
import { runRemittance, setMarket } from './simulation.ts';
import { RateLimiter } from './limits.ts';
import { readQuote } from './tokens.ts';
import { createLink, getLink, linkPayment, listLinks, updateLink } from './links.ts';
import { cashoutTransaction, getCashout, listAnchors } from './cashout.ts';
import { buildHedge, buildSettle, listHedges, quoteHedge } from './hedge.ts';
import { buildSwap, quoteSwap, swapMarkets } from './swap.ts';
import type { ApiKeyContext } from './context.ts';

export const MODERN_VERSION = '2026-07-28';
/** Versions that open with an initialize handshake, newest first. */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
/** Legacy requests without an MCP-Protocol-Version header are this version. */
const UNVERSIONED = '2025-03-26';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

const CACHE_TTL_MS = 5 * 60_000;
const MAX_BATCH = 20;
const HOUR_MS = 60 * 60_000;

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export const SERVER_INFO = {
  name: 'pappus',
  title: 'Pappus',
  version: VERSION,
  description: 'Guarded stablecoin quotes and unsigned payments on Stellar.',
  websiteUrl: 'https://pappus.dev',
};

export const INSTRUCTIONS =
  'Pappus quotes and builds stablecoin payments on Stellar (USDC, EURC and the local-currency coins ARS, PEN and NGNC) ' +
  'behind a price guard: every quote is scored against an independent oracle reference rate, and every payment carries ' +
  'the guard floor as its minimum, so a thin or manipulated market makes the payment fail on-chain instead of filling at a bad price. ' +
  'Payments come back as unsigned transactions (XDR and a SEP-7 link) for the user to review and sign in their own wallet; ' +
  'Pappus never holds keys and nothing moves until the user signs. ' +
  'A refused quote (verdict "no_safe_route") means the market is paying less than the floor right now, so do not retry the same amount: ' +
  'offer the maxSafe amount, a smaller amount, or waiting. ' +
  'Amounts are decimal strings, quotes default to mainnet, and simulate_remittance and set_simulator_market are testnet demos with worthless test assets. ' +
  'Payment links are hosted checkouts with a fixed price: anyone can read one (get_payment_link) and build the payment for a payer to sign (pay_payment_link); ' +
  'creating, listing and switching off links needs the workspace\'s secret API key on this connection (Authorization: Bearer sk_test_... or sk_live_...). ' +
  'Cash-outs to a bank go through licensed anchors (list_cashout_anchors); a person starts one in the Pappus console because the anchor collects their identity and bank details in its own page, ' +
  'and an agent can then follow it (get_cashout) and build the payment that funds it (build_cashout_payment). ' +
  'Rate locks (testnet only, test USDC) let a business that will pay or be paid in dollars fix today\'s exchange rate for ARS, BRL, MXN or EUR: ' +
  'quote_rate_lock prices one and shows what it pays if the rate moves; build_rate_lock and build_rate_lock_settlement return unsigned transactions like build_payment. ' +
  'A rate lock is a derivative: present it as a testnet demo, never as an offer with real money.';

const CAPABILITIES = { tools: { listChanged: false } };

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface PropertySchema {
  type: 'string' | 'integer' | 'boolean';
  description: string;
  enum?: readonly string[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  default?: string | number;
}

interface InputSchema {
  type: 'object';
  properties: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties: false;
}

interface Annotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

type Args = Record<string, unknown>;

/** Who is calling: the API key sent with the MCP request, if any. */
export interface ToolContext {
  key: ApiKeyContext | null;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: InputSchema;
  outputSchema: Record<string, unknown>;
  annotations: Annotations;
  /** Calls per client per hour, matching the HTTP route it mirrors. */
  perHour?: number;
  /** Reads or changes the workspace's own data, so it needs a secret key on the connection. */
  secretKey?: boolean;
  run: (args: Args, ctx: ToolContext) => Promise<{ summary: string; data: unknown }>;
}

const COINS = ['USDC', 'EURC', 'ARS', 'PEN', 'NGNC'] as const;
const CORRIDORS = ['ARS', 'PEN', 'NGNC'] as const;

const networkProp = (fallback: 'mainnet' | 'testnet', note = ''): PropertySchema => ({
  type: 'string',
  enum: ['mainnet', 'testnet'],
  default: fallback,
  description: `Stellar network: "mainnet" (real money) or "testnet". Default "${fallback}".${note ? ` ${note}` : ''}`,
});

const coinProp = (role: 'from' | 'to'): PropertySchema => ({
  type: 'string',
  enum: COINS,
  description:
    role === 'from'
      ? 'Stablecoin the sender pays with. USDC pairs with every other coin; EURC, ARS, PEN and NGNC pair only with USDC.'
      : 'Stablecoin the recipient receives: EURC (euro), ARS (Argentine peso), PEN (Peruvian sol), NGNC (Nigerian naira) or USDC.',
});

const amountProp: PropertySchema = {
  type: 'string',
  pattern: '^[0-9]+(\\.[0-9]{1,7})?$',
  description: 'Amount of the "from" coin to send, as a decimal string with at most 7 decimals, e.g. "250" or "99.95". Not a JSON number.',
};

const toleranceProp: PropertySchema = {
  type: 'integer',
  minimum: 0,
  maximum: DEFAULT_POLICY.maxToleranceBps,
  default: DEFAULT_TOLERANCE_BPS,
  description:
    `How far below the oracle reference rate the recipient may be paid, in basis points (100 = 1%). ` +
    `Default ${DEFAULT_TOLERANCE_BPS}. A higher value accepts a worse price; leave it unset unless the user asks.`,
};

const corridorProp: PropertySchema = {
  type: 'string',
  enum: CORRIDORS,
  description: 'Simulated corridor: "ARS" (Argentina), "PEN" (Peru) or "NGNC" (Nigeria).',
};

const nullable = (type: string, extra: Record<string, unknown> = {}) => ({ type: [type, 'null'], ...extra });
const text = (description?: string) => (description ? { type: 'string', description } : { type: 'string' });
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });

const READ: Annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const linkIdProp: PropertySchema = {
  type: 'string',
  pattern: '^pl_[A-Za-z0-9]{1,40}$',
  description: 'Payment link id, e.g. "pl_2W4LPHCbkqOm4ysP": the last part of the link\'s https://pappus.dev/pay/... URL.',
};

const cashoutIdProp: PropertySchema = {
  type: 'string',
  pattern: '^co_[A-Za-z0-9]{1,40}$',
  description: 'Cash-out id, e.g. "co_..." as the Pappus console or POST /v1/cashouts gave it.',
};

const accountProp = (description: string): PropertySchema => ({ type: 'string', pattern: '^G[A-Z2-7]{55}$', description });

const LINK_FIELDS = {
  id: text(),
  object: text(),
  url: text('The hosted checkout page to share'),
  network: text(),
  active: { type: 'boolean', description: 'False once the merchant switched it off; its checkout then refuses payments' },
  merchant: nullable('string', { description: 'The workspace name payers see' }),
  label: text(),
  description: nullable('string'),
  amount: text('Price, in currency'),
  currency: text(),
  issuer: nullable('string'),
  destinationHint: text('First and last characters of the account paid, for the payer to check in their wallet'),
  returnUrl: nullable('string'),
  createdAt: text(),
  mode: text('test or live (only for the workspace\'s own key)'),
  destination: text('Account paid (only for the workspace\'s own key)'),
  memo: nullable('string'),
  paid: { type: 'object', description: 'count and total received (only for the workspace\'s own key)', properties: { count: { type: 'integer' }, total: text() } },
  updatedAt: text(),
};
const LINK_REQUIRED = ['id', 'url', 'network', 'active', 'label', 'amount', 'currency', 'createdAt'];
const linkOutput = object(LINK_FIELDS, LINK_REQUIRED);

const CASHOUT_FIELDS = {
  id: text(),
  object: text(),
  network: text(),
  anchor: { type: 'object', description: 'id, name, homeDomain and payout method of the anchor paying out' },
  account: text('Stellar account cashing out'),
  asset: { type: 'object', description: 'code and issuer of the coin the anchor takes' },
  amount: nullable('string'),
  status: { type: 'string', enum: ['needs_info', 'awaiting_payment', 'processing', 'completed', 'refunded', 'expired', 'failed'] },
  anchorStatus: nullable('string'),
  anchorTransactionId: nullable('string'),
  amountIn: nullable('string'),
  amountOut: nullable('string', { description: 'What reaches the bank account, in amountOutCurrency' }),
  amountOutCurrency: nullable('string'),
  amountFee: nullable('string'),
  message: nullable('string'),
  payment: nullable('object', { description: 'When awaiting_payment: destination, amount, memo and memoType to pay the anchor' }),
  stellarTransaction: nullable('string'),
  tracking: text('active, stopped (the anchor session ended) or done'),
  createdAt: text(),
  updatedAt: text(),
};

const TOOLS: ToolDef[] = [
  {
    name: 'get_quote',
    title: 'Get a guarded stablecoin quote',
    description:
      'Quote converting one Stellar stablecoin into another (mainnet unless network is "testnet"). Pappus finds routes on the ' +
      'Stellar DEX and scores them against an oracle reference rate. The result gives the verdict ("ok" means a route pays at ' +
      'least the guard floor), minOut (the least the recipient is guaranteed), the best route, and a quote id that locks the floor ' +
      'for 60 seconds for build_payment. If the verdict is "no_safe_route" the market is paying below the floor (thin or ' +
      'manipulated liquidity): do not build a payment for that amount; offer maxSafe (the largest amount that clears now), a ' +
      'smaller amount, or waiting. Supported pairs: USDC<->EURC, USDC<->ARS, USDC<->PEN, USDC<->NGNC. Read-only: nothing is signed or sent.',
    inputSchema: {
      type: 'object',
      properties: { network: networkProp('mainnet'), from: coinProp('from'), to: coinProp('to'), amount: amountProp, toleranceBps: toleranceProp },
      required: ['from', 'to', 'amount'],
      additionalProperties: false,
    },
    outputSchema: object({
      network: text(),
      from: object({ code: text(), issuer: text() }),
      to: object({ code: text(), issuer: text() }),
      amountIn: text('Gross amount sent, in the from coin'),
      fee: { type: 'object' },
      netIn: text('Amount converted after any integrator fee'),
      toleranceBps: { type: 'integer' },
      verdict: { type: 'string', enum: ['ok', 'no_safe_route', 'no_route', 'no_reference'] },
      reason: nullable('string', { description: 'Why the quote was refused, if it was' }),
      minOut: nullable('string', { description: 'Guard floor: the least the recipient can receive, in the to coin' }),
      best: nullable('object', { description: 'Best route that clears the floor' }),
      reference: { type: 'object', description: 'Oracle reference rate, the feeds behind it and the guard policy' },
      routes: { type: 'array', items: { type: 'object' }, description: 'Every route found, best first, scored against the reference' },
      maxSafe: nullable('object', { description: 'When refused: the largest amount that clears the floor now', properties: { amount: text(), atLeast: { type: 'boolean' } } }),
      id: nullable('string', { description: 'Quote id for build_payment (only when verdict is "ok")' }),
      quotedAt: text(),
      expiresAt: nullable('string'),
    }),
    annotations: READ,
    perHour: 1200,
    run: async (a) => {
      const quote = toJson(quoteJson(await getQuote({ network: a.network ?? 'mainnet', from: a.from, to: a.to, amount: a.amount, toleranceBps: a.toleranceBps })));
      return { summary: quoteSummary(quote as QuoteView), data: quote };
    },
  },
  {
    name: 'list_corridors',
    title: 'List local-currency corridors',
    description:
      'List the corridors from USDC into local currency on Stellar mainnet: Argentina (ARS), Peru (PEN) and Nigeria (NGNC). For each: ' +
      'the oracle reference rate per US dollar, how much USDC converts at or above the guard floor on the Stellar DEX right now ' +
      '(maxSafeUsdc), and the anchor that pays out to local bank accounts with its live cash-out limits and fees (SEP-24). Use it ' +
      'to answer "can I send N dollars to Argentina, Peru or Nigeria, and what will it cost" before quoting. Cached for 60 seconds. ' +
      'On testnet the list is empty: the testnet corridors are simulated (see simulate_remittance).',
    inputSchema: { type: 'object', properties: { network: networkProp('mainnet') }, additionalProperties: false },
    outputSchema: object({
      network: text(),
      toleranceBps: { type: 'integer' },
      corridors: {
        type: 'array',
        items: object({
          id: text(),
          country: text(),
          currency: text(),
          token: { type: 'object' },
          reference: { type: 'object', description: 'rate, perUsd, sources' },
          onChain: nullable('object', { description: 'maxSafeUsdc: how much converts at or above the floor now' }),
          cashOut: { type: 'object', description: 'Anchor payout terms: live, minAmount, maxAmount, feeFixed, feePercent' },
        }),
      },
      checkedAt: text(),
    }),
    annotations: READ,
    run: async (a) => {
      const data = toJson(await getCorridors({ network: a.network ?? 'mainnet' }));
      return { summary: corridorsSummary(data as CorridorsView), data };
    },
  },
  {
    name: 'get_market_pulse',
    title: 'Get the live market pulse',
    description:
      'Live snapshot of the mainnet market: a fixed set of guarded quotes across corridors and sizes (100 and 10,000 USDC->EURC, ' +
      '2,500 EURC->USDC, 100 and 1,000 USDC->ARS, 5 and 50 USDC->NGNC, 50 USDC->PEN), each with the amount offered, the guard floor, ' +
      'the deviation from the oracle reference and the verdict. Use it for a quick overview of which corridors and sizes are safe ' +
      'right now; use get_quote for a specific amount. Cached for 60 seconds. Takes no arguments.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: object({
      network: text(),
      toleranceBps: { type: 'integer' },
      probes: {
        type: 'array',
        items: object(
          {
            from: text(),
            to: text(),
            amount: text(),
            offered: nullable('string'),
            floor: nullable('string'),
            deviationBps: nullable('number'),
            verdict: text(),
            sources: { type: 'integer' },
            error: text(),
          },
          ['from', 'to', 'amount', 'offered', 'floor', 'deviationBps', 'verdict'],
        ),
      },
      measuredAt: text(),
    }),
    annotations: READ,
    run: async () => {
      const data = toJson(await getPulse());
      return { summary: pulseSummary(data as PulseView), data };
    },
  },
  {
    name: 'build_payment',
    title: 'Build a guarded payment to sign',
    description:
      'Build an unsigned, guarded Stellar payment for the user to sign in their own wallet. Pass quoteId from get_quote (it locks ' +
      'that quote\'s floor for 60 seconds), or pass from, to and amount to take a fresh quote. The transaction is a path payment whose ' +
      'minimum received (destMin) is the guard floor, so if the market moves below it the network rejects the payment and nothing is ' +
      'exchanged. Returns the transaction XDR, networkPassphrase, destMin, expiresAt (about 2 minutes) and a SEP-7 link ' +
      '(web+stellar:tx?...) that opens in Stellar wallets. Nothing moves until the user signs: show them the amount, destMin and ' +
      'expiry and ask them to sign with their wallet; Pappus never sees their keys. The source account must exist and hold enough of ' +
      'the from coin, and the destination (default: the source) must have a trustline for the to coin. Fails with NO_SAFE_ROUTE when ' +
      'the market is below the floor.',
    inputSchema: {
      type: 'object',
      properties: {
        quoteId: {
          type: 'string',
          description: 'The id from a get_quote result with verdict "ok", within 60 seconds of quoting. Use instead of network, from, to, amount and toleranceBps.',
        },
        network: networkProp('mainnet', 'Ignored when quoteId is given (the quote names its network).'),
        from: coinProp('from'),
        to: coinProp('to'),
        amount: amountProp,
        toleranceBps: toleranceProp,
        source: { type: 'string', description: 'The user\'s Stellar account (G...) that sends the payment and must sign it.' },
        destination: {
          type: 'string',
          description: 'Stellar account (G... or muxed M...) that receives the to coin. Default: the source account (a conversion in place).',
        },
        memo: { type: 'string', maxLength: 28, description: 'Optional text memo, at most 28 bytes, e.g. a reference an anchor or exchange asked for.' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    outputSchema: object({
      network: text(),
      networkPassphrase: text(),
      xdr: text('Unsigned transaction envelope, base64 XDR'),
      hash: text('Transaction hash; signing does not change it'),
      destMin: text('Guard floor: the least the destination receives, or the payment fails'),
      expectedOut: text('What the best route pays now'),
      expiresAt: text('The network rejects the transaction after this time'),
      quoteId: nullable('string'),
      sep7Uri: text('web+stellar:tx link for the user\'s wallet'),
      next: text(),
      quote: nullable('object'),
    }),
    annotations: READ,
    perHour: 600,
    run: buildPaymentTool,
  },
  {
    name: 'get_transaction',
    title: 'Check a transaction',
    description:
      'Look up a Stellar transaction by hash: whether it succeeded, its ledger, time, fee and an explorer link. Use it after the user ' +
      'has signed and submitted a payment from build_payment (whose result includes the hash) to confirm it settled. A transaction ' +
      'exists only after it is submitted, so NOT_FOUND before that is expected. A failed transaction exchanged nothing; only the network fee was charged.',
    inputSchema: {
      type: 'object',
      properties: {
        network: networkProp('mainnet'),
        hash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Transaction hash: 64 lowercase hex characters.' },
      },
      required: ['network', 'hash'],
      additionalProperties: false,
    },
    outputSchema: object({
      network: text(),
      hash: text(),
      successful: { type: 'boolean' },
      ledger: { type: 'integer' },
      createdAt: text(),
      feeCharged: text('Fee charged, in stroops of XLM'),
      memo: nullable('string'),
      payment: { type: ['object', 'null'], description: 'For a guarded payment: from, to, sent, floor, delivered, fee, outcome (settled or refused), resultCode' },
      explorer: text(),
      receipt: text('A receipt page to show or share'),
    }),
    annotations: READ,
    run: async (a) => {
      const data = toJson(await getTransaction(a.network, String(a.hash)));
      return { summary: transactionSummary(data as TransactionView), data };
    },
  },
  {
    name: 'get_agent_limits',
    title: 'Check an agent key\'s spending limits',
    description:
      'Show what an agent key may still spend from a Pappus Account, a post-quantum smart account on Stellar testnet (a C... ' +
      'contract address) whose owner gives agent keys spending limits per token and per time window. Returns the key\'s status ' +
      '(active, expired or revoked), its expiry, when the current window resets and, per token, the limit per window, what it has ' +
      'spent and what remains, plus any per-payment cap or recipient allowlist. Use it before an agent pays from a Pappus Account, ' +
      'or to explain a LIMIT_EXCEEDED refusal. Testnet only.',
    inputSchema: {
      type: 'object',
      properties: {
        network: networkProp('testnet', 'Pappus Accounts exist on testnet only.'),
        account: { type: 'string', description: 'The Pappus Account: a Stellar contract address (C...).' },
        agentKey: {
          type: 'string',
          description: 'The agent\'s Ed25519 public key: a Stellar public key (G...) or 32 bytes of hex (64 characters).',
        },
      },
      required: ['account', 'agentKey'],
      additionalProperties: false,
    },
    outputSchema: object(
      {
        network: text(),
        account: text(),
        agent: text('Agent public key, hex'),
        status: text('active, expired or revoked'),
        expiresAt: text(),
        window: { type: 'object', description: 'Current spending window; spent amounts reset at its end' },
        limits: {
          type: 'array',
          items: object(
            { token: text(), perPeriod: text('Limit per window'), spent: text('Spent in this window'), remaining: text('Still available in this window') },
            ['token'],
          ),
        },
      },
      ['network', 'account', 'agent', 'expiresAt', 'limits'],
    ),
    annotations: READ,
    run: agentLimitsTool,
  },
  {
    name: 'simulate_remittance',
    title: 'Simulate a remittance (testnet demo)',
    description:
      'Testnet demo, no real money. Sends a remittance through the Pappus simulator, which mirrors the Argentina (ARS), Peru (PEN) ' +
      'and Nigeria (NGNC) corridors with worthless test assets. Pappus quotes USDC into the local test coin against the real oracle ' +
      'rate, submits a real guarded payment on Stellar testnet from its own simulator account (not the user\'s), and returns the ' +
      'outcome (settled, refused by the network at the floor, or not sent), the transaction link and a simulated bank payout. Use it ' +
      'to show how the guard behaves; set_simulator_market switches the market between healthy, thin and manipulated. At most 500 USDC per run.',
    inputSchema: {
      type: 'object',
      properties: {
        corridor: corridorProp,
        amount: { ...amountProp, description: 'USDC to send, as a decimal string, at most "500", e.g. "50".' },
      },
      required: ['corridor', 'amount'],
      additionalProperties: false,
    },
    outputSchema: object({
      corridor: text(),
      country: text(),
      quote: { type: 'object', description: 'The guarded quote the payment used' },
      payment: { type: 'object', description: 'outcome: settled, refused or not_sent; hash, explorer, destMin, delivered' },
      payout: nullable('object', { description: 'Simulated bank payout, when the payment settled' }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    perHour: 60,
    run: async (a) => {
      const data = toJson(await runRemittance({ corridor: a.corridor, amount: a.amount }));
      return { summary: remittanceSummary(data as RemittanceView, String(a.amount)), data };
    },
  },
  {
    name: 'set_simulator_market',
    title: 'Set the simulator market (testnet demo)',
    description:
      'Testnet demo, no real money. Puts the simulator\'s order book for one corridor (ARS, PEN or NGNC) into a market condition: ' +
      '"healthy" (deep liquidity just under the reference rate; payments settle), "thin" (only about 60 USDC of good liquidity; ' +
      'larger payments are refused) or "manipulated" (price pushed 15% under the reference; every payment is refused). It replaces ' +
      'the simulator\'s test offers on Stellar testnet, which changes the shared demo for everyone. Follow with simulate_remittance to see the guard respond.',
    inputSchema: {
      type: 'object',
      properties: {
        corridor: corridorProp,
        scenario: { type: 'string', enum: ['healthy', 'thin', 'manipulated'], description: 'Market condition to set: "healthy", "thin" or "manipulated".' },
      },
      required: ['corridor', 'scenario'],
      additionalProperties: false,
    },
    outputSchema: object({ corridor: text(), scenario: text(), label: text(), hash: text(), explorer: text() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    perHour: 40,
    run: async (a) => {
      const data = toJson(await setMarket({ corridor: a.corridor, scenario: a.scenario }));
      const m = data as { corridor: string; label: string; explorer: string };
      return {
        summary: `The ${m.corridor} simulator market on testnet is now: ${m.label}. Transaction: ${m.explorer}. Run simulate_remittance to see how the guard responds.`,
        data,
      };
    },
  },
  {
    name: 'create_payment_link',
    title: 'Create a payment link',
    description:
      'Create a hosted checkout link with a fixed price, for the workspace whose secret API key this connection sends. Anyone who opens ' +
      'the URL can pay from their own Stellar wallet (Varial, MetaMask on mainnet, or any SEP-7 wallet), in the link\'s coin or by a guarded ' +
      'conversion from another coin; the network refuses to settle for less than the price, and payments appear in list_payment_links and ' +
      'in the Pappus console. A test key (sk_test_) makes a testnet link paid in worthless test coins; a live key (sk_live_) makes a mainnet ' +
      'link paid in real money. The destination account must exist and hold a trustline for the currency. Needs a secret key.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', maxLength: 60, description: 'What the payer pays for, 1 to 60 characters, e.g. "Annual plan" or "Invoice 1042".' },
        amount: { ...amountProp, description: 'Price as a decimal string with at most 7 decimals, e.g. "25" or "9.99". At most "1000000".' },
        currency: { type: 'string', enum: COINS, description: 'Coin the merchant receives: USDC, EURC, ARS, PEN or NGNC.' },
        destination: accountProp('Stellar account (G...) that receives the payments. It needs a trustline for the currency.'),
        description: { type: 'string', maxLength: 280, description: 'Optional line under the label on the checkout page, at most 280 characters.' },
        returnUrl: { type: 'string', description: 'Optional https URL the checkout sends the payer to after paying; pappus_payment and pappus_link are added to it.' },
      },
      required: ['label', 'amount', 'currency', 'destination'],
      additionalProperties: false,
    },
    outputSchema: linkOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    perHour: 120,
    secretKey: true,
    run: async (a, ctx) => {
      const data = toJson(
        await createLink(ctx.key!, { label: a.label, amount: a.amount, currency: a.currency, destination: a.destination, description: a.description, returnUrl: a.returnUrl }),
      ) as LinkView;
      const money = data.network === 'mainnet' ? 'real money' : 'worthless test coins on testnet';
      return {
        summary:
          `Payment link created: "${data.label}" for ${trim(data.amount)} ${data.currency} (${money}), paid to ${short(data.destination ?? '')}. ` +
          `Share ${data.url}. Whoever opens it pays from their own wallet, and the network refuses to settle for less than the price. ` +
          'Follow payments with list_payment_links; switch it off with update_payment_link.',
        data,
      };
    },
  },
  {
    name: 'list_payment_links',
    title: 'List payment links',
    description:
      'List the payment links of the workspace whose secret API key this connection sends, newest first, each with its price, whether it ' +
      'is active, and how many payments it has received and their total. A test key lists testnet links, a live key mainnet links. Use it ' +
      'to answer "who has paid" or "how much came in through my links". Pages hold up to 100; pass before (the last id) for the next page. Needs a secret key.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'How many links to return, 1 to 100. Default 25.' },
        before: { ...linkIdProp, description: 'For the next page: the id of the last link on the previous page.' },
      },
      additionalProperties: false,
    },
    outputSchema: object({ object: text(), data: { type: 'array', items: linkOutput }, hasMore: { type: 'boolean' } }),
    annotations: READ,
    secretKey: true,
    run: async (a, ctx) => {
      const data = toJson(listLinks(ctx.key!, { limit: a.limit as number | undefined, before: a.before as string | undefined })) as { data: LinkView[]; hasMore: boolean };
      const where = ctx.key!.mode === 'live' ? 'mainnet' : 'testnet';
      if (data.data.length === 0) return { summary: `This workspace has no ${where} payment links yet. Create one with create_payment_link.`, data };
      const lines = data.data.map(
        (l) =>
          `- "${l.label}" (${l.id}): ${trim(l.amount)} ${l.currency}, ${l.active ? 'active' : 'switched off'}, ` +
          `${l.paid?.count ?? 0} payment${l.paid?.count === 1 ? '' : 's'} totalling ${trim(l.paid?.total ?? '0')} ${l.currency}. ${l.url}`,
      );
      const more = data.hasMore ? `\nMore links: call again with before "${data.data[data.data.length - 1].id}".` : '';
      return { summary: `${data.data.length} ${where} payment link${data.data.length === 1 ? '' : 's'}:\n${lines.join('\n')}${more}`, data };
    },
  },
  {
    name: 'get_payment_link',
    title: 'Look up a payment link',
    description:
      'Look up a payment link by id: who it pays (the merchant\'s name), what for, the price and coin, its network, and whether it still ' +
      'takes payments. Anyone can read a link as its checkout page shows it; with the owning workspace\'s secret key the result also has ' +
      'the destination account and what the link has been paid. Use it before pay_payment_link to tell the payer what they are paying. Needs no key.',
    inputSchema: { type: 'object', properties: { id: linkIdProp }, required: ['id'], additionalProperties: false },
    outputSchema: linkOutput,
    annotations: READ,
    run: async (a, ctx) => {
      const data = toJson(getLink(String(a.id), ctx.key)) as LinkView;
      const merchant = data.merchant ?? 'the merchant';
      const state = data.active ? 'It takes payments' : 'The merchant has switched it off, so it refuses payments';
      const paid = data.paid ? ` Paid ${data.paid.count} time${data.paid.count === 1 ? '' : 's'}, ${trim(data.paid.total)} ${data.currency} in all.` : '';
      return {
        summary:
          `"${data.label}" from ${merchant}: ${trim(data.amount)} ${data.currency} on ${data.network}${data.network === 'testnet' ? ' (test coins, no real money)' : ''}. ` +
          `${state}.${paid} Checkout: ${data.url}${data.active ? '. Build the payment for a payer with pay_payment_link.' : '.'}`,
        data,
      };
    },
  },
  {
    name: 'update_payment_link',
    title: 'Switch a payment link off or on, or rename it',
    description:
      'Change one of the workspace\'s payment links: switch it off (active false), so its checkout refuses new payments, or back on ' +
      '(active true), or change its label or description. Payments already made are not affected. Needs the owning workspace\'s secret key.',
    inputSchema: {
      type: 'object',
      properties: {
        id: linkIdProp,
        active: { type: 'boolean', description: 'false switches the link off (its checkout refuses payments); true switches it back on.' },
        label: { type: 'string', maxLength: 60, description: 'New label, 1 to 60 characters.' },
        description: { type: 'string', maxLength: 280, description: 'New description, at most 280 characters; an empty string removes it.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: linkOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    secretKey: true,
    run: async (a, ctx) => {
      if (a.active === undefined && a.label === undefined && a.description === undefined) {
        throw new PappusError('INVALID_ARGUMENTS', 'update_payment_link: pass active, label or description');
      }
      const data = toJson(updateLink(ctx.key!, String(a.id), { active: a.active, label: a.label, description: a.description })) as LinkView;
      return {
        summary: `"${data.label}" (${data.id}) is ${data.active ? 'active: payers can pay it' : 'switched off: its checkout refuses payments until it is switched back on'}. ${data.url}`,
        data,
      };
    },
  },
  {
    name: 'pay_payment_link',
    title: 'Build the payment for a payment link',
    description:
      'Build the unsigned transaction that pays a payment link\'s price from the payer\'s Stellar account, for them to sign in their own ' +
      'wallet. By default it pays in the link\'s coin; pass from to pay with another coin, and Pappus adds a guarded conversion sized so ' +
      'its floor alone covers the price. Either way the transaction\'s minimum received is the price, so the network refuses to settle ' +
      'for less. Returns the XDR, a SEP-7 link (web+stellar:tx?...) that opens in Stellar wallets, what the payer pays and what the ' +
      'merchant receives, and the expiry (about 2 minutes). Nothing moves until the payer signs. The source account must exist on the ' +
      'link\'s network and hold enough of the coin it pays with. Needs no key.',
    inputSchema: {
      type: 'object',
      properties: {
        id: linkIdProp,
        source: accountProp('The payer\'s Stellar account (G...) that sends the payment and must sign it.'),
        from: { ...coinProp('from'), description: 'Coin the payer pays with. Default: the link\'s own currency. Another coin is converted at or above the guard floor.' },
      },
      required: ['id', 'source'],
      additionalProperties: false,
    },
    outputSchema: object({
      network: text(),
      networkPassphrase: text(),
      xdr: text('Unsigned transaction envelope, base64 XDR'),
      hash: text('Transaction hash; signing does not change it'),
      pays: object({ coin: text(), amount: text() }),
      receives: object({ coin: text(), atLeast: text('The price: the network refuses to settle for less'), expected: text() }),
      expiresAt: text(),
      receipt: text('Receipt page, once the payment is on the network'),
      sep7Uri: text('web+stellar:tx link for the payer\'s wallet'),
      next: text(),
    }),
    annotations: READ,
    perHour: 600,
    run: async (a) => {
      const link = toJson(getLink(String(a.id), null)) as LinkView;
      const built = toJson(await linkPayment(String(a.id), { source: a.source, from: a.from })) as {
        network: string;
        networkPassphrase: string;
        xdr: string;
        hash: string;
        pays: { coin: string; amount: string };
        receives: { coin: string; atLeast: string };
        expiresAt: string;
      };
      const data = {
        ...built,
        sep7Uri: sep7Uri(built.xdr, built.networkPassphrase),
        next:
          'Ask the payer to sign this transaction in their own Stellar wallet: open sep7Uri in a SEP-7 wallet, or import the xdr. ' +
          `The wallet submits it. Then call get_transaction with network "${built.network}" and hash "${built.hash}" to confirm it settled.`,
      };
      const merchant = link.merchant ?? 'The merchant';
      const converted = built.pays.coin !== built.receives.coin ? ', converted at or above the guard floor' : '';
      return {
        summary:
          `Unsigned payment ready on ${built.network} for "${link.label}": ${trim(built.pays.amount)} ${built.pays.coin} from ${short(String(a.source))}${converted}. ` +
          `${merchant} receives at least ${trim(built.receives.atLeast)} ${built.receives.coin}, the price; the network refuses to settle for less. ` +
          `It expires at ${built.expiresAt}. Nothing has moved: the payer must review and sign it in their own wallet (SEP-7 link or XDR below).`,
        data,
      };
    },
  },
  {
    name: 'list_cashout_anchors',
    title: 'List anchors that pay out to banks',
    description:
      'List the anchors (licensed companies on Stellar) that turn stablecoins into a bank transfer, with the coins each takes and their ' +
      'live limits: on mainnet Anclap (ARS to Argentina, PEN to Peru) and Link (NGNC to Nigeria); on testnet the Stellar test anchor ' +
      '(USDC, no real money). A cash-out itself starts in the Pappus console or through the API, because the anchor needs the account\'s ' +
      'wallet signature and collects the person\'s identity and bank details in its own page; then follow it with get_cashout. Needs no key.',
    inputSchema: { type: 'object', properties: { network: networkProp('mainnet') }, additionalProperties: false },
    outputSchema: object({
      network: text(),
      anchors: {
        type: 'array',
        items: object(
          {
            id: text(),
            name: text(),
            homeDomain: text(),
            payout: text('How the money reaches the person'),
            available: { type: 'boolean', description: 'False when the anchor could not be reached just now' },
            assets: { type: 'array', items: object({ code: text(), issuer: nullable('string'), enabled: { type: 'boolean' }, minAmount: nullable('string'), maxAmount: nullable('string') }) },
            error: nullable('string'),
          },
          ['id', 'name', 'homeDomain', 'payout', 'available', 'assets'],
        ),
      },
    }),
    annotations: READ,
    run: async (a) => {
      const data = toJson(await listAnchors({ network: a.network ?? 'mainnet' })) as AnchorsView;
      const lines = data.anchors.map((x) => {
        if (!x.available) return `- ${x.name} (${x.homeDomain}): ${x.payout}; not reachable just now${x.error ? ` (${x.error})` : ''}.`;
        const coins = x.assets.map((c) =>
          c.enabled
            ? `${c.code}${c.minAmount !== null || c.maxAmount !== null ? ` from ${c.minAmount ?? '?'} to ${c.maxAmount ?? '?'}` : ''}`
            : `${c.code} (paused by the anchor)`,
        );
        return `- ${x.name} (${x.homeDomain}): ${x.payout}; takes ${coins.join(', ')}.`;
      });
      return {
        summary:
          `Anchors paying out to banks on ${data.network}:\n${lines.join('\n')}\n` +
          'A person starts a cash-out in the Pappus console (Cash out), where their wallet signs in to the anchor and the anchor collects their details; follow it with get_cashout.',
        data,
      };
    },
  },
  {
    name: 'get_cashout',
    title: 'Check a cash-out',
    description:
      'Where a cash-out to a bank stands, asking the anchor for news first. Status is one of: needs_info (the person still has to finish the ' +
      'anchor\'s form), awaiting_payment (the anchor is ready: send it the coin, see build_cashout_payment), processing (the anchor has the ' +
      'coin and is paying out), completed (the bank transfer was sent, with the amount and fee), refunded, expired or failed. With a key, ' +
      'only the workspace\'s own cash-outs are found. Read-only.',
    inputSchema: { type: 'object', properties: { id: cashoutIdProp }, required: ['id'], additionalProperties: false },
    outputSchema: object(CASHOUT_FIELDS, ['id', 'network', 'anchor', 'account', 'asset', 'status', 'tracking', 'createdAt', 'updatedAt']),
    annotations: READ,
    run: async (a, ctx) => {
      const data = toJson(await getCashout(String(a.id), ctx.key)) as CashoutView;
      return { summary: cashoutSummary(data), data };
    },
  },
  {
    name: 'build_cashout_payment',
    title: 'Build the payment that funds a cash-out',
    description:
      'Once a cash-out is awaiting_payment, build the unsigned transaction that sends the anchor its coin with the memo it asked for, from ' +
      'the account that started the cash-out. Pass from to pay with another coin: Pappus adds a guarded conversion sized so its floor ' +
      'alone covers what the anchor needs. Returns the XDR, a SEP-7 link, what it pays and the expiry (about 2 minutes). Nothing moves ' +
      'until the account\'s owner signs it in their wallet; the anchor pays out to the bank once it sees the payment. Fails with ' +
      'CASHOUT_NOT_READY before the anchor is ready.',
    inputSchema: {
      type: 'object',
      properties: {
        id: cashoutIdProp,
        from: { ...coinProp('from'), description: 'Coin to pay with. Default: the coin the anchor takes. Another coin is converted at or above the guard floor first.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: object({
      network: text(),
      networkPassphrase: text(),
      xdr: text('Unsigned transaction envelope, base64 XDR'),
      hash: text(),
      conversion: nullable('object', { description: 'When paying from another coin: from, sendAmount, floor, expectedOut' }),
      pays: object({ destination: text(), amount: text(), asset: text(), memo: nullable('string') }),
      expiresAt: text(),
      sep7Uri: text('web+stellar:tx link for the wallet'),
      next: text(),
    }),
    annotations: READ,
    perHour: 300,
    run: async (a, ctx) => {
      const built = toJson(await cashoutTransaction(String(a.id), { from: a.from }, ctx.key)) as {
        network: string;
        networkPassphrase: string;
        xdr: string;
        hash: string;
        conversion: { from: string; sendAmount: string; floor: string } | null;
        pays: { destination: string; amount: string; asset: string; memo: string | null };
        expiresAt: string;
      };
      const data = {
        ...built,
        sep7Uri: sep7Uri(built.xdr, built.networkPassphrase),
        next:
          'Ask the account owner to sign this in their own Stellar wallet (sep7Uri or the xdr); the wallet submits it. ' +
          `The anchor pays out once it sees the payment: follow it with get_cashout "${String(a.id)}".`,
      };
      const conversion = built.conversion ? ` It first converts ${trim(built.conversion.sendAmount)} ${built.conversion.from} at or above the guard floor.` : '';
      return {
        summary:
          `Unsigned payment ready on ${built.network}: ${trim(built.pays.amount)} ${built.pays.asset} to the anchor ${short(built.pays.destination)}` +
          `${built.pays.memo ? ` with memo ${built.pays.memo}` : ''}.${conversion} It expires at ${built.expiresAt}. Nothing has moved: the owner must sign it in their own wallet.`,
        data,
      };
    },
  },
  {
    name: 'quote_rate_lock',
    title: 'Price a rate lock',
    description:
      'Price a rate lock on testnet: a cash-settled forward that fixes today\'s exchange rate for a business that will pay ' +
      '(side "buy_usd") or be paid (side "sell_usd") in US dollars later. Rates are units of the currency per dollar from Reflector\'s ' +
      'FX oracle, carried to the date at the pool\'s yearly carry plus its spread. The business puts up a margin of capPercent of the ' +
      'amount; on the date the contract pays the difference from the locked rate in USDC, capped at the margin both ways. Returns the ' +
      'locked rate, margin, maturity, the latest time to settle, and the payout if the rate moves 5, 10 or 20% either way. Testnet ' +
      'only, with test USDC: a forward is a regulated derivative. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        currency: { type: 'string', enum: ['ARS', 'BRL', 'MXN', 'EUR'], description: 'The business\'s own currency.' },
        side: {
          type: 'string',
          enum: ['buy_usd', 'sell_usd'],
          description: '"buy_usd" for a business that will pay in dollars (a weaker currency pays it); "sell_usd" for one that will be paid in dollars.',
        },
        amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'US dollars to lock, as a decimal string: 10 to 1000 on testnet.' },
        tenor: { type: 'string', pattern: '^[0-9]{1,5}[mhd]$', description: 'Time until the rate is fixed: minutes, hours or days, e.g. "10m", "7d", "30d". 10 minutes to 90 days.' },
        capPercent: { type: 'string', pattern: '^[0-9]{1,2}(\\.[0-9]{1,2})?$', description: 'Margin as a percent of the amount, 5 to 50; also the most either side can win or lose. Default "20".' },
      },
      required: ['currency', 'side', 'amount', 'tenor'],
      additionalProperties: false,
    },
    outputSchema: object(
      {
        network: text(),
        contract: text('The FX Hedge contract'),
        currency: text(),
        side: text(),
        amount: text('US dollars'),
        spot: text('Today\'s oracle rate, units per dollar'),
        forward: text(),
        rate: text('The locked rate'),
        margin: text('USDC the business puts up'),
        maturesAt: text(),
        settleBy: text('After this the fixing is gone and both margins are returned'),
        scenarios: { type: 'array', items: object({ rateMove: text(), fixing: text(), payout: text('USDC to the business; negative when it pays') }) },
      },
      ['network', 'currency', 'side', 'amount', 'rate', 'margin', 'maturesAt', 'scenarios'],
    ),
    annotations: READ,
    perHour: 1200,
    run: async (a) => {
      const q = toJson(await quoteHedge({ ...a, capPercent: a.capPercent ?? '20', network: 'testnet' })) as HedgeQuoteView;
      const pays = q.side === 'buy_usd' ? 'pay' : 'be paid';
      const moves = q.scenarios.map((x) => `rate ${x.rateMove}, it ${x.payout.startsWith('-') ? `pays ${trim(x.payout.slice(1))}` : `receives ${trim(x.payout)}`} USDC`);
      return {
        summary:
          `A business that will ${pays} ${trim(q.amount)} dollars can lock ${trim(q.rate)} ${q.currency} per dollar until ${q.maturesAt} ` +
          `(today ${trim(q.spot)}). It puts up ${trim(q.margin)} test USDC, the most it can win or lose. On the day: ${moves.join('; ')}. ` +
          'Testnet only. To lock it, build_rate_lock with the business\'s account; it signs in its own wallet.',
        data: q,
      };
    },
  },
  {
    name: 'build_rate_lock',
    title: 'Build a rate lock to sign',
    description:
      'Build the unsigned testnet transaction that opens a rate lock, for the business to sign in its own wallet (as with build_payment, ' +
      'nothing moves until it signs). Same terms as quote_rate_lock plus the business\'s account, which must hold the margin in test USDC ' +
      '(INSUFFICIENT_BALANCE says how much; POST /v1/faucet or faucet.circle.com gives test USDC). The call carries a limit of the locked rate plus ' +
      'maxSlippagePercent, so if the oracle moves before signing the contract refuses with RATE_MOVED instead of locking a worse rate.',
    inputSchema: {
      type: 'object',
      properties: {
        currency: { type: 'string', enum: ['ARS', 'BRL', 'MXN', 'EUR'], description: 'The business\'s own currency.' },
        side: { type: 'string', enum: ['buy_usd', 'sell_usd'], description: '"buy_usd" if it will pay in dollars, "sell_usd" if it will be paid in dollars.' },
        amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'US dollars to lock: 10 to 1000 on testnet.' },
        tenor: { type: 'string', pattern: '^[0-9]{1,5}[mhd]$', description: 'e.g. "10m", "7d", "30d"; 10 minutes to 90 days.' },
        capPercent: { type: 'string', pattern: '^[0-9]{1,2}(\\.[0-9]{1,2})?$', description: 'Margin, 5 to 50 percent of the amount. Default "20".' },
        account: accountProp('The business\'s Stellar account (G...): it pays the margin, signs, and is paid at settlement.'),
        maxSlippagePercent: { type: 'string', pattern: '^[0-9](\\.[0-9]{1,2})?$', description: 'How far the rate may move before signing, 0 to 3. Default "0.5".' },
      },
      required: ['currency', 'side', 'amount', 'tenor', 'account'],
      additionalProperties: false,
    },
    outputSchema: object(
      {
        network: text(),
        networkPassphrase: text(),
        xdr: text('Unsigned transaction envelope, base64 XDR'),
        rate: text(),
        limit: text('The worst rate the contract will accept'),
        margin: text(),
        maturesAt: text(),
        sep7Uri: text('web+stellar:tx link for the wallet'),
        next: text(),
      },
      ['network', 'networkPassphrase', 'xdr', 'rate', 'limit', 'margin', 'maturesAt', 'sep7Uri', 'next'],
    ),
    annotations: READ,
    perHour: 300,
    run: async (a) => {
      const built = toJson(await buildHedge({ ...a, capPercent: a.capPercent ?? '20', network: 'testnet' })) as HedgeQuoteView & {
        xdr: string;
        networkPassphrase: string;
        limit: string;
      };
      const data = {
        ...built,
        sep7Uri: sep7Uri(built.xdr, built.networkPassphrase),
        next: 'Ask the business to sign this in its own Stellar wallet, then submit the signed XDR (POST /v1/transactions). Follow it with list_rate_locks.',
      };
      return {
        summary:
          `Unsigned rate lock ready on testnet: ${trim(built.amount)} dollars at ${trim(built.rate)} ${built.currency} per dollar, maturing ${built.maturesAt}, ` +
          `with a margin of ${trim(built.margin)} test USDC from ${short(String(a.account))}. Nothing has moved: the business must sign it in its own wallet.`,
        data,
      };
    },
  },
  {
    name: 'list_rate_locks',
    title: 'List an account\'s rate locks',
    description:
      'The testnet rate locks an account holds, newest first: terms, status (open, matured, settled or voided), and for a closed lock the ' +
      'fixing, payout and USDC received. An open lock shows what it would settle for at today\'s rate. Pappus settles matured locks itself ' +
      'within minutes; build_rate_lock_settlement does it sooner. claimable is USDC the contract holds for the account after a settlement ' +
      'could not pay it (POST /v1/hedges/claim sends it). Read-only.',
    inputSchema: { type: 'object', properties: { account: accountProp('The business\'s Stellar account (G...).') }, required: ['account'], additionalProperties: false },
    outputSchema: object({ network: text(), account: text(), claimable: text('USDC held for the account'), hedges: { type: 'array', items: { type: 'object' } } }),
    annotations: READ,
    run: async (a) => {
      const data = toJson(await listHedges({ network: 'testnet', account: a.account })) as { network: string; account: string; claimable: string; hedges: HedgeView[] };
      const lines = data.hedges.map((h) => {
        const terms = `${h.id}: ${trim(h.amount)} dollars ${h.side === 'buy_usd' ? 'to pay' : 'to receive'} at ${trim(h.rate)} ${h.currency}, ${h.maturesAt}`;
        if (h.status === 'settled') return `- ${terms}; settled at ${trim(h.fixing ?? '')}, received ${trim(h.received ?? '')} USDC.`;
        if (h.status === 'voided') return `- ${terms}; voided, margin of ${trim(h.margin)} USDC returned.`;
        const mark = h.mark ? `, would settle for ${trim(h.mark.payout)} USDC at today's ${trim(h.mark.rate)}` : '';
        return `- ${terms}; ${h.status === 'matured' ? 'matured: Pappus settles it within minutes' : 'open'}${mark}.`;
      });
      return {
        summary:
          (data.hedges.length ? `Rate locks for ${short(data.account)} on testnet:\n${lines.join('\n')}` : `${short(data.account)} has no rate locks on testnet.`) +
          (Number(data.claimable) > 0 ? `\n${trim(data.claimable)} USDC is held for it to claim (POST /v1/hedges/claim).` : ''),
        data,
      };
    },
  },
  {
    name: 'build_rate_lock_settlement',
    title: 'Build the settlement of a matured rate lock',
    description:
      'Once a rate lock has matured, build the unsigned testnet transaction that settles it: the contract reads the oracle\'s rate for ' +
      'that five-minute mark and pays the owner its margin plus or minus the difference. Any funded account can sign it (it only pays ' +
      'the fee); the payout always goes to the owner. Fails with HEDGE_NOT_MATURED before the date, HEDGE_CLOSED once settled, and ' +
      'FIXING_PENDING in the first minutes after maturity while the oracle publishes the price.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^(hg_)?[0-9]{1,19}$', description: 'Rate lock id, e.g. "hg_12".' },
        account: accountProp('The account that signs and pays the fee (G...), usually the owner.'),
      },
      required: ['id', 'account'],
      additionalProperties: false,
    },
    outputSchema: object({ id: text(), network: text(), networkPassphrase: text(), xdr: text(), sep7Uri: text(), next: text() }),
    annotations: READ,
    perHour: 300,
    run: async (a) => {
      const built = toJson(await buildSettle(String(a.id), { network: 'testnet', account: a.account })) as { id: string; network: string; networkPassphrase: string; xdr: string };
      const data = {
        ...built,
        sep7Uri: sep7Uri(built.xdr, built.networkPassphrase),
        next: `Ask the account owner to sign it in their wallet and submit it, then check list_rate_locks for the payout.`,
      };
      return { summary: `Unsigned settlement of ${built.id} ready on testnet. Nothing has moved until it is signed and submitted.`, data };
    },
  },
  {
    name: 'swap_markets',
    title: 'List swap pools',
    description:
      'The testnet FX Pools: contracts that swap USDC and a local-currency coin at Reflector\'s FX rate plus a fixed spread, however thin ' +
      'the order book. For each: status (open, or paused, stale or breaker when a circuit breaker has stopped it), the oracle rate, what ' +
      'one USDC buys and costs after the spread, reserves, and what the 5-minute and daily trading limits still allow. Two local ' +
      'currencies swap through the FX Router, which runs both pools in one transaction. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: object({ network: text(), pools: { type: 'array', items: { type: 'object' } } }, ['network', 'pools']),
    annotations: READ,
    run: async () => {
      const data = toJson(await swapMarkets({ network: 'testnet' })) as { network: string; pools: SwapPoolView[] };
      const lines = data.pools.map(
        (p) =>
          `- ${p.currency} (${p.asset.simulated ? 'test coin' : p.name}): ${p.statusText} Rate ${trim(p.rate ?? '?')} per dollar; one USDC buys ` +
          `${trim(p.dollarBuys ?? '?')} and costs ${trim(p.dollarCosts ?? '?')} (${p.spreadPercent}% spread). Holds ${Object.entries(p.reserves)
            .map(([k, v]) => `${trim(v)} ${k}`)
            .join(' and ')}.`,
      );
      return { summary: `Swap pools on testnet:\n${lines.join('\n')}`, data };
    },
  },
  {
    name: 'quote_swap',
    title: 'Price a swap',
    description:
      'The best fill right now for selling an amount of one coin for another (amount), or for buying exactly an amount of it (buyAmount, ' +
      'as for an invoice): USDC for a local-currency coin or the reverse, or one local currency for another in one transaction. The FX ' +
      'Pools price it at the oracle\'s rate less a spread (each pool on its leg); the Stellar order book fills instead when it gives more ' +
      '(or, buying exactly, costs less), or when the pools can\'t, but never on worse terms than the pools. venue says which fills and ' +
      'compared what each gives or charges. Fails as the swap would (INSUFFICIENT_LIQUIDITY, TRADING_LIMIT, BREAKER_OPEN, PRICE_STALE). ' +
      'Testnet, with test coins (ARS, BRL, MXN). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        sell: { type: 'string', description: 'What to sell: "USDC" or a pool currency such as "ARS".' },
        buy: { type: 'string', description: 'What to buy: "USDC" or another pool currency such as "BRL".' },
        amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'How much of sell, as a decimal string. Give this or buyAmount.' },
        buyAmount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'Instead of amount: exactly how much of buy, e.g. an invoice.' },
        venue: { type: 'string', enum: ['best', 'fx_pool', 'stellar_dex'], description: 'Where it may fill. Default "best".' },
      },
      required: ['sell', 'buy'],
      additionalProperties: false,
    },
    outputSchema: object(
      {
        network: text(),
        sell: { type: 'object' },
        buy: { type: 'object' },
        venue: text(),
        rate: text(),
        spreadPercent: { type: ['string', 'null'] },
        fee: { type: 'object' },
        effectiveRate: text(),
        compared: { type: 'object' },
      },
      ['network', 'sell', 'buy', 'venue', 'rate', 'spreadPercent', 'fee', 'effectiveRate', 'compared'],
    ),
    annotations: READ,
    perHour: 1200,
    run: async (a) => {
      const q = toJson(await quoteSwap({ ...a, network: 'testnet' })) as SwapQuoteView;
      const buying = q.exact === 'buy';
      const how =
        q.venue === 'stellar_dex'
          ? ` on the Stellar order book, ${buying ? 'less' : 'more'} than the pools' ${trim(q.compared.fxPool.amount)} ${q.compared.fxPool.asset} at the oracle rate ${trim(q.rate)} ${q.rateUnit}, which is its ${buying ? 'ceiling' : 'floor'}`
          : (q.via ? `, through ${trim(q.via.amount)} USDC between the two pools` : ' from the FX Pool') +
            `: the oracle rate ${trim(q.rate)} ${q.rateUnit} less ${q.via ? 'a spread on each leg, ' : 'a '}${q.spreadPercent}% in all (${trim(q.fee.amount)} ${q.fee.asset})`;
      return {
        summary:
          (buying
            ? `Buying exactly ${trim(q.buy.amount)} ${q.buy.asset} costs ${trim(q.sell.amount)} ${q.sell.asset} now${how}. `
            : `Selling ${trim(q.sell.amount)} ${q.sell.asset} gives ${trim(q.buy.amount)} ${q.buy.asset} now${how}. `) +
          'Testnet. To swap, or to pay someone in this currency, build_swap with the account (and to); it signs in its own wallet.',
        data: q,
      };
    },
  },
  {
    name: 'build_swap',
    title: 'Build a swap to sign',
    description:
      'Build the unsigned testnet transaction for the best fill (see quote_swap), for the account to sign in its own wallet (nothing moves ' +
      'until it signs). It carries the least the account accepts, the quote less maxSlippagePercent and never below the pools\' price, so ' +
      'a rate that moves further is refused. With to, what is bought goes to that account instead: pay a supplier in its own currency ' +
      'from another (it needs a trustline for it, or this fails with DESTINATION_NO_TRUSTLINE). With buyAmount instead of amount it ' +
      'delivers exactly that much, as for an invoice, and spends at most maxSent: never more than the pools charge. An account that ' +
      'can\'t hold the coin it buys for itself gets TRUSTLINE_REQUIRED with an unsigned trustline in details.xdr to sign first.',
    inputSchema: {
      type: 'object',
      properties: {
        sell: { type: 'string', description: '"USDC" or a pool currency such as "ARS".' },
        buy: { type: 'string', description: '"USDC" or another pool currency such as "BRL".' },
        amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'How much of sell. Give this or buyAmount.' },
        buyAmount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,7})?$', description: 'Instead of amount: exactly how much of buy to deliver, e.g. an invoice.' },
        account: accountProp('The Stellar account (G...) that sells and signs, and receives unless to is given.'),
        to: accountProp('Optional: the Stellar account (G...) to pay what is bought, such as a supplier paid in its own currency.'),
        venue: { type: 'string', enum: ['best', 'fx_pool', 'stellar_dex'], description: 'Where it may fill. Default "best".' },
        maxSlippagePercent: { type: 'string', pattern: '^[0-9](\\.[0-9]{1,2})?$', description: 'How far below the quote it may fill, 0 to 3. Default "0.5".' },
      },
      required: ['sell', 'buy', 'account'],
      additionalProperties: false,
    },
    outputSchema: object(
      { network: text(), networkPassphrase: text(), xdr: text(), buy: { type: 'object' }, minReceived: { type: 'object' }, sep7Uri: text(), next: text() },
      ['network', 'networkPassphrase', 'xdr', 'buy', 'minReceived', 'sep7Uri', 'next'],
    ),
    annotations: READ,
    perHour: 300,
    run: async (a) => {
      const built = toJson(await buildSwap({ ...a, network: 'testnet' })) as SwapQuoteView & {
        xdr: string;
        networkPassphrase: string;
        minReceived: { asset: string; amount: string };
        maxSent?: { asset: string; amount: string };
        to?: string;
      };
      const data = {
        ...built,
        sep7Uri: sep7Uri(built.xdr, built.networkPassphrase),
        next: 'Ask the account owner to sign this in their own Stellar wallet, then submit the signed XDR (POST /v1/transactions).',
      };
      return {
        summary:
          (built.to
            ? `Unsigned payment ready on testnet: ${trim(built.sell.amount)} ${built.sell.asset} from ${short(String(a.account))} pays ${short(built.to)} ` +
              `${trim(built.buy.amount)} ${built.buy.asset} `
            : `Unsigned swap ready on testnet: ${trim(built.sell.amount)} ${built.sell.asset} for ${trim(built.buy.amount)} ${built.buy.asset} `) +
          (built.maxSent
            ? `(${built.venue === 'stellar_dex' ? 'exactly' : 'at least'} ${trim(built.minReceived.amount)}, spending at most ${trim(built.maxSent.amount)} ${built.maxSent.asset}, `
            : `(at least ${trim(built.minReceived.amount)}, `) +
          `on ${built.venue === 'stellar_dex' ? 'the Stellar order book' : 'the FX Pools'}). ` +
          `Nothing has moved: the owner of ${short(String(a.account))} must sign it.`,
        data,
      };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
/** Hourly calls per client for a tool that sets no limit of its own (reads). */
const DEFAULT_PER_HOUR = 600;
const LIMITERS = new Map(TOOLS.map((t) => [t.name, new RateLimiter(t.perHour ?? DEFAULT_PER_HOUR, HOUR_MS)]));

const toolDefinition = (t: ToolDef) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: t.inputSchema,
  outputSchema: t.outputSchema,
  annotations: { title: t.title, ...t.annotations },
});

async function buildPaymentTool(a: Args) {
  let from: string;
  let to: string;
  let amount: string;
  let input: Args;
  if (a.quoteId !== undefined) {
    const extra = ['from', 'to', 'amount', 'toleranceBps'].find((k) => a[k] !== undefined);
    if (extra) throw new PappusError('INVALID_ARGUMENTS', `build_payment: pass either quoteId or from, to and amount, not both (${extra} was given)`);
    const locked = readQuote(a.quoteId);
    if (a.network !== undefined && a.network !== locked.network) {
      throw new PappusError('INVALID_ARGUMENTS', `build_payment: the quote is for ${locked.network}, not ${String(a.network)}`);
    }
    ({ from, to } = locked);
    amount = fromStroops(locked.amountIn);
    input = { quoteId: a.quoteId };
  } else {
    const missing = ['from', 'to', 'amount'].filter((k) => a[k] === undefined);
    if (missing.length) throw new PappusError('INVALID_ARGUMENTS', `build_payment: pass quoteId, or from, to and amount (missing: ${missing.join(', ')})`);
    [from, to, amount] = [String(a.from), String(a.to), String(a.amount)];
    input = { network: a.network ?? 'mainnet', from: a.from, to: a.to, amount: a.amount, toleranceBps: a.toleranceBps };
  }
  const payment = await buildPayment({ ...input, source: a.source, destination: a.destination, memo: a.memo });
  const destination = String(a.destination ?? a.source);
  const data = toJson({
    ...payment,
    sep7Uri: sep7Uri(payment.xdr, payment.networkPassphrase),
    next:
      'Ask the user to sign this transaction in their own Stellar wallet: open sep7Uri in a SEP-7 wallet, or import the xdr. ' +
      `The wallet submits it. Then call get_transaction with network "${payment.network}" and hash "${payment.hash}" to confirm it settled.`,
  });
  const via = 'fallback' in payment && payment.fallback ? ' through the FX Pools, because the order book could not pay the guard floor' : '';
  const summary =
    `Unsigned payment ready on ${payment.network}${via}: ${trim(amount)} ${from} from ${short(String(a.source))} to ${short(destination)}. ` +
    `They receive at least ${trim(payment.destMin)} ${to} (the guard floor or above; the best route pays about ${trim(payment.expectedOut)} ${to} now). ` +
    `It expires at ${payment.expiresAt}. Nothing has moved: the user must review and sign it in their own wallet (SEP-7 link or XDR below); ` +
    'if the market falls below the floor before it settles, the network rejects it and nothing is exchanged.';
  return { summary, data };
}

/** The agent JSON from account.ts, read loosely: older accounts report perDay and spentToday only. */
interface AgentView {
  agent: string;
  agentAddress?: string;
  status?: string;
  expiresAt: string;
  periodHours?: number;
  window?: { end: string };
  recipients?: string[];
  limits: Array<{ token: string; perPeriod?: string; perDay?: string; spent?: string; spentToday?: string; remaining?: string; perTx?: string | null }>;
}

async function agentLimitsTool(a: Args) {
  const network = a.network ?? 'testnet';
  const data = toJson({ network, account: a.account, ...(await getAgent(network, String(a.account), String(a.agentKey))) });
  const v = data as AgentView;
  const period = !v.periodHours || v.periodHours === 24 ? 'per day' : `per ${v.periodHours}-hour window`;
  const lines = v.limits.map((l) => {
    const cap = l.perPeriod ?? l.perDay ?? '0';
    const spent = l.spent ?? l.spentToday ?? '0';
    const left = l.remaining ?? fromStroops(parseStroops(cap) > parseStroops(spent) ? parseStroops(cap) - parseStroops(spent) : 0n);
    return `${l.token}: ${trim(left)} left of ${trim(cap)} ${period} (spent ${trim(spent)}${l.perTx ? `; at most ${trim(l.perTx)} per payment` : ''})`;
  });
  const status = v.status ?? 'active';
  const who = v.agentAddress ? short(v.agentAddress) : `${v.agent.slice(0, 8)}...`;
  const summary =
    `Agent ${who} on ${short(String(a.account))} (${String(network)}) is ${status}, expiring ${v.expiresAt}. ` +
    (status !== 'active' ? 'It cannot spend anything now. ' : '') +
    (lines.length ? `${lines.join('; ')}.` : 'It has no token limits, so it cannot spend anything.') +
    (v.window?.end ? ` Spent amounts reset at ${v.window.end}.` : '') +
    (v.recipients ? (v.recipients.length ? ` It may pay only ${v.recipients.length} listed recipient(s).` : ' It may pay anyone.') : '');
  return { summary, data };
}

// ---------------------------------------------------------------------------
// Summaries: one short paragraph a model can relay, ahead of the JSON.
// ---------------------------------------------------------------------------

/** Decimal string without trailing zeros: "92.1500000" -> "92.15". */
interface SwapPoolView {
  currency: string;
  name: string;
  asset: { simulated: boolean };
  statusText: string;
  rate: string | null;
  dollarBuys: string | null;
  dollarCosts: string | null;
  spreadPercent: string;
  reserves: Record<string, string>;
}

interface SwapQuoteView {
  network: string;
  sell: { asset: string; amount: string };
  buy: { asset: string; amount: string };
  /** Which side was fixed: the amount sold, or exactly the amount bought. */
  exact: 'sell' | 'buy';
  /** Where it fills: the FX Pools, or the Stellar order book when it gives more. */
  venue: 'fx_pool' | 'stellar_dex';
  rate: string;
  rateUnit: string;
  /** The pools' spread; null on the order book. */
  spreadPercent: string | null;
  fee: { asset: string; amount: string };
  effectiveRate: string;
  /** The dollars between the two pools, when one local currency is swapped for another. */
  via?: { asset: string; amount: string };
  compared: { fxPool: { asset: string; amount: string; available: boolean }; stellarDex: { asset: string; amount: string | null; available: boolean } | null };
}

interface HedgeQuoteView {
  network: string;
  currency: string;
  side: string;
  amount: string;
  spot: string;
  rate: string;
  margin: string;
  maturesAt: string;
  scenarios: Array<{ rateMove: string; fixing: string; payout: string }>;
}

interface HedgeView {
  id: string;
  currency: string;
  side: string;
  amount: string;
  rate: string;
  margin: string;
  maturesAt: string;
  settleBy: string;
  status: 'open' | 'matured' | 'settled' | 'voided';
  fixing: string | null;
  received: string | null;
  mark: { rate: string; payout: string } | null;
}

const trim = (value: string) => (value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value);
const short = (account: string) => (account.length > 12 ? `${account.slice(0, 5)}...${account.slice(-4)}` : account);
const vsReference = (bps: number | null) =>
  bps === null ? 'deviation from the oracle reference unknown' : bps === 0 ? 'at the oracle reference' : `${(Math.abs(bps) / 100).toFixed(2)}% ${bps < 0 ? 'below' : 'above'} the oracle reference`;

export interface QuoteView {
  network: string;
  from: { code: string };
  to: { code: string };
  amountIn: string;
  toleranceBps: number;
  verdict: string;
  reason: string | null;
  minOut: string | null;
  best: { venue: string; amountOut: string; deviationBps: number | null } | null;
  maxSafe: { amount: string; atLeast: boolean } | null;
  id: string | null;
  expiresAt: string | null;
}

export function quoteSummary(q: QuoteView): string {
  const sending = `${trim(q.amountIn)} ${q.from.code} -> ${q.to.code} on ${q.network}`;
  if (q.verdict === 'ok' && q.best && q.minOut !== null) {
    return (
      `Verdict: ok for ${sending}. They receive at least ${trim(q.minOut)} ${q.to.code} (the guard floor, ${q.toleranceBps} bps under the oracle reference). ` +
      `Best route: ${q.best.venue}, paying ${trim(q.best.amountOut)} ${q.to.code} (${vsReference(q.best.deviationBps)}). ` +
      `Quote id ${q.id} locks this floor until ${q.expiresAt}; pass it to build_payment for a transaction the user signs.`
    );
  }
  if (q.verdict === 'no_safe_route') {
    let safe = 'The safe size could not be measured in time.';
    if (q.maxSafe && parseStroops(q.maxSafe.amount) === 0n) safe = 'No amount clears the floor right now.';
    else if (q.maxSafe) safe = `maxSafe: the largest amount that clears the floor right now is ${q.maxSafe.atLeast ? 'at least ' : ''}${trim(q.maxSafe.amount)} ${q.from.code}.`;
    return (
      `Verdict: refused (no_safe_route) for ${sending}. ${q.reason ?? 'No route pays the guard floor'}. ` +
      `The market is paying less than the floor of ${trim(q.minOut ?? '0')} ${q.to.code}, so Pappus will not build this payment. ` +
      `${safe} Safe action: send a smaller amount or wait for the market to recover; do not retry the same amount.`
    );
  }
  if (q.verdict === 'no_reference') {
    return `Verdict: refused (no_reference) for ${sending}. ${q.reason ?? ''} Pappus does not quote without a trustworthy reference rate; try again in a few minutes.`;
  }
  return `Verdict: refused (${q.verdict}) for ${sending}. ${q.reason ?? ''}`.trim();
}

interface CorridorsView {
  network: string;
  corridors: Array<{
    country: string;
    currency: string;
    token: { code: string };
    reference: { perUsd: string | null };
    onChain: { maxSafeUsdc: string; atLeast: boolean } | null;
    cashOut: { anchor: string; payout: string; live: boolean | null; minAmount: string | null; maxAmount: string | null; feeFixed: string | null; feePercent: number | null };
  }>;
}

function corridorsSummary(view: CorridorsView): string {
  if (view.corridors.length === 0) return `No local-currency corridors on ${view.network}. The testnet corridors are simulated: use simulate_remittance.`;
  const lines = view.corridors.map((c) => {
    const rate = c.reference.perUsd === null ? 'no reference rate right now' : `${c.reference.perUsd} ${c.currency} per USD`;
    let size = 'safe size unknown';
    if (c.onChain && parseStroops(c.onChain.maxSafeUsdc) === 0n) size = 'no size converts at or above the guard floor right now';
    else if (c.onChain) size = `${c.onChain.atLeast ? 'at least ' : 'up to '}${trim(c.onChain.maxSafeUsdc)} USDC converts at or above the guard floor now`;
    const status = c.cashOut.live === true ? 'live' : c.cashOut.live === false ? 'currently disabled' : 'status unknown';
    const fees = [c.cashOut.feePercent !== null ? `${c.cashOut.feePercent}%` : null, c.cashOut.feeFixed !== null ? `${c.cashOut.feeFixed} ${c.token.code} fixed` : null].filter(Boolean);
    const limits = c.cashOut.minAmount !== null || c.cashOut.maxAmount !== null ? `, limits ${c.cashOut.minAmount ?? '?'} to ${c.cashOut.maxAmount ?? '?'} ${c.token.code}` : '';
    return `- ${c.country} (${c.token.code}): ${rate}; ${size}; cash out via ${c.cashOut.anchor} (${c.cashOut.payout}), ${status}${fees.length ? `, fee ${fees.join(' + ')}` : ''}${limits}.`;
  });
  return `Corridors on ${view.network}:\n${lines.join('\n')}`;
}

interface PulseView {
  network: string;
  probes: Array<{ from: string; to: string; amount: string; offered: string | null; floor: string | null; deviationBps: number | null; verdict: string; error?: string }>;
  measuredAt: string;
}

function pulseSummary(view: PulseView): string {
  const lines = view.probes.map((p) =>
    p.verdict === 'error'
      ? `- ${p.amount} ${p.from} -> ${p.to}: could not quote (${p.error ?? 'error'})`
      : `- ${p.amount} ${p.from} -> ${p.to}: ${p.verdict}; offered ${p.offered === null ? 'nothing' : `${trim(p.offered)} ${p.to}`}, floor ${p.floor === null ? 'n/a' : `${trim(p.floor)} ${p.to}`} (${vsReference(p.deviationBps)})`,
  );
  return `Market pulse on ${view.network}, measured ${view.measuredAt}:\n${lines.join('\n')}`;
}

interface TransactionView {
  network: string;
  hash: string;
  successful: boolean;
  ledger: number;
  createdAt: string;
  explorer: string;
  receipt?: string;
  payment?: {
    sent: { amount: string; asset: string };
    floor: { amount: string; asset: string };
    delivered: string | null;
    outcome: string;
    resultCode: string | null;
  } | null;
}

function transactionSummary(t: TransactionView): string {
  const p = t.payment;
  if (p) {
    return p.outcome === 'settled'
      ? `Settled in ledger ${t.ledger} on ${t.network}: ${trim(p.sent.amount)} ${p.sent.asset} sent, ${trim(p.delivered ?? '0')} ${p.floor.asset} delivered ` +
          `against a floor of ${trim(p.floor.amount)} ${p.floor.asset}. Receipt: ${t.receipt}`
      : `Refused in ledger ${t.ledger} on ${t.network} (${p.resultCode ?? 'failed'}): ${trim(p.sent.amount)} ${p.sent.asset} could not deliver the floor of ` +
          `${trim(p.floor.amount)} ${p.floor.asset}, so nothing was exchanged; only the network fee was charged. Receipt: ${t.receipt}`;
  }
  return t.successful
    ? `Transaction ${t.hash.slice(0, 12)}... on ${t.network} succeeded in ledger ${t.ledger} at ${t.createdAt}. Explorer: ${t.explorer}`
    : `Transaction ${t.hash.slice(0, 12)}... on ${t.network} failed in ledger ${t.ledger} at ${t.createdAt}: nothing was exchanged, only the network fee was charged ` +
        `(for a guarded payment this usually means the market fell below the floor). Explorer: ${t.explorer}`;
}

interface RemittanceView {
  corridor: string;
  country: string;
  payment: { outcome: string; reason?: string | null; explorer?: string; destMin?: string; delivered?: string | null };
  payout: { toBank: string | null; fee: string | null; currency: string; method: string } | null;
}

function remittanceSummary(r: RemittanceView, amount: string): string {
  const p = r.payment;
  const tail = 'Testnet with test assets; no real money moved.';
  if (p.outcome === 'settled') {
    const payout = r.payout ? ` Simulated payout: ${r.payout.toBank ?? '?'} ${r.payout.currency} by ${r.payout.method}${r.payout.fee ? ` after a ${r.payout.fee} fee` : ''}.` : '';
    return `Settled: ${trim(amount)} USDC delivered ${p.delivered ? trim(p.delivered) : '?'} ${r.corridor} to the test anchor (floor ${trim(p.destMin ?? '0')}).${payout} Transaction: ${p.explorer}. ${tail}`;
  }
  if (p.outcome === 'refused') {
    return (
      `Refused by the network: the simulated market paid less than the guard floor of ${trim(p.destMin ?? '0')} ${r.corridor}, so Stellar rejected the payment ` +
      `and nothing was exchanged. This is the guard working. Transaction: ${p.explorer}. Try a smaller amount, or set_simulator_market "healthy". ${tail}`
    );
  }
  return `Not sent: ${p.reason ?? 'no route'}. ${tail}`;
}

interface LinkView {
  id: string;
  url: string;
  network: string;
  active: boolean;
  merchant: string | null;
  label: string;
  amount: string;
  currency: string;
  destination?: string;
  paid?: { count: number; total: string };
}

interface AnchorsView {
  network: string;
  anchors: Array<{
    name: string;
    homeDomain: string;
    payout: string;
    available: boolean;
    error?: string | null;
    assets: Array<{ code: string; enabled: boolean; minAmount: string | null; maxAmount: string | null }>;
  }>;
}

interface CashoutView {
  id: string;
  network: string;
  anchor: { name: string };
  account: string;
  asset: { code: string };
  status: string;
  amountOut: string | null;
  amountOutCurrency: string | null;
  amountFee: string | null;
  message: string | null;
  payment: { amount: string; memo: string | null } | null;
  tracking: string;
}

function cashoutSummary(c: CashoutView): string {
  const head = `Cash-out ${c.id} of ${c.asset.code} from ${short(c.account)} through ${c.anchor.name} (${c.network})`;
  const out = c.amountOut ? `${trim(c.amountOut)} ${c.amountOutCurrency ?? ''}`.trim() : null;
  const said = c.message ? ` The anchor says: ${c.message}` : '';
  const stale = c.tracking === 'stopped' ? ' Pappus has stopped following it because the anchor session ended; check with the anchor for news.' : '';
  switch (c.status) {
    case 'needs_info':
      return `${head}: waiting for the person to finish the anchor's form (identity and bank details) in the page the anchor opened.${stale}`;
    case 'awaiting_payment':
      return (
        `${head}: the anchor is ready and waits for ${c.payment ? `${trim(c.payment.amount)} ${c.asset.code}` : 'the payment'}. ` +
        `Call build_cashout_payment for the transaction the account owner signs; it can convert from another coin first.${stale}`
      );
    case 'processing':
      return `${head}: the anchor has the coin and is paying out${out ? ` ${out}` : ''}.${said}${stale}`;
    case 'completed':
      return `${head}: completed. ${out ? `${out} was sent to the bank account` : 'The bank transfer was sent'}${c.amountFee ? ` after a fee of ${trim(c.amountFee)}` : ''}.`;
    case 'refunded':
      return `${head}: refunded to the account.${said}`;
    case 'expired':
      return `${head}: expired before it was funded; start a new one in the Pappus console if it is still needed.`;
    default:
      return `${head}: ${c.status}.${said}`;
  }
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

/** A SEP-7 link that asks a wallet to sign and submit `xdr` (unsigned request, no origin_domain). */
export function sep7Uri(xdr: string, networkPassphrase: string): string {
  return `web+stellar:tx?xdr=${encodeURIComponent(xdr)}&network_passphrase=${encodeURIComponent(networkPassphrase)}`;
}

/** Plain JSON: bigints as strings, Dates as ISO strings, undefined fields dropped. */
const toJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)) ?? 'null');

function validateArguments(tool: ToolDef, args: Args): Args {
  const { properties, required = [] } = tool.inputSchema;
  const bad = (message: string) => new PappusError('INVALID_ARGUMENTS', `${tool.name}: ${message}`);
  const clean: Args = {};
  for (const [key, value] of Object.entries(args)) {
    const prop = properties[key];
    if (!prop) {
      const accepted = Object.keys(properties);
      throw bad(`unknown argument "${key}"; ${accepted.length ? `accepted: ${accepted.join(', ')}` : 'this tool takes no arguments'}`);
    }
    if (value === null || value === undefined) continue;
    if (prop.type === 'string') {
      if (typeof value !== 'string') throw bad(`${key} must be a string${typeof value === 'number' ? ' (amounts are decimal strings, e.g. "100.50")' : ''}`);
      if (prop.enum && !prop.enum.includes(value)) throw bad(`${key} must be one of: ${prop.enum.join(', ')}`);
    } else if (prop.type === 'boolean') {
      if (typeof value !== 'boolean') throw bad(`${key} must be true or false`);
    } else {
      if (typeof value !== 'number' || !Number.isInteger(value)) throw bad(`${key} must be an integer`);
      if ((prop.minimum !== undefined && value < prop.minimum) || (prop.maximum !== undefined && value > prop.maximum)) {
        throw bad(`${key} must be from ${prop.minimum} to ${prop.maximum}`);
      }
    }
    clean[key] = value;
  }
  const missing = required.filter((key) => clean[key] === undefined);
  if (missing.length) throw bad(`missing required argument${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  return clean;
}

const HINTS: Record<string, string> = {
  NO_ROUTE: 'There is no liquidity for this pair on this network right now.',
  NO_REFERENCE: 'Pappus does not quote without a trustworthy oracle reference; try again in a few minutes.',
  QUOTE_EXPIRED: 'Quote ids lock the floor for 60 seconds. Call get_quote again and pass the new id.',
  SOURCE_NO_TRUSTLINE: 'The account must add a trustline for this coin in its wallet first.',
  DESTINATION_NO_TRUSTLINE: 'The destination must add a trustline for this coin in its wallet first.',
  RATE_LIMITED: 'Too many calls from this client; wait before retrying.',
  UNAUTHENTICATED:
    'Add the workspace\'s secret API key to this MCP server\'s configuration as the header "Authorization: Bearer sk_test_..." (or sk_live_ for mainnet). Keys are made in the Pappus console under API keys.',
  PUBLISHABLE_KEY_NOT_ALLOWED: 'Publishable keys (pk_) only quote and build payments. Configure a secret key (sk_) for workspace tools.',
  LINK_INACTIVE: 'The merchant switched this link off. Ask them for a new link; do not pay the destination another way.',
  CASHOUT_NOT_READY: 'The person has to finish the anchor\'s form first. Check again later with get_cashout.',
  UPSTREAM_UNAVAILABLE: 'A Stellar service was unavailable or answered with an error. Wait a few seconds and call the tool again.',
};

function hintFor(error: PappusError): string | null {
  if (error.code === 'NO_SAFE_ROUTE') {
    // A fresh quote's refusal carries the quote, with maxSafe; a locked quote's does not.
    const quote = error.details as { maxSafe?: { amount: string; atLeast: boolean } | null; from?: { code: string } } | undefined;
    const max = quote?.maxSafe;
    const size = max && parseStroops(max.amount) > 0n ? ` (${max.atLeast ? 'at least ' : 'up to '}${trim(max.amount)} ${quote?.from?.code ?? ''} clears now)` : '';
    return `The market is paying less than the guard floor for this amount. Safe action: a smaller amount${size} or waiting; do not retry the same amount.`;
  }
  return HINTS[error.code] ?? null;
}

interface ToolFailure {
  status: number;
  body: { code: string; message: string; details: unknown };
  hint: string | null;
}

function toolFailure(error: unknown): ToolFailure {
  let body: { code: string; message: string; details: unknown };
  let hint: string | null = null;
  let status = 500;
  if (error instanceof PappusError) {
    status = error.status;
    body = { code: error.code, message: error.message, details: toJson(error.details ?? null) };
    hint = hintFor(error);
  } else if (isUpstreamFailure(error)) {
    status = 502;
    body = { code: 'UPSTREAM_UNAVAILABLE', message: 'a Stellar service Pappus relies on (Horizon, Soroban RPC or an anchor) was unavailable or answered with an error', details: null };
    hint = HINTS.UPSTREAM_UNAVAILABLE;
  } else {
    console.error('mcp tool', error);
    body = { code: 'INTERNAL', message: 'unexpected error; see server logs', details: null };
  }
  return { status, body, hint };
}

function toolError({ body, hint }: ToolFailure) {
  // No structuredContent: clients validate it against the tool's outputSchema, which describes success.
  const summary = `Error ${body.code}: ${body.message}${hint ? `\n${hint}` : ''}`;
  return { content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify({ error: body }, null, 2)}` }], isError: true };
}

function requireSecretKey(tool: ToolDef, key: ApiKeyContext | null) {
  if (!key) {
    throw new PappusError('UNAUTHENTICATED', `${tool.name} works on a workspace's own data, so this MCP connection needs the workspace's secret API key`, 401);
  }
  if (key.kind !== 'secret') {
    throw new PappusError('PUBLISHABLE_KEY_NOT_ALLOWED', `${tool.name} needs a secret key (sk_...); this connection sends a publishable key`, 403);
  }
}

async function callTool(params: Args | undefined, caller: Caller) {
  if (!isObject(params) || typeof params.name !== 'string') throw new RpcFailure(INVALID_PARAMS, 'tools/call needs params.name (a string)');
  const tool = TOOL_BY_NAME.get(params.name);
  if (!tool) throw new RpcFailure(INVALID_PARAMS, `Unknown tool: ${params.name}`);
  const args = params.arguments ?? {};
  if (!isObject(args)) throw new RpcFailure(INVALID_PARAMS, 'params.arguments must be an object');
  const started = performance.now();
  const record = (status: number, errorCode: string | null, result: unknown) => {
    if (!caller.key || !caller.record) return;
    try {
      caller.record({ tool: tool.name, args, status, errorCode, result, durationMs: performance.now() - started });
    } catch (error) {
      console.error('mcp record', error);
    }
  };
  try {
    const clean = validateArguments(tool, args);
    if (tool.secretKey) requireSecretKey(tool, caller.key);
    caller.charge?.();
    LIMITERS.get(tool.name)?.take(caller.client);
    const { summary, data } = await tool.run(clean, { key: caller.key });
    record(200, null, data);
    return { content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }], structuredContent: data, isError: false };
  } catch (error) {
    const failure = toolFailure(error);
    record(failure.status, failure.body.code, { error: failure.body });
    return toolError(failure);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC over Streamable HTTP
// ---------------------------------------------------------------------------

type Id = string | number;
type HeaderMap = Record<string, string | string[] | undefined>;

export interface McpResponse {
  status: number;
  body: unknown | null;
  headers?: Record<string, string>;
}

/** One tool call made with an API key, for the workspace's request log. */
export interface ToolCallRecord {
  tool: string;
  args: Args;
  /** 200, or the HTTP status the same failure has in the REST API. */
  status: number;
  errorCode: string | null;
  result: unknown;
  durationMs: number;
}

export interface McpContext {
  /** Identifies the caller for per-tool rate limits; pass clientKey(req), or key:<id> for a keyed caller. */
  client?: string;
  /** The API key the request carried, already checked (authenticateKey). */
  key?: ApiKeyContext | null;
  /** Called after each tool call made with a key. */
  record?: (call: ToolCallRecord) => void;
  /** Counts each tool call against the caller's overall hourly budget; throws RATE_LIMITED. */
  charge?: () => void;
}

interface Caller {
  client: string;
  key: ApiKeyContext | null;
  record?: (call: ToolCallRecord) => void;
  charge?: () => void;
}

/** A JSON-RPC error with the HTTP status it is sent with. */
class RpcFailure extends Error {
  readonly code: number;
  readonly status: number;
  readonly data: unknown;

  constructor(code: number, message: string, status = 200, data?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

interface Era {
  version: string;
  modern: boolean;
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));

function errorBody(id: Id | undefined, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } };
}

const unsupported = (requested: string) =>
  new RpcFailure(UNSUPPORTED_PROTOCOL_VERSION, `Unsupported protocol version ${requested}; supported: ${SUPPORTED_VERSIONS.join(', ')}`, 400, {
    supported: SUPPORTED_VERSIONS,
    requested,
  });

function lowerCaseHeaders(headers: HeaderMap): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return out;
}

/**
 * Blocks DNS rebinding against a server on a developer's machine: a browser page may call
 * from an https origin or from a loopback http origin, never from a plain-http site.
 */
function originAllowed(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch {
    return false;
  }
}

/** Decodes the `=?base64?...?=` form a client uses for header values that are not plain ASCII. */
function headerValue(raw: string): string | null {
  const match = /^=\?base64\?(.*)\?=$/.exec(raw);
  if (!match) return raw;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(match[1]) ? Buffer.from(match[1], 'base64').toString('utf8') : null;
}

function checkHeaders(h: Record<string, string | undefined>, version: string, method: string, params: Args) {
  const mismatch = (message: string) => new RpcFailure(HEADER_MISMATCH, `Header mismatch: ${message}`, 400);
  const checks: Array<[string, string, unknown]> = [
    ['MCP-Protocol-Version', 'mcp-protocol-version', version],
    ['Mcp-Method', 'mcp-method', method],
  ];
  if (method === 'tools/call') checks.push(['Mcp-Name', 'mcp-name', params.name]);
  for (const [name, key, expected] of checks) {
    const raw = h[key];
    if (raw === undefined) throw mismatch(`${name} header is required`);
    const value = key === 'mcp-name' ? headerValue(raw) : raw;
    if (value === null) throw mismatch(`${name} header is not valid base64`);
    if (value !== expected) throw mismatch(`${name} header value '${raw}' does not match body value '${String(expected)}'`);
  }
}

/** Which protocol revision a request speaks, checking what that revision requires of it. */
function resolveEra(method: string, params: Args | undefined, h: Record<string, string | undefined>): Era {
  const meta = isObject(params) && isObject(params._meta) ? params._meta : undefined;
  const requested = meta?.[META_VERSION];
  if (requested !== undefined) {
    if (typeof requested !== 'string') throw new RpcFailure(INVALID_PARAMS, `_meta["${META_VERSION}"] must be a string`, 400);
    if (!SUPPORTED_VERSIONS.includes(requested)) throw unsupported(requested);
    if (requested === MODERN_VERSION) {
      checkHeaders(h, requested, method, params ?? {});
      if (!isObject(meta?.[META_CAPABILITIES])) throw new RpcFailure(INVALID_PARAMS, `Invalid params: _meta["${META_CAPABILITIES}"] is required`, 400);
      return { version: requested, modern: true };
    }
  }
  const version = h['mcp-protocol-version'] ?? (typeof requested === 'string' ? requested : UNVERSIONED);
  if (version === MODERN_VERSION) {
    throw new RpcFailure(INVALID_PARAMS, `Invalid params: ${MODERN_VERSION} requests must carry _meta["${META_VERSION}"] and _meta["${META_CAPABILITIES}"]`, 400);
  }
  if (!LEGACY_VERSIONS.includes(version)) throw unsupported(version);
  return { version, modern: false };
}

function initialize(params: Args | undefined) {
  const requested = isObject(params) ? params.protocolVersion : undefined;
  if (typeof requested !== 'string') throw new RpcFailure(INVALID_PARAMS, 'initialize needs params.protocolVersion (a string)');
  // 2026-07-28 has no initialize, so a client asking for it here gets the newest handshake version.
  return {
    protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
    capabilities: CAPABILITIES,
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
  };
}

async function dispatch(method: string, params: Args | undefined, era: Era, caller: Caller): Promise<Args> {
  switch (method) {
    case 'ping':
      if (!era.modern) return {};
      break;
    case 'server/discover':
      if (era.modern) {
        return { supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ttlMs: CACHE_TTL_MS, cacheScope: 'public' };
      }
      break;
    case 'tools/list':
      if (isObject(params) && params.cursor !== undefined) throw new RpcFailure(INVALID_PARAMS, 'Invalid cursor: the tool list has one page');
      return { tools: TOOLS.map(toolDefinition), ...(era.modern ? { ttlMs: CACHE_TTL_MS, cacheScope: 'public' } : {}) };
    case 'tools/call':
      return callTool(params, caller);
  }
  // 2026-07-28 answers an unknown method with 404; earlier revisions used 404 for expired sessions.
  throw new RpcFailure(METHOD_NOT_FOUND, `Method not found: ${method}`, era.modern ? 404 : 200);
}

/** One JSON-RPC message. Null when nothing is sent back (a notification or a response). */
async function handleMessage(message: unknown, h: Record<string, string | undefined>, caller: Caller, inBatch: boolean) {
  const invalid = (id: Id | undefined, why: string) => ({ status: 400, body: errorBody(id, INVALID_REQUEST, `Invalid Request: ${why}`) });
  if (!isObject(message)) return invalid(undefined, 'a JSON-RPC message must be an object');
  const id = isId(message.id) ? message.id : undefined;
  if (message.jsonrpc !== '2.0') return invalid(id, 'jsonrpc must be "2.0"');
  if (!('method' in message)) {
    if ('id' in message && ('result' in message || 'error' in message)) return null; // a response; this server sends no requests
    return invalid(id, 'method is required');
  }
  if (typeof message.method !== 'string' || message.method === '') return invalid(id, 'method must be a non-empty string');
  if (message.params !== undefined && !isObject(message.params)) return invalid(id, 'params must be an object');
  if (!('id' in message)) return null; // notifications (initialized, cancelled, ...) need no action
  if (id === undefined) return invalid(undefined, 'id must be a string or an integer');

  const { method } = message;
  const params = message.params as Args | undefined;
  try {
    if (method === 'initialize') {
      if (inBatch) return invalid(id, 'initialize must not be part of a batch');
      return { status: 200, body: { jsonrpc: '2.0', id, result: initialize(params) } };
    }
    const era = resolveEra(method, params, h);
    const result = await dispatch(method, params, era, caller);
    const body = era.modern ? { resultType: 'complete', ...result, _meta: { [META_SERVER_INFO]: SERVER_INFO } } : result;
    return { status: 200, body: { jsonrpc: '2.0', id, result: body } };
  } catch (error) {
    if (error instanceof RpcFailure) return { status: error.status, body: errorBody(id, error.code, error.message, error.data) };
    console.error('mcp', error);
    return { status: 500, body: errorBody(id, INTERNAL_ERROR, 'Internal error') };
  }
}

/** JSON-RPC batches exist only in 2025-03-26; later revisions send one message per POST. */
async function handleBatch(messages: unknown[], h: Record<string, string | undefined>, caller: Caller): Promise<McpResponse> {
  const version = h['mcp-protocol-version'] ?? UNVERSIONED;
  const reject = (why: string): McpResponse => ({ status: 400, body: errorBody(undefined, INVALID_REQUEST, `Invalid Request: ${why}`), headers: JSON_HEADERS });
  if (version !== UNVERSIONED) return reject(`JSON-RPC batches are not part of protocol version ${version}; send one message per POST`);
  if (messages.length === 0) return reject('empty batch');
  if (messages.length > MAX_BATCH) return reject(`a batch holds at most ${MAX_BATCH} messages`);
  const responses: unknown[] = [];
  for (const message of messages) {
    const out = await handleMessage(message, h, caller, true);
    if (out) responses.push(out.body);
  }
  return responses.length ? { status: 200, body: responses, headers: JSON_HEADERS } : { status: 202, body: null };
}

/**
 * Handles one POST to the MCP endpoint. `body` is the raw request text (preferred, so
 * malformed JSON gets a JSON-RPC parse error) or the already-parsed JSON value.
 * A response with `body: null` is sent with no body.
 */
export async function handleMcp(body: unknown, headers: HeaderMap, context: McpContext = {}): Promise<McpResponse> {
  const h = lowerCaseHeaders(headers);
  if (!originAllowed(h.origin)) {
    return { status: 403, body: errorBody(undefined, INVALID_REQUEST, `Forbidden: origin ${h.origin} is not allowed`), headers: JSON_HEADERS };
  }
  let message: unknown;
  try {
    if (body === undefined) throw new SyntaxError('empty body');
    message = typeof body === 'string' ? JSON.parse(body) : body instanceof Uint8Array ? JSON.parse(Buffer.from(body).toString('utf8')) : body;
  } catch {
    return { status: 400, body: errorBody(undefined, PARSE_ERROR, 'Parse error: the body must be one JSON-RPC message'), headers: JSON_HEADERS };
  }
  const caller: Caller = { client: context.client ?? 'mcp', key: context.key ?? null, record: context.record, charge: context.charge };
  if (Array.isArray(message)) return handleBatch(message, h, caller);
  const out = await handleMessage(message, h, caller, false);
  return out ? { status: out.status, body: out.body, headers: JSON_HEADERS } : { status: 202, body: null };
}
