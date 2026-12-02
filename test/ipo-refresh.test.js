import assert from 'node:assert/strict';
import test from 'node:test';
import {
  draftId, fetchListingQuote, fetchNse, ipoPatch, parseDetails, parseIssues, parseQuote, parseSubscription, registrarCode,
} from '../scripts/nse-ipo-refresh.js';

test('maps registrar names, including SME registrars, to codes the app links to', () => {
  assert.equal(registrarCode('KFin Technologies Limited'), 'KFIN');
  assert.equal(registrarCode('MUFG Intime India Private Limited (formerly Link Intime)'), 'MUFG_INTIME');
  assert.equal(registrarCode('Big Share Services Private Limited'), 'BIGSHARE');
  assert.equal(registrarCode('Skyline Financial Services Private Limited'), 'SKYLINE');
  assert.equal(registrarCode('Cameo Corporate Services Limited'), 'CAMEO');
  assert.equal(registrarCode('Purva Sharegistry (India) Pvt. Ltd.'), 'PURVA');
  assert.equal(registrarCode('Maashitla Securities Private Limited'), 'MAASHITLA');
  assert.equal(registrarCode('MAS Services Limited'), 'MAS_SERVICES');
  assert.equal(registrarCode('Integrated Registry Management Services'), 'INTEGRATED');
  assert.equal(registrarCode('Mudra RTA Ventures Private Limited'), 'MUDRA');
  assert.equal(registrarCode('Some New Registrar Ltd'), 'OTHER');
  assert.equal(registrarCode(undefined), 'OTHER');
});
import { refreshIssues, refreshListings, writeIssue } from '../scripts/refresh-ipos.js';
import { GMP_TOPIC, gmpAlertsDue, sendGmpAlerts } from '../scripts/gmp-alerts.js';

const fetchedAt = '2026-11-30T12:00:00.000Z';
const newTime = '2026-11-30T12:15:00.000Z';

const activeRow = {
  companyName: 'Example Industries Limited',
  issueStartDate: '26-Nov-2026',
  issueEndDate: '30-Nov-2026',
  issuePrice: 'Rs.181 to Rs.191',
  series: 'EQ',
  status: 'Active',
  symbol: 'EXAMPLE',
};
const [active] = parseIssues([activeRow], 'Active');
const detail = {
  issueInfo: {
    symbol: 'EXAMPLE',
    dataList: [
      { title: 'Issue Period', value: '26-Nov-2026 to 30-Nov-2026' },
      { title: 'Bid Lot', value: '78 Equity Shares and in multiples thereof' },
      { title: 'Name of the Registrar', value: 'MUFG Intime India Private Limited' },
      { title: 'Book Running Lead Managers', value: 'Example Capital Limited' },
      { title: 'Red Herring Prospectus', value: 'https://nsearchives.nseindia.com/content/ipo/RHP_EXAMPLE.zip' },
    ],
  },
};
const bidRow = (category, shares, bid, ratio) => ({
  category, noOfShareOffered: shares, noOfSharesBid: bid, noOfTotalMeant: ratio,
});
const bids = {
  dataList: [
    { category: 'Category' },
    bidRow('Qualified Institutional Buyers(QIBs)', '1.0E3', '1500', '1.5'),
    bidRow('Employees', '0', '0', '0.00'),
    bidRow('Total', '6.0E3', '1.2E4', '2'),
  ],
  updateTime: 'Updated as on 30-Nov-2026 17:00:00',
};

const subscription = parseSubscription(bids, active, fetchedAt);
const item = {
  symbol: active.symbol,
  fields: { ...active.fields, ...parseDetails(detail, active) },
  source: { url: subscription.source.url, fetchedAt },
  subscription,
};

