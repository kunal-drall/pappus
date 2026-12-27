// Agent grants in plain language, shared by the dashboard and the approval page.
// Terms here are what GET /v1/accounts/:a/agents/:k and GET /v1/grants/:id return:
// amounts as decimal strings, periods in hours, times as ISO strings.

/** "50", "12.5", "0.0000001": a decimal string without trailing zeros. */
export function amount(value) {
  const text = String(value ?? '');
  if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
  const [whole, fraction = ''] = text.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return `${Number(whole).toLocaleString('en-US')}${trimmed ? `.${trimmed}` : ''}`;
}

/** Words for a spending period: "per day" and "today", "per week" and "this week", and so on. */
export function periodWords(hours) {
  const h = Number(hours);
  if (h === 24) return { per: 'per day', now: 'today', noun: 'day' };
  if (h === 168) return { per: 'per week', now: 'this week', noun: 'week' };
  if (h === 1) return { per: 'per hour', now: 'this hour', noun: 'hour' };
  if (h === 720) return { per: 'per 30 days', now: 'in these 30 days', noun: '30 days' };
  if (h % 24 === 0) return { per: `per ${h / 24} days`, now: `in these ${h / 24} days`, noun: `${h / 24} days` };
  return { per: `per ${h} hours`, now: `in these ${h} hours`, noun: `${h} hours` };
}

/** "2 Jan", or "2 Jan 2028" outside this year. */
export function shortDate(value) {
  const d = new Date(value);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** "at 14:00" today, otherwise "on 3 Jan at 14:00". */
/** "at 14:00" today, else "on 2 Jan at 14:00": reads after a verb ("resets at 14:00"). */
export function when(value) {
  const d = new Date(value);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `at ${time}` : `on ${shortDate(d)} at ${time}`;
}

/** "Today, 14:00" or "2 Jan, 14:00": stands alone under a label. */
export function stamp(value) {
  const d = new Date(value);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `${d.toDateString() === new Date().toDateString() ? 'Today' : shortDate(d)}, ${time}`;
}

export const shortKey = (text, n = 4) => (text && text.length > n * 2 + 1 ? `${text.slice(0, n)}…${text.slice(-n)}` : text ?? '');

const list = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * terms: { limits: [{ token, perPeriod, perTx }], periodHours, recipients, expiresAt }
 * Returns { can, cant } as sentences without the "Can:" / "Can't:" labels.
 */
export function describe(terms) {
  const per = periodWords(terms.periodHours).per;
  const limits = terms.limits ?? [];
  let spend;
  if (limits.length === 1) {
    const l = limits[0];
    spend = `send up to ${amount(l.perPeriod)} ${l.token} ${per}${l.perTx ? `, at most ${amount(l.perTx)} per payment` : ''}`;
  } else {
    spend = `send up to ${list(limits.map((l) => `${amount(l.perPeriod)} ${l.token}${l.perTx ? ` (at most ${amount(l.perTx)} per payment)` : ''}`))} ${per}`;
  }
  const n = (terms.recipients ?? []).length;
  const to = n === 0 ? 'to anyone' : n === 1 ? 'only to one recipient' : `only to these ${n} recipients`;
  const until = terms.expiresAt ? `, until ${shortDate(terms.expiresAt)}` : terms.expiresInDays ? `, for ${days(terms.expiresInDays)}` : '';
  const cant = ['add agents', 'change the owner', 'move other tokens'];
  if (n > 0) cant.push('pay anyone else');
  return { can: `${capital(spend)}, ${to}${until}.`, cant: `${capital(cant.join(', '))}.` };
}

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const days = (d) => (Number(d) === 1 ? '1 day' : `${amount(String(d))} days`);

/**
 * Why the account refused an agent's payment, in a sentence that says what
 * happened to the money. `agent` is the latest GET .../agents/:key response, if any.
 */
export function explainRefusal({ code, label, token, amount: paid, to, agent }) {
  const l = agent?.limits?.find((x) => x.token === token);
  const words = agent ? periodWords(agent.periodHours) : periodWords(24);
  const sum = `${amount(paid)} ${token}`;
  switch (code) {
    case 'LIMIT_EXCEEDED':
      return l
        ? `${label} has spent ${amount(l.spent)} of its ${amount(l.perPeriod)} ${token} ${words.now}. This ${sum} payment would go over, so the account refused it.`
        : `This ${sum} payment would take ${label} over its limit, so the account refused it.`;
    case 'PER_TX_LIMIT_EXCEEDED':
      return `${label} can send at most ${l?.perTx ? `${amount(l.perTx)} ${token}` : 'a set amount'} per payment. This ${sum} payment is larger, so the account refused it.`;
    case 'RECIPIENT_NOT_ALLOWED': {
      const n = agent?.recipients?.length ?? 0;
      return `${label} may only pay ${n === 1 ? 'one recipient' : `its ${n || 'listed'} recipients`}. ${shortKey(to)} isn't one of them, so the account refused it.`;
    }
    case 'TOKEN_NOT_ALLOWED':
      return `${label} can't move ${token}, so the account refused it.`;
    case 'AGENT_REVOKED':
      return `${label} was switched off when you revoked all agents, so the account refused it.`;
    case 'AGENT_EXPIRED':
      return `${label}'s key has expired, so the account refused it.`;
    case 'UNKNOWN_AGENT':
      return `${label}'s key was removed from the account, so the account refused it.`;
    case 'INSUFFICIENT_BALANCE':
      return `The account doesn't hold ${sum}, so nothing was sent.`;
    case 'DESTINATION_NO_TRUSTLINE':
      return `The recipient can't hold ${token} yet (no trustline), so nothing was sent.`;
    case 'DESTINATION_NOT_FOUND':
      return "The recipient's account doesn't exist, so nothing was sent.";
    default:
      return null;
  }
}
