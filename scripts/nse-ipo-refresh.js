import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const origin = 'https://www.nseindia.in';
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayMs = 86_400_000;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function number(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?(?:E[+-]?\d+)?$/i.test(value)) return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}

function indiaDate(value) {
  const match = /^(\d\d)-([A-Z][a-z]{2})-(\d{4})$/.exec(value);
  requireValue(match && months.includes(match[2]), 'Invalid NSE issue date');
  const [, day, month, year] = match;
  const iso = [year, String(months.indexOf(month) + 1).padStart(2, '0'), day].join('-');
  requireValue(new Date(iso).toISOString().startsWith(iso), 'Invalid NSE calendar date');
  return iso;
}

function priceBand(value) {
  if (value === null || value === '' || value === '-' || value === 'TBA') return {};
  const match = /^Rs\.?\s*([\d,.]+)(?:\s+to\s+Rs\.?\s*([\d,.]+))?$/i.exec(value);
  requireValue(match, 'Invalid NSE price band');
  const priceLow = number(match[1].replaceAll(',', ''));
  const priceHigh = number((match[2] ?? match[1]).replaceAll(',', ''));
  requireValue(priceLow > 0 && priceHigh >= priceLow, 'Invalid NSE price values');
  return { priceLow, priceHigh };
}

export function parseIssues(payload, phase, reject = error => { throw error; }) {
  requireValue(Array.isArray(payload), 'Invalid NSE issue list');
  const issues = [];
  for (const row of payload) {
    try {
      const issue = parseIssue(row, phase);
      if (issue) issues.push(issue);
    } catch (error) {
      reject(error);
    }
  }
  return issues;
}

function parseIssue(row, phase) {
  requireValue(typeof row?.series === 'string', 'Missing NSE security series');
  const series = { EQ: 'EQ', Equity: 'EQ', SME: 'SME' }[row.series];
  if (!series) {
    requireValue(['DEBT', 'Debt', 'REIT', 'INVIT'].includes(row.series), 'Unknown NSE security series');
    return;
  }
  const symbol = row.symbol;
  requireValue(typeof symbol === 'string' && /^[A-Z0-9&_-]{1,30}$/.test(symbol), 'Invalid NSE symbol');
  requireValue(typeof row.companyName === 'string' && row.companyName.trim().length > 0
    && row.companyName.trim().length <= 120 && row.status === phase, 'Invalid NSE issue identity');
  const open = indiaDate(row.issueStartDate);
  const close = indiaDate(row.issueEndDate);
  requireValue(open <= close, 'Reversed NSE issue dates');
  const prices = priceBand(row.issuePrice);
  const total = number(row.noOfTime);
  const bid = number(row.noOfsharesBid);
  const offered = number(row.noOfSharesOffered);
  return {
    symbol, series, phase, total, bid, offered,
    fields: {
      name: row.companyName.trim(),
      board: series === 'SME' ? 'SME' : 'MAINBOARD',
      dates: { open, close },
      ...prices,
    },
  };
}

function issueUrl(issue) {
  const params = new URLSearchParams({ symbol: issue.symbol, series: issue.series, type: issue.phase });
  return origin + '/market-data/issue-information?' + params;
}

function prospectusUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && ['nsearchives.nseindia.com', 'archives.nseindia.com'].includes(url.hostname)) {
      return url.href;
    }
  } catch {
    // An empty or non-URL display value does not overwrite a document.
  }
}

// Registrars with an allotment page the app links to; keep in step with REGISTRARS in the app's Allotment.kt.
const REGISTRAR_CODES = [
  [/kfin/i, 'KFIN'], [/mufg|link intime/i, 'MUFG_INTIME'], [/big ?share/i, 'BIGSHARE'], [/skyline/i, 'SKYLINE'],
  [/cameo/i, 'CAMEO'], [/purva/i, 'PURVA'], [/maashitla/i, 'MAASHITLA'], [/\bmas services/i, 'MAS_SERVICES'],
  [/integrated registry/i, 'INTEGRATED'], [/mudra rta/i, 'MUDRA'],
];

