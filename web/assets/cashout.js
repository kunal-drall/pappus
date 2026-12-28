// Cash out: stablecoins to a bank account through a Stellar anchor, from the console.
// The wallet signs the anchor's sign-in challenge and the payment; the anchor's own
// page collects identity and bank details. Pappus builds, relays and follows.

import { loaders, api, esc, errorBox, busy, copyButton, short } from '/assets/dashboard.js';
import { wallets, walletById, checkNetwork, WalletError } from '/assets/wallet.js';
import { formatAmount } from '/assets/money.js';

const $ = (id) => document.getElementById(id);
const RESUME_KEY = 'pappus.cashout';
const OPEN = new Set(['needs_info', 'awaiting_payment', 'processing']);
const EXPLORER = { testnet: 'https://stellar.expert/explorer/testnet/tx/', mainnet: 'https://stellar.expert/explorer/public/tx/' };
const STEPS = ['Connect a wallet', 'Choose the payout', 'Identity and bank details', 'Send the stablecoins', 'Bank payout'];
const STATUS = {
  needs_info: ['testnet', 'Waiting for details'],
  awaiting_payment: ['testnet', 'Waiting for payment'],
  processing: ['testnet', 'Paying out'],
  completed: ['settles', 'Paid out'],
  refunded: ['next', 'Refunded'],
  expired: ['next', 'Expired'],
  failed: ['refused', 'Failed'],
};
const signedIn = () => document.body.dataset.auth === 'in';
const modeOf = (network) => (network === 'mainnet' ? 'live' : 'test');

const flow = {
  network: 'testnet',
  wallet: null, // a wallet id from wallet.js, or 'manual'
  account: '',
  anchors: null,
  anchor: '',
  asset: '',
  amount: '',
  challenge: null, // a challenge waiting for a pasted signature (manual wallets)
  cashout: null,
  url: null, // the anchor's page: shown once by the API, kept only in this tab
  built: null, // a payment waiting for a pasted signature
  sent: null, // { hash } once the payment is sent: no second payment while the anchor catches up
  error: null,
  timer: 0,
};

const browserWallet = () => walletById(flow.wallet);

/** A decimal string for display, escaped: cut to `dp` places, never rounded up. */
const amount = (value, dp = 2) => esc(formatAmount(value, { max: dp }));

function stage() {
  const c = flow.cashout;
  if (!flow.account) return 0;
  if (!c) return 1;
  if (c.status === 'needs_info') return 2;
  if (c.status === 'awaiting_payment') return 3;
  return 4;
}

// --- Rendering ------------------------------------------------------------------------

function render() {
  const s = stage();
  const bodies = [connectBody, payoutBody, formBody, payBody, doneBody];
  const steps = STEPS.map((title, i) => {
    const state = i < s ? 'done' : i === s ? 'active' : 'todo';
    const note = i < s ? doneNote(i) : '';
    return `<li class="${state}"${state === 'active' ? ' aria-current="step"' : ''}><span class="dot" aria-hidden="true">${i < s ? '✓' : i + 1}</span>
      <div class="keystep-body"><h3>${esc(title)}<span class="sr-only">${state === 'done' ? ' (done)' : state === 'active' ? ' (current step)' : ''}</span></h3>${state === 'active' ? bodies[i]() : note}</div></li>`;
  }).join('');
  $('co-steps').innerHTML = `<ol class="keysteps">${steps}</ol>`;
  $('co-net').querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.net === flow.network));
    b.disabled = Boolean(flow.cashout && OPEN.has(flow.cashout.status));
  });
  bind();
}

function doneNote(i) {
  const c = flow.cashout;
  if (i === 0) return `<p class="fine">${esc(browserWallet()?.name ?? 'Your wallet')}: <span class="hash">${esc(short(flow.account, 6))}</span> <button class="linklike" type="button" data-co="disconnect">Change</button></p>`;
  if (i === 1 && c) return `<p class="fine">${amount(c.amount ?? c.amountIn ?? '', 7)} ${esc(c.asset.code)} through ${esc(c.anchor.name)}</p>`;
  if (i === 2) return '<p class="fine">The anchor has your details.</p>';
  if (i === 3 && c?.stellarTransaction) return `<p class="fine">Payment <a href="${EXPLORER[c.network]}${esc(c.stellarTransaction)}" target="_blank" rel="noopener">${esc(short(c.stellarTransaction, 6))}</a></p>`;
  return '';
}

