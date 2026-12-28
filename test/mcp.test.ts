// MCP endpoint behaviour that needs no network: version negotiation, JSON-RPC errors,
// tool schemas and tool calls. fetch is stubbed: a test that expects to stay offline
// checks that nothing was fetched, and the two success paths get canned Horizon replies.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { MODERN_VERSION, SUPPORTED_VERSIONS, handleMcp, quoteSummary, sep7Uri } from '../src/mcp.ts';
import { network } from '../src/config.ts';
import { signQuote } from '../src/tokens.ts';

// Response shapes are checked field by field below.
type Loose = any;
interface Rpc {
  jsonrpc: string;
  id?: string | number;
  result?: Loose;
  error?: { code: number; message: string; data?: Loose };
}

const realFetch = globalThis.fetch;
let fetched: string[] = [];
/** Canned Horizon replies for one test: a JSON body, null for 404, undefined to refuse. */
let horizon: ((url: URL) => unknown) | null = null;

before(() => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    fetched.push(url.pathname);
    const body = horizon?.(url);
    if (body === undefined) throw new Error(`network is disabled in tests: ${url}`);
    return new Response(JSON.stringify(body), { status: body === null ? 404 : 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  fetched = [];
  horizon = null;
});

const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** A 2026-07-28 request: version in _meta, mirrored in headers (mixed case on purpose). */
async function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, meta: Record<string, unknown> = META) {
  const base: Record<string, string> = { 'MCP-Protocol-Version': String(meta['io.modelcontextprotocol/protocolVersion']), 'Mcp-Method': method };
  if (method === 'tools/call') base['Mcp-Name'] = String(params.name);
  const r = await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }), { ...base, ...headers });
  return { status: r.status, body: r.body as Rpc, headers: r.headers ?? {} };
}

/** A request from a client that opened with initialize: version only in the header. */
async function legacy(method: string, params?: Record<string, unknown>, version: string | null = '2025-06-18') {
  const r = await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 7, method, ...(params ? { params } : {}) }), version ? { 'mcp-protocol-version': version } : {});
  return { status: r.status, body: r.body as Rpc, headers: r.headers ?? {} };
}

const call = (name: string, args: Record<string, unknown>) => modern('tools/call', { name, arguments: args });

/** The error code in a tool error result (the JSON after the summary). */
function toolErrorCode(result: Loose): string {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  const text = result.content[0].text as string;
  return JSON.parse(text.slice(text.indexOf('\n\n{') + 2)).error.code;
}

const TOOL_NAMES = [
  'get_quote',
  'list_corridors',
  'get_market_pulse',
  'build_payment',
  'get_transaction',
  'get_agent_limits',
  'simulate_remittance',
  'set_simulator_market',
  'create_payment_link',
  'list_payment_links',
  'get_payment_link',
  'update_payment_link',
  'pay_payment_link',
  'list_cashout_anchors',
  'get_cashout',
  'build_cashout_payment',
  'quote_rate_lock',
  'build_rate_lock',
  'list_rate_locks',
  'build_rate_lock_settlement',
  'swap_markets',
  'quote_swap',
  'build_swap',
];

test('initialize echoes a supported version and otherwise offers the newest handshake version', async () => {
  const cases: Array<[string, string]> = [
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2025-03-26'],
    ['2024-11-05', '2025-11-25'],
    [MODERN_VERSION, '2025-11-25'], // 2026-07-28 has no initialize
  ];
  for (const [asked, expected] of cases) {
    const r = await handleMcp(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      {},
    );
    assert.equal(r.status, 200, asked);
    const result = (r.body as Rpc).result;
    assert.equal(result.protocolVersion, expected, asked);
    assert.equal(result.serverInfo.name, 'pappus');
    assert.equal(result.serverInfo.title, 'Pappus');
    assert.match(result.serverInfo.version, /^\d+\.\d+\.\d+/);
    assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    assert.match(result.instructions, /unsigned/);
    assert.match(result.instructions, /smaller amount/);
    assert.equal(result.resultType, undefined, 'legacy results carry no resultType');
  }
  const bad = await handleMcp({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, {});
  assert.equal((bad.body as Rpc).error?.code, -32602);
});

test('a legacy client works after initialize without any session id', async () => {
  const init = await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }), {});
  assert.equal(init.status, 200);
  assert.equal(Object.keys(init.headers ?? {}).some((h) => h.toLowerCase() === 'mcp-session-id'), false);
  const initialized = await handleMcp(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), { 'mcp-protocol-version': '2025-06-18' });
  assert.equal(initialized.status, 202);
  const list = await legacy('tools/list');
  assert.equal(list.status, 200);
  assert.equal(list.body.result.tools.length, TOOL_NAMES.length);
  // No header at all is 2025-03-26.
  assert.equal((await legacy('tools/list', undefined, null)).status, 200);
});