test('validates observed NSE list and detail formats and leaves unavailable fields absent', () => {
  assert.deepEqual(active.fields.dates, { open: '2026-11-26', close: '2026-11-30' });
  assert.equal(active.fields.priceHigh, 191);
  assert.equal(item.fields.lotSize, 78);
  assert.equal(item.fields.registrar, 'MUFG_INTIME');
  assert.match(item.fields.rhpUrl, /^https:/);
  assert.equal(item.fields.issueSizeCr, undefined);
  assert.throws(() => parseIssues([activeRow], 'Forthcoming'), /identity/);
  assert.throws(() => parseIssues([{ ...activeRow, issueStartDate: '31-Nov-2026' }], 'Active'), /calendar date/);
  assert.throws(() => parseDetails({ issueInfo: { ...detail.issueInfo, symbol: 'WRONG' } }, active), /details/);
  const [nowUpcoming] = parseIssues([{ ...activeRow, issuePrice: 'Rs.99', status: 'Forthcoming', series: 'Equity' }], 'Forthcoming');
  assert.equal(nowUpcoming.fields.priceLow, 99);
  assert.equal(nowUpcoming.fields.priceHigh, 99);
});

test('uses the consolidated total directly and handles timestamps and absent categories', () => {
  assert.equal(subscription.total, 2);
  assert.equal(subscription.qib, 1.5);
  assert.equal(subscription.employee, undefined);
  assert.equal(subscription.retail, undefined);
  assert.equal(subscription.day, 3);
  assert.equal(subscription.source.sourceAt, '2026-11-30T11:30:00.000Z');
  assert.equal(subscription.source.fetchedAt, fetchedAt);
  assert.equal(subscription.source.scope, 'CONSOLIDATED');
  assert.equal(subscription.at, fetchedAt);
  assert.throws(() => parseSubscription({ ...bids, updateTime: 'Updated as on null' }, active, fetchedAt), /bid time/);
  assert.throws(() => parseSubscription({ ...bids, updateTime: 'Updated as on 25-Nov-2026 17:00:00' }, active, fetchedAt), /unrelated/);
  assert.throws(() => parseSubscription({ ...bids, dataList: bids.dataList.slice(0, -1) }, active, fetchedAt), /total bid multiple/);
  const wrong = { ...bids, dataList: [{ category: 'Category' }, bidRow('Total', '100', '200', '256')] };
  assert.throws(() => parseSubscription(wrong, active, fetchedAt), /invalid NSE category ratio/i);
});

test('SME requires matching published totals and preserves distinct indicative scope', () => {
  const [sme] = parseIssues([{
    ...activeRow, series: 'SME', noOfTime: '1.24', noOfsharesBid: '1243', noOfSharesOffered: '1000',
  }], 'Active');
  const response = {
    data: [
      { category: 'Category' },
      { category: 'Qualified Institutional Buyers(QIBs)', noOfshareBid: '282' },
      { category: 'Total', noOfshareBid: '1243' },
    ],
    updateTime: 'Updated as on 30-Nov-2026 17:00:03 hrs',
  };
  const snapshot = parseSubscription(response, sme, fetchedAt);
  assert.equal(snapshot.total, 1.24);
  assert.equal(snapshot.qib, undefined);
  assert.equal(snapshot.source.scope, 'EXCHANGE_ONLY');
  assert.throws(() => parseSubscription(response, { ...sme, bid: 1260 }, fetchedAt), /could not be verified/);
});

test('isolates rejected source rows and failed bid responses without attaching a snapshot', async () => {
  const issues = await fetchNse({
    request: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('ipo-current-issue')) return Response.json([activeRow, { ...activeRow, symbol: 'BROKEN', issuePrice: '?' }]);
      if (path.endsWith('all-upcoming-issues')) return Response.json([]);
      if (path.endsWith('ipo-detail')) return Response.json(detail);
      return new Response('Forbidden', { status: 403 });
    },
    clock: () => new Date(fetchedAt),
    report: () => {},
  });
  assert.equal(issues.failures, 2);
  assert.equal(issues.issues.length, 1);
  assert.equal(issues.issues[0].fields.lotSize, 78);
  assert.equal(issues.issues[0].subscription, undefined);
  assert.equal(ipoPatch(issues.issues[0], ipoPatch(item)).subscription, undefined);
});

