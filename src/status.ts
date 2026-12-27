// Live status of Pappus and the services it depends on, for /status and monitors.
// Each check has its own time limit, and the whole answer is cached for 30 seconds so
// a busy status page doesn't become load on Stellar.

import { network, type NetworkName } from './config.ts';
import { getReference } from './oracle.ts';
import { get, latestSnapshot } from './db.ts';
import { rpcServer } from './soroban.ts';

export type ComponentState = 'operational' | 'degraded' | 'down';

export interface Component {
  id: string;
  name: string;
  group: 'Pappus' | 'Stellar' | 'Prices';
  state: ComponentState;
  /** One line on what was measured. */
  detail: string;
  latencyMs: number | null;
}

const TIMEOUT_MS = 4000;
const CACHE_MS = 30_000;

function withTimeout<T>(work: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms);
    }),
  ]);
}

async function measure(
  base: Omit<Component, 'state' | 'detail' | 'latencyMs'>,
  check: () => Promise<{ state: ComponentState; detail: string }>,
): Promise<Component> {
  const started = performance.now();
  try {
    const { state, detail } = await withTimeout(check());
    return { ...base, state, detail, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ...base, state: 'down', detail: (error as Error).message, latencyMs: null };
  }
}

const ago = (sec: number) => (sec < 90 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`);

function horizon(name: NetworkName) {
  const net = network(name);
  return measure({ id: `horizon-${name}`, name: `Horizon, ${name}`, group: 'Stellar' }, async () => {
    const res = await fetch(new URL('/ledgers?order=desc&limit=1', net.horizonUrl), { headers: { accept: 'application/json' } });
    if (!res.ok) return { state: 'down', detail: `HTTP ${res.status}` };
    const body = (await res.json()) as { _embedded?: { records?: Array<{ sequence: number; closed_at: string }> } };
    const latest = body._embedded?.records?.[0];
    if (!latest) return { state: 'degraded', detail: 'no ledgers in the answer' };
    const age = (Date.now() - Date.parse(latest.closed_at)) / 1000;
    // Ledgers close about every 5 seconds; a minute behind means Horizon is lagging.
    return { state: age > 60 ? 'degraded' : 'operational', detail: `ledger ${latest.sequence}, closed ${ago(age)} ago` };
  });
}

function sorobanRpc(name: NetworkName) {
  const net = network(name);
  return measure({ id: `rpc-${name}`, name: `Soroban RPC, ${name}`, group: 'Stellar' }, async () => {
    const health = await rpcServer(net).getHealth();
    return { state: health.status === 'healthy' ? 'operational' : 'degraded', detail: `${health.status}, ledger ${health.latestLedger}` };
  });
}

function oracle() {
  const net = network('mainnet');
  return measure({ id: 'oracle', name: 'Reflector oracles, USDC/EURC', group: 'Prices' }, async () => {
    const result = await getReference(net, net.stablecoins.USDC, net.stablecoins.EURC);
    const fresh = result.feeds.filter((f) => f.rate !== null && f.timestamp && Date.now() / 1000 - f.timestamp <= result.policy.maxAgeSec);
    const oldest = result.reference ? Date.now() / 1000 - result.reference.oldestTimestamp : null;
    if (!result.reference) return { state: 'down', detail: result.error?.message ?? 'no reference price' };
    const state: ComponentState = fresh.length < result.feeds.length ? 'degraded' : 'operational';
    return { state, detail: `${fresh.length} of ${result.feeds.length} feeds fresh, oldest ${ago(oldest ?? 0)}` };
  });
}

function database() {
  return measure({ id: 'database', name: 'Console and API keys', group: 'Pappus' }, async () => {
    get('SELECT 1 AS ok');
    const snap = latestSnapshot();
    if (!snap) {
      // In memory (tests, local runs) there is nothing to back up; on disk the first copy lands a minute after start.
      const late = process.uptime() > 2 * 3600 && process.env.PAPPUS_DB_PATH !== ':memory:';
      return late ? { state: 'degraded', detail: 'reading and writing, no daily backup yet' } : { state: 'operational', detail: 'reading and writing' };
    }
    const hours = Math.floor((Date.now() - snap.at) / 3_600_000);
    const age = hours < 1 ? 'under an hour ago' : `${hours} h ago`;
    return hours > 48
      ? { state: 'degraded', detail: `reading and writing, last backup ${age}` }
      : { state: 'operational', detail: `reading and writing, backed up ${age}` };
  });
}

function webhookQueue() {
  return measure({ id: 'webhooks', name: 'Webhook delivery', group: 'Pappus' }, async () => {
    // Deliveries due more than five minutes ago and still waiting mean the worker is stuck.
    const late = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending' AND attempts = 0 AND next_attempt_at < ?",
      Date.now() - 5 * 60_000,
    )?.n ?? 0;
    return late
      ? { state: 'degraded', detail: `${late} ${late === 1 ? 'delivery is' : 'deliveries are'} late` }
      : { state: 'operational', detail: 'sending on time' };
  });
}

let cache: { at: number; body: Promise<StatusBody> } | null = null;

export interface StatusBody {
  state: ComponentState;
  checkedAt: string;
  components: Component[];
}

async function check(): Promise<StatusBody> {
  // Our own checks first, so their timings aren't the time spent starting the network calls.
  const own = [
    await measure({ id: 'api', name: 'API', group: 'Pappus' }, async () => ({ state: 'operational', detail: 'answering' })),
    await database(),
    await webhookQueue(),
  ];
  const upstream = await Promise.all([
    horizon('mainnet'),
    horizon('testnet'),
    sorobanRpc('mainnet'),
    sorobanRpc('testnet'),
    oracle(),
  ]);
  const components = [...own, ...upstream];
  // Pappus itself sets the headline; a slow upstream makes it degraded, never down.
  const state: ComponentState = own.some((c) => c.state === 'down')
    ? 'down'
    : components.some((c) => c.state !== 'operational')
      ? 'degraded'
      : 'operational';
  return { state, checkedAt: new Date().toISOString(), components };
}

export function getStatus(now = Date.now()): Promise<StatusBody> {
  if (!cache || now - cache.at > CACHE_MS) cache = { at: now, body: check() };
  return cache.body;
}
