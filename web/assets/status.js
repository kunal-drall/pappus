// The status page: reads /v1/status and redraws every 30 seconds.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const HEADLINE = {
  operational: ['Everything is working', 'Every check passed.'],
  degraded: ['Some services are slow or partly down', 'Pappus is answering. Where a service below is affected, quotes or payments that need it may be refused rather than risk a bad price.'],
  down: ['Pappus is having problems', 'Part of Pappus itself is failing. We are on it.'],
};
const STATE_WORD = { operational: 'Working', degraded: 'Degraded', down: 'Down' };
const GROUPS = ['Pappus', 'Stellar', 'Prices'];

function render(body) {
  const [title, sub] = HEADLINE[body.state] ?? HEADLINE.degraded;
  $('headline').dataset.state = body.state;
  $('headline-text').textContent = title;
  const at = new Date(body.checkedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('headline-sub').textContent = `${sub} Checked at ${at}.`;
  $('groups').innerHTML = GROUPS.map((group) => {
    const items = body.components.filter((c) => c.group === group);
    if (!items.length) return '';
    return `<section class="status-group" aria-labelledby="g-${group}">
      <h2 id="g-${group}">${esc(group)}</h2>
      <ul class="status-list">${items
        .map(
          (c) => `<li>
            <span class="name">${esc(c.name)}</span>
            <span class="detail">${esc(c.detail)}</span>
            <span class="state ${esc(c.state)}">${esc(STATE_WORD[c.state] ?? c.state)}${c.latencyMs !== null ? ` <span class="latency">${esc(c.latencyMs)} ms</span>` : ''}</span>
          </li>`,
        )
        .join('')}</ul></section>`;
  }).join('');
}

async function refresh() {
  try {
    const res = await fetch('/v1/status', { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render(await res.json());
  } catch (error) {
    $('headline').dataset.state = 'down';
    $('headline-text').textContent = 'Pappus is not answering';
    $('headline-sub').textContent = `The status check itself failed (${error.message}). Trying again shortly.`;
  }
}

await refresh();
setInterval(() => document.visibilityState === 'visible' && refresh(), 30_000);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refresh());