test('does not check bids for an active issue before bidding opens at 10:00 India time', async () => {
  let bidRequests = 0;
  const run = at => fetchNse({
    request: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('ipo-current-issue')) return Response.json([activeRow]);
      if (path.endsWith('all-upcoming-issues')) return Response.json([]);
      if (path.endsWith('ipo-detail')) return Response.json(detail);
      bidRequests++;
      return Response.json({ ...bids, updateTime: 'Updated as on null' });
    },
    clock: () => new Date(at),
    report: () => {},
  });
  const early = await run('2026-11-26T04:29:00.000Z'); // 09:59 India time on the opening day
  assert.equal(bidRequests, 0);
  assert.equal(early.failures, 0);
  assert.equal(early.health.bidFailures, 0);
  assert.equal(early.issues[0].health.bidStatus, 'NOT_APPLICABLE');
  const open = await run('2026-11-26T04:30:00.000Z'); // 10:00, a missing bid time is a real failure
  assert.equal(bidRequests, 1);
  assert.equal(open.issues[0].health.bidStatus, 'FAILED');
});

test('mapping protects issue identity, observations from older sources, and editorial fields', () => {
  const saved = {
    ...ipoPatch(item),
    name: 'Editorial name',
    published: true,
    gmp: { value: 20 },
    documents: [{ title: 'Manual note' }],
    dates: { ...active.fields.dates, listing: '2026-12-03' },
    subscription: { total: 3, at: newTime },
  };
  const patch = ipoPatch(item, saved);
  assert.equal(patch.subscription, undefined);
  for (const field of ['name', 'published', 'gmp', 'documents', 'status']) {
    assert.equal(patch[field], undefined);
  }
  assert.equal(({ ...saved, ...patch }).dates.listing, '2026-12-03');
  assert.equal(ipoPatch(item, { ...saved, exchangeIds: { NSE: 'OTHER' } }), null);
  assert.equal(ipoPatch(item, { ...saved, dates: { open: '2025-11-26' } }), null);
  const retry = { ...item, source: { ...item.source, fetchedAt: newTime } };
  assert.equal(ipoPatch(retry, ipoPatch(item)).subscription, undefined);
});

function firestore(initial = {}, failCommit = false) {
  const documents = new Map(Object.entries(initial));
  function collection(path) {
    return {
      doc: id => ({
        path: path + '/' + id, id, collection: name => collection(path + '/' + id + '/' + name),
        update: async patch => { documents.set(path + '/' + id, { ...documents.get(path + '/' + id), ...patch }); },
      }),
      where: (field, operator, value) => ({
        path, field, operator, value,
        // Plain (non-transaction) equality query over the collection's direct documents.
        get: async () => ({
          docs: [...documents]
            .filter(([key, data]) => key.startsWith(path + '/') && key.split('/').length === path.split('/').length + 1
              && field.split('.').reduce((at, part) => at?.[part], data) === value)
            .map(([key, data]) => ({ id: key.split('/').at(-1), data: () => data })),
        }),
      }),
    };
  }
  return {
    documents,
    collection,
    async runTransaction(run) {
      const staged = new Map();
      const result = await run({
        async get(ref) {
          if (!ref.field) return {
            exists: documents.has(ref.path),
            data: () => documents.get(ref.path),
          };
          assert.equal(ref.operator, '==');
          const docs = [];
          for (const [path, value] of documents) {
            const parts = path.split('/');
            const field = ref.field.split('.').reduce((at, part) => at?.[part], value);
            if (parts.length !== 2 || parts[0] !== ref.path || field !== ref.value) continue;
            docs.push({ id: parts[1], ref: collection(parts[0]).doc(parts[1]), data: () => value });
          }
          return { docs };
        },
        create(ref, data) {
          assert.equal(documents.has(ref.path), false);
          staged.set(ref.path, data);
        },
        update(ref, patch) {
          staged.set(ref.path, { ...documents.get(ref.path), ...patch });
        },
        set(ref, data) {
          staged.set(ref.path, data);
        },
      });
      if (failCommit) throw new Error('Commit rejected');
      for (const [path, data] of staged) documents.set(path, data);
      return result;
    },
  };
}

