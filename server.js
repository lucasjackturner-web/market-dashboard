// Market dashboard server.
//
// Everything that needs a secret happens here, never in the browser. The page
// calls one endpoint, /api/indices, and this file decides what is fresh enough
// to reuse and what needs refetching.

import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { INDICES, describeIndex } from './lib/config.js';
import {
  getProvider,
  budgetState,
  BudgetExhaustedError,
  RateLimitError,
} from './lib/providers.js';
import { fetchHeadlines } from './lib/news.js';
import { explainMove, hasCredentials } from './lib/explain.js';
import * as cache from './lib/cache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 3000);
const PROVIDER_ID = process.env.PROVIDER ?? 'alphavantage';
const NEWS_TTL_MS = Number(process.env.NEWS_TTL_MINUTES ?? 60) * 60 * 1000;
const EXPLAIN_RETRY_MS = 5 * 60 * 1000; // if an explanation failed, retry soon

const provider = getProvider(PROVIDER_ID);

// Fail loudly at startup rather than mysteriously at request time.
if (provider.needsKey && !process.env[provider.needsKey]) {
  console.error(
    `\n  Provider "${provider.id}" needs ${provider.needsKey} to be set in .env\n`
  );
  process.exit(1);
}
const apiKey = provider.needsKey ? process.env[provider.needsKey] : null;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// --- refresh helpers -------------------------------------------------------

// If two browser tabs poll at the same moment we do not want two upstream
// calls for the same symbol. Keep one in-flight promise per cache key.
const inFlight = new Map();

function once(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = fn().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

async function refreshQuote(meta) {
  const key = `quote:${provider.id}:${meta.symbol}`;
  return once(key, async () => {
    const quote = await provider.fetchQuote(meta.symbol, { apiKey });
    cache.set(key, quote, provider.quoteTtlMs);
    return quote;
  });
}

async function refreshNews(meta) {
  const key = `news:${meta.id}`;
  return once(key, async () => {
    const headlines = await fetchHeadlines(meta.newsQuery, { limit: 3 });
    // Only overwrite good data with good data -- an empty fetch (network blip)
    // should not wipe out headlines we already have.
    const existing = cache.get(key);
    if (headlines.length === 0 && existing?.value?.length) {
      cache.set(key, existing.value, NEWS_TTL_MS);
      return existing.value;
    }
    cache.set(key, headlines, NEWS_TTL_MS);
    return headlines;
  });
}

/**
 * An explanation is only worth regenerating when its inputs actually changed.
 * The signature captures the move and the headline set; if both are the same,
 * the previous paragraph is still the right answer and we skip the API call.
 */
function explanationSignature(quote, headlines) {
  const move = quote ? quote.changePercent.toFixed(2) : 'none';
  const titles = headlines.map((h) => h.title).join('|');
  return `${move}::${titles}`;
}

async function refreshExplanation(meta, quote, headlines) {
  const key = `explain:${meta.id}`;
  const signature = explanationSignature(quote, headlines);
  const cached = cache.get(key);

  if (cached?.value?.signature === signature && cached.value.text) {
    return cached.value;
  }
  // A previous attempt failed; back off briefly instead of retrying every poll.
  if (cached?.value?.error && !cache.needsRefresh(key)) {
    return cached.value;
  }
  if (!quote) {
    return { error: 'No price data yet, so there is nothing to explain.', signature };
  }

  return once(key, async () => {
    const result = await explainMove({ ...meta, quote, headlines });
    const value = { ...result, signature, generatedAt: new Date().toISOString() };
    // Successes are pinned by signature (long TTL); failures expire quickly.
    cache.set(key, value, result.error ? EXPLAIN_RETRY_MS : 24 * 60 * 60 * 1000);
    return value;
  });
}

// --- the one endpoint the page calls ---------------------------------------

app.get('/api/indices', async (_req, res) => {
  const metas = INDICES.map((index) => describeIndex(index, provider.id));

  // 1. Quotes. Two different rules, on purpose:
  //
  //    - Never fetched before? Always fetch. Otherwise a cold start with
  //      refreshBatchSize=1 would show one filled tile and three empty ones
  //      for the next 20 minutes.
  //    - Already have a value, just stale? Throttle to refreshBatchSize per
  //      pass. This is what stops a 25-calls-per-day budget evaporating.
  const empty = metas.filter(
    (m) => cache.get(`quote:${provider.id}:${m.symbol}`) === null
  );
  const stale = metas
    .filter((m) => {
      const key = `quote:${provider.id}:${m.symbol}`;
      return cache.get(key) !== null && cache.needsRefresh(key);
    })
    .sort(
      (a, b) =>
        (cache.ageMs(`quote:${provider.id}:${b.symbol}`) ?? 0) -
        (cache.ageMs(`quote:${provider.id}:${a.symbol}`) ?? 0) // oldest first
    )
    .slice(0, provider.refreshBatchSize);

  const quoteErrors = {};
  for (const meta of [...empty, ...stale]) {
    try {
      await refreshQuote(meta);
    } catch (err) {
      // A daily cap means every remaining symbol will fail too -- stop.
      if (err instanceof BudgetExhaustedError) {
        quoteErrors[meta.id] = err.message;
        break;
      }
      // A burst limit is transient: wait a beat and give it one more go.
      if (err instanceof RateLimitError) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        try {
          await refreshQuote(meta);
          continue;
        } catch (retryErr) {
          quoteErrors[meta.id] = retryErr.message;
          if (retryErr instanceof BudgetExhaustedError) break;
          continue;
        }
      }
      quoteErrors[meta.id] = err.message;
    }
  }

  // 2. Headlines. Free, so refresh all of them together.
  await Promise.all(
    metas
      .filter((m) => cache.needsRefresh(`news:${m.id}`))
      .map((m) => refreshNews(m).catch(() => []))
  );

  // 3. Explanations, once prices and headlines have settled.
  const payload = await Promise.all(
    metas.map(async (meta) => {
      const quoteKey = `quote:${provider.id}:${meta.symbol}`;
      const quote = cache.get(quoteKey)?.value ?? null;
      const headlines = cache.get(`news:${meta.id}`)?.value ?? [];
      const explanation = await refreshExplanation(meta, quote, headlines);

      return {
        id: meta.id,
        name: meta.name,
        symbol: meta.symbol,
        isProxy: meta.isProxy,
        quote,
        quoteAgeMs: cache.ageMs(quoteKey),
        quoteStale: quote ? cache.isStale(quoteKey) : true,
        quoteError: quoteErrors[meta.id] ?? (quote ? null : 'No price data yet.'),
        headlines,
        explanation: explanation.text ?? null,
        explanationError: explanation.error ?? null,
      };
    })
  );

  res.json({
    provider: { id: provider.id, label: provider.label },
    budget: budgetState(provider.id, provider.dailyBudget),
    explanationsEnabled: hasCredentials(),
    fetchedAt: new Date().toISOString(),
    indices: payload,
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    provider: provider.id,
    providerKeyPresent: provider.needsKey ? Boolean(apiKey) : true,
    anthropicKeyPresent: hasCredentials(),
    budget: budgetState(provider.id, provider.dailyBudget),
  });
});

app.listen(PORT, () => {
  console.log(`\n  Market dashboard running at http://localhost:${PORT}`);
  console.log(`  Data provider:  ${provider.label}`);
  if (provider.dailyBudget) {
    console.log(`  Daily budget:   ${provider.dailyBudget} requests (resets 00:00 UTC)`);
  }
  console.log(
    `  Explanations:   ${hasCredentials() ? 'on' : 'OFF (no ANTHROPIC_API_KEY)'}\n`
  );
});
