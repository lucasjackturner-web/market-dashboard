# Market Indices Dashboard

Tracks the S&P 500, Nasdaq, Dow Jones, and Russell 2000. For each one it shows
the current price, the change since the previous close, two or three recent
headlines, and a short AI-written note on why it probably moved.

![layout](https://img.shields.io/badge/stack-Node%20%2B%20Express%20%2B%20vanilla%20JS-black)

---

## Running it

```bash
cd ~/Desktop/market-dashboard
npm start
```

Then open **http://localhost:3000**.

Stop the server with `Ctrl+C`. Use `npm run dev` instead of `npm start` to have
it restart automatically when you edit a file.

---

## How it fits together

```
Browser  ──GET /api/indices──>  server.js
                                   │
                                   ├── lib/providers.js  → Alpha Vantage (prices)
                                   ├── lib/news.js       → Google News RSS (headlines)
                                   ├── lib/explain.js    → Claude (the explanation)
                                   └── lib/cache.js      → keeps all of the above
                                                            from being re-fetched
```

The browser only ever talks to `/api/indices`. **Every API key stays on the
server** — none is ever sent to the page. That is the main reason this has a
backend at all instead of being a single HTML file.

| File | What it does |
|---|---|
| `server.js` | The web server. Decides what is stale and needs refetching. |
| `lib/config.js` | Which indices to track, and each provider's symbol for them. |
| `lib/providers.js` | The swappable price sources. |
| `lib/news.js` | Fetches and parses the Google News RSS feed. |
| `lib/explain.js` | Calls Claude to write the explanation. |
| `lib/cache.js` | In-memory cache that serves stale data rather than failing. |
| `public/` | The page itself: `index.html`, `styles.css`, `app.js`. |

---

## The refresh story (read this one)

The page re-checks the server **every 5 minutes**, as intended. But how often
the *underlying prices* actually change depends on your provider's free tier:

| Provider | Free limit | Real price freshness |
|---|---|---|
| **Alpha Vantage** (current) | 25 requests **per day** | Each index updates roughly every 4 hours |
| **Finnhub** | 60 requests **per minute** | A genuine 5-minute refresh |
| **Yahoo** | none (unofficial) | A genuine 5-minute refresh, *if* it doesn't block you |

25 requests/day across 4 indices is about 6 updates each per day. The server
therefore:

- caches each price for 4 hours,
- refreshes **one** index per pass rather than all four (so a single poll can't
  burn 4 calls),
- fetches all four immediately on a cold start, so you never stare at empty tiles,
- spaces requests ~1.5s apart (Alpha Vantage also caps bursts at ~1/second),
- stops at 25 calls and serves cached data instead of errors,
- labels every tile with how old its number actually is.

Each tile says either "Price updated 3m ago" or "Price 2h ago · cached,
awaiting refresh". It never implies data is live when it isn't.

### Switching to Finnhub for real 5-minute prices

1. Get a free key at <https://finnhub.io/register>
2. In `.env`, set `FINNHUB_API_KEY=your_key` and `PROVIDER=finnhub`
3. Restart the server

Nothing else changes — that is what the provider layer is for.

---

## Index symbols

Alpha Vantage's free tier **cannot quote raw index symbols** like `^GSPC`. The
standard workaround is to quote the ETF that tracks each index:

| Index | Symbol used | Note |
|---|---|---|
| S&P 500 | `SPY` | ETF, tracks the index closely |
| Nasdaq 100 | `QQQ` | ETF — tracks the Nasdaq **100**, not the Composite |
| Dow Jones | `DIA` | ETF |
| Russell 2000 | `IWM` | ETF |

These track within a fraction of a percent, but they are **not** the index —
so the UI shows "via SPY" on each tile rather than pretending otherwise. The
`yahoo` provider uses the real index symbols (`^GSPC`, `^IXIC`, `^DJI`, `^RUT`)
if you switch to it.

---

## About the AI explanations

- Model: `claude-opus-5`, at `low` effort (short task, keeps it fast and cheap).
- It only sees the price move and the same headlines you see. It's instructed to
  say "the headlines don't explain this" rather than invent a cause — and it
  does; small moves usually get "this is routine drift."
- Regenerated **only when the inputs change** (the move or the headline set),
  not on every poll. Typically a few cents per day.
- Turn them off by removing `ANTHROPIC_API_KEY` — the prices and headlines keep
  working.

They are generated text, not financial advice, and can be wrong.

---

## Accessibility notes

Green-up / red-down is the finance convention, but it is also the worst possible
pair for red-green colour blindness — a validator scored the two colours at
ΔE 4.6 under protanopia, well under the ΔE 8 threshold. So **colour is never the
only signal**:

- every delta carries a **▲ / ▼ arrow**
- every delta carries an explicit **+ / −** sign
- each has an `aria-label` like "up 28.40 points, up 0.46 percent"

If you edit the tile markup, keep the arrow and the sign. Dropping either one
makes the dashboard unreadable for roughly 8% of men.

Colours are from a validated palette: `#006300`/`#d03b3b` on light,
`#0ca30c`/`#e66767` on dark — all above 4.5:1 contrast against their surface.
Dark mode is a hand-picked set of steps, not an automatic inversion.

---

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `PROVIDER` | `alphavantage` | `alphavantage`, `finnhub`, or `yahoo` |
| `ALPHAVANTAGE_API_KEY` | — | Required when `PROVIDER=alphavantage` |
| `FINNHUB_API_KEY` | — | Required when `PROVIDER=finnhub` |
| `ANTHROPIC_API_KEY` | from shell | Explanations; read from the environment if not set here |
| `PORT` | `3000` | Port to serve on |
| `NEWS_TTL_MINUTES` | `60` | How long headlines stay cached |

`.env` is git-ignored. `.env.example` is the safe-to-commit template.

---

## Troubleshooting

**"Alpha Vantage daily limit reached"** — you've used all 25 calls. It resets at
00:00 UTC. Prices keep showing from cache. Switch to Finnhub to avoid this.

**Prices look hours old** — expected on Alpha Vantage's free tier; see the
refresh table above.

**Explanations say "No ANTHROPIC_API_KEY set"** — check with
`echo $ANTHROPIC_API_KEY`. If it's empty, uncomment the line in `.env` and paste
your key from <https://console.anthropic.com>.

**Yahoo provider returns HTTP 429** — Yahoo blocks some networks outright and
there is no fix; use `alphavantage` or `finnhub`.

**Port 3000 in use** — change `PORT` in `.env`, or run
`pkill -f "node server.js"` to stop a previous copy.