test('writes a draft and history in one transaction and does not duplicate a source observation', async () => {
  const db = firestore();
  const path = 'ipos/' + draftId(item);
  assert.equal(await writeIssue(db, item), 'draft');
  // Complete (price band, lot, board), so the job's own draft goes live straight away.
  assert.equal(db.documents.get(path).published, true);
  assert.deepEqual(db.documents.get(path).subscription, item.subscription);
  assert.equal(db.documents.size, 2);
  assert.deepEqual([...db.documents.entries()].find(([key]) => key.includes('/subscriptionHistory/'))?.[1], item.subscription);
  assert.equal(await writeIssue(db, item), 'retained');
  assert.equal(db.documents.size, 2);
  const brokenDb = firestore({}, true);
  await assert.rejects(writeIssue(brokenDb, item), /Commit rejected/);
  assert.equal(brokenDb.documents.size, 0);
});

test('respects a cleared generated mapping and refuses multiple published mappings', async () => {
  const path = 'ipos/' + draftId(item);
  const withoutMapping = { ...ipoPatch(item), exchangeIds: {} };
  const db = firestore({ [path]: withoutMapping });
  assert.equal(await writeIssue(db, item), 'retained');
  assert.equal(db.documents.get(path), withoutMapping);
  const published = { ...ipoPatch(item), published: true };
  await assert.rejects(writeIssue(firestore({ [path]: published, 'ipos/old': published }), item), /Multiple IPOs/);
  const mapped = firestore({ [path]: ipoPatch(item), 'ipos/old': { ...published, subscription: null, gmp: { value: 7 } } });
  assert.equal(await writeIssue(mapped, item), 'updated');
  assert.deepEqual(mapped.documents.get('ipos/old').gmp, { value: 7 });
  assert.equal(mapped.documents.get('ipos/old').subscription.total, 2);
});


test('uses unexpired details but always checks bids', async () => {
  let details = 0;
  let requestsForBids = 0;
  const cache = new Map();
  let now = fetchedAt;
  const options = {
    clock: () => new Date(now),
    readDetails: key => cache.get(key),
    saveDetails: (key, data) => cache.set(key, data),
    report: () => {},
    request: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('ipo-current-issue')) return Response.json([activeRow]);
      if (path.endsWith('all-upcoming-issues')) return Response.json([]);
      if (path.endsWith('ipo-detail')) {
        details++;
        return Response.json(detail);
      }
      requestsForBids++;
      return Response.json(bids);
    },
  };
  assert.equal((await fetchNse(options)).issues[0].health.metadataStatus, 'FRESH');
  now = newTime;
  const cached = (await fetchNse(options)).issues[0];
  assert.equal(cached.health.metadataStatus, 'CACHED');
  assert.equal(cached.health.lastSuccessfulCheckAt, newTime);
  assert.equal(cached.health.sourceAt, subscription.source.sourceAt);
  assert.equal(details, 1);
  now = '2026-11-30T18:00:00.000Z';
  assert.equal((await fetchNse(options)).issues[0].health.metadataStatus, 'FRESH');
  assert.equal(details, 2);
  assert.equal(requestsForBids, 3);
});

test('retries transient responses within a bounded window and leaves forbidden requests alone', async () => {
  const waits = [];
  let activeCalls = 0;
  let upcomingCalls = 0;
  const result = await fetchNse({
    clock: () => new Date(fetchedAt),
    wait: async ms => waits.push(ms),
    report: () => {},
    request: async url => {
      if (url.endsWith('ipo-current-issue')) {
        if (++activeCalls === 1) return new Response('', { status: 429, headers: { 'Retry-After': '2' } });
        return Response.json([]);
      }
      upcomingCalls++;
      return new Response('', { status: 403 });
    },
  });
  assert.deepEqual(waits, [2000]);
  assert.equal(upcomingCalls, 1);
  assert.equal(result.health.activeListStatus, 'OK');
  assert.equal(result.health.upcomingListStatus, 'FAILED');
});

