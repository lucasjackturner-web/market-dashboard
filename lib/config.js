// Which indices the dashboard tracks, and what symbol each data provider uses
// for them.
//
// Why symbols differ per provider: Alpha Vantage's free tier does not serve raw
// index symbols like ^GSPC. The usual workaround is to quote the ETF that
// tracks the index instead -- SPY tracks the S&P 500, QQQ tracks the Nasdaq
// 100, and so on. These track within a fraction of a percent of the index, but
// they are not the index, so the UI labels which symbol it actually used.

export const INDICES = [
  {
    id: 'sp500',
    name: 'S&P 500',
    symbols: { alphavantage: 'SPY', finnhub: 'SPY', yahoo: '^GSPC' },
    newsQuery: '"S&P 500" stock market',
  },
  {
    id: 'nasdaq',
    // Note: the ETF (QQQ) tracks the Nasdaq *100*, while Yahoo's ^IXIC is the
    // Nasdaq *Composite*. The display name is chosen per provider below.
    name: 'Nasdaq',
    nameByProvider: {
      alphavantage: 'Nasdaq 100',
      finnhub: 'Nasdaq 100',
      yahoo: 'Nasdaq Composite',
    },
    symbols: { alphavantage: 'QQQ', finnhub: 'QQQ', yahoo: '^IXIC' },
    newsQuery: 'Nasdaq stock market',
  },
  {
    id: 'dow',
    name: 'Dow Jones',
    symbols: { alphavantage: 'DIA', finnhub: 'DIA', yahoo: '^DJI' },
    newsQuery: '"Dow Jones" stock market',
  },
  {
    id: 'russell',
    name: 'Russell 2000',
    symbols: { alphavantage: 'IWM', finnhub: 'IWM', yahoo: '^RUT' },
    newsQuery: '"Russell 2000" small cap stocks',
  },
];

// Symbols that are ETF proxies rather than the index itself. Used to decide
// whether to show the "via SPY" style note in the UI.
const PROXY_SYMBOLS = new Set(['SPY', 'QQQ', 'DIA', 'IWM']);

export function describeIndex(index, provider) {
  const symbol = index.symbols[provider];
  return {
    id: index.id,
    name: index.nameByProvider?.[provider] ?? index.name,
    symbol,
    isProxy: PROXY_SYMBOLS.has(symbol),
    newsQuery: index.newsQuery,
  };
}
