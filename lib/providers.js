// The pluggable market-data layer.
//
// Every provider exposes the same shape:
//
//   {
//     id, label,
//     quoteTtlMs,        how long a quote stays "fresh" before we refetch
//     refreshBatchSize,  max symbols to refetch in one pass (rate-limit guard)
//     dailyBudget,       max upstream calls per UTC day, or null for no cap
//     needsKey,          env var name required, or null
//     fetchQuote(symbol) -> { price, previousClose, change, changePercent, tradingDay }
//   }
//
// To switch providers, change PROVIDER in .env. To add one, write a fetchQuote
// and register it in the PROVIDERS map at the bottom -- nothing else changes.

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Thrown when a provider has spent its allowance for the day. */
export class BudgetExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExhaustedError';
    this.isBudget = true;
  }
}

/** Thrown when the upstream API answered, but not with usable data. */
export class ProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProviderError';
  }
}

/**
 * Thrown for a *transient* rate limit (too fast right now), as opposed to
 * BudgetExhaustedError (out of allowance for the whole day). The difference
 * matters: a burst limit means slow down and keep going, a daily cap means
 * stop entirely.
 */
export class RateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RateLimitError';
    this.isTransient = true;
  }
}

// --- request spacing -------------------------------------------------------
// Alpha Vantage rejects bursts faster than ~1 request/second even when you
// have daily budget left. Space calls out per provider.

const lastCallAt = new Map();

async function waitForSlot(providerId, minIntervalMs) {
  if (!minIntervalMs) return;
  const previous = lastCallAt.get(providerId) ?? 0;
  const waitMs = previous + minIntervalMs - Date.now();
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  lastCallAt.set(providerId, Date.now());
}

// --- daily budget tracking -------------------------------------------------
// Alpha Vantage's free tier is 25 requests PER DAY. We count them so the
// dashboard degrades to cached data instead of silently serving error blobs.

const budgets = new Map(); // providerId -> { day, used }

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

export function budgetState(providerId, limit) {
  if (!limit) return { used: 0, limit: null, remaining: Infinity };
  const today = utcDay();
  const entry = budgets.get(providerId);
  if (!entry || entry.day !== today) {
    budgets.set(providerId, { day: today, used: 0 });
    return { used: 0, limit, remaining: limit };
  }
  return { used: entry.used, limit, remaining: Math.max(0, limit - entry.used) };
}

function spendBudget(providerId, limit) {
  if (!limit) return;
  const today = utcDay();
  const entry = budgets.get(providerId);
  if (!entry || entry.day !== today) {
    budgets.set(providerId, { day: today, used: 1 });
    return;
  }
  if (entry.used >= limit) {
    throw new BudgetExhaustedError(
      `${providerId}: daily limit of ${limit} requests reached. ` +
        `Serving cached data until it resets at 00:00 UTC.`
    );
  }
  entry.used += 1;
}