test('separates checked health from unchanged facts and preserves health across failed bids', async () => {
  const db = firestore();
  const path = 'ipos/' + draftId(item);
  const healthPath = path + '/sourceHealth/NSE';
  const issue = {
    ...item,
    health: {
      checkedAt: fetchedAt,
      metadataStatus: 'FRESH',
      bidStatus: 'SUCCESS',
      attemptedAt: fetchedAt,
      lastSuccessfulCheckAt: fetchedAt,
      sourceAt: subscription.source.sourceAt,
    },
  };
  await writeIssue(db, issue);
  const before = db.documents.get(path);
  const repeated = {
    ...issue,
    source: { ...issue.source, fetchedAt: newTime },
    health: { ...issue.health, checkedAt: newTime, attemptedAt: newTime, lastSuccessfulCheckAt: newTime },
  };
  assert.equal(await writeIssue(db, repeated), 'retained');
  assert.equal(db.documents.get(path), before);
  const failedTime = '2026-11-30T12:30:00.000Z';
  const failed = {
    ...repeated,
    subscription: undefined,
    source: { ...repeated.source, fetchedAt: failedTime },
    health: { checkedAt: failedTime, bidStatus: 'FAILED', attemptedAt: failedTime, metadataStatus: 'FAILED' },
  };
  await writeIssue(db, failed);
  await writeIssue(db, repeated);
  assert.deepEqual(db.documents.get(healthPath), {
    ...failed.health, lastSuccessfulCheckAt: newTime, sourceAt: subscription.source.sourceAt,
  });
  assert.equal(db.documents.get(path), before);
  assert.equal(db.documents.size, 3);
});


test('reports distinct list, metadata, and bid failures in the run summary', async () => {
  const db = firestore();
  const options = {
    db,
    clock: () => new Date(fetchedAt),
    log: () => {},
    report: () => {},
  };
  const { run, failures } = await refreshIssues({
    ...options,
    pull: async dependencies => fetchNse({
      ...dependencies,
      request: async url => {
        if (url.endsWith('ipo-current-issue')) return Response.json([activeRow]);
        return new Response('', { status: 403 });
      },
    }),
  });
  assert.equal(failures, 3);
  assert.deepEqual(run, {
    startedAt: fetchedAt,
    finishedAt: fetchedAt,
    status: 'PARTIAL',
    activeListStatus: 'OK',
    upcomingListStatus: 'FAILED',
    bidSuccesses: 0,
    bidFailures: 1,
    metadataFailures: 1,
    issuesSeen: 1,
    writeFailures: 0,
    listingChecks: 0,
    listingFailures: 0,
    gmpAlertsSent: 0,
    gmpAlertFailures: 0,
  });
  assert.deepEqual(db.documents.get('ingestionRuns/latest'), run);
  await refreshIssues({
    ...options,
    clock: () => new Date('2026-11-30T11:59:00.000Z'),
    pull: () => fetchNse({ report: () => {}, request: async () => new Response('', { status: 403 }) }),
  });
  assert.deepEqual(db.documents.get('ingestionRuns/latest'), run);
});

test('fails safely when dates change and fresh metadata cannot be validated', async () => {
  const cache = new Map();
  let row = activeRow;
  let now = fetchedAt;
  const fetchOptions = {
    clock: () => new Date(now),
    readDetails: key => cache.get(key),
    saveDetails: (key, entry) => cache.set(key, entry),
    report: () => {},
    request: async url => {
      if (url.endsWith('ipo-current-issue')) return Response.json([row]);
      if (url.includes('all-upcoming-issues')) return Response.json([]);
      return Response.json(url.includes('ipo-detail') ? detail : bids);
    },
  };
  await fetchNse(fetchOptions);
  row = { ...activeRow, issueEndDate: '01-Dec-2026' };
  now = newTime;
  const result = await fetchNse(fetchOptions);
  assert.equal(result.issues[0].fields.dates.close, '2026-12-01');
  assert.equal(result.issues[0].fields.lotSize, undefined);
  assert.equal(result.issues[0].health.metadataStatus, 'FAILED');
  assert.equal(result.issues[0].health.bidStatus, 'SUCCESS');
  assert.equal(cache.size, 1);
});