test('server/discover lists the supported versions and identifies the server', async () => {
  const { status, body } = await modern('server/discover');
  assert.equal(status, 200);
  assert.equal(body.id, 1);
  const r = body.result;
  assert.equal(r.resultType, 'complete');
  assert.deepEqual(r.supportedVersions, SUPPORTED_VERSIONS);
  assert.deepEqual(r.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
  assert.deepEqual(r.capabilities, { tools: { listChanged: false } });
  assert.equal(typeof r.ttlMs, 'number');
  assert.equal(r.cacheScope, 'public');
  assert.match(r.instructions, /sign/);
  assert.equal(r._meta['io.modelcontextprotocol/serverInfo'].name, 'pappus');
});

test('an unsupported protocol version is refused with the supported list', async () => {
  const meta = { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' };
  const r = await modern('tools/list', {}, {}, meta);
  assert.equal(r.status, 400);
  assert.equal(r.body.error?.code, -32022);
  assert.deepEqual(r.body.error?.data, { supported: SUPPORTED_VERSIONS, requested: '1900-01-01' });

  const old = await legacy('tools/list', undefined, '2024-01-01');
  assert.equal(old.status, 400);
  assert.equal(old.body.error?.code, -32022);
});

test('2026-07-28 requests mirror the body in headers and carry the required _meta', async () => {
  const wrongMethod = await modern('tools/list', {}, { 'Mcp-Method': 'tools/call' });
  assert.equal(wrongMethod.status, 400);
  assert.equal(wrongMethod.body.error?.code, -32020);

  const wrongName = await modern('tools/call', { name: 'get_quote', arguments: {} }, { 'Mcp-Name': 'build_payment' });
  assert.equal(wrongName.body.error?.code, -32020);

  const wrongVersion = await modern('tools/list', {}, { 'MCP-Protocol-Version': '2025-06-18' });
  assert.equal(wrongVersion.body.error?.code, -32020);

  const noName = await handleMcp(
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_quote', arguments: {}, _meta: META } }),
    { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call' },
  );
  assert.equal(noName.status, 400);
  assert.equal((noName.body as Rpc).error?.code, -32020);
  assert.equal((noName.body as Rpc).id, 3);

  // A base64-encoded Mcp-Name matches once decoded.
  const encoded = await modern('tools/call', { name: 'get_quote', arguments: { from: 'USDC', to: 'USDC', amount: '1' } }, {
    'Mcp-Name': `=?base64?${Buffer.from('get_quote').toString('base64')}?=`,
  });
  assert.equal(encoded.status, 200);
  assert.equal(toolErrorCode(encoded.body.result), 'SAME_ASSET');

  const { 'io.modelcontextprotocol/clientCapabilities': _, ...withoutCapabilities } = META;
  const noCapabilities = await modern('tools/list', {}, {}, withoutCapabilities);
  assert.equal(noCapabilities.status, 400);
  assert.equal(noCapabilities.body.error?.code, -32602);

  const noMeta = await legacy('tools/list', {}, MODERN_VERSION);
  assert.equal(noMeta.status, 400);
  assert.equal(noMeta.body.error?.code, -32602);
});

test('notifications and client responses get 202 with no body', async () => {
  const messages = [
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'user' } },
    { jsonrpc: '2.0', id: 5, result: {} },
  ];
  for (const message of messages) {
    const r = await handleMcp(JSON.stringify(message), { 'mcp-protocol-version': '2025-11-25' });
    assert.equal(r.status, 202);
    assert.equal(r.body, null);
  }
});

test('tools/list returns every tool with a strict, documented schema', async () => {
  const { status, body } = await modern('tools/list');
  assert.equal(status, 200);
  const r = body.result;
  assert.equal(r.resultType, 'complete');
  assert.equal(typeof r.ttlMs, 'number');
  assert.equal(r.cacheScope, 'public');
  assert.equal(r._meta['io.modelcontextprotocol/serverInfo'].title, 'Pappus');
  assert.deepEqual(r.tools.map((t: Loose) => t.name), TOOL_NAMES);

  for (const tool of r.tools as Loose[]) {
    assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/);
    assert.ok(tool.title, tool.name);
    assert.ok(tool.description.length > 150, `${tool.name} needs a description a model can choose by`);
    const input = tool.inputSchema;
    assert.equal(input.type, 'object', tool.name);
    assert.equal(input.additionalProperties, false, tool.name);
    for (const [key, prop] of Object.entries(input.properties as Record<string, Loose>)) {
      assert.ok(['string', 'integer', 'boolean'].includes(prop.type), `${tool.name}.${key} type`);
      assert.ok(typeof prop.description === 'string' && prop.description.length > 10, `${tool.name}.${key} description`);
    }
    for (const key of input.required ?? []) assert.ok(key in input.properties, `${tool.name} requires unknown ${key}`);
    const output = tool.outputSchema;
    assert.equal(output.type, 'object', tool.name);
    for (const key of output.required) assert.ok(key in output.properties, `${tool.name} output requires unknown ${key}`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.${hint}`);
    }
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
  }

  const byName = new Map((r.tools as Loose[]).map((t) => [t.name, t]));
  const readOnly = ['get_quote', 'list_corridors', 'get_market_pulse', 'build_payment', 'get_transaction', 'get_agent_limits'];
  readOnly.push('list_payment_links', 'get_payment_link', 'pay_payment_link', 'list_cashout_anchors', 'get_cashout', 'build_cashout_payment');
  for (const name of readOnly) {
    assert.equal(byName.get(name).annotations.readOnlyHint, true, name);
    assert.equal(byName.get(name).annotations.destructiveHint, false, name);
  }
  assert.equal(byName.get('simulate_remittance').annotations.readOnlyHint, false);
  assert.equal(byName.get('set_simulator_market').annotations.destructiveHint, true);
  assert.equal(byName.get('create_payment_link').annotations.readOnlyHint, false);
  assert.equal(byName.get('update_payment_link').annotations.destructiveHint, true);
  for (const name of ['create_payment_link', 'list_payment_links', 'update_payment_link']) assert.match(byName.get(name).description, /Needs (a|the owning workspace's) secret key/);
  assert.deepEqual(byName.get('get_quote').inputSchema.required, ['from', 'to', 'amount']);
  assert.deepEqual(byName.get('build_payment').inputSchema.required, ['source']);
  assert.deepEqual(byName.get('get_market_pulse').inputSchema.properties, {});
  for (const name of ['simulate_remittance', 'set_simulator_market']) assert.match(byName.get(name).description, /^Testnet demo/);

  // Nothing the relayer pays for is a tool.
  for (const name of TOOL_NAMES) assert.doesNotMatch(name, /account|faucet|cctp|deposit|submit/);

  const old = await legacy('tools/list', undefined, '2025-03-26');
  assert.equal(old.body.result.resultType, undefined);
  assert.equal(old.body.result.ttlMs, undefined);
  assert.deepEqual(old.body.result.tools, r.tools);

  const cursor = await modern('tools/list', { cursor: 'page-2' });
  assert.equal(cursor.body.error?.code, -32602);
});

test('a tool call with invalid input is a tool error with a code, and stays offline', async () => {
  const same = await call('get_quote', { from: 'USDC', to: 'USDC', amount: '10' });
  assert.equal(same.status, 200);
  assert.equal(toolErrorCode(same.body.result), 'SAME_ASSET');
  assert.match(same.body.result.content[0].text, /^Error SAME_ASSET: from and to must differ/);
  const sameLegacy = await legacy('tools/call', { name: 'get_quote', arguments: { from: 'USDC', to: 'USDC', amount: '10' } });
  assert.equal(toolErrorCode(sameLegacy.body.result), 'SAME_ASSET');

  const source = Keypair.random().publicKey();
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['get_quote', { from: 'USDC', to: 'EURC', amount: '10', slippage: 5 }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'USDC', to: 'EURC', amount: 10 }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'USDC', amount: '10' }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'BTC', to: 'EURC', amount: '10' }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'USDC', to: 'EURC', amount: '10', toleranceBps: 1000 }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'USDC', to: 'EURC', amount: '10', toleranceBps: '50' }, 'INVALID_ARGUMENTS'],
    ['get_quote', { from: 'USDC', to: 'EURC', amount: '1e5' }, 'INVALID_AMOUNT'],
    ['get_quote', { from: 'EURC', to: 'ARS', amount: '10' }, 'UNSUPPORTED_PAIR'],
    ['get_market_pulse', { verbose: 'yes' }, 'INVALID_ARGUMENTS'],
    ['list_corridors', { network: 'devnet' }, 'INVALID_ARGUMENTS'],
    ['build_payment', { from: 'USDC', to: 'EURC', amount: '10', source: 'nope' }, 'INVALID_ACCOUNT'],
    ['build_payment', { source }, 'INVALID_ARGUMENTS'],
    ['build_payment', { quoteId: 'q1.abc.def', amount: '10', source }, 'INVALID_ARGUMENTS'],
    ['build_payment', { quoteId: 'q1.abc.def', source }, 'INVALID_QUOTE'],
    ['build_payment', { from: 'USDC', to: 'EURC', amount: '10', source, memo: 'x'.repeat(40) }, 'INVALID_MEMO'],
    ['get_transaction', { network: 'mainnet', hash: 'xyz' }, 'INVALID_HASH'],
    ['get_transaction', { hash: 'ab'.repeat(32) }, 'INVALID_ARGUMENTS'],
    ['get_agent_limits', { network: 'mainnet', account: 'C', agentKey: '00' }, 'TESTNET_ONLY'],
    ['get_agent_limits', { account: 'nope', agentKey: '00' }, 'INVALID_ACCOUNT'],
    ['simulate_remittance', { corridor: 'BRL', amount: '10' }, 'INVALID_ARGUMENTS'],
    ['set_simulator_market', { corridor: 'ARS', scenario: 'crashed' }, 'INVALID_ARGUMENTS'],
  ];
  for (const [name, args, code] of cases) {
    const r = await call(name, args);
    assert.equal(r.status, 200, `${name} ${JSON.stringify(args)}`);
    assert.equal(toolErrorCode(r.body.result), code, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(fetched, [], 'no request left the process');
});

test('unknown tools and unknown methods are JSON-RPC errors', async () => {
  const unknownTool = await call('create_account', {});
  assert.equal(unknownTool.status, 200);
  assert.equal(unknownTool.body.error?.code, -32602);
  assert.match(unknownTool.body.error?.message ?? '', /Unknown tool: create_account/);

  const noName = await legacy('tools/call', { arguments: {} });
  assert.equal(noName.body.error?.code, -32602);
  const badArguments = await legacy('tools/call', { name: 'get_quote', arguments: ['USDC'] });
  assert.equal(badArguments.body.error?.code, -32602);

  const modernUnknown = await modern('resources/list');
  assert.equal(modernUnknown.status, 404);
  assert.equal(modernUnknown.body.error?.code, -32601);
  const legacyUnknown = await legacy('prompts/list');
  assert.equal(legacyUnknown.status, 200);
  assert.equal(legacyUnknown.body.error?.code, -32601);
  assert.equal(legacyUnknown.body.id, 7);

  // ping exists only before 2026-07-28.
  assert.deepEqual((await legacy('ping')).body, { jsonrpc: '2.0', id: 7, result: {} });
  assert.equal((await modern('ping')).body.error?.code, -32601);
  // server/discover exists only from 2026-07-28.
  assert.equal((await legacy('server/discover')).body.error?.code, -32601);
});

test('malformed bodies get parse errors and malformed messages get invalid-request errors', async () => {
  for (const raw of ['{"jsonrpc":', '', 'not json']) {
    const r = await handleMcp(raw, {});
    assert.equal(r.status, 400, raw);
    assert.equal((r.body as Rpc).error?.code, -32700, raw);
    assert.equal('id' in (r.body as Rpc), false);
  }
  const cases: Array<[unknown, string | number | undefined]> = [
    [42, undefined],
    ['"ping"', undefined],
    [{ jsonrpc: '1.0', id: 1, method: 'ping' }, 1],
    [{ id: 1, method: 'ping' }, 1],
    [{ jsonrpc: '2.0', id: null, method: 'ping' }, undefined],
    [{ jsonrpc: '2.0', id: 1.5, method: 'ping' }, undefined],
    [{ jsonrpc: '2.0', id: { n: 1 }, method: 'ping' }, undefined],
    [{ jsonrpc: '2.0', id: 1 }, 1],
    [{ jsonrpc: '2.0', id: 1, method: 7 }, 1],
    [{ jsonrpc: '2.0', id: 'a', method: 'ping', params: [1] }, 'a'],
  ];
  for (const [message, id] of cases) {
    const r = await handleMcp(typeof message === 'string' ? message : JSON.stringify(message), { 'mcp-protocol-version': '2025-06-18' });
    assert.equal(r.status, 400, JSON.stringify(message));
    const body = r.body as Rpc;
    assert.equal(body.error?.code, -32600, JSON.stringify(message));
    assert.equal(body.id, id, JSON.stringify(message));
  }
});

test('JSON-RPC batches are accepted only from 2025-03-26 clients', async () => {
  const batch = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  for (const version of ['2025-06-18', '2025-11-25', MODERN_VERSION]) {
    const r = await handleMcp(batch, { 'mcp-protocol-version': version });
    assert.equal(r.status, 400, version);
    assert.equal((r.body as Rpc).error?.code, -32600, version);
  }

  const old = await handleMcp(batch, {});
  assert.equal(old.status, 200);
  const responses = old.body as Rpc[];
  assert.deepEqual(responses.map((x) => x.id), [1, 2]);
  assert.equal(responses[1].result.tools.length, TOOL_NAMES.length);

  assert.equal((await handleMcp(JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), {})).status, 202);
  assert.equal((await handleMcp('[]', {})).status, 400);
  const withInit = await handleMcp(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }]), {});
  assert.equal((withInit.body as Rpc[])[0].error?.code, -32600);
});

test('browser origins: https and loopback pages may call, plain-http sites may not', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  for (const origin of ['http://evil.example', 'http://192.168.1.5:8787', 'null', 'file://']) {
    const r = await handleMcp(ping, { origin });
    assert.equal(r.status, 403, origin);
    assert.equal('id' in (r.body as Rpc), false);
  }
  for (const origin of ['https://claude.ai', 'http://localhost:6274', 'http://127.0.0.1:8787']) {
    assert.equal((await handleMcp(ping, { origin })).status, 200, origin);
  }
});

test('build_payment returns an unsigned guarded transaction and a SEP-7 link', async () => {
  const net = network('mainnet');
  const source = Keypair.random().publicKey();
  const { USDC: usdc, EURC: eurc } = net.stablecoins;
  const quoteId = signQuote({
    network: 'mainnet',
    from: 'USDC',
    to: 'EURC',
    amountIn: 1_000_000_000n,
    feeBps: 0,
    toleranceBps: 50,
    minOut: 920_000_000n,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  });
  horizon = (url) => {
    if (url.pathname === '/paths/strict-send') return { _embedded: { records: [{ destination_amount: '92.5000000', path: [] }] } };
    if (url.pathname === `/accounts/${source}`) {
      return {
        sequence: '4242',
        balances: [
          { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: usdc.issuer, balance: '500.0000000' },
          { asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: eurc.issuer, balance: '0.0000000' },
        ],
      };
    }
    return undefined;
  };

  const { status, body } = await call('build_payment', { quoteId, source, network: 'mainnet' });
  assert.equal(status, 200);
  const result = body.result;
  assert.equal(result.isError, false, result.content[0].text);
  const data = result.structuredContent;
  assert.equal(data.network, 'mainnet');
  assert.equal(data.networkPassphrase, Networks.PUBLIC);
  assert.equal(data.destMin, '92.0000000');
  assert.equal(data.expectedOut, '92.5000000');
  assert.equal(data.quoteId, quoteId);
  assert.ok(Date.parse(data.expiresAt) > Date.now());
  assert.match(data.next, /own Stellar wallet/);

  assert.equal(data.sep7Uri, sep7Uri(data.xdr, Networks.PUBLIC));
  const link = new URL(data.sep7Uri);
  assert.equal(link.protocol, 'web+stellar:');
  assert.equal(link.pathname, 'tx');
  assert.equal(link.searchParams.get('xdr'), data.xdr);
  assert.equal(link.searchParams.get('network_passphrase'), Networks.PUBLIC);
  assert.equal(link.searchParams.has('origin_domain'), false);

  const tx = TransactionBuilder.fromXDR(data.xdr, Networks.PUBLIC) as Transaction;
  assert.equal(tx.signatures.length, 0, 'unsigned');
  assert.equal(tx.source, source);
  assert.equal(Buffer.from(tx.hash()).toString('hex'), data.hash);
  const op = tx.operations[0];
  assert.equal(op.type, 'pathPaymentStrictSend');
  if (op.type === 'pathPaymentStrictSend') {
    assert.equal(op.destMin, '92.0000000', 'the guard floor is the network minimum');
    assert.equal(op.sendAmount, '100.0000000');
    assert.equal(op.destination, source);
  }

  const text = result.content[0].text as string;
  assert.match(text, /^Unsigned payment ready on mainnet: 100 USDC/);
  assert.match(text, /at least 92 EURC/);
  assert.match(text, /sign it in their own wallet/);
  assert.deepEqual(JSON.parse(text.slice(text.indexOf('\n\n{') + 2)), data, 'the text ends with the same JSON');

  const outputSchema = (await modern('tools/list')).body.result.tools.find((t: Loose) => t.name === 'build_payment').outputSchema;
  for (const key of outputSchema.required) assert.ok(key in data, `structuredContent has ${key}`);

  // The quote names its network; a different one is refused.
  const testnet = await call('build_payment', { quoteId, source, network: 'testnet' });
  assert.equal(toolErrorCode(testnet.body.result), 'INVALID_ARGUMENTS');
});

test('get_transaction summarises the transaction and returns it as structured content', async () => {
  const hash = 'ab'.repeat(32);
  horizon = (url) =>
    url.pathname === `/transactions/${hash}`
      ? { successful: true, ledger: 123, created_at: '2026-12-26T10:00:00Z', fee_charged: '100' }
      : url.pathname === `/transactions/${'cd'.repeat(32)}`
        ? null
        : undefined;
  const { body } = await call('get_transaction', { network: 'mainnet', hash });
  assert.equal(body.result.isError, false);
  assert.deepEqual(body.result.structuredContent, {
    network: 'mainnet',
    hash,
    successful: true,
    ledger: 123,
    createdAt: '2026-12-26T10:00:00Z',
    feeCharged: '100',
    memo: null,
    payment: null,
    explorer: `https://stellar.expert/explorer/public/tx/${hash}`,
    receipt: `https://pappus.dev/t/${hash}?network=mainnet`,
  });
  assert.match(body.result.content[0].text, /succeeded in ledger 123/);

  const missing = await call('get_transaction', { network: 'mainnet', hash: 'cd'.repeat(32) });
  assert.equal(toolErrorCode(missing.body.result), 'NOT_FOUND');
});

