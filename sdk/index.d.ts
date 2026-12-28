// Type declarations for the Pappus SDK (index.js). Hand-written to match the JSON the
// API returns: amounts and rates are decimal strings, never JS numbers.

export declare const VERSION: string;

// ---------------------------------------------------------------------------
// Basics
// ---------------------------------------------------------------------------

export type NetworkName = 'testnet' | 'mainnet';

/** Asset codes Pappus supports today. Other strings are accepted for forward compatibility. */
export type AssetCode = 'USDC' | 'EURC' | 'ARS' | 'PEN' | 'NGNC' | (string & {});

/** Quote outcome. Anything but "ok" is a refusal: no route clears the guard floor. */
export type Verdict = 'ok' | 'no_safe_route' | 'no_route' | 'no_reference';

/** A decimal string amount, e.g. "100.5000000". */
export type Amount = string;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Codes the API returns (see https://pappus.dev/docs#ref-errors) plus the SDK's own. */
export type PappusErrorCode =
  // request and validation
  | 'NOT_FOUND'
  | 'INVALID_JSON'
  | 'BODY_TOO_LARGE'
  | 'INVALID_NETWORK'
  | 'INVALID_AMOUNT'
  | 'INVALID_FEE'
  | 'INVALID_MEMO'
  | 'TOLERANCE_TOO_HIGH'
  | 'UNSUPPORTED_ASSET'
  | 'UNSUPPORTED_PAIR'
  | 'SAME_ASSET'
  | 'INVALID_ACCOUNT'
  | 'INVALID_HASH'
  | 'INVALID_XDR'
  // quotes and payments
  | 'NO_SAFE_ROUTE'
  | 'NO_ROUTE'
  | 'NO_REFERENCE'
  | 'INVALID_QUOTE'
  | 'QUOTE_EXPIRED'
  | 'SOURCE_NOT_FOUND'
  | 'DESTINATION_NOT_FOUND'
  | 'SOURCE_NO_TRUSTLINE'
  | 'DESTINATION_NO_TRUSTLINE'
  | 'FEE_ACCOUNT_NO_TRUSTLINE'
  | 'INSUFFICIENT_BALANCE'
  | 'TRANSACTION_FAILED'
  // idempotency and limits
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'RATE_LIMITED'
  // accounts and agents
  | 'INVALID_KEY'
  | 'INVALID_ACTION'
  | 'INVALID_AGENT'
  | 'INVALID_AUTH'
  | 'INVALID_SIGNATURE'
  | 'NOT_ALLOWED'
  | 'UNKNOWN_AGENT'
  | 'AGENT_EXPIRED'
  | 'TOKEN_NOT_ALLOWED'
  | 'LIMIT_EXCEEDED'
  | 'DEAUTHORIZED'
  | 'TESTNET_ONLY'
  | 'NOT_DEPLOYED'
  | 'RELAYER_UNAVAILABLE'
  | 'FAUCET_EMPTY'
  | 'SIMULATION_FAILED'
  | 'SUBMIT_FAILED'
  | 'TIMEOUT'
  // simulator
  | 'SIMULATOR_NOT_SET_UP'
  | 'SIMULATOR_FUNDS_LOW'
  | 'INVALID_SCENARIO'
  // CCTP
  | 'UNSUPPORTED_CHAIN'
  | 'INVALID_CONTRACT'
  | 'ATTESTATION_ERROR'
  | 'SUBMITTER_REQUIRED'
  // upstream
  | 'HORIZON_ERROR'
  | 'INTERNAL'
  // raised by the SDK itself (status 0, except UNEXPECTED_RESPONSE)
  | 'NETWORK_ERROR'
  | 'REQUEST_TIMEOUT'
  | 'UNEXPECTED_RESPONSE'
  | 'WAIT_TIMEOUT'
  | 'SIGNER_ERROR'
  | 'INVALID_ARGUMENT'
  | 'INVALID_SECRET'
  | (string & {});

export interface PappusErrorOptions {
  status?: number;
  requestId?: string | null;
  docs?: string | null;
  details?: unknown;
  cause?: unknown;
}

/**
 * Every failure the SDK reports. API errors carry the envelope's code, message, details,
 * requestId and docs; SDK-side errors (network, timeouts, signer) have status 0.
 */
export declare class PappusError extends Error {
  constructor(code: string, message: string, options?: PappusErrorOptions);
  readonly name: 'PappusError';
  readonly code: PappusErrorCode;
  /** HTTP status, or 0 when the error happened in the SDK without a response. */
  readonly status: number;
  /** Request id (`req_...`) to quote to support, when the API answered. */
  readonly requestId: string | null;
  /** Where the code is documented. */
  readonly docs: string;
  /** Extra data, e.g. { retryAfterSec } for RATE_LIMITED, or RefusalDetails for a refused pay(). */
  readonly details: unknown;
}

/** `details` of the NO_SAFE_ROUTE / NO_ROUTE / NO_REFERENCE error pay() throws. */
export interface RefusalDetails {
  verdict: Exclude<Verdict, 'ok'>;
  reason: string | null;
  /** Largest gross amount that clears the floor right now, when known. */
  maxSafe: MaxSafe | null;
  quote: Quote;
}

/** `details` of a TRANSACTION_FAILED error from transactions.submit. */
export interface TransactionFailedDetails {
  hash: string;
  explorer: string;
  resultCodes: ResultCodes | null;
}

// ---------------------------------------------------------------------------
// Money helpers
// ---------------------------------------------------------------------------

/**
 * Decimal string to integer subunits: toUnits("100.50") === 1005000000n.
 * Throws INVALID_AMOUNT for numbers, signs, exponents, too many decimals, or zero (unless allowZero).
 */
export declare function toUnits(value: string, decimals?: number, options?: { allowZero?: boolean }): bigint;

/** Integer subunits to a fixed-precision decimal string: fromUnits(1005000000n) === "100.5000000". */
export declare function fromUnits(units: bigint, decimals?: number): string;

// ---------------------------------------------------------------------------
// Client options
// ---------------------------------------------------------------------------

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The subset of fetch the SDK uses. The global fetch fits. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export interface PappusOptions {
  /** Default network for calls that take one. Default: "mainnet" with a live key, otherwise "testnet". A network that contradicts the key throws KEY_MODE_MISMATCH. */
  network?: NetworkName;
  /** Sent as `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Default "https://pappus.dev". */
  baseUrl?: string;
  /** Retries after the first attempt, for network errors, timeouts, 5xx, 429 and IDEMPOTENCY_IN_PROGRESS. Default 2. */
  maxRetries?: number;
  /** Per-attempt timeout. Default 20000. */
  timeoutMs?: number;
  /** A fetch implementation. Default: the global fetch. */
  fetch?: FetchLike;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  /** @internal Replaces the wait between retries and polls (tests). */
  _sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
  /** POST only. Default: a random UUID, reused across this call's retries. */
  idempotencyKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface LowLevelRequestOptions extends RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
}

/** Response metadata, on every result as a non-enumerable `lastResponse`. */
export interface ResponseInfo {
  status: number;
  /** The `x-request-id` of this response. */
  requestId: string | null;
  /** The Idempotency-Key sent (POST), or null. */
  idempotencyKey: string | null;
  /** True when the server replayed an earlier response for the same Idempotency-Key. */
  replayed: boolean;
}

export type WithResponse<T> = T & { readonly lastResponse: ResponseInfo };

/** Options for calls that only take a network. */
export interface NetworkParams {
  network?: NetworkName;
}

// ---------------------------------------------------------------------------
// Signer (SEP-43: Stellar Wallets Kit, Varial and MetaMask's Stellar adapter fit as-is)
// ---------------------------------------------------------------------------

export interface SignTransactionOptions {
  networkPassphrase: string;
  /** The account expected to sign (the payment's source). */
  address: string;
}

export interface SignTransactionResult {
  signedTxXdr: string;
  signerAddress?: string;
  /** SEP-43 wallets (Varial, MetaMask) report a refusal here instead of throwing. */
  error?: unknown;
}

export interface Signer {
  signTransaction(xdr: string, options: SignTransactionOptions): Promise<SignTransactionResult | string>;
  getAddress?(): Promise<{ address: string; error?: unknown } | string>;
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

export interface QuoteCreateParams {
  from: AssetCode;
  to: AssetCode;
  /** Gross amount the sender pays, as a decimal string. */
  amount: Amount;
  /** How far under the oracle reference a fill may be, in bps. Default: the pair's (50 unless the coin sets its own). */
  toleranceBps?: number;
  /** Your integrator fee in bps of the amount, 0 to 200. Needs feeAccount on the payment. */
  feeBps?: number;
  network?: NetworkName;
}

export interface AssetRef {
  code: string;
  issuer: string;
}

export interface PathAsset {
  code: string;
  /** null for XLM. */
  issuer: string | null;
}

export interface Route {
  venue: string;
  amountOut: Amount;
  /** Units of `to` per unit of `from`, 14 decimals. */
  rate: string;
  /** Signed difference to the reference, in bps; null without a reference. */
  deviationBps: number | null;
  /** True when the route pays at least the guard floor. */
  safe: boolean;
  path: PathAsset[];
}

/** What a feed measures: the official exchange rate, or what the coins trade at. */
export type FeedKind = 'official' | 'market';

export interface FeedReading {
  /** e.g. "fiat", "market", "dex". */
  name: string;
  kind: FeedKind;
  oracle: string;
  /** Oracle symbol, asset contract, or "USD (oracle base)". */
  from: string;
  to: string;
  /** The rate the guard uses: the latest price, or the median over `records` prices. */
  rate: string | null;
  /** The latest price, for feeds read over a window. */
  spot: string | null;
  records: number;
  timestamp: number | null;
  ageSec: number | null;
  error: string | null;
  network: string | null;
}

export interface GuardPolicy {
  maxAgeSec: number;
  maxSpreadBps: number;
  minFeeds: number;
  maxToleranceBps: number;
}

/** Per-pair guard limits. */
export interface PairLimits {
  /** Largest distance between the market rate and the official rate. */
  maxBasisBps: number;
  /** Largest move of a market feed's latest price from its window median. */
  maxJumpBps: number;
}

export interface QuoteReference {
  /** The deployed guard contract, or the same rule computed by the API. */
  source: 'contract' | 'off-chain';
  contract: string | null;
  rate: string | null;
  /** Which rate the reference is: the market rate (bounded by the official one), or the official rate. */
  basis: 'market' | 'official' | null;
  marketRate: string | null;
  officialRate: string | null;
  /** Market vs official, signed bps. */
  basisBps: number | null;
  jumpBps: number | null;
  feedsUsed: number;
  spreadBps: number | null;
  oldestTimestamp: number | null;
  error: { code: string; message: string } | null;
  policy: GuardPolicy;
  limits: PairLimits;
  feeds: FeedReading[];
}

export interface QuoteFee {
  bps: number;
  amount: Amount;
  asset: string;
}

export interface MaxSafe {
  amount: Amount;
  /** True when the probe hit its ceiling: at least this much is safe. */
  atLeast: boolean;
}

export interface Quote {
  network: NetworkName;
  from: AssetRef;
  to: AssetRef;
  amountIn: Amount;
  fee: QuoteFee;
  /** Amount converted after the fee. */
  netIn: Amount;
  toleranceBps: number;
  verdict: Verdict;
  reason: string | null;
  /** The guard floor; the payment's destMin. */
  minOut: Amount | null;
  best: Route | null;
  reference: QuoteReference;
  routes: Route[];
  /** On refusal: the largest amount that clears the floor now, or null if unknown. */
  maxSafe: MaxSafe | null;
  /** Signed id that locks minOut for payments.create until expiresAt. Only when verdict is "ok". */
  id: string | null;
  quotedAt: string;
  expiresAt: string | null;
}

// ---------------------------------------------------------------------------
// Payments and transactions
// ---------------------------------------------------------------------------

interface PaymentAccounts {
  /** The account that pays and signs (G...). */
  source: string;
  /** Who receives (G... or M...). Default: source. */
  destination?: string;
  /** Text memo, at most 28 bytes. */
  memo?: string;
  /** Receives the integrator fee; required when feeBps > 0. */
  feeAccount?: string;
}

/** Build from a quote id: the payment uses the floor that quote locked. */
export interface PaymentFromQuoteParams extends PaymentAccounts {
  quoteId: string;
}

/** Build from a fresh quote taken in the same call. Throws NO_SAFE_ROUTE etc. on refusal. */
export interface PaymentFromAmountParams extends PaymentAccounts, QuoteCreateParams {
  quoteId?: undefined;
}

export type PaymentCreateParams = PaymentFromQuoteParams | PaymentFromAmountParams;

/** An unsigned guarded payment, ready for the source to sign. */
export interface Payment {
  network: NetworkName;
  networkPassphrase: string;
  /** Unsigned transaction envelope, base64. */
  xdr: string;
  /** Transaction hash (hex) before signing. */
  hash: string;
  /** The guard floor: the network refuses to deliver less. */
  destMin: Amount;
  expectedOut: Amount;
  /** The transaction's time bound. */
  expiresAt: string;
  quoteId: string | null;
  /** The quote taken for this payment; null when it was built from quoteId. */
  quote: Quote | null;
  /** On testnet, when the order book can't pay the floor: the payment goes through the FX Pools. */
  venue?: 'fx_pool';
  /** With venue fx_pool: the FX Router the transaction calls. */
  contract?: string;
  /** With venue fx_pool: why the order book was passed over. destMin is still the guard's floor or above. */
  fallback?: { reason: 'NO_ROUTE' | 'NO_SAFE_ROUTE'; message: string };
  next: string;
}

export interface TransactionSubmitParams {
  /** Signed transaction envelope, base64. */
  xdr: string;
  network?: NetworkName;
}

/** A transaction the network accepted. */
export interface Submission {
  network: NetworkName;
  hash: string;
  ledger: number;
  successful: true;
  explorer: string;
}

export interface ResultCodes {
  transaction?: string;
  operations?: string[];
}

export interface Transaction {
  network: NetworkName;
  hash: string;
  successful: boolean;
  ledger: number;
  createdAt: string;
  /** Fee in stroops. */
  feeCharged: string;
  memo: string | null;
  explorer: string;
}

export interface WaitOptions {
  network?: NetworkName;
  /** Give up after this long. Default 60000. */
  timeoutMs?: number;
  /** Time between polls. Default 2000. */
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface PayParams {
  from: AssetCode;
  to: AssetCode;
  amount: Amount;
  /** Signs the payment. Stellar Wallets Kit, Varial, MetaMask's Stellar adapter, or keypairSigner from "@pappus/sdk/node". */
  signer: Signer;
  /** Default: signer.getAddress(). */
  source?: string;
  /** Default: source. */
  destination?: string;
  toleranceBps?: number;
  feeBps?: number;
  feeAccount?: string;
  memo?: string;
  network?: NetworkName;
  /** How long to wait for the ledger. Default: until shortly after the transaction's time bound. */
  waitTimeoutMs?: number;
  /**
   * Makes pay() safe to repeat, for example after a crash: the same key within 24 hours
   * replays the first quote, transaction and submission instead of paying again.
   * Up to 240 characters; use something like your order id.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface PayResult {
  hash: string;
  explorer: string;
  quote: WithResponse<Quote>;
  payment: WithResponse<Payment>;
  /** null when submitting failed ambiguously and the transaction was then found on the ledger. */
  submission: WithResponse<Submission> | null;
  transaction: WithResponse<Transaction>;
}

// ---------------------------------------------------------------------------
// Pairs, corridors, pulse, proof
// ---------------------------------------------------------------------------

export interface Anchor {
  name: string;
  country: string;
  sep24: string;
  homeDomain: string;
  payout: string;
}

export interface Stablecoin {
  code: string;
  issuer: string;
  /** Fiat currency it tracks. */
  fiat: string;
  /** Its ticker in the market oracle, if priced there. */
  market: string | null;
  anchor?: Anchor;
  /** A Pappus test asset for the testnet simulator. */
  simulated?: boolean;
  fxNetwork?: NetworkName;
  /** Its Stellar asset contract, when Reflector's Stellar DEX oracle prices it. */
  dex?: string;
  /** Guard limits for pairs with this coin. */
  limits?: Partial<PairLimits>;
  /** Default tolerance for pairs with this coin. */
  toleranceBps?: number;
}

/** An asset as a SEP-40 oracle names it: its base (null), a ticker, or a Stellar asset contract. */
export type OracleAsset = null | string | { stellar: string };

export interface FeedSpec {
  name: string;
  kind: FeedKind;
  oracle: string;
  from: OracleAsset;
  to: OracleAsset;
  /** Median of this many recent price records instead of the latest price. */
  records?: number;
  network?: NetworkName;
}

export interface Pair {
  from: string;
  to: string;
  feeds: FeedSpec[];
}

export interface CctpSourceChainRef {
  id: string;
  name: string;
  domain: number;
}

export interface PairList {
  network: NetworkName;
  guardContract: string | null;
  maxFeeBps: number;
  stablecoins: Stablecoin[];
  pairs: Pair[];
  cctpSourceChains: CctpSourceChainRef[];
}

export interface CorridorListParams {
  /** Corridors are mainnet-only today; on testnet the list is empty. */
  network?: NetworkName;
  toleranceBps?: number;
}

export interface Corridor {
  id: string;
  country: string;
  currency: string;
  token: AssetRef;
  reference: {
    rate: string | null;
    perUsd: string | null;
    sources: number;
    error: { code: string; message: string } | null;
  };
  onChain: {
    maxSafeUsdc: Amount;
    atLeast: boolean;
    toleranceBps: number;
    note: string;
  } | null;
  cashOut: {
    anchor: string;
    homeDomain: string;
    payout: string;
    protocol: 'SEP-24';
    live: boolean | null;
    /** Amounts are decimal strings in the coin; feePercent is a percentage, e.g. 0.5. */
    minAmount: string | null;
    maxAmount: string | null;
    feeFixed: string | null;
    feePercent: number | null;
    error: string | null;
  };
}

export interface CorridorList {
  network: NetworkName;
  toleranceBps: number;
  corridors: Corridor[];
  checkedAt: string;
}

export interface PulseProbe {
  from: string;
  to: string;
  amount: Amount;
  offered: Amount | null;
  floor: Amount | null;
  deviationBps: number | null;
  verdict: Verdict | 'error';
  sources?: number;
  error?: string;
}

export interface Pulse {
  network: 'mainnet';
  toleranceBps: number;
  probes: PulseProbe[];
  measuredAt: string;
}

export interface Proof {
  deployment: Record<string, unknown> | null;
  demo: Record<string, unknown> | null;
  explorer: string;
}

// ---------------------------------------------------------------------------
// Accounts (testnet)
// ---------------------------------------------------------------------------

export interface AccountCreateParams {
  /** ML-DSA-44 public key, 1312 bytes as hex. */
  ownerPublicKey: string;
  network?: NetworkName;
}

export interface AccountCreated {
  network: NetworkName;
  /** C... contract address, derived from the owner key. */
  address: string;
  /** false when the account already existed. */
  created: boolean;
  txHash?: string;
  explorer: string;
}

export interface Account {
  network: NetworkName;
  address: string;
  /** Balance per token code, decimal strings. */
  balances: Record<string, Amount>;
  explorer: string;
}

export type AgentStatus = 'active' | 'expired' | 'revoked';

export interface AgentLimit {
  token: string;
  contract: string;
  perPeriod: Amount;
  /** null: no per-payment cap. */
  perTx: Amount | null;
  spent: Amount;
  /** What the agent can still move this period; 0 unless active. */
  remaining: Amount;
  /** @deprecated Same as perPeriod. */
  perDay: Amount;
  /** @deprecated Same as spent. */
  spentToday: Amount;
}

export interface Agent {
  /** Agent public key, hex. */
  agent: string;
  agentAddress: string;
  status: AgentStatus;
  active: boolean;
  start: string;
  expiresAt: string;
  periodSeconds: number;
  periodHours: number;
  /** The current spending period; spent amounts reset at end. */
  window: { start: string; end: string };
  /** Addresses the agent may pay; empty means anyone. */
  recipients: string[];
  epoch: { granted: number; current: number; valid: boolean };
  limits: AgentLimit[];
}

/** A limit per period, as an amount, or with a per-payment cap. */
export type TokenLimit = Amount | { perPeriod: Amount; perTx?: Amount };

export interface AgentTermsInput {
  /** Per token code, e.g. { USDC: { perPeriod: "50", perTx: "10" } } or { USDC: "50" }. 1 to 8 tokens. */
  limits: Record<string, TokenLimit>;
  /** Default 24. Periods count from the grant start. */
  periodHours?: number;
  /** Up to 8 G... or C... addresses. Leave out to allow anyone. */
  recipients?: string[];
}

export type AccountAction =
  | { type: 'transfer'; token: string; to: string; amount: Amount }
  | (AgentTermsInput & {
      type: 'add_agent';
      /** Ed25519 public key, 32 bytes hex. */
      agent: string;
      /** Unix seconds. Give this or expiresInDays. */
      expiresAt?: number;
      expiresInDays?: number;
    })
  /** Signed by the owner, or by that agent itself. */
  | { type: 'remove_agent'; agent: string }
  /** Owner only: switches off every agent at once. */
  | { type: 'revoke_all' }
  /** proof: the new key's ML-DSA-44 signature over the account's address (ScVal XDR), context "pappus:rotate_owner". */
  | { type: 'rotate_owner'; newOwner: string; proof: string };

export interface GrantCreateParams extends AgentTermsInput {
  network?: NetworkName;
  /** The Pappus Account (C...) the agent wants to spend from. */
  account: string;
  /** The agent's Ed25519 public key, hex. The agent keeps the secret key. */
  agentKey: string;
  /** What the owner sees, up to 40 characters. */
  label: string;
  /** Default 7. */
  expiresInDays?: number;
  /** Where the approval page sends the owner afterwards. */
  returnUrl?: string;
}

export interface GrantTerms {
  network: NetworkName;
  account: string;
  agent: string;
  agentAddress: string;
  label: string;
  returnUrl: string | null;
  limits: Record<string, { perPeriod: Amount; perTx: Amount | null }>;
  periodHours: number;
  expiresInDays: number;
  recipients: string[];
}

export interface GrantLink {
  /** Pass to grants.retrieve. */
  id: string;
  /** Send this to the owner. Works for 24 hours. */
  approveUrl: string;
  terms: GrantTerms;
  createdAt: string;
  requestExpiresAt: string;
}

export interface Grant {
  id: string;
  status: 'pending' | 'approved' | 'changed' | 'revoked' | 'expired';
  label: string;
  terms: GrantTerms;
  createdAt: string;
  requestExpiresAt: string;
  approveUrl: string;
  onChain: {
    status: AgentStatus;
    start: string;
    expiresAt: string;
    periodHours: number;
    recipients: string[];
    limits: Record<string, { perPeriod: Amount; perTx: Amount | null; spent: Amount }>;
  } | null;
}

export interface GrantsResource {
  /** Ask an account owner to approve an agent key: returns a link for the owner. */
  create(params: GrantCreateParams, options?: RequestOptions): Result<GrantLink>;
  /** Whether the owner approved; poll after sending the link. */
  retrieve(id: string, options?: RequestOptions): Result<Grant>;
}

export interface CallPrepareParams {
  action: AccountAction;
  network?: NetworkName;
}

export interface PreparedCall {
  network: NetworkName;
  account: string;
  action: AccountAction;
  /** The 32 bytes to sign, hex. */
  payload: string;
  /** Pass back to calls.submit. */
  authEntry: string;
  /** Pass back to calls.submit. */
  validUntilLedger: number;
  sign: string;
}

export type CallSignature =
  /** ML-DSA-44 signature, 2420 bytes hex. */
  | { type: 'owner'; signature: string }
  /** Ed25519 public key (32 bytes hex) and signature (64 bytes hex). */
  | { type: 'agent'; publicKey: string; signature: string };

export interface CallSubmitParams {
  authEntry: string;
  validUntilLedger: number;
  signature: CallSignature;
  network?: NetworkName;
}

export interface SubmittedCall {
  network: NetworkName;
  account: string;
  hash: string;
  ledger: number;
  explorer: string;
}

export interface FaucetParams {
  /** A Pappus account (C...). */
  account: string;
  network?: NetworkName;
}

export interface FaucetDrip {
  network: NetworkName;
  /** A G... wallet or a C... Pappus Account. */
  account: string;
  /** Each coin sent; for a Pappus Account each has its own transaction hash. */
  sent: Array<{ asset: string; amount: Amount; hash?: string }>;
  /** A wallet only: Friendbot opened it for this drip. */
  opened?: boolean;
  /** Present when the relayer is out of test USDC and sent only the minted coins. */
  note?: string;
  hash: string;
  explorer: string;
}

// ---------------------------------------------------------------------------
// CCTP deposits
// ---------------------------------------------------------------------------

export interface CctpPrepareParams {
  /** e.g. "ethereum-sepolia", "base-sepolia", "arc-testnet". */
  sourceChain: string;
  /** USDC, up to 6 decimals. */
  amount: Amount;
  /** Stellar G..., M... or C... address. */
  recipient: string;
  maxFee?: Amount;
}

export interface EvmCall {
  step: 'approve' | 'depositForBurnWithHook';
  chain: string;
  to: string;
  data: string;
  value: string;
  args?: { mintRecipient: string; destinationCaller: string; hookData: string; minFinalityThreshold: number };
}

export interface CctpDeposit {
  sourceChain: string;
  sourceDomain: number;
  destinationDomain: number;
  stellarNetwork: NetworkName;
  recipient: string;
  forwarder: string;
  amount: Amount;
  expectedOnStellar: Amount;
  maxFee: Amount;
  calls: EvmCall[];
  warnings: string[];
  next: string;
}

export interface CctpCompleteParams {
  sourceChain: string;
  /** The burn transaction hash, 0x-prefixed. */
  txHash: string;
  /** G... account to build the mint for when the server has no relayer. */
  submitter?: string;
}

/** One CCTP message from the burn, minted (or not) on Stellar. */
export type CctpMint =
  | { nonce: string; status: 'forwarded'; stellarTxHash: string; explorer: string }
  | { nonce: string; status: 'failed'; error: { code: string; message: string } };

export type CctpCompletion =
  | { status: 'pending'; detail: string }
  | {
      status: 'forwarded';
      /** The first mint's transaction. */
      stellarTxHash: string;
      explorer: string;
      /** Every message minted in this call; a burn can emit several. */
      messages: CctpMint[];
      /** Messages still awaiting attestation, or beyond this call's limit of 10: complete again for them. */
      waiting: number;
      detail?: string;
    }
  | {
      status: 'ready_to_submit';
      /** The first transaction. */
      xdr: string;
      /** One prepared mint per message. */
      transactions: Array<{ nonce: string; xdr: string }>;
      waiting: number;
      networkPassphrase: string;
      next: string;
    };

// ---------------------------------------------------------------------------
// Simulator (testnet)
// ---------------------------------------------------------------------------

export type Scenario = 'healthy' | 'thin' | 'manipulated';

export interface BookTier {
  discountBps: number;
  depthUsdc: number;
}

export interface SimulatedCorridor {
  corridor: string;
  country: string;
  currency: string;
  asset: AssetRef;
  referencePerUsd: string | null;
  scenario: Scenario | 'empty' | 'unknown';
  book: BookTier[];
  error: string | null;
}

export interface Simulation {
  network: 'testnet';
  simulated: string;
  scenarios: Record<Scenario, { label: string; explain: string }>;
  corridors: SimulatedCorridor[];
  accounts: { issuer: string; maker: string; sender: string; anchor: string };
  senderUsdc: Amount;
  explorer: string;
}

export interface SetMarketParams {
  corridor: string;
  scenario: Scenario;
}

export interface MarketSet {
  corridor: string;
  scenario: Scenario;
  label: string;
  hash: string;
  explorer: string;
}

export interface RemittanceParams {
  corridor: string;
  /** USDC, at most 500. */
  amount: Amount;
}

export type RemittancePayment =
  | { outcome: 'not_sent'; reason: string | null }
  | { outcome: 'refused'; hash: string; explorer: string; resultCodes: ResultCodes | null; reason: string; destMin: Amount }
  | { outcome: 'settled'; hash: string; explorer: string; resultCodes: null; destMin: Amount; delivered: Amount | null };

export interface SimulatedPayout {
  simulated: true;
  anchor: string;
  modelledOn: string | null;
  method: string;
  received: Amount | null;
  fee: string | null;
  toBank: string | null;
  currency: string;
  reference: string;
  note: string;
}

export interface Remittance {
  corridor: string;
  country: string;
  quote: Quote;
  payment: RemittancePayment;
  payout: SimulatedPayout | null;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

type Result<T> = Promise<WithResponse<T>>;

export interface QuotesResource {
  /** A refused quote resolves with verdict != "ok"; it does not throw. */
  create(params: QuoteCreateParams, options?: RequestOptions): Result<Quote>;
}

export interface PaymentsResource {
  create(params: PaymentCreateParams, options?: RequestOptions): Result<Payment>;
  /** Payments built or submitted with this key's mode, newest first. Needs a secret key. */
  list(params?: PaymentListParams, options?: RequestOptions): Result<Page<TrackedPayment>>;
  /** One payment by transaction hash. Needs a secret key. */
  retrieve(id: string, options?: RequestOptions): Result<TrackedPayment>;
}

export interface EventsResource {
  /** Events for this key's mode, newest first. Needs a secret key. */
  list(params?: EventListParams, options?: RequestOptions): Result<Page<WebhookEvent>>;
  retrieve(id: string, options?: RequestOptions): Result<WebhookEvent>;
}

export interface Page<T> {
  data: T[];
  /** True when there are older items: pass the last item's id as startingAfter. */
  hasMore: boolean;
}

export type PaymentStatus = 'created' | 'submitted' | 'succeeded' | 'failed' | 'expired';

export interface PaymentListParams {
  status?: PaymentStatus;
  /** 1 to 100. Default 25. */
  limit?: number;
  /** The id of the last item of the previous page. */
  startingAfter?: string;
}

export interface EventListParams {
  type?: WebhookEventType;
  limit?: number;
  startingAfter?: string;
}

/** A payment Pappus is following, from the moment it was built until it settles, fails or expires. */
export interface TrackedPayment {
  /** The transaction hash. */
  id: string;
  object: 'payment';
  mode: 'test' | 'live';
  network: NetworkName;
  status: PaymentStatus;
  source: string | null;
  destination: string | null;
  from: string | null;
  to: string | null;
  /** What the payer sends, in `from`. */
  amount: string | null;
  /** The guard floor in `to`: the payment is refused rather than deliver less. */
  floor: string | null;
  expected: string | null;
  /** What arrived, in `to`. Null until it settles. */
  delivered: string | null;
  /** Stellar's result code when it failed, e.g. "under_destmin". */
  resultCode: string | null;
  ledger: number | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  explorer: string;
  receipt: string | null;
}

export type WebhookEventType =
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.expired'
  | 'transfer.succeeded'
  | 'account.created'
  | 'account.owner_rotated'
  | 'agent.added'
  | 'agent.removed'
  | 'agent.revoked_all'
  | 'account.swaps_set'
  | 'swap.succeeded'
  | 'agent.refused'
  | 'grant.approved'
  | 'grant.expired'
  | 'deposit.completed'
  | 'cashout.awaiting_payment'
  | 'cashout.completed'
  | 'cashout.failed'
  | 'ping';

export interface WebhookEvent<T = Record<string, unknown>> {
  id: string;
  object: 'event';
  type: WebhookEventType;
  apiVersion: string;
  /** ISO 8601. */
  created: string;
  mode: 'test' | 'live';
  data: T;
}

export declare const WEBHOOK_SIGNATURE_HEADER: 'Pappus-Signature';
export declare const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[];

/**
 * Check a webhook delivery's Pappus-Signature header against the raw body and return the event.
 * Throws PappusError INVALID_WEBHOOK_SIGNATURE on a missing, malformed, wrong or stale signature.
 */
export declare function verifyWebhook<T = Record<string, unknown>>(
  payload: string | Uint8Array | ArrayBuffer,
  header: string | null | undefined,
  secret: string,
  options?: { toleranceSec?: number | null; now?: number },
): Promise<WebhookEvent<T>>;

export interface TransactionsResource {
  submit(params: TransactionSubmitParams, options?: RequestOptions): Result<Submission>;
  /** Throws NOT_FOUND (404) until the transaction is in a ledger. */
  retrieve(hash: string, params?: NetworkParams, options?: RequestOptions): Result<Transaction>;
  /** Polls until the transaction is in a ledger (successful or not); throws WAIT_TIMEOUT. */
  wait(hash: string, options?: WaitOptions): Result<Transaction>;
}

export interface PairsResource {
  list(params?: NetworkParams, options?: RequestOptions): Result<PairList>;
}

export interface CorridorsResource {
  list(params?: CorridorListParams, options?: RequestOptions): Result<CorridorList>;
}

export interface PulseResource {
  get(options?: RequestOptions): Result<Pulse>;
}

export interface ProofResource {
  get(options?: RequestOptions): Result<Proof>;
}

export interface AccountsResource {
  create(params: AccountCreateParams, options?: RequestOptions): Result<AccountCreated>;
  retrieve(address: string, params?: NetworkParams, options?: RequestOptions): Result<Account>;
  agents: {
    retrieve(address: string, key: string, params?: NetworkParams, options?: RequestOptions): Result<Agent>;
  };
  calls: {
    prepare(address: string, params: CallPrepareParams, options?: RequestOptions): Result<PreparedCall>;
    submit(address: string, params: CallSubmitParams, options?: RequestOptions): Result<SubmittedCall>;
  };
}

export interface DepositsResource {
  cctp: {
    prepare(params: CctpPrepareParams, options?: RequestOptions): Result<CctpDeposit>;
    complete(params: CctpCompleteParams, options?: RequestOptions): Result<CctpCompletion>;
  };
}

// ---------------------------------------------------------------------------
// Cash-outs: stablecoins to a bank account through a Stellar anchor (SEP-10, SEP-24)
// ---------------------------------------------------------------------------

/** testanchor on testnet; anclap (Argentina, Peru) and link (Nigeria) on mainnet. */
export type CashoutAnchorId = 'testanchor' | 'anclap' | 'link';

export interface AnchorListing {
  id: CashoutAnchorId;
  name: string;
  homeDomain: string;
  payout: string;
  /** False when the anchor's stellar.toml can't be read or fails checks; error says why. */
  available: boolean;
  assets: Array<{ code: string; issuer: string | null; enabled: boolean; minAmount: Amount | null; maxAmount: Amount | null }>;
  error: string | null;
}

export interface CashoutAnchor {
  id: CashoutAnchorId;
  name: string;
  homeDomain: string | null;
  payout?: string | null;
}

export interface CashoutChallengeParams {
  anchor: CashoutAnchorId;
  /** The Stellar account (G...) cashing out. */
  account: string;
  network?: NetworkName;
}

export interface CashoutChallenge {
  network: NetworkName;
  networkPassphrase: string;
  anchor: CashoutAnchor;
  account: string;
  /** Base64 XDR, checked against the anchor's SIGNING_KEY. Sequence 0: it can never be submitted. */
  challenge: string;
  expiresAt: string;
  next: string;
}

export interface CashoutCreateParams {
  anchor: CashoutAnchorId;
  account: string;
  asset: string;
  /** The challenge, signed by the account. */
  signedChallenge: string;
  /** Optional: the anchor's page asks if left out. */
  amount?: Amount;
  lang?: string;
  network?: NetworkName;
}

export type CashoutStatus = 'needs_info' | 'awaiting_payment' | 'processing' | 'completed' | 'refunded' | 'expired' | 'failed';

export interface Cashout {
  id: string;
  object: 'cashout';
  network: NetworkName;
  anchor: CashoutAnchor;
  account: string;
  asset: { code: string; issuer: string | null };
  amount: Amount | null;
  status: CashoutStatus;
  /** The anchor's own SEP-24 status. */
  anchorStatus: string;
  anchorTransactionId: string;
  amountIn: Amount | null;
  amountOut: Amount | null;
  amountOutCurrency: string | null;
  amountFee: Amount | null;
  message: string | null;
  /** What to send the anchor; set while status is awaiting_payment. */
  payment: { destination: string; amount: Amount; memo: string | null; memoType: 'id' | 'text' | 'hash' | null } | null;
  stellarTransaction: string | null;
  /** stopped: the anchor session expired before the cash-out finished. */
  tracking: 'active' | 'stopped' | 'done';
  createdAt: string;
  updatedAt: string;
}

export interface CreatedCashout extends Cashout {
  /** The anchor's page for identity and bank details. Shown once; open it in a popup or new tab. */
  url: string;
  next: string;
}

export interface CashoutTransaction {
  network: NetworkName;
  networkPassphrase: string;
  xdr: string;
  hash: string;
  conversion: { from: string; sendAmount: Amount; floor: Amount; expectedOut: Amount } | null;
  pays: { destination: string; amount: Amount; asset: string; memo: string | null };
  expiresAt: string;
  next: string;
}

// ---------------------------------------------------------------------------
// Payment links: a fixed price and a hosted checkout page
// ---------------------------------------------------------------------------

export interface CheckoutLink {
  id: string;
  object: 'payment_link';
  /** The hosted checkout page. */
  url: string;
  network: NetworkName;
  active: boolean;
  merchant: string | null;
  label: string;
  description: string | null;
  /** The price: the least the merchant receives. */
  amount: Amount;
  currency: string;
  issuer: string | null;
  destinationHint: string;
  returnUrl: string | null;
  createdAt: string;
}

export interface PaymentLink extends CheckoutLink {
  mode: 'test' | 'live';
  destination: string;
  memo: string | null;
  paid: { count: number; total: Amount };
  updatedAt: string;
}

export interface PaymentLinkCreateParams {
  label: string;
  amount: Amount;
  currency: string;
  /** Must exist and hold a trustline for currency. */
  destination: string;
  description?: string;
  memo?: string;
  returnUrl?: string;
  network?: NetworkName;
}

export interface LinkPayment {
  network: NetworkName;
  networkPassphrase: string;
  xdr: string;
  hash: string;
  pays: { coin: string; amount: Amount };
  receives: { coin: string; atLeast: Amount; expected: Amount };
  expiresAt: string;
  receipt: string;
  next: string;
}

export interface PaymentLinksResource {
  create(params: PaymentLinkCreateParams, options?: RequestOptions): Result<PaymentLink>;
  list(params?: { limit?: number; startingAfter?: string }, options?: RequestOptions): Result<Page<PaymentLink>>;
  retrieve(id: string, options?: RequestOptions): Result<PaymentLink | CheckoutLink>;
  update(id: string, params: { active?: boolean; label?: string; description?: string | null }, options?: RequestOptions): Result<PaymentLink>;
  /** Throws LINK_INACTIVE (410) once the merchant switches the link off. */
  pay(id: string, params: { source: string; from?: string }, options?: RequestOptions): Result<LinkPayment>;
}

export interface AnchorsResource {
  list(params?: NetworkParams, options?: RequestOptions): Result<{ network: NetworkName; anchors: AnchorListing[] }>;
}

export interface CashoutsResource {
  challenge(params: CashoutChallengeParams, options?: RequestOptions): Result<CashoutChallenge>;
  create(params: CashoutCreateParams, options?: RequestOptions): Result<CreatedCashout>;
  retrieve(id: string, options?: RequestOptions): Result<Cashout>;
  /** Needs a secret key. */
  list(params?: { limit?: number; startingAfter?: string }, options?: RequestOptions): Result<Page<Cashout>>;
  /** Throws CASHOUT_NOT_READY (409) until the anchor is waiting for the payment. */
  transaction(id: string, params?: { from?: string }, options?: RequestOptions): Result<CashoutTransaction>;
}

export interface FaucetResource {
  request(params: FaucetParams, options?: RequestOptions): Result<FaucetDrip>;
}

// ---------------------------------------------------------------------------
// Rate locks (testnet only)
// ---------------------------------------------------------------------------

/** buy_usd: the business will pay in US dollars later. sell_usd: it will be paid in US dollars. */
export type HedgeSide = 'buy_usd' | 'sell_usd';
export type HedgeStatus = 'open' | 'matured' | 'settled' | 'voided';

export interface HedgeMarket {
  currency: string;
  name: string;
  /** Units of the currency per US dollar, from the oracle; null without a fresh price. */
  spot: string | null;
  spotAt: string | null;
  carryPercent: string;
  spreadPercent: string;
  minAmount: string;
  maxAmount: string;
  /** Whether the pool takes new rate locks in this currency. */
  active: boolean;
  forwards: Array<{ tenor: string; forward: string; buyUsd: string; sellUsd: string }>;
}

export interface HedgeMarkets {
  network: 'testnet';
  contract: string;
  settlementAsset: { code: 'USDC'; contract: string };
  oracle: { contract: string; name: string; resolutionSec: number };
  /** heldForOwners: settled amounts owners couldn't receive yet, waiting for a claim. */
  pool: { available: string; reserved: string; collateral: string; heldForOwners: string };
  limits: { minTenor: string; maxTenor: string; minCapPercent: string; maxCapPercent: string; settleWithinHours: number };
  markets: HedgeMarket[];
}

export interface HedgeQuoteParams extends NetworkParams {
  currency: string;
  side: HedgeSide;
  /** US dollars, as a decimal string. */
  amount: string;
  /** "15m", "12h" or "30d". */
  tenor: string;
  /** Margin as a percent of the amount: the most either side can gain or lose. */
  capPercent: string | number;
}

export interface HedgeQuote {
  network: 'testnet';
  contract: string;
  currency: string;
  currencyName: string;
  side: HedgeSide;
  amount: string;
  tenor: string;
  capPercent: string;
  spot: string;
  spotAt: string;
  forward: string;
  /** The rate the contract would lock, units of the currency per US dollar. */
  rate: string;
  margin: string;
  maxPayout: string;
  maturesAt: string;
  settleBy: string;
  scenarios: Array<{ rateMove: string; fixing: string; payout: string }>;
}

export interface HedgeCreateParams extends HedgeQuoteParams {
  /** The business's Stellar account (G…), which signs and puts up the margin. */
  account: string;
  /** How far the rate may move between this call and the signature, 0 to 3. Default 0.5. */
  maxSlippagePercent?: string | number;
}

export interface HedgeTransaction extends HedgeQuote {
  account: string;
  /** The worst rate the contract will accept when the transaction lands. */
  limit: string;
  xdr: string;
  networkPassphrase: string;
  submit: string;
}

export interface Hedge {
  id: string;
  network: 'testnet';
  contract: string;
  owner: string;
  currency: string;
  currencyName: string;
  side: HedgeSide;
  amount: string;
  spot: string;
  rate: string;
  margin: string;
  openedAt: string;
  maturesAt: string;
  settleBy: string;
  status: HedgeStatus;
  fixing: string | null;
  /** When the oracle recorded the fixing: the maturity, or the first record after it if that one was missing. */
  fixedAt: string | null;
  /** What the business received (positive) or paid (negative) beyond its margin, once closed. */
  payout: string | null;
  received: string | null;
  /** While open: what would settle at today's rate. */
  mark: { rate: string; payout: string } | null;
}

export interface HedgeSettlement {
  id: string;
  network: 'testnet';
  account: string;
  xdr: string;
  networkPassphrase: string;
  submit: string;
}

export interface HedgesResource {
  markets(params?: NetworkParams, options?: RequestOptions): Result<HedgeMarkets>;
  quote(params: HedgeQuoteParams, options?: RequestOptions): Result<HedgeQuote>;
  /** Throws INSUFFICIENT_BALANCE (422) when the account can't put up the margin, RATE_MOVED (409) via the contract. */
  create(params: HedgeCreateParams, options?: RequestOptions): Result<HedgeTransaction>;
  /** `claimable` is USDC the contract holds for the account after a settlement couldn't deliver it. */
  list(params: NetworkParams & { account: string }, options?: RequestOptions): Result<{ network: 'testnet'; account: string; claimable: string; hedges: Hedge[] }>;
  retrieve(id: string, params?: NetworkParams, options?: RequestOptions): Result<Hedge>;
  /** Throws HEDGE_NOT_MATURED or HEDGE_CLOSED (409). */
  settle(id: string, params: NetworkParams & { account: string }, options?: RequestOptions): Result<HedgeSettlement>;
  /** Throws NOTHING_TO_CLAIM (409) when nothing is held for the account. */
  claim(params: NetworkParams & { account: string }, options?: RequestOptions): Result<HedgeClaim>;
}

export interface HedgeClaim {
  network: 'testnet';
  account: string;
  /** USDC held for the account. */
  amount: string;
  xdr: string;
  networkPassphrase: string;
  submit: string;
}

export type SwapPoolStatus = 'open' | 'paused' | 'stale' | 'breaker' | 'no_price';

export interface SwapFlow {
  /** Most net USDC that may move in either direction in the window, as a decimal string. */
  limit: string;
  /** Net USDC into the pool so far this window (negative when more went out). */
  net: string;
  /** USDC that may still come in (people buying the currency) and go out (people selling it). */
  dollarsInLeft: string;
  dollarsOutLeft: string;
  resetsAt: string;
}

export interface SwapPool {
  currency: string;
  name: string;
  contract: string;
  /** The coin the pool trades against USDC; `simulated` marks a Pappus test asset. */
  asset: { code: string; issuer: string | null; contract: string | null; simulated: boolean };
  status: SwapPoolStatus;
  statusText: string;
  /** Units of the currency per US dollar, from the oracle; null without a price. */
  rate: string | null;
  rateAt: string | null;
  spreadPercent: string;
  /** Whether the weekend spread applies (Friday 21:00 to Sunday 21:00 UTC). */
  weekend: boolean;
  /** What a dollar buys, and what one costs, in the currency, after the spread. */
  dollarBuys: string | null;
  dollarCosts: string | null;
  reserves: Record<string, string>;
  limits: { window: SwapFlow; day: SwapFlow };
  breakers: { maxAgeSec: number; maxJumpPercent: string; weekdaySpreadPercent: string; weekendSpreadPercent: string };
}

export interface SwapMarkets {
  network: 'testnet';
  oracle: { contract: string; name: string; resolutionSec: number };
  settlementAsset: { code: 'USDC'; contract: string };
  /** The FX Router: swaps between two pool currencies, and swaps that pay another account, run through it in one transaction. */
  router: { contract: string; name: string } | null;
  pools: SwapPool[];
}

export interface SwapQuoteParams extends NetworkParams {
  /** "USDC" or a pool's currency code; buy is another. Two pool currencies swap through USDC. */
  sell: string;
  buy: string;
  /** Of the asset sold, as a decimal string. Give this or buyAmount. */
  amount?: string;
  /** Instead of amount: exactly how much of the asset bought, as for an invoice. */
  buyAmount?: string;
  /**
   * Where it may fill. "best" (the default) takes the Stellar order book when it gives more than the
   * FX Pools (or, buying exactly, costs less), or when they can't fill, and never on worse terms.
   */
  venue?: 'best' | SwapVenue;
}

/** The FX Pools (through the router between currencies), or the Stellar order book. */
export type SwapVenue = 'fx_pool' | 'stellar_dex';

/** What one venue gives for the amount sold, or, buying exactly, charges for the amount bought. */
export interface SwapVenueFigure {
  /** The coin `amount` is in: what's bought, or buying exactly, what's sold. */
  asset: string;
  amount: string | null;
  available: boolean;
  /** Why it can't fill, when it can't. */
  reason?: string;
}

/** One pool's part of a swap. */
export interface SwapLeg {
  pool: string;
  sell: { asset: string; amount: string };
  buy: { asset: string; amount: string };
  /** The oracle's rate, units of the pool's currency per US dollar. */
  rate: string;
  rateAt: string;
  spreadPercent: string;
  fee: { asset: string; amount: string };
}

export interface SwapQuote {
  network: 'testnet';
  /** The side the request fixed: "sell" (amount) or "buy" (buyAmount). */
  exact: 'sell' | 'buy';
  /** Where it fills. */
  venue: SwapVenue;
  /** The contract the transaction calls: the pool, or the FX Router between currencies or to pay another account. Null on the order book. */
  contract: string | null;
  sell: { asset: string; amount: string };
  buy: { asset: string; amount: string };
  /**
   * The oracle's rate in `rateUnit`: units of the currency per US dollar against USDC, or units of
   * the coin bought per unit sold between two currencies.
   */
  rate: string;
  /** "ARS per USDC", or "ARS per BRL". */
  rateUnit: string;
  /** The older oracle rate the swap uses. */
  rateAt: string;
  /** The pools' spread (between two currencies, both added together); null on the order book. */
  spreadPercent: string | null;
  /** What the swap gives up against the oracle's rate. */
  fee: { asset: string; amount: string };
  /** The rate this swap gets, in `rateUnit`. */
  effectiveRate: string;
  weekend: boolean;
  simulated: boolean;
  /** Between two currencies: the USDC that passes from the first pool to the second. */
  via?: { asset: 'USDC'; amount: string };
  /** Each pool's leg: one against USDC, two between currencies. Empty on the order book. */
  route: SwapLeg[];
  /** On the order book: the asset codes the path payment passes through. */
  path?: string[];
  /** What each venue gives; the pools' figure is the floor the order book must meet. stellarDex is null with venue "fx_pool". */
  compared: { fxPool: SwapVenueFigure; stellarDex: SwapVenueFigure | null };
}

export interface SwapCreateParams extends SwapQuoteParams {
  /** The trader's Stellar account (G…), which signs and pays. */
  account: string;
  /** Who receives what's bought, if not the account: pay a supplier in its currency. It needs a trustline for it. */
  to?: string;
  /** How much less than quoted the swap may give, 0 to 3. Default 0.5. */
  maxSlippagePercent?: string | number;
}

export interface SwapTransaction extends SwapQuote {
  account: string;
  to?: string;
  /** The least the transaction accepts when it lands; on the order book never below the pools' price. Buying exactly, all of it. */
  minReceived: { asset: string; amount: string };
  /** Buying exactly: the most it may spend, never more than the pools charge. */
  maxSent?: { asset: string; amount: string };
  xdr: string;
  networkPassphrase: string;
  submit: string;
}

export interface SwapsResource {
  markets(params?: NetworkParams, options?: RequestOptions): Result<SwapMarkets>;
  /** Throws POOL_CLOSED, BREAKER_OPEN or PRICE_STALE (503), INSUFFICIENT_LIQUIDITY or TRADING_LIMIT (409). */
  quote(params: SwapQuoteParams, options?: RequestOptions): Result<SwapQuote>;
  /**
   * Throws TRUSTLINE_REQUIRED (409) when the account can't hold what it buys: details.xdr is an unsigned
   * trustline to sign and submit first. INSUFFICIENT_BALANCE (422) when it can't pay;
   * DESTINATION_NO_TRUSTLINE or DESTINATION_NOT_FOUND (422) when `to` can't be paid.
   */
  create(params: SwapCreateParams, options?: RequestOptions): Result<SwapTransaction>;
}

export type ComponentState = 'operational' | 'degraded' | 'down';

export interface ServiceStatus {
  state: ComponentState;
  checkedAt: string;
  components: Array<{ id: string; name: string; group: 'Pappus' | 'Stellar' | 'Prices'; state: ComponentState; detail: string; latencyMs: number | null }>;
}

export interface StatusResource {
  get(options?: RequestOptions): Result<ServiceStatus>;
}

export interface SimulationsResource {
  get(options?: RequestOptions): Result<Simulation>;
  setMarket(params: SetMarketParams, options?: RequestOptions): Result<MarketSet>;
  runRemittance(params: RemittanceParams, options?: RequestOptions): Result<Remittance>;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export declare class Pappus {
  constructor(options?: PappusOptions);

  readonly network: NetworkName;
  readonly baseUrl: string;
  readonly maxRetries: number;
  readonly timeoutMs: number;

  readonly quotes: QuotesResource;
  readonly payments: PaymentsResource;
  readonly events: EventsResource;
  readonly transactions: TransactionsResource;
  readonly pairs: PairsResource;
  readonly corridors: CorridorsResource;
  readonly pulse: PulseResource;
  readonly proof: ProofResource;
  readonly accounts: AccountsResource;
  readonly deposits: DepositsResource;
  readonly paymentLinks: PaymentLinksResource;
  readonly anchors: AnchorsResource;
  readonly cashouts: CashoutsResource;
  readonly faucet: FaucetResource;
  readonly grants: GrantsResource;
  /** Rate locks: cash-settled FX forwards against the US dollar. Testnet only. */
  readonly hedges: HedgesResource;
  /** Swaps at the oracle's rate through the FX Pool contracts, and between currencies through the FX Router. Testnet only. */
  readonly swaps: SwapsResource;
  readonly status: StatusResource;
  readonly simulations: SimulationsResource;

  /**
   * quote -> payment from the quote id -> signer.signTransaction -> submit -> wait.
   * Throws NO_SAFE_ROUTE / NO_ROUTE / NO_REFERENCE (details: RefusalDetails) when the quote is refused.
   */
  pay(params: PayParams): Promise<PayResult>;

  /** Any endpoint, with the SDK's headers, retries and error mapping. */
  request<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown, options?: LowLevelRequestOptions): Promise<T>;
}

export default Pappus;