test('does not retry before a long Retry-After window has elapsed', async () => {
  let waits = 0;
  const result = await fetchNse({
    clock: () => new Date(fetchedAt),
    report: () => {},
    wait: async () => { waits++; },
    request: async () => new Response('', { status: 503, headers: { 'Retry-After': '90' } }),
  });
  assert.equal(waits, 0);
  assert.equal(result.failures, 2);
  assert.equal(result.health.activeListStatus, 'FAILED');
  assert.equal(result.health.upcomingListStatus, 'FAILED');
});

test('keeps late-arriving unique history even when the latest check or manual snapshot is newer', async () => {
  const path = 'ipos/' + draftId(item);
  const failure = {
    ...item,
    source: { ...item.source, fetchedAt: newTime },
    subscription: undefined,
    health: { checkedAt: newTime, attemptedAt: newTime, bidStatus: 'FAILED', metadataStatus: 'FAILED' },
  };
  const lateSuccess = {
    ...item,
    health: {
      checkedAt: fetchedAt, attemptedAt: fetchedAt, lastSuccessfulCheckAt: fetchedAt,
      sourceAt: subscription.source.sourceAt, bidStatus: 'SUCCESS', metadataStatus: 'FRESH',
    },
  };
  const db = firestore();
  await writeIssue(db, failure);
  await writeIssue(db, lateSuccess);
  const health = db.documents.get(path + '/sourceHealth/NSE');
  assert.equal(health.bidStatus, 'FAILED');
  assert.equal(health.lastSuccessfulCheckAt, fetchedAt);
  assert.deepEqual(db.documents.get(path).subscription, subscription);
  assert.equal([...db.documents.keys()].filter(key => key.includes('/subscriptionHistory/')).length, 1);

  const manual = { total: 3, at: newTime };
  const manualDb = firestore({ [path]: { ...ipoPatch(item), subscription: manual } });
  await writeIssue(manualDb, lateSuccess);
  assert.deepEqual(manualDb.documents.get(path).subscription, manual);
  assert.equal([...manualDb.documents.keys()].filter(key => key.includes('/subscriptionHistory/')).length, 1);
});

// Listing-day prices. Shapes follow NSE's GetQuoteApi as observed on 27 November 2026.
const listingDay = '2026-11-27';
const listed = { symbol: 'MAHACOAL', board: 'MAINBOARD', listing: listingDay };
const quote = (overrides = {}) => ({
  equityResponse: [{
    metaData: { symbol: 'MAHACOAL', series: 'EQ', open: 150, dayHigh: 158.4, dayLow: 146.2, ...overrides.metaData },
    orderBook: { lastPrice: 155.5, ...overrides.orderBook },
    secInfo: { listingDate: '27-Nov-2026 00:00:00', ...overrides.secInfo },
    lastUpdateTime: overrides.lastUpdateTime ?? '27-Nov-2026 11:15:00',
  }],
});
const quoteFetched = '2026-11-27T05:46:00.000Z'; // 11:16 India time

test('reads listing-day prices only from a quote for that listing', () => {
  assert.deepEqual(parseQuote(quote(), listed, 'EQ', quoteFetched), {
    openPrice: 150, lastPrice: 155.5, dayHigh: 158.4, dayLow: 146.2, at: quoteFetched,
    source: { exchange: 'NSE', fetchedAt: quoteFetched, sourceAt: '2026-11-27T05:45:00.000Z' },
  });
  assert.throws(() => parseQuote(quote({ metaData: { symbol: 'OTHER' } }), listed, 'EQ', quoteFetched), /another security/);
  assert.throws(() => parseQuote(quote({ metaData: { series: 'BE' } }), listed, 'EQ', quoteFetched), /another security/);
  assert.throws(() => parseQuote(quote({ secInfo: { listingDate: '29-Nov-1995 00:00:00' } }), listed, 'EQ', quoteFetched), /listing date/);
  assert.throws(() => parseQuote(quote({ lastUpdateTime: '26-Nov-2026 16:00:00' }), listed, 'EQ', quoteFetched), /not from listing day/);
  assert.throws(() => parseQuote(quote({ metaData: { dayLow: 160 } }), listed, 'EQ', quoteFetched), /Inconsistent/);
  assert.throws(() => parseQuote(quote({ orderBook: { lastPrice: 0 } }), listed, 'EQ', quoteFetched), /Missing NSE listing prices/);
});

