// Amounts for display. The API sends money as decimal strings; these format the
// string itself, so no amount ever passes through a JS number. Places are cut,
// never rounded up: a page must not show more than arrived.

const DECIMAL = /^(-)?(\d*)(?:\.(\d*))?$/;
const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * A decimal string with thousands separators, cut to `max` places and keeping at
 * least `min`. Anything that isn't a decimal string comes back as it was.
 */
export function formatAmount(value, { max = 2, min = 0 } = {}) {
  const text = String(value ?? '').trim();
  const m = DECIMAL.exec(text);
  if (!m || (m[2] === '' && !m[3])) return text;
  let fraction = (m[3] ?? '').slice(0, max);
  while (fraction.length > min && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  fraction = fraction.padEnd(min, '0');
  const whole = (m[2] || '0').replace(/^0+(?=\d)/, '');
  const zero = /^0*$/.test(whole) && /^0*$/.test(fraction);
  return `${m[1] && !zero ? '−' : ''}${group(whole)}${fraction ? `.${fraction}` : ''}`;
}

/** Money for a headline: two places, or as many as it takes (up to 7) when it's under 0.01. */
export function money(value) {
  const text = String(value ?? '').trim();
  const m = DECIMAL.exec(text);
  if (!m || (m[2] === '' && !m[3])) return text;
  const tiny = /^0*$/.test(m[2]) && /^00/.test(m[3] ?? '') && /[1-9]/.test((m[3] ?? '').slice(0, 7));
  return tiny ? formatAmount(text, { max: 7, min: 2 }) : formatAmount(text, { max: 2, min: 2 });
}