const NOISE = /\b(ipo|ltd|limited|pvt|private|india|bse|nse|sme|emerge|u|o|c|the)\b/g;
/** Company name reduced for matching across sources: "Foodlink F&B Holdings (India) Ltd" -> "foodlink f b holdings". */
export const normalize = (name) => name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(NOISE, ' ').replace(/\s+/g, ' ').trim();

export function registrarCode(name) {
  return REGISTRAR_CODES.find(([pattern]) => pattern.test(name ?? ''))?.[1] ?? 'OTHER';
}

export function parseDetails(payload, issue) {
  const details = payload?.issueInfo;
  requireValue(details?.symbol === issue.symbol && Array.isArray(details.dataList), 'Invalid NSE issue details');
  const rows = new Map(details.dataList.filter(row => typeof row.title === 'string')
    .map(row => [row.title.trim(), typeof row.value === 'string' ? row.value.trim() : '']));
  const period = rows.get('Issue Period')?.split(/\s+to\s+/i).map(indiaDate);
  requireValue(period?.length === 2 && period[0] === issue.fields.dates.open
    && period[1] === issue.fields.dates.close, 'NSE issue detail dates differ from list');
  const lot = rows.get('Bid Lot') ?? rows.get('Lot Size') ?? rows.get('Minimum Order Quantity');
  const lotSize = number(lot?.match(/^([\d,]+)\s+Equity Shares?\b/i)?.[1].replaceAll(',', ''));
  const registrarName = rows.get('Name of the Registrar');
  const registrar = registrarCode(registrarName);
  const managers = rows.get('Book Running Lead Managers');
  const rhpUrl = prospectusUrl(rows.get('Red Herring Prospectus'));
  return {
    ...(Number.isSafeInteger(lotSize) && lotSize > 0 ? { lotSize } : {}),
    ...(registrarName ? { registrar } : {}),
    ...(managers ? { leadManagers: [managers] } : {}),
    ...(rhpUrl ? { rhpUrl } : {}),
  };
}

function sourceTime(value) {
  const match = /^Updated as on (\d{2}-[A-Za-z]{3}-\d{4}) ([0-2]\d:[0-5]\d:[0-5]\d)(?: hrs)?$/.exec(value);
  requireValue(match && Number(match[2].slice(0, 2)) < 24, 'Missing or invalid NSE bid time');
  return new Date(indiaDate(match[1]) + 'T' + match[2] + '+05:30').toISOString();
}

// New listings usually trade in EQ (mainboard) or ST (SME); some start in BE or SM.
const quoteSeries = { MAINBOARD: ['EQ', 'BE'], SME: ['ST', 'SM'] };

function quoteTime(value) {
  const match = /^(\d{2}-[A-Za-z]{3}-\d{4}) ([0-2]\d:[0-5]\d:[0-5]\d)$/.exec(value ?? '');
  requireValue(match && Number(match[2].slice(0, 2)) < 24, 'Missing or invalid NSE quote time');
  return new Date(indiaDate(match[1]) + 'T' + match[2] + '+05:30').toISOString();
}

/** Listing-day prices from NSE's quote for `ipo` = { symbol, board, listing: 'YYYY-MM-DD' }. */
export function parseQuote(payload, ipo, series, fetchedAt) {
  const quote = payload?.equityResponse?.[0];
  const meta = quote?.metaData;
  requireValue(meta?.symbol === ipo.symbol && meta.series === series, 'NSE quote is for another security');
  requireValue(indiaDate(String(quote.secInfo?.listingDate ?? '').slice(0, 11)) === ipo.listing, 'NSE listing date differs');
  const sourceAt = quoteTime(quote.lastUpdateTime);
  const sourceDay = new Date(Date.parse(sourceAt) + 330 * 60_000).toISOString().slice(0, 10);
  requireValue(sourceDay === ipo.listing && Date.parse(sourceAt) <= Date.parse(fetchedAt) + 60_000,
    'NSE quote is not from listing day');
  const prices = { openPrice: meta.open, lastPrice: quote.orderBook?.lastPrice, dayHigh: meta.dayHigh, dayLow: meta.dayLow };
  requireValue(Object.values(prices).every(value => Number.isFinite(value) && value > 0), 'Missing NSE listing prices');
  requireValue([prices.openPrice, prices.lastPrice].every(value => value >= prices.dayLow && value <= prices.dayHigh),
    'Inconsistent NSE listing prices');
  return { ...prices, at: fetchedAt, source: { exchange: 'NSE', fetchedAt, sourceAt } };
}