test('quote summaries state the verdict, the floor, the best route and the safe size', () => {
  const base = { network: 'mainnet', from: { code: 'USDC' }, to: { code: 'ARS' }, amountIn: '1000.0000000', toleranceBps: 50 };
  const ok = quoteSummary({
    ...base,
    verdict: 'ok',
    reason: null,
    minOut: '1180000.0000000',
    best: { venue: 'stellar-dex (direct)', amountOut: '1185000.5000000', deviationBps: -12 },
    maxSafe: null,
    id: 'q1.abc.def',
    expiresAt: '2026-12-26T10:01:00.000Z',
  });
  assert.match(ok, /^Verdict: ok for 1000 USDC -> ARS on mainnet/);
  assert.match(ok, /they receive at least 1180000 ARS/i);
  assert.match(ok, /Best route: stellar-dex \(direct\), paying 1185000\.5 ARS \(0\.12% below the oracle reference\)/);
  assert.match(ok, /q1\.abc\.def/);

  const refused = { ...base, verdict: 'no_safe_route', reason: 'Best route pays 1,100,000 ARS, 7.00% below the oracle reference', minOut: '1180000.0000000', best: null, id: null, expiresAt: null };
  const withSize = quoteSummary({ ...refused, maxSafe: { amount: '250.0000000', atLeast: false } });
  assert.match(withSize, /^Verdict: refused \(no_safe_route\)/);
  assert.match(withSize, /floor of 1180000 ARS/);
  assert.match(withSize, /maxSafe: the largest amount that clears the floor right now is 250 USDC/);
  assert.match(withSize, /smaller amount or wait/);
  assert.match(quoteSummary({ ...refused, maxSafe: { amount: '0.0000000', atLeast: false } }), /No amount clears the floor right now/);
  assert.match(quoteSummary({ ...refused, maxSafe: null }), /could not be measured/);
});

test('sep7Uri URL-encodes the transaction and the passphrase', () => {
  assert.equal(
    sep7Uri('AAAA+/=', 'Test SDF Network ; September 2015'),
    'web+stellar:tx?xdr=AAAA%2B%2F%3D&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015',
  );
});
