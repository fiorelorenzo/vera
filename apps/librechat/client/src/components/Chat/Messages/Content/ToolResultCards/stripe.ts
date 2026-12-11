import {
  MAX_ROWS,
  MAX_TITLE_CHARS,
  cleanText,
  extractResultText,
  isRecord,
  parseJson,
  parseUnixSeconds,
  safeHttpsUrl,
} from './safe';

/**
 * `stripe_api_read` and `stripe_api_search` of the Stripe MCP server (`stripe-production`).
 *
 * UNVERIFIED AGAINST A LIVE CALL. The Stripe server is a client production account that cannot be
 * sampled, so this reads Stripe's documented API shape (a list object, `object: "list"` or
 * `"search_result"`, with `data` and `has_more`) and nothing else. The first real call may show
 * a different envelope; the parser then returns `null` and the raw output shows as before.
 */
export const STRIPE_TOOL = /^(stripe_api_read|stripe_api_search)_mcp_stripe(-.+)?$/;

export type StripeObject = 'subscription' | 'invoice' | 'customer' | 'charge' | 'payment_intent';

export type StripeTone = 'success' | 'info' | 'warning' | 'error' | 'neutral';

export interface StripeRow {
  /** The Stripe id, shown as secondary text. */
  id: string;
  title: string;
  detail?: string;
  /** Minor units and the lower-case ISO currency, formatted by the card in the reader's locale. */
  amount?: { minor: number; currency: string; interval?: string; intervalCount?: number };
  /** The API's status string; the card localises the ones it knows. */
  status?: string;
  tone?: StripeTone;
  date?: { ms: number; kind: 'created' | 'due' | 'renews' | 'ends' | 'ended' };
  flags: Array<'cancelAtPeriodEnd' | 'refunded' | 'delinquent' | 'test'>;
  /** Only set when it is an https `dashboard.stripe.com` URL built from the id. */
  url?: string;
}

export interface StripeCardData {
  kind: 'stripe';
  object: StripeObject;
  rows: StripeRow[];
  total: number;
  hasMore: boolean;
}

const OBJECTS: Record<string, StripeObject> = {
  subscription: 'subscription',
  invoice: 'invoice',
  customer: 'customer',
  charge: 'charge',
  payment_intent: 'payment_intent',
};

const ID_PREFIX: Record<StripeObject, RegExp> = {
  subscription: /^sub_[A-Za-z0-9]{3,64}$/,
  invoice: /^in_[A-Za-z0-9]{3,64}$/,
  customer: /^cus_[A-Za-z0-9]{3,64}$/,
  charge: /^(ch|py)_[A-Za-z0-9]{3,64}$/,
  payment_intent: /^pi_[A-Za-z0-9]{3,64}$/,
};

const DASHBOARD_PATH: Record<StripeObject, string> = {
  subscription: 'subscriptions',
  invoice: 'invoices',
  customer: 'customers',
  charge: 'payments',
  payment_intent: 'payments',
};

const STATUS_TONE: Record<string, StripeTone> = {
  active: 'success',
  trialing: 'info',
  past_due: 'warning',
  unpaid: 'error',
  canceled: 'neutral',
  incomplete: 'warning',
  incomplete_expired: 'neutral',
  paused: 'neutral',
  draft: 'neutral',
  open: 'info',
  paid: 'success',
  void: 'neutral',
  uncollectible: 'error',
  succeeded: 'success',
  pending: 'warning',
  failed: 'error',
  processing: 'info',
  requires_payment_method: 'warning',
  requires_confirmation: 'warning',
  requires_action: 'warning',
  requires_capture: 'info',
};

/** Currencies Stripe states, and shows, in whole units. */
const ZERO_DECIMAL: Record<string, true> = {
  bif: true,
  clp: true,
  djf: true,
  gnf: true,
  jpy: true,
  kmf: true,
  krw: true,
  mga: true,
  pyg: true,
  rwf: true,
  vnd: true,
  vuv: true,
  xaf: true,
  xof: true,
  xpf: true,
};
/** ISK and UGX: shown in whole units, but Stripe's API states them in hundredths (5 UGX is 500). */
const TWO_DECIMAL_API_ZERO_DISPLAY: Record<string, true> = { isk: true, ugx: true };
const THREE_DECIMAL: Record<string, true> = {
  bhd: true,
  jod: true,
  kwd: true,
  omr: true,
  tnd: true,
};

/**
 * How a Stripe amount of this currency reads: `scale` is the power of ten the API's integer is
 * divided by, `digits` the fraction digits shown. They differ only for ISK and UGX.
 */