export async function fetchListingQuote(ipo, { request = fetch, clock = () => new Date(), wait = delay } = {}) {
  let lastError;
  for (const series of quoteSeries[ipo.board] ?? quoteSeries.MAINBOARD) {
    const params = new URLSearchParams({ functionName: 'getSymbolData', marketType: 'N', series, symbol: ipo.symbol });
    try {
      const payload = await getJson('/api/NextApi/apiClient/GetQuoteApi?' + params, { request, clock, wait });
      return parseQuote(payload, ipo, series, clock().toISOString());
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function categoryField(name) {
  if (/^Total$/i.test(name)) return 'total';
  if (/^Qualified Institutional Buyers\s*\(QIBs\)$/i.test(name)) return 'qib';
  if (/^Non Institutional Investors$/i.test(name)) return 'nii';
  if (/^Non Institutional Investors\s*\(Bid amount of more than Ten Lakh Rupees\)$/i.test(name)) return 'bnii';
  if (/^Non Institutional Investors\s*\(Bid amount of more than Two Lakh Rupees upto Ten Lakh Rupees\)$/i.test(name)) return 'snii';
  if (/^Retail Individual Investors\s*\(RIIs\)$/i.test(name)) return 'retail';
  if (/^Employees?$/i.test(name)) return 'employee';
}

export function parseSubscription(payload, issue, fetchedAt) {
  const consolidated = issue.series === 'EQ';
  const rows = consolidated ? payload?.dataList : payload?.data;
  requireValue(Array.isArray(rows) && rows[0]?.category === 'Category', 'Invalid NSE bid response');
  const sourceAt = sourceTime(payload.updateTime);
  const sourceDay = new Date(Date.parse(sourceAt) + 330 * 60_000).toISOString().slice(0, 10);
  const { open, close } = issue.fields.dates;
  requireValue(sourceDay >= open && Date.parse(sourceDay) <= Date.parse(close) + 2 * dayMs
    && Date.parse(sourceAt) <= Date.parse(fetchedAt) + 60_000, 'NSE bid response has an unrelated timestamp');
  const fields = {};
  if (consolidated) {
    const seen = new Set();
    for (const row of rows.slice(1)) {
      requireValue(typeof row?.category === 'string', 'Invalid NSE bid category');
      const field = categoryField(row.category.trim());
      if (!field) continue;
      requireValue(!seen.has(field), 'Duplicate NSE bid category');
      seen.add(field);
      const offered = number(row.noOfShareOffered);
      const bid = number(row.noOfSharesBid);
      const ratio = number(row.noOfTotalMeant);
      if (offered === 0 && field !== 'total') continue;
      requireValue(offered > 0 && bid !== undefined && ratio !== undefined
        && Math.abs(ratio - bid / offered) <= 0.005001, 'Invalid NSE category ratio');
      fields[field] = ratio;
    }
  } else {
    const totals = rows.filter(row => row?.category === 'Total');
    requireValue(totals.length === 1 && issue.offered > 0 && issue.bid !== undefined
      && issue.bid === number(totals[0].noOfshareBid) && issue.total !== undefined
      && Math.abs(issue.total - issue.bid / issue.offered) <= 0.005001, 'NSE SME total could not be verified');
    fields.total = issue.total;
  }
  requireValue(fields.total !== undefined, 'Missing NSE total bid multiple');
  let day = 0;
  for (let date = Date.parse(open); date <= Date.parse(sourceDay < close ? sourceDay : close); date += dayMs) {
    const weekday = new Date(date).getUTCDay();
    if (weekday > 0 && weekday < 6) day += 1;
  }
  return {
    ...fields,
    day: Math.max(1, day),
    at: fetchedAt,
    source: {
      exchange: 'NSE',
      scope: consolidated ? 'CONSOLIDATED' : 'EXCHANGE_ONLY',
      url: issueUrl(issue),
      fetchedAt,
      sourceAt,
    },
  };
}

const detailsMaxAge = 6 * 60 * 60_000;
const retryableStatuses = new Set([429, 502, 503, 504]);

function retryDelay(response, attempt, now) {
  const header = response.headers.get('Retry-After')?.trim();
  if (!header) return 500 * (attempt + 1);
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now.getTime()) : 500 * (attempt + 1);
}

async function getJson(path, { request, clock, wait }) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await request(origin + path, {
      signal: AbortSignal.timeout(12_000),
      headers: { Accept: 'application/json' },
      redirect: 'error',
    });
    if (response.ok) {
      if (!response.headers.get('content-type')?.includes('application/json')) {
        throw new Error('Expected JSON from ' + path);
      }
      return response.json();
    }
    const pause = retryDelay(response, attempt, clock());
    await response.body?.cancel();
    if (attempt >= 2 || !retryableStatuses.has(response.status) || pause > 10_000) {
      throw new Error('HTTP ' + response.status + ' for ' + path);
    }
    await wait(pause);
  }
}

