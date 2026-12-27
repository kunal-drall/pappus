// The OpenAPI spec at /openapi.json must describe the API as it is: every route
// and no others, every $ref resolvable, and real responses valid against it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { routeList, startServer } from '../src/server.ts';

type Schema = Record<string, unknown>;
const spec = JSON.parse(readFileSync(new URL('../web/openapi.json', import.meta.url), 'utf8')) as {
  openapi: string;
  paths: Record<string, Record<string, { operationId?: string; responses: Record<string, { content?: Record<string, { schema: Schema }> }> }>>;
  components: { schemas: Record<string, Schema> };
};

const resolve = (ref: string): Schema =>
  ref
    .slice(2)
    .split('/')
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], spec) as Schema;

const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/** A small JSON Schema subset: enough for this spec. */
function validate(schema: Schema, value: unknown, at: string, errs: string[]) {
  if (typeof schema.$ref === 'string') validate(resolve(schema.$ref), value, at, errs);
  if (schema.type) {
    const types = ([] as unknown[]).concat(schema.type);
    const t = typeOf(value);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) errs.push(`${at}: ${t} is not ${types.join('|')}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errs.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === 'string' && typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
    errs.push(`${at}: "${value.slice(0, 40)}" fails ${schema.pattern}`);
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) if (!(key in obj)) errs.push(`${at}: missing ${key}`);
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) validate(props[key], v, `${at}.${key}`, errs);
      else if (schema.additionalProperties === false) errs.push(`${at}: unexpected ${key}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validate(schema.additionalProperties as Schema, v, `${at}.${key}`, errs);
      }
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => validate(schema.items as Schema, v, `${at}[${i}]`, errs));
  for (const [key, need] of [['oneOf', 1], ['anyOf', 0]] as const) {
    const options = schema[key] as Schema[] | undefined;
    if (!options) continue;
    const passing = options.filter((s) => {
      const e: string[] = [];
      validate(s, value, at, e);
      return e.length === 0;
    }).length;
    if (need === 1 ? passing !== 1 : passing === 0) errs.push(`${at}: matches ${passing} of ${key}`);
  }
}

function responseSchema(path: string, method: string, status: number): Schema {
  const responses = spec.paths[path][method].responses;
  let r = responses[String(status)] ?? responses.default;
  if (typeof (r as Schema).$ref === 'string') r = resolve((r as Schema).$ref as string) as typeof r;
  const schema = r?.content?.['application/json']?.schema;
  assert.ok(schema, `${method.toUpperCase()} ${path} documents no JSON body for ${status}`);
  return schema;
}

async function conforms(path: string, method: string, res: Response) {
  const errs: string[] = [];
  validate(responseSchema(path, method, res.status), await res.json(), `${method.toUpperCase()} ${path} ${res.status}`, errs);
  assert.deepEqual(errs, []);
}

let base = '';
let close: () => void = () => {};
before(async () => {
  const server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

test('the spec lists every route, and only those', () => {
  const documented = Object.entries(spec.paths).flatMap(([path, ops]) =>
    Object.keys(ops)
      .filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
      .map((m) => `${m.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`),
  );
  assert.deepEqual([...documented].sort(), [...routeList()].sort());
});

test('every $ref resolves and every operation has a unique id', () => {
  const ids = new Set<string>();
  const walk = (node: unknown, at: string) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${at}/${i}`));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') assert.ok(resolve(v) !== undefined, `unresolved ${v} at ${at}`);
      walk(v, `${at}/${k}`);
    }
  };
  walk(spec, '');
  for (const ops of Object.values(spec.paths)) {
    for (const op of Object.values(ops)) {
      if (!op.operationId) continue;
      assert.ok(!ids.has(op.operationId), `duplicate operationId ${op.operationId}`);
      ids.add(op.operationId);
    }
  }
  assert.equal(spec.openapi, '3.1.0');
});

test('real responses match the spec', async () => {
  await conforms('/health', 'get', await fetch(`${base}/health`));
  await conforms('/v1/pairs', 'get', await fetch(`${base}/v1/pairs?network=mainnet`));
  await conforms('/v1/pairs', 'get', await fetch(`${base}/v1/pairs?network=testnet`));
  await conforms('/v1/quotes', 'post', await fetch(`${base}/v1/quotes`, { method: 'POST', body: '[1]' }));
  await conforms(
    '/v1/payments',
    'post',
    await fetch(`${base}/v1/payments`, { method: 'POST', body: JSON.stringify({ quoteId: 'q1.bad.bad' }) }),
  );
});

test('rate-lock responses match the spec', async () => {
  // The chain is stood in for: a market, a quote, a balance and two hedges.
  process.env.PAPPUS_TESTNET_HEDGE ??= 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
  const { chain } = await import('../src/hedge.ts');
  const saved = { ...chain };
  const ONE = 10n ** 14n;
  const USDC = 10_000_000n;
  const now = Math.floor(Date.now() / 1000);
  const owner = 'GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI';
  const hedge = (id: bigint, status: string, maturity: number) => ({
    id, owner, currency: 'ARS', side: ['SellUsd'], notional: 500n * USDC, spot: 1_600n * ONE, rate: 1_590n * ONE, margin: 50n * USDC,
    opened_at: BigInt(now - 900), maturity: BigInt(maturity), status: [status], fixing: status === 'Settled' ? 1_500n * ONE : 0n, payout: status === 'Settled' ? 30n * USDC : 0n,
  });
  chain.read = (async (_net: unknown, _c: string, method: string) =>
    ({
      pool: { free: 250n * USDC, reserved: 50n * USDC, collateral: 50n * USDC },
      lastprice: { price: ONE / 1_600n, timestamp: BigInt(now - 60) },
      quote: { spot: 1_600n * ONE, spot_at: BigInt(now - 60), forward: 1_640n * ONE, rate: 1_648n * ONE, margin: 100n * USDC, maturity: BigInt(now + 900) },
      balance: 1_000n * USDC,
      hedge: hedge(4n, 'Open', now - 600),
      hedges_of: [hedge(4n, 'Open', now + 600), hedge(2n, 'Settled', now - 9_000)],
    })[method]) as typeof chain.read;
  chain.prepare = (async () => ({ toXDR: () => 'AAAA' })) as unknown as typeof chain.prepare;
  try {
    const terms = { currency: 'ARS', side: 'buy_usd', amount: '1000', tenor: '15m', capPercent: 10 };
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });
    await conforms('/v1/hedges/markets', 'get', await fetch(`${base}/v1/hedges/markets`));
    await conforms('/v1/hedges/quote', 'post', await post('/v1/hedges/quote', terms));
    await conforms('/v1/hedges/quote', 'post', await post('/v1/hedges/quote', { ...terms, tenor: '5m' }));
    await conforms('/v1/hedges', 'post', await post('/v1/hedges', { ...terms, account: owner }));
    await conforms('/v1/hedges', 'get', await fetch(`${base}/v1/hedges?account=${owner}`));
    await conforms('/v1/hedges/{id}', 'get', await fetch(`${base}/v1/hedges/hg_4`));
    await conforms('/v1/hedges/{id}/settle', 'post', await post('/v1/hedges/hg_4/settle', { account: owner }));
  } finally {
    Object.assign(chain, saved);
  }
});

test('the spec is served', async () => {
  const res = await fetch(`${base}/openapi.json`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /json/);
  assert.equal(((await res.json()) as { openapi: string }).openapi, '3.1.0');
});