export function stripeAmountScale(currency: string): { scale: number; digits: number } {
  if (Object.hasOwn(ZERO_DECIMAL, currency)) {
    return { scale: 0, digits: 0 };
  }
  if (Object.hasOwn(TWO_DECIMAL_API_ZERO_DISPLAY, currency)) {
    return { scale: 2, digits: 0 };
  }
  const digits = Object.hasOwn(THREE_DECIMAL, currency) ? 3 : 2;
  return { scale: digits, digits };
}

function minorAmount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function currencyOf(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z]{3}$/.test(value) ? value.toLowerCase() : undefined;
}

/** A customer given as an id or as an expanded object. */
function customerLabel(value: unknown): string {
  if (typeof value === 'string') {
    return cleanText(value, 40);
  }
  if (isRecord(value)) {
    return cleanText(value.name, 60) || cleanText(value.email, 80) || cleanText(value.id, 40);
  }
  return '';
}

function dashboardUrl(object: StripeObject, id: string, livemode: boolean): string | undefined {
  if (!ID_PREFIX[object].test(id)) {
    return undefined;
  }
  return safeHttpsUrl(
    `https://dashboard.stripe.com/${livemode ? '' : 'test/'}${DASHBOARD_PATH[object]}/${id}`,
    (url) => url.hostname === 'dashboard.stripe.com',
  );
}

/** A subscription item's price (current API) or plan (older API). */
function priceOf(item: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(item.price)) {
    return item.price;
  }
  return isRecord(item.plan) ? item.plan : undefined;
}

function toneOf(status: string | undefined): StripeTone | undefined {
  if (status == null || status === '') {
    return undefined;
  }
  return Object.hasOwn(STATUS_TONE, status) ? STATUS_TONE[status] : 'neutral';
}

/**
 * The recurring charge of a subscription, only when it is certain: every item a flat per-unit
 * price in one currency on one cadence (interval and interval count), no metered usage, no
 * package pricing, no discount. Anything else has no amount rather than a misleading one.
 */
function subscriptionAmount(value: Record<string, unknown>): StripeRow['amount'] {
  const items = isRecord(value.items) && Array.isArray(value.items.data) ? value.items.data : [];
  if (items.length === 0 || items.length > 20) {
    return undefined;
  }
  const discounted =
    (value.discount != null && value.discount !== false) ||
    (Array.isArray(value.discounts) && value.discounts.length > 0);
  if (discounted) {
    return undefined;
  }
  let minor = 0;
  let currency: string | undefined;
  let interval: string | undefined;
  let count = 1;
  for (const [index, item] of items.entries()) {
    const price = isRecord(item) ? priceOf(item) : undefined;
    if (!isRecord(item) || price == null) {
      return undefined;
    }
    if (
      (Array.isArray(item.discounts) && item.discounts.length > 0) ||
      (item.discount != null && item.discount !== false)
    ) {
      return undefined;
    }
    const recurring = isRecord(price.recurring) ? price.recurring : price;
    const transform = price.transform_quantity ?? price.transform_usage;
    if (recurring.usage_type === 'metered' || transform != null) {
      return undefined;
    }
    const unit = minorAmount(price.unit_amount ?? price.amount);
    const cur = currencyOf(price.currency);
    const per = typeof recurring.interval === 'string' ? cleanText(recurring.interval, 12) : '';
    const perCount = recurring.interval_count === undefined ? 1 : recurring.interval_count;
    const quantity = item.quantity === undefined ? 1 : minorAmount(item.quantity);
    if (
      unit == null ||
      cur == null ||
      quantity == null ||
      per === '' ||
      typeof perCount !== 'number' ||
      !Number.isInteger(perCount) ||
      perCount < 1 ||
      (currency ?? cur) !== cur ||
      (index > 0 && (interval !== per || count !== perCount))
    ) {
      return undefined;
    }
    currency = cur;
    interval = per;
    count = perCount;
    minor += unit * quantity;
    if (!Number.isSafeInteger(minor)) {
      return undefined;
    }
  }
  if (currency == null) {
    return undefined;
  }
  return { minor, currency, interval, intervalCount: count };
}

function subscriptionPlan(value: Record<string, unknown>): string {
  const first =
    isRecord(value.items) && Array.isArray(value.items.data) ? value.items.data[0] : undefined;
  const price = isRecord(first) ? priceOf(first) : undefined;
  if (price == null) {
    return '';
  }
  const product = isRecord(price.product) ? cleanText(price.product.name, 60) : '';
  return cleanText(price.nickname, 60) || product;
}

function periodEnd(value: Record<string, unknown>): number | undefined {
  const first =
    isRecord(value.items) && Array.isArray(value.items.data) ? value.items.data[0] : undefined;
  return (
    parseUnixSeconds(value.current_period_end) ??
    (isRecord(first) ? parseUnixSeconds(first.current_period_end) : undefined)
  );
}