function detailsKey(issue) {
  const identity = JSON.stringify([issue.symbol, issue.series, issue.fields.dates.open]);
  return createHash('sha256').update(identity).digest('hex');
}

async function issueDetails(issue, params, { json, clock, readDetails, saveDetails, report }) {
  const key = detailsKey(issue);
  const signature = JSON.stringify([issue.phase, issue.fields]);
  if (readDetails) {
    try {
      const cached = await readDetails(key);
      const age = clock().getTime() - Date.parse(cached?.fetchedAt);
      if (cached?.signature === signature && age >= 0 && age < detailsMaxAge) {
        return { fields: parseDetails(cached.payload, issue), status: 'CACHED' };
      }
    } catch (error) {
      report('NSE detail cache read ' + issue.symbol + ': ' + error.message);
    }
  }

  const payload = await json('/api/ipo-detail?' + params);
  const fields = parseDetails(payload, issue);
  if (saveDetails) {
    try {
      await saveDetails(key, { signature, payload, fetchedAt: clock().toISOString() });
    } catch (error) {
      report('NSE detail cache write ' + issue.symbol + ': ' + error.message);
    }
  }
  return { fields, status: 'FRESH' };
}

export async function fetchNse({
  request = fetch, clock = () => new Date(), wait = delay, report = console.error,
  readDetails, saveDetails,
} = {}) {
  const issues = [];
  let failures = 0;
  const json = path => getJson(path, { request, clock, wait });
  const attempt = async (label, action) => {
    try {
      return await action();
    } catch (error) {
      failures += 1;
      report(label + ': ' + error.message);
    }
  };
  const list = async (path, phase) => {
    let rejected = 0;
    const rows = await attempt('NSE ' + phase, async () => {
      return parseIssues(await json(path), phase, error => {
        rejected += 1;
        failures += 1;
        report('NSE ' + phase + ' row: ' + error.message);
      });
    });
    const status = !rows || (rejected > 0 && rows.length === 0) ? 'FAILED' : rejected ? 'PARTIAL' : 'OK';
    return { rows: rows ?? [], status };
  };
  const [active, upcoming] = await Promise.all([
    list('/api/ipo-current-issue', 'Active'),
    list('/api/all-upcoming-issues?category=ipo', 'Forthcoming'),
  ]);
  const health = {
    activeListStatus: active.status,
    upcomingListStatus: upcoming.status,
    bidSuccesses: 0,
    bidFailures: 0,
    metadataFailures: 0,
  };
  const read = new Set();
  for (const issue of [...active.rows, ...upcoming.rows]) {
    const key = issue.symbol + ':' + issue.fields.dates.open;
    if (read.has(key)) continue;
    read.add(key);

    const checkedAt = clock().toISOString();
    const params = new URLSearchParams({ symbol: issue.symbol, series: issue.series });
    const details = await attempt('NSE details ' + issue.symbol, () =>
      issueDetails(issue, params, { json, clock, readDetails, saveDetails, report }));
    if (!details) health.metadataFailures += 1;
    const issueHealth = {
      checkedAt,
      metadataStatus: details?.status ?? 'FAILED',
      bidStatus: 'NOT_APPLICABLE',
    };
    let subscription;
    // NSE lists an issue as active before bidding starts at 10:00 India time, with no bid time yet.
    const biddingStarted = clock() >= new Date(issue.fields.dates.open + 'T10:00:00+05:30');
    if (issue.phase === 'Active' && biddingStarted) {
      issueHealth.attemptedAt = clock().toISOString();
      const path = issue.series === 'EQ'
        ? '/api/ipo-active-category?symbol=' + encodeURIComponent(issue.symbol)
        : '/api/ipo-bid-details?' + params;
      subscription = await attempt('NSE bids ' + issue.symbol, async () => {
        const result = await json(path);
        return parseSubscription(result, issue, clock().toISOString());
      });
      if (subscription) {
        health.bidSuccesses += 1;
        issueHealth.bidStatus = 'SUCCESS';
        issueHealth.lastSuccessfulCheckAt = subscription.source.fetchedAt;
        issueHealth.sourceAt = subscription.source.sourceAt;
      } else {
        health.bidFailures += 1;
        issueHealth.bidStatus = 'FAILED';
      }
    }
    issues.push({
      symbol: issue.symbol,
      fields: { ...issue.fields, ...details?.fields },
      source: { url: issueUrl(issue), fetchedAt: checkedAt },
      health: issueHealth,
      ...(subscription ? { subscription } : {}),
    });
  }
  return { issues, failures, health };
}

