// Front-end: poll the server, render tiles, keep the "updated N ago" honest.
//
// There are no secrets here -- every key stays on the server. This file only
// ever talks to /api/indices.

const REFRESH_MS = 5 * 60 * 1000; // the 5-minute auto-refresh
const CLOCK_MS = 15 * 1000; // how often the relative timestamps re-render

const grid = document.getElementById('grid');
const statusLine = document.getElementById('status-line');
const providerNote = document.getElementById('provider-note');
const refreshButton = document.getElementById('refresh');
const themeButton = document.getElementById('theme-toggle');
const themeLabel = document.getElementById('theme-label');
const template = document.getElementById('tile-template');

let lastFetchedAt = null;

// --- formatting ------------------------------------------------------------

const priceFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatSigned(value, digits = 2) {
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''; // real minus sign
  return `${sign}${Math.abs(value).toFixed(digits)}`;
}

function relativeTime(ms) {
  if (ms == null) return 'unknown';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function absoluteTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// --- rendering -------------------------------------------------------------

function renderSkeletons(count = 4) {
  grid.innerHTML = '';
  for (let i = 0; i < count; i += 1) {
    const card = document.createElement('article');
    card.className = 'tile skeleton';
    card.innerHTML = `
      <div class="bar bar--short"></div>
      <div class="bar bar--value"></div>
      <div class="bar bar--short"></div>
      <div class="bar bar--mid"></div>
      <div class="bar bar--mid"></div>
      <div class="bar bar--short"></div>`;
    grid.append(card);
  }
}

function renderDelta(tile, index) {
  const deltaEl = tile.querySelector('.tile__delta');
  const arrowEl = tile.querySelector('.tile__arrow');
  const changeEl = tile.querySelector('.tile__change');
  const percentEl = tile.querySelector('.tile__percent');

  if (!index.quote) {
    deltaEl.classList.add('is-flat');
    arrowEl.textContent = '';
    changeEl.textContent = 'No data';
    percentEl.textContent = '';
    deltaEl.setAttribute('aria-label', 'No price data available');
    return;
  }

  const { change, changePercent } = index.quote;
  const direction = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';

  // Colour is NOT the only signal: the arrow glyph and the explicit +/- sign
  // both encode direction, which is what makes this readable for the ~8% of
  // men with red/green colour-vision deficiency.
  deltaEl.classList.toggle('is-up', direction === 'up');
  deltaEl.classList.toggle('is-down', direction === 'down');

  arrowEl.textContent = direction === 'up' ? '▲' : direction === 'down' ? '▼' : '—';
  changeEl.textContent = formatSigned(change);
  percentEl.textContent = `${formatSigned(changePercent)}%`;

  const spoken =
    direction === 'flat'
      ? 'unchanged'
      : `${direction} ${Math.abs(change).toFixed(2)} points, ` +
        `${direction} ${Math.abs(changePercent).toFixed(2)} percent`;
  deltaEl.setAttribute('aria-label', spoken);
}

function renderHeadlines(tile, index) {
  const list = tile.querySelector('.headlines');
  list.innerHTML = '';

  if (!index.headlines.length) {
    const li = document.createElement('li');
    li.className = 'explanation is-empty';
    li.textContent = 'No recent headlines found.';
    list.append(li);
    return;
  }

  for (const headline of index.headlines) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = headline.url ?? '#';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = headline.title;

    const source = document.createElement('span');
    source.className = 'source';
    source.textContent = headline.publishedAt
      ? `${headline.source} · ${relativeTime(Date.now() - new Date(headline.publishedAt))}`
      : headline.source;

    link.append(source);
    li.append(link);
    list.append(li);
  }
}

