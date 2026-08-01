// Headlines from Google News RSS.
//
// Chosen because it needs no API key, no signup, and returns current articles.
// (NewsAPI's free tier delays every article by 24 hours, which is useless for
// explaining a move that happened this morning.)
//
// The feed is XML. Rather than add an XML library, we pull the handful of
// fields we need with focused regexes -- safe here because Google's feed has a
// fixed, simple shape.

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

function decodeEntities(str) {
  return str
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&([a-z0-9#]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
    .trim();
}

function pickTag(xml, tag) {
  // Handles both <tag>text</tag> and <tag><![CDATA[text]]></tag>
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  if (!match) return null;
  const inner = match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  return decodeEntities(inner);
}

/**
 * Fetch up to `limit` recent headlines for a search query.
 * Returns [] rather than throwing, so one bad feed never blanks the dashboard.
 */
export async function fetchHeadlines(query, { limit = 3, timeoutMs = 15000 } = {}) {
  const url =
    'https://news.google.com/rss/search?q=' +
    encodeURIComponent(`${query} when:3d`) +
    '&hl=en-US&gl=US&ceid=US:en';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Google News returned HTTP ${res.status}`);
    const xml = await res.text();

    const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
    return items.slice(0, limit).map((item) => {
      const rawTitle = pickTag(item, 'title') ?? 'Untitled';
      const source = pickTag(item, 'source');
      // Google appends " - Publisher" to every title; drop it when we already
      // display the publisher separately.
      const title =
        source && rawTitle.endsWith(` - ${source}`)
          ? rawTitle.slice(0, -(source.length + 3))
          : rawTitle;
      const publishedAt = pickTag(item, 'pubDate');
      return {
        title,
        source: source ?? 'Unknown',
        url: pickTag(item, 'link'),
        publishedAt: publishedAt ? new Date(publishedAt).toISOString() : null,
      };
    });
  } catch (err) {
    console.warn(`[news] "${query}" failed: ${err.message}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