function problem() {
  return flow.error ? errorBox(flow.error) : '';
}

function connectBody() {
  return `<p>Your wallet signs every step: first a sign-in challenge from the anchor, then the payment. Pappus never sees a secret key.</p>
    <div class="actions">
      ${wallets
        .filter((w) => w.networks.includes(flow.network))
        .map((w, i) => `<button class="btn${i ? ' quiet' : ''}" type="button" data-co="connect" data-wallet="${w.id}">Connect ${esc(w.name)}</button>`)
        .join('')}
      <button class="linklike" type="button" data-co="manual">Use another wallet</button>
    </div>
    ${flow.network === 'mainnet' ? '' : '<p class="fine">MetaMask signs on Stellar mainnet only, so it shows when you switch to Mainnet.</p>'}
    <form class="inline-form" id="co-manual" hidden novalidate>
      <div class="field"><label for="co-address">Stellar account</label><input id="co-address" placeholder="G…" autocomplete="off" spellcheck="false" required></div>
      <button class="btn quiet" type="submit">Continue</button>
      <p class="fine">You'll copy each transaction to your wallet (Lobstr, Stellar Laboratory or any other), sign it there, and paste it back.</p>
    </form>
    ${problem()}`;
}

function payoutBody() {
  const list = flow.anchors?.anchors ?? [];
  if (!flow.anchors) return '<p class="fine">Reading the anchors…</p>';
  const options = list.flatMap((a) =>
    a.assets.map((x) => {
      const value = `${a.id}:${x.code}`;
      const label = `${x.code} with ${a.name}${a.available && x.enabled ? '' : ' (unavailable)'}`;
      return `<option value="${esc(value)}"${value === `${flow.anchor}:${flow.asset}` ? ' selected' : ''}${a.available && x.enabled ? '' : ' disabled'}>${esc(label)}</option>`;
    }),
  );
  const picked = pickedTerms();
  if (!list.some((a) => a.available && a.assets.some((x) => x.enabled))) {
    const why = list.map((a) => a.error).filter(Boolean);
    return `<div class="error-box" role="alert">No anchor on ${esc(flow.network)} is taking cash-outs right now.${why.length ? ` ${esc(why.join(' '))}` : ''}</div>
      <div class="actions"><button class="btn quiet small" type="button" data-co="retry">Try again</button></div>`;
  }
  if (flow.challenge) {
    return `<p>Sign this challenge from ${esc(flow.challenge.anchor.name)} in your wallet. It has sequence number 0, so it can never be submitted or move money; it only proves you hold the account.</p>
      <pre class="code xdr">${esc(flow.challenge.challenge)}</pre><div class="copy-row">${copyButton(flow.challenge.challenge, 'Copy challenge')}</div>
      <form class="inline-form" id="co-signed" novalidate>
        <div class="field"><label for="co-signed-xdr">Signed challenge</label><textarea id="co-signed-xdr" rows="3" spellcheck="false" required></textarea></div>
        <button class="btn" type="submit">Continue to ${esc(flow.challenge.anchor.name)}</button>
      </form>
      ${problem()}`;
  }
  return `<form class="inline-form co-payout" id="co-payout" novalidate>
      <div class="field"><label for="co-anchor">Pay out</label><select id="co-anchor">${options.join('')}</select>
        <span class="hint">${picked ? esc(picked.anchor.payout) : '&nbsp;'}</span></div>
      <div class="field"><label for="co-amount">Amount${picked ? ` in ${esc(picked.asset.code)}` : ''}</label>
        <input id="co-amount" inputmode="decimal" value="${esc(flow.amount)}" placeholder="${picked?.asset.minAmount ?? ''}" autocomplete="off">
        <span class="hint">${picked?.asset.minAmount ? `From ${esc(picked.asset.minAmount)} to ${esc(picked.asset.maxAmount ?? 'any')}. You can also set it on the anchor's page.` : 'Optional: the anchor asks too.'}</span></div>
      <button class="btn" type="submit">Sign in to ${esc(picked?.anchor.name ?? 'the anchor')}</button>
    </form>
    <p class="fine">${flow.network === 'mainnet' ? 'Mainnet: real money. The anchor checks your identity and pays a real bank account.' : 'Testnet: Stellar’s test anchor takes test USDC and pretends to pay a bank. Nothing real moves.'}</p>
    ${problem()}`;
}

function formBody() {
  return `<p>${esc(flow.cashout.anchor.name)} asks for your identity and bank details on its own page, so they go to the anchor, not to Pappus. Finish there; this page moves on by itself.</p>
    <div class="actions">${flow.url ? '<button class="btn" type="button" data-co="reopen">Open the anchor’s page</button>' : ''}<span class="fine co-wait">Waiting for the anchor…</span></div>
    ${problem()}`;
}

function payBody() {
  const c = flow.cashout;
  const p = c.payment;
  if (!p) return '<p class="fine">Waiting for the anchor’s payment details…</p>';
  const facts = `<dl class="facts">
      <div><dt>You send</dt><dd>${amount(p.amount, 7)} ${esc(c.asset.code)}</dd></div>
      ${c.amountFee ? `<div><dt>Anchor fee</dt><dd>${amount(c.amountFee, 7)} ${esc(c.asset.code)}</dd></div>` : ''}
      ${c.amountOut ? `<div><dt>Bank receives</dt><dd>${amount(c.amountOut, 2)} ${esc(c.amountOutCurrency ?? '')}</dd></div>` : ''}
      <div><dt>To</dt><dd class="hash">${esc(short(p.destination, 8))}</dd></div>
      ${p.memo ? `<div><dt>Memo (${esc(p.memoType ?? 'text')})</dt><dd class="hash">${esc(p.memo)}</dd></div>` : ''}
    </dl>`;
  if (flow.sent) {
    const hash = flow.sent.hash;
    const link = hash ? ` <a href="${EXPLORER[c.network]}${esc(hash)}" target="_blank" rel="noopener">See the payment</a>.` : '';
    return `${facts}<p><strong>Payment sent.</strong> Waiting for ${esc(c.anchor.name)} to see it; this page moves on by itself.${link}</p>
      <p class="fine co-wait">Don’t send it again: the anchor can take a minute to notice a payment.</p>
      ${problem()}`;
  }
  if (flow.built) {
    return `${facts}<p>Sign this payment in your wallet and paste it back. The memo tells ${esc(c.anchor.name)} which withdrawal it pays for.</p>
      <pre class="code xdr">${esc(flow.built.xdr)}</pre><div class="copy-row">${copyButton(flow.built.xdr, 'Copy transaction')}</div>
      <form class="inline-form" id="co-paid" novalidate>
        <div class="field"><label for="co-paid-xdr">Signed transaction</label><textarea id="co-paid-xdr" rows="3" spellcheck="false" required></textarea></div>
        <button class="btn" type="submit">Send</button>
      </form>${problem()}`;
  }
  return `${facts}
    <div class="actions"><button class="btn accent" type="button" data-co="pay">${browserWallet() ? `Sign and send ${amount(p.amount, 7)} ${esc(c.asset.code)}` : 'Build the payment'}</button></div>
    ${problem()}`;
}

function doneBody() {
  const c = flow.cashout;
  const tx = c.stellarTransaction ? `<a href="${EXPLORER[c.network]}${esc(c.stellarTransaction)}" target="_blank" rel="noopener">${esc(short(c.stellarTransaction, 6))}</a>` : '';
  const verdict = {
    processing: ['testnet', 'The anchor has the payment and is paying out'],
    completed: ['settles', 'Paid out'],
    refunded: ['refused', 'Refunded by the anchor'],
    expired: ['refused', 'Expired at the anchor'],
    failed: ['refused', 'The anchor couldn’t pay out'],
  }[c.status] ?? ['testnet', c.status];
  return `<div class="verdict"><span class="status ${verdict[0]}">${esc(verdict[1])}</span></div>
    ${c.amountOut ? `<p class="headline-num">${amount(c.amountOut, 2)} <small>${esc(c.amountOutCurrency ?? '')} to the bank account${c.network === 'testnet' ? ' (simulated)' : ''}</small></p>` : ''}
    ${c.message ? `<p class="fine">${esc(c.anchor.name)}: ${esc(c.message)}</p>` : ''}
    <p class="fine">${tx ? `Stellar payment ${tx}. ` : ''}Cash-out <code>${esc(c.id)}</code>.</p>
    <div class="actions"><button class="btn quiet small" type="button" data-co="again">Start another</button></div>`;
}

function pickedTerms() {
  const a = flow.anchors?.anchors.find((x) => x.id === flow.anchor);
  const asset = a?.assets.find((x) => x.code === flow.asset);
  return a && asset ? { anchor: a, asset } : null;
}

// --- Actions --------------------------------------------------------------------------

function bind() {
  for (const el of document.querySelectorAll('#co-steps [data-co]')) el.addEventListener('click', (e) => act(e.currentTarget.dataset.co, e.currentTarget));
  $('co-manual')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = $('co-address').value.trim();
    if (!/^G[A-Z2-7]{55}$/.test(value)) return fail(new Error('That isn’t a Stellar account. It starts with G and has 56 characters.'));
    connected('manual', value);
  });
  $('co-anchor')?.addEventListener('change', (e) => {
    [flow.anchor, flow.asset] = e.target.value.split(':');
    render();
  });
  $('co-payout')?.addEventListener('submit', (e) => {
    e.preventDefault();
    flow.amount = $('co-amount').value.trim();
    [flow.anchor, flow.asset] = $('co-anchor').value.split(':');
    busy(e.submitter ?? e.target.querySelector('button'), () => signIn());
  });
  $('co-signed')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const signed = $('co-signed-xdr').value.trim();
    // A popup must open inside the click, before any network call, or the browser blocks it.
    const popup = window.open('', 'pappus-anchor', 'width=520,height=760');
    busy(e.submitter ?? e.target.querySelector('button'), () => start(signed, popup));
  });
  $('co-paid')?.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(e.submitter ?? e.target.querySelector('button'), () => submit($('co-paid-xdr').value.trim()));
  });
}

async function act(what, button) {
  flow.error = null;
  if (what === 'connect') {
    const wallet = walletById(button.dataset.wallet);
    return busy(button, async () => {
      if (!(await wallet.available())) {
        return fail(new WalletError(`${wallet.name} isn’t installed in this browser. Install it from ${wallet.install.replace(/^https:\/\/|\/$/g, '')}, or use another wallet.`));
      }
      try {
        connected(wallet.id, await wallet.connect());
      } catch (error) {
        fail(error);
      }
    });
  }
  if (what === 'manual') {
    $('co-manual').hidden = false;
    $('co-address').focus();
    return;
  }
  if (what === 'disconnect') return reset({ keepNetwork: true });
  if (what === 'again') return reset({ keepWallet: true, keepNetwork: true });
  if (what === 'reopen') return void window.open(flow.url, 'pappus-anchor', 'width=520,height=760');
  if (what === 'pay') return busy(button, () => pay());
  if (what === 'retry') return loadAnchors();
}

function connected(wallet, account) {
  flow.wallet = wallet;
  flow.account = account;
  flow.error = null;
  render();
}

async function signIn() {
  flow.error = null;
  try {
    const wallet = browserWallet();
    const challenge = await api('/v1/cashouts/challenge', { network: flow.network, anchor: flow.anchor, account: flow.account });
    if (!wallet) {
      flow.challenge = challenge;
      return render();
    }
    await checkNetwork(wallet, challenge.networkPassphrase);
    const signed = await wallet.sign(challenge.challenge, { networkPassphrase: challenge.networkPassphrase, address: flow.account });
    const popup = window.open('', 'pappus-anchor', 'width=520,height=760');
    await start(signed, popup);
  } catch (error) {
    fail(error);
  }
}

async function start(signedChallenge, popup) {
  try {
    const body = { network: flow.network, anchor: flow.anchor, account: flow.account, asset: flow.asset, signedChallenge };
    if (flow.amount) body.amount = flow.amount;
    // Signed in, the cash-out belongs to the workspace: it shows below and sends the workspace's webhooks.
    const c = await api(signedIn() ? '/console/api/cashouts' : '/v1/cashouts', body);
    flow.url = c.url;
    flow.challenge = null;
    flow.cashout = c;
    sessionStorage.setItem(RESUME_KEY, JSON.stringify({ id: c.id, network: flow.network, wallet: flow.wallet, account: flow.account }));
    if (popup && !popup.closed) popup.location.href = c.url;
    render();
    renderHistory();
    follow();
  } catch (error) {
    popup?.close();
    fail(error);
  }
}

async function pay() {
  flow.error = null;
  if (flow.sent) return render();
  try {
    const built = await api(`/v1/cashouts/${flow.cashout.id}/transaction`, {});
    const wallet = browserWallet();
    if (!wallet) {
      flow.built = built;
      return render();
    }
    await checkNetwork(wallet, built.networkPassphrase);
    const signed = await wallet.sign(built.xdr, { networkPassphrase: built.networkPassphrase, address: flow.account });
    await submit(signed, built.hash);
  } catch (error) {
    // The payment for this cash-out is already on its way: show that, not a way to pay twice.
    if (error.code === 'CASHOUT_PAYMENT_SENT') return sentAlready(error.details?.hash ?? flow.cashout.stellarTransaction ?? null);
    fail(error);
  }
}

async function submit(xdr, hash = flow.built?.hash ?? null) {
  if (flow.sent) return render();
  try {
    const result = await api('/v1/transactions', { network: flow.network, xdr });
    sentAlready(result.hash ?? hash);
  } catch (error) {
    if (error.code === 'TRANSACTION_FAILED' || (error.status >= 400 && error.status < 500)) return fail(error);
    // SUBMISSION_PENDING, a timeout or a dropped connection: the payment may still land,
    // so treat it as sent and let the anchor's status tell.
    sentAlready(error.details?.hash ?? hash);
  }
}

function sentAlready(hash) {
  flow.built = null;
  flow.error = null;
  flow.sent = { hash };
  render();
  refresh()
    .then(() => {
      render();
      renderHistory();
    })
    .catch(() => undefined);
  follow();
}

// --- Following the anchor ---------------------------------------------------------------

async function refresh() {
  flow.cashout = await api(`/v1/cashouts/${flow.cashout.id}`);
  if (!OPEN.has(flow.cashout.status)) sessionStorage.removeItem(RESUME_KEY);
}

function follow() {
  clearTimeout(flow.timer);
  if (!flow.cashout || !OPEN.has(flow.cashout.status)) return;
  flow.timer = setTimeout(async () => {
    if (!document.querySelector('[data-panel="cashout"]:not([hidden])')) return follow();
    const before = `${flow.cashout.status}:${flow.cashout.anchorStatus}`;
    try {
      await refresh();
    } catch {
      // keep the last state; try again on the next tick
    }
    // Don't redraw while someone is typing a signed transaction into the page.
    if (`${flow.cashout.status}:${flow.cashout.anchorStatus}` !== before && !flow.built) {
      if (flow.cashout.status !== 'awaiting_payment') flow.sent = null;
      render();
      renderHistory();
    }
    follow();
  }, 4000);
}

function fail(error) {
  flow.error = error instanceof WalletError && error.declined ? new Error('You declined in the wallet. Nothing was signed.') : error;
  render();
}

function reset({ keepWallet = false, keepNetwork = false } = {}) {
  clearTimeout(flow.timer);
  sessionStorage.removeItem(RESUME_KEY);
  Object.assign(flow, { cashout: null, url: null, built: null, sent: null, challenge: null, error: null, amount: '' });
  if (!keepWallet) Object.assign(flow, { wallet: null, account: '' });
  if (!keepNetwork) flow.network = 'testnet';
  render();
  renderHistory();
}

// --- The workspace's cash-outs ------------------------------------------------------------

const historyRow = (c) => {
  const [cls, label] = STATUS[c.status] ?? ['next', c.status];
  const out = c.amountOut ? `${amount(c.amountOut)} ${esc(c.amountOutCurrency ?? '')}` : '<span class="muted">–</span>';
  const sent = c.amountIn ?? c.amount;
  const current = flow.cashout?.id === c.id;
  const resume = !current && OPEN.has(c.status) && !(flow.cashout && OPEN.has(flow.cashout.status));
  return `<tr>
    <td>${esc(new Date(c.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</td>
    <td>${esc(c.anchor.name)}<div class="muted small mono">${esc(short(c.account))}</div></td>
    <td class="num">${sent ? `${amount(sent)} ${esc(c.asset.code)}` : `<span class="muted">${esc(c.asset.code)}</span>`}</td>
    <td class="num">${out}</td>
    <td><span class="status ${cls}">${esc(label)}</span>${current ? ' <span class="muted small">shown above</span>' : ''}</td>
    <td>${resume ? `<button class="btn quiet small" type="button" data-co-resume="${esc(c.id)}">Continue</button>` : c.stellarTransaction ? `<a href="${EXPLORER[c.network]}${esc(c.stellarTransaction)}" target="_blank" rel="noopener">Transaction</a>` : ''}</td>
  </tr>`;
};

async function renderHistory() {
  const section = $('co-history');
  if (!section) return;
  section.hidden = !signedIn();
  if (!signedIn()) return;
  const body = $('co-history-body');
  const network = flow.network;
  try {
    const page = await api(`/console/api/cashouts?mode=${modeOf(network)}&limit=10`);
    if (network !== flow.network) return; // the network changed while this loaded
    if (!page.data.length) {
      body.innerHTML = `<p class="muted">No ${network === 'mainnet' ? 'mainnet' : 'testnet'} cash-outs from this workspace yet. They show here once you start one, and your webhook endpoints get cashout events.</p>`;
      return;
    }
    body.innerHTML = `<div class="table-scroll"><table class="ruled data"><thead><tr><th scope="col">Started</th><th scope="col">Anchor and account</th><th scope="col" class="num">Sent</th><th scope="col" class="num">To the bank</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Action</span></th></tr></thead><tbody>${page.data.map(historyRow).join('')}</tbody></table></div>`;
    for (const button of body.querySelectorAll('[data-co-resume]')) {
      button.addEventListener('click', () => resumeCashout(page.data.find((c) => c.id === button.dataset.coResume)));
    }
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
}

/** Picks up an open cash-out from the list. With no wallet connected, the payment is signed by pasting. */
async function resumeCashout(c) {
  if (!c) return;
  clearTimeout(flow.timer);
  const wallet = flow.account === c.account ? flow.wallet : null;
  Object.assign(flow, { network: c.network, wallet, account: c.account, cashout: c, url: null, built: null, sent: null, challenge: null, error: null });
  sessionStorage.setItem(RESUME_KEY, JSON.stringify({ id: c.id, network: c.network, wallet, account: c.account }));
  try {
    await refresh();
  } catch {
    // keep what the list showed
  }
  render();
  renderHistory();
  follow();
  $('co-steps').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

async function loadAnchors() {
  flow.anchors = null;
  render();
  try {
    flow.anchors = await api(`/v1/anchors?network=${flow.network}`);
    const first = flow.anchors.anchors.flatMap((a) => (a.available ? a.assets.filter((x) => x.enabled).map((x) => [a.id, x.code]) : []))[0];
    if (!pickedTerms() && first) [flow.anchor, flow.asset] = first;
  } catch (error) {
    flow.anchors = { anchors: [] };
    flow.error = error;
  }
  render();
}

loaders.cashout = async () => {
  // The list follows sign-in and sign-out, and is fresh each time the panel opens.
  new MutationObserver(() => renderHistory()).observe(document.body, { attributes: true, attributeFilter: ['data-auth'] });
  window.addEventListener('hashchange', () => location.hash === '#cashout' && renderHistory());
  for (const b of $('co-net').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      if (b.dataset.net === flow.network) return;
      flow.network = b.dataset.net;
      // A wallet that can't sign on the new network (MetaMask on testnet) is let go.
      if (browserWallet() && !browserWallet().networks.includes(flow.network)) Object.assign(flow, { wallet: null, account: '' });
      flow.anchor = '';
      flow.asset = '';
      flow.challenge = null;
      flow.error = null;
      loadAnchors();
      renderHistory();
    });
  }
  // Pick up a cash-out this tab started before a reload.
  try {
    const saved = JSON.parse(sessionStorage.getItem(RESUME_KEY) ?? 'null');
    if (saved?.id) {
      // 'freighter' is what this tab saved before Freighter became Varial.
      Object.assign(flow, { network: saved.network, wallet: saved.wallet === 'freighter' ? 'varial' : saved.wallet, account: saved.account });
      flow.cashout = await api(`/v1/cashouts/${saved.id}`);
      follow();
    }
  } catch {
    sessionStorage.removeItem(RESUME_KEY);
  }
  renderHistory();
  await loadAnchors();
};