test('tries the next series when a new listing trades outside the usual one', async () => {
  const asked = [];
  const result = await fetchListingQuote(listed, {
    clock: () => new Date(quoteFetched),
    request: async url => {
      const series = new URL(url).searchParams.get('series');
      asked.push(series);
      return series === 'BE'
        ? Response.json(quote({ metaData: { series: 'BE' } }))
        : new Response('', { status: 404 });
    },
  });
  assert.deepEqual(asked, ['EQ', 'BE']);
  assert.equal(result.lastPrice, 155.5);
});

test('updates listing prices on listing day from 10:00 and never over a newer manual entry', async () => {
  const path = 'ipos/mahanadi';
  const ipo = { name: 'Mahanadi', board: 'MAINBOARD', exchangeIds: { NSE: 'MAHACOAL' }, dates: { listing: listingDay } };
  const db = firestore({ [path]: ipo, 'ipos/unmapped': { board: 'SME', dates: { listing: listingDay } } });
  let calls = 0;
  let lastUpdateTime = '27-Nov-2026 11:15:00';
  const run = at => refreshListings({
    db,
    clock: () => new Date(at),
    log: () => {},
    report: () => {},
    quote: async (target, { clock }) => {
      calls++;
      assert.deepEqual(target, listed);
      return parseQuote(quote({ lastUpdateTime }), target, 'EQ', clock().toISOString());
    },
  });

  assert.deepEqual(await run('2026-11-27T04:29:00.000Z'), { listingChecks: 0, listingFailures: 0 }); // 09:59
  assert.equal(calls, 0);
  assert.deepEqual(await run(quoteFetched), { listingChecks: 1, listingFailures: 0 });
  assert.equal(db.documents.get(path).listing.lastPrice, 155.5);
  assert.equal(db.documents.get(path).updatedAt, quoteFetched);

  const unchanged = db.documents.get(path);
  await run('2026-11-27T06:01:00.000Z'); // same exchange time: nothing to write
  assert.equal(db.documents.get(path), unchanged);

  const manual = { openPrice: 151, lastPrice: 160, dayHigh: 161, dayLow: 149, at: '2026-11-27T06:30:00.000Z' };
  db.documents.set(path, { ...unchanged, listing: manual });
  lastUpdateTime = '27-Nov-2026 12:00:00';
  await run('2026-11-27T06:31:00.000Z');
  assert.deepEqual(db.documents.get(path).listing, manual);

  assert.deepEqual(await refreshListings({
    db, clock: () => new Date(quoteFetched), log: () => {}, report: () => {},
    quote: async () => { throw new Error('HTTP 403'); },
  }), { listingChecks: 1, listingFailures: 1 });
});

// GMP move alerts for Plus. GMP is admin-entered; the job pushes each change once.
const gmpIpo = (gmp, extra = {}) => ({
  name: 'Example Foods', published: true, status: 'OPEN', gmp: { value: 48, at: '2026-11-27T05:00:00.000Z', ...gmp }, ...extra,
});