export function draftId(issue) {
  const symbol = issue.symbol.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  const hash = createHash('sha256').update(issue.symbol).digest('hex').slice(0, 8);
  return ['nse', symbol, issue.fields.dates.open, hash].join('-');
}

export function ipoPatch(issue, stored, { staleCheck = false } = {}) {
  if (stored && (stored.exchangeIds?.NSE !== issue.symbol || stored.dates?.open !== issue.fields.dates.open)) return null;
  const patch = {};
  if (!staleCheck && !(stored?.exchangeSources?.NSE?.fetchedAt > issue.source.fetchedAt)) {
    const { dates, ...facts } = issue.fields;
    // Keep editorial fields. The exact exchange mapping authorizes other exchange facts.
    for (const key of ['name', 'registrar', 'leadManagers', 'rhpUrl']) {
      if (stored?.[key]?.length) delete facts[key];
    }
    for (const [key, value] of Object.entries({ ...facts, dates: { ...stored?.dates, ...dates } })) {
      if (!isDeepStrictEqual(value, stored?.[key])) patch[key] = value;
    }
    if (Object.keys(patch).length || stored?.exchangeSources?.NSE?.url !== issue.source.url) {
      patch.exchangeSources = { ...stored?.exchangeSources, NSE: issue.source };
    }
  }
  if (!stored) {
    Object.assign(patch, {
      exchangeIds: { NSE: issue.symbol },
      exchanges: ['NSE'],
      published: false,
      status: 'UPCOMING',
    });
  }
  const incoming = issue.subscription;
  const previous = stored?.subscription;
  const previousAt = previous?.source?.sourceAt ?? previous?.at;
  if (incoming && (!previousAt || incoming.source.sourceAt > previousAt)
    && (!previous?.source?.fetchedAt || incoming.at >= previous.source.fetchedAt)) {
    patch.subscription = incoming;
  }
  if (Object.keys(patch).length) {
    const changedAt = patch.subscription?.at ?? issue.source.fetchedAt;
    patch.updatedAt = stored?.updatedAt > changedAt ? stored.updatedAt : changedAt;
  }
  return patch;
}