function renderTile(index) {
  const tile = template.content.firstElementChild.cloneNode(true);

  tile.querySelector('.tile__label').textContent = index.name;
  tile.querySelector('.tile__symbol').textContent = index.isProxy
    ? `via ${index.symbol}`
    : index.symbol;
  if (index.isProxy) {
    tile.querySelector('.tile__symbol').title =
      `${index.symbol} is an ETF that tracks this index closely, but is not the index itself.`;
  }

  tile.querySelector('.tile__value').textContent = index.quote
    ? priceFormat.format(index.quote.price)
    : '—';

  renderDelta(tile, index);

  // Be explicit about how old the number is. On a free tier it is often not
  // live, and quietly implying otherwise would be the wrong call.
  const asOf = tile.querySelector('.tile__asof');
  if (index.quoteError) {
    asOf.textContent = index.quoteError;
    asOf.classList.add('is-warning');
  } else {
    const age = relativeTime(index.quoteAgeMs);
    asOf.textContent = index.quoteStale
      ? `Price ${age} · cached, awaiting refresh`
      : `Price updated ${age}`;
  }

  renderHeadlines(tile, index);

  const explanation = tile.querySelector('.explanation');
  if (index.explanation) {
    explanation.textContent = index.explanation;
  } else {
    explanation.textContent = index.explanationError ?? 'No explanation available.';
    explanation.classList.add('is-empty');
  }

  return tile;
}

function renderStatus(data) {
  const parts = [`Updated ${relativeTime(Date.now() - new Date(data.fetchedAt))}`];

  if (data.budget?.limit) {
    parts.push(`${data.budget.remaining}/${data.budget.limit} API calls left today`);
  }
  if (!data.explanationsEnabled) {
    parts.push('explanations off');
  }
  statusLine.textContent = parts.join(' · ');

  const note = [`Prices from ${data.provider.label}. Headlines from Google News.`];
  if (data.budget?.limit) {
    note.push(
      `The free tier allows ${data.budget.limit} price requests per day, so prices ` +
        `refresh a few times a day rather than continuously. The page itself ` +
        `re-checks every 5 minutes. Set PROVIDER=finnhub in .env for genuinely ` +
        `5-minute prices.`
    );
  }
  providerNote.textContent = note.join(' ');
}

// --- data ------------------------------------------------------------------

async function load({ showSkeletons = false } = {}) {
  if (showSkeletons) renderSkeletons();
  refreshButton.disabled = true;
  grid.setAttribute('aria-busy', 'true');

  try {
    const res = await fetch('/api/indices');
    if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`);
    const data = await res.json();

    lastFetchedAt = data.fetchedAt;

    const fragment = document.createDocumentFragment();
    for (const index of data.indices) fragment.append(renderTile(index));
    grid.innerHTML = '';
    grid.append(fragment);

    renderStatus(data);
  } catch (err) {
    statusLine.textContent = `Could not reach the server: ${err.message}`;
    if (showSkeletons) grid.innerHTML = '';
  } finally {
    refreshButton.disabled = false;
    grid.setAttribute('aria-busy', 'false');
  }
}

// --- theme -----------------------------------------------------------------

function applyTheme(theme) {
  if (theme) {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
  const isDark =
    theme === 'dark' ||
    (!theme && window.matchMedia('(prefers-color-scheme: dark)').matches);
  themeLabel.textContent = isDark ? 'Light' : 'Dark';
  themeButton.setAttribute('aria-pressed', String(isDark));
}

// ?theme=dark / ?theme=light forces a mode for this page load without touching
// the saved preference -- handy for screenshots and for sharing a link.
const themeOverride = new URLSearchParams(location.search).get('theme');
applyTheme(
  themeOverride === 'dark' || themeOverride === 'light'
    ? themeOverride
    : localStorage.getItem('theme')
);

themeButton.addEventListener('click', () => {
  const isDark = themeButton.getAttribute('aria-pressed') === 'true';
  const next = isDark ? 'light' : 'dark';
  localStorage.setItem('theme', next);
  applyTheme(next);
});

// --- wiring ----------------------------------------------------------------

refreshButton.addEventListener('click', () => load());

// Keep the relative timestamp truthful between fetches.
setInterval(() => {
  if (!lastFetchedAt) return;
  const age = relativeTime(Date.now() - new Date(lastFetchedAt));
  statusLine.textContent = statusLine.textContent.replace(
    /^Updated [^·]+/,
    `Updated ${age} `
  );
}, CLOCK_MS);

setInterval(() => load(), REFRESH_MS);

// Catch up immediately when a backgrounded tab comes back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !lastFetchedAt) return;
  if (Date.now() - new Date(lastFetchedAt) > REFRESH_MS) load();
});

load({ showSkeletons: true });