function parseRow(object: StripeObject, value: unknown): StripeRow | undefined {
  if (!isRecord(value) || value.object !== object) {
    return undefined;
  }
  const id = cleanText(value.id, 80);
  if (id.length === 0) {
    return undefined;
  }
  const status = typeof value.status === 'string' ? cleanText(value.status, 32) : undefined;
  const livemode = value.livemode !== false;
  const row: StripeRow = {
    id,
    title: id,
    status: status || undefined,
    tone: toneOf(status),
    flags: livemode ? [] : ['test'],
    url: dashboardUrl(object, id, livemode),
  };
  const created = parseUnixSeconds(value.created);
  const currency = currencyOf(value.currency);

  if (object === 'subscription') {
    row.title = customerLabel(value.customer) || id;
    row.detail = subscriptionPlan(value) || undefined;
    row.amount = subscriptionAmount(value);
    const end = periodEnd(value);
    const ended = parseUnixSeconds(value.ended_at) ?? parseUnixSeconds(value.canceled_at);
    if (value.cancel_at_period_end === true) {
      row.flags.push('cancelAtPeriodEnd');
    }
    if (status === 'canceled' && ended != null) {
      row.date = { ms: ended, kind: 'ended' };
    } else if (end != null && status !== 'canceled' && status !== 'incomplete_expired') {
      row.date = { ms: end, kind: value.cancel_at_period_end === true ? 'ends' : 'renews' };
    }
  } else if (object === 'invoice') {
    row.title = cleanText(value.number, 40) || id;
    row.detail =
      cleanText(value.customer_name, 60) ||
      cleanText(value.customer_email, 80) ||
      customerLabel(value.customer) ||
      undefined;
    const minor = minorAmount(value.total) ?? minorAmount(value.amount_due);
    if (minor != null && currency != null) {
      row.amount = { minor, currency };
    }
    const due = parseUnixSeconds(value.due_date);
    if (due != null && status !== 'paid' && status !== 'void') {
      row.date = { ms: due, kind: 'due' };
    } else if (created != null) {
      row.date = { ms: created, kind: 'created' };
    }
  } else if (object === 'customer') {
    const name = cleanText(value.name, 60);
    const email = cleanText(value.email, 80);
    row.title = name || email || id;
    row.detail = name && email ? email : undefined;
    if (value.delinquent === true) {
      row.flags.push('delinquent');
    }
    if (created != null) {
      row.date = { ms: created, kind: 'created' };
    }
  } else {
    // charge, payment_intent
    const details = isRecord(value.billing_details) ? value.billing_details : undefined;
    row.title = cleanText(value.description, MAX_TITLE_CHARS) || id;
    row.detail =
      customerLabel(value.customer) ||
      cleanText(details?.name, 60) ||
      cleanText(details?.email, 80) ||
      cleanText(value.receipt_email, 80) ||
      undefined;
    const minor = minorAmount(value.amount);
    if (minor != null && currency != null) {
      row.amount = { minor, currency };
    }
    if (value.refunded === true || (minorAmount(value.amount_refunded) ?? 0) > 0) {
      row.flags.push('refunded');
    }
    if (created != null) {
      row.date = { ms: created, kind: 'created' };
    }
  }
  if (row.title.length > MAX_TITLE_CHARS) {
    row.title = cleanText(row.title, MAX_TITLE_CHARS);
  }
  return row;
}

/**
 * Reads a Stripe list object whose items are all one supported type (subscription, invoice,
 * customer, charge or payment intent). Anything else, an empty list, a mix of types or a drawn
 * item that is not of the list's type yields `null` and the raw output shows as before.
 */
export function parseStripeList(output: unknown): StripeCardData | null {
  const text = extractResultText(output);
  if (text == null || !text.startsWith('{')) {
    return null;
  }
  const parsed = parseJson(text);
  if (
    !isRecord(parsed) ||
    (parsed.object !== 'list' && parsed.object !== 'search_result') ||
    !Array.isArray(parsed.data) ||
    parsed.data.length === 0
  ) {
    return null;
  }
  const head: unknown = parsed.data[0];
  const kind = isRecord(head) && typeof head.object === 'string' ? head.object : '';
  if (!Object.hasOwn(OBJECTS, kind)) {
    return null;
  }
  const object = OBJECTS[kind];
  const rows: StripeRow[] = [];
  for (const item of parsed.data.slice(0, MAX_ROWS)) {
    const row = parseRow(object, item);
    if (row == null) {
      return null;
    }
    rows.push(row);
  }
  return {
    kind: 'stripe',
    object,
    rows,
    total: parsed.data.length,
    hasMore: parsed.has_more === true,
  };
}