test('alerts once per GMP change on published IPOs that have not listed', () => {
  const due = gmpAlertsDue([
    { id: 'new', data: gmpIpo() },
    { id: 'moved', data: gmpIpo({ value: 52 }, { gmpAlert: { value: 48, at: '2026-11-26T05:00:00.000Z' } }) },
    { id: 'same', data: gmpIpo({}, { gmpAlert: { value: 48, at: '2026-11-26T05:00:00.000Z' } }) },
    { id: 'older', data: gmpIpo({ value: 40 }, { gmpAlert: { value: 48, at: '2026-11-27T06:00:00.000Z' } }) },
    { id: 'listed', data: gmpIpo({ value: 60 }, { status: 'LISTED' }) },
    { id: 'draft', data: gmpIpo({ value: 60 }, { published: false }) },
    { id: 'none', data: { name: 'No GMP', published: true, status: 'OPEN' } },
  ]);
  assert.deepEqual(due.map(a => [a.id, a.value, a.previous]), [['new', 48, undefined], ['moved', 52, 48]]);
});

test('sends GMP alerts to the Plus topic and records each one so it is not repeated', async () => {
  const db = firestore({
    'ipos/a': gmpIpo({ value: -5 }, { gmpAlert: { value: 10, at: '2026-11-26T05:00:00.000Z' } }),
    'ipos/b': gmpIpo({ value: 30 }),
  });
  const sent = [];
  const counts = await sendGmpAlerts({
    db, clock: () => new Date(quoteFetched), log: () => {}, report: () => {},
    send: async message => {
      if (message.data.ipoId === 'b') throw new Error('FCM down');
      sent.push(message);
    },
  });
  assert.deepEqual(counts, { gmpAlertsSent: 1, gmpAlertFailures: 1 });
  assert.equal(sent[0].topic, GMP_TOPIC);
  assert.deepEqual(sent[0].data, {
    ipoId: 'a', title: 'Example Foods: GMP −₹5', body: 'Was +₹10. GMP is unofficial grey-market data.',
  });
  assert.equal(sent[0].android.priority, 'high');
  assert.deepEqual(db.documents.get('ipos/a').gmpAlert, { value: -5, at: '2026-11-27T05:00:00.000Z', sentAt: quoteFetched });
  assert.equal(db.documents.get('ipos/b').gmpAlert, undefined); // retried next run
  sent.length = 0;
  await sendGmpAlerts({ db, send: async m => sent.push(m), clock: () => new Date(quoteFetched), log: () => {}, report: () => {} });
  assert.deepEqual(sent.map(m => m.data.ipoId), ['b']);
});

test('a draft without a lot size stays unpublished, and an admin IPO is never auto-published', async () => {
  const noLot = { ...item, fields: { ...item.fields, lotSize: undefined } };
  const db = firestore();
  await writeIssue(db, noLot);
  assert.equal(db.documents.get('ipos/' + draftId(item)).published, false);
  const admin = firestore({ 'ipos/admin-made': { ...ipoPatch(item), published: false } });
  await writeIssue(admin, item);
  assert.equal(admin.documents.get('ipos/admin-made').published, false);
});

test('an early SEBI record for the same company and day is adopted instead of duplicated', async () => {
  const sebi = {
    name: 'EXAMPLE INDUSTRIES LIMITED', board: 'MAINBOARD', dates: { open: item.fields.dates.open, close: item.fields.dates.close },
    published: false, status: 'UPCOMING', source: { kind: 'SEBI_RHP' }, exchangeIds: {},
  };
  const db = firestore({ 'ipos/sebi-example': sebi });
  assert.equal(await writeIssue(db, item), 'updated');
  const adopted = db.documents.get('ipos/sebi-example');
  assert.equal(adopted.exchangeIds.NSE, item.symbol);
  assert.equal(adopted.lotSize, 78);
  assert.equal(adopted.published, true);
  assert.equal(db.documents.has('ipos/' + draftId(item)), false);
});

test('a draft is not auto-published while an unmapped admin record holds the same company and day', async () => {
  const admin = { name: item.fields.name, board: 'MAINBOARD', dates: { open: item.fields.dates.open }, published: true };
  const db = firestore({ 'ipos/admin-made': admin });
  await writeIssue(db, item);
  assert.equal(db.documents.get('ipos/' + draftId(item)).published, false);
});