async function getJson(url, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ProviderError(
        `HTTP ${res.status} from upstream: ${text.slice(0, 160)}`
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderError(`Expected JSON, got: ${text.slice(0, 160)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function toNumber(raw, field) {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new ProviderError(`Could not read a number for "${field}" (got ${raw})`);
  }
  return n;
}

// --- Alpha Vantage ---------------------------------------------------------

const alphavantage = {
  id: 'alphavantage',
  label: 'Alpha Vantage',
  needsKey: 'ALPHAVANTAGE_API_KEY',
  // 25 calls/day across 4 symbols is ~6 full refreshes. A 4-hour TTL spends
  // 6 per symbol per day (24 calls), just under the cap, and the budget guard
  // catches anything extra (manual refreshes, restarts).
  quoteTtlMs: 4 * 60 * 60 * 1000,
  refreshBatchSize: 1, // refresh one symbol per pass so we never burst
  dailyBudget: 25,
  minIntervalMs: 1500, // free keys also cap bursts at ~1 request/second

  async fetchQuote(symbol, { apiKey }) {
    spendBudget(this.id, this.dailyBudget);
    await waitForSlot(this.id, this.minIntervalMs);

    const url =
      'https://www.alphavantage.co/query?function=GLOBAL_QUOTE' +
      `&symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(apiKey)}`;
    const data = await getJson(url);

    // Alpha Vantage returns HTTP 200 with an explanatory body when you are
    // rate-limited or the key is wrong, so check for those first.
    if (data.Note || data.Information) {
      const msg = data.Note || data.Information;
      // Alpha Vantage returns HTTP 200 for both kinds of limit, and both
      // messages mention "25 requests per day" -- so match on the phrasing
      // unique to the *daily* cap first, and treat everything else that looks
      // like throttling as transient.
      if (/have exceeded|daily rate limit|higher API call volume/i.test(msg)) {
        throw new BudgetExhaustedError(`Alpha Vantage daily limit reached: ${msg}`);
      }
      if (/per second|spreading out|frequency|rate limit/i.test(msg)) {
        throw new RateLimitError(`Alpha Vantage asked us to slow down: ${msg}`);
      }
      throw new ProviderError(`Alpha Vantage: ${msg}`);
    }
    if (data['Error Message']) {
      throw new ProviderError(`Alpha Vantage: ${data['Error Message']}`);
    }

    const q = data['Global Quote'];
    if (!q || Object.keys(q).length === 0) {
      throw new ProviderError(
        `Alpha Vantage returned no quote for ${symbol}. ` +
          `Free-tier keys cannot quote raw index symbols like ^GSPC.`
      );
    }

    const price = toNumber(q['05. price'], 'price');
    const previousClose = toNumber(q['08. previous close'], 'previous close');
    return {
      price,
      previousClose,
      change: price - previousClose,
      changePercent: ((price - previousClose) / previousClose) * 100,
      tradingDay: q['07. latest trading day'] ?? null,
    };
  },
};

// --- Finnhub ---------------------------------------------------------------

const finnhub = {
  id: 'finnhub',
  label: 'Finnhub',
  needsKey: 'FINNHUB_API_KEY',
  quoteTtlMs: 5 * 60 * 1000, // 60 calls/minute -- a real 5-minute refresh works
  refreshBatchSize: 4,
  dailyBudget: null,

  async fetchQuote(symbol, { apiKey }) {
    const url =
      `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}` +
      `&token=${encodeURIComponent(apiKey)}`;
    const data = await getJson(url);

    // Finnhub answers with all-zero fields for symbols the plan cannot access.
    if (!data || (data.c === 0 && data.pc === 0)) {
      throw new ProviderError(
        `Finnhub returned no data for ${symbol} (unknown symbol, or not ` +
          `included in the free plan).`
      );
    }

    const price = toNumber(data.c, 'current price');
    const previousClose = toNumber(data.pc, 'previous close');
    return {
      price,
      previousClose,
      change: Number.isFinite(data.d) ? data.d : price - previousClose,
      changePercent: Number.isFinite(data.dp)
        ? data.dp
        : ((price - previousClose) / previousClose) * 100,
      tradingDay: data.t ? new Date(data.t * 1000).toISOString().slice(0, 10) : null,
    };
  },
};

// --- Yahoo Finance (keyless) ----------------------------------------------
// No API key, and it quotes real index symbols. The catch is that Yahoo
// aggressively rate-limits by IP and will return HTTP 429 to some networks
// with no way to appeal. Try it; if you get 429s, use another provider.

const yahoo = {
  id: 'yahoo',
  label: 'Yahoo Finance (keyless, unofficial)',
  needsKey: null,
  quoteTtlMs: 5 * 60 * 1000,
  refreshBatchSize: 4,
  dailyBudget: null,

  async fetchQuote(symbol) {
    const url =
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
      '?interval=5m&range=1d';
    const data = await getJson(url);

    const meta = data?.chart?.result?.[0]?.meta;
    if (!meta) {
      const err = data?.chart?.error?.description ?? 'no result in response';
      throw new ProviderError(`Yahoo returned no data for ${symbol}: ${err}`);
    }

    const price = toNumber(meta.regularMarketPrice, 'regularMarketPrice');
    const previousClose = toNumber(
      meta.previousClose ?? meta.chartPreviousClose,
      'previousClose'
    );
    return {
      price,
      previousClose,
      change: price - previousClose,
      changePercent: ((price - previousClose) / previousClose) * 100,
      tradingDay: meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000).toISOString().slice(0, 10)
        : null,
    };
  },
};

// --- registry --------------------------------------------------------------

const PROVIDERS = { alphavantage, finnhub, yahoo };

export function getProvider(id) {
  const provider = PROVIDERS[id];
  if (!provider) {
    throw new Error(
      `Unknown PROVIDER "${id}". Valid options: ${Object.keys(PROVIDERS).join(', ')}`
    );
  }
  return provider;
}

export const providerIds = Object.keys(PROVIDERS);
