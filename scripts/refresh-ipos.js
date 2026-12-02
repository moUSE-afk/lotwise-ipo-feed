import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { draftId, fetchListingQuote, fetchNse, ipoPatch, normalize } from './nse-ipo-refresh.js';
import { sendGmpAlerts } from './gmp-alerts.js';

function issueHealthPatch(incoming, previous = {}) {
  const latest = previous.checkedAt > incoming.checkedAt ? previous : { ...previous, ...incoming };
  const merged = { ...latest };
  for (const field of ['attemptedAt', 'lastSuccessfulCheckAt', 'sourceAt']) {
    const best = [previous[field], incoming[field]].filter(Boolean).sort().at(-1);
    if (best) merged[field] = best;
  }
  return merged;
}

/** Ids of records the jobs created themselves; admin-created IPOs are never published automatically. */
const AUTO_PUBLISH = /^(nse|sebi)-/;

/** The fields the app needs to show an IPO at all (see ipoFromMap and firestore.rules validIpo). */
export const showable = ipo => Boolean(ipo.name) && ['MAINBOARD', 'SME'].includes(ipo.board)
  && ipo.priceLow > 0 && ipo.priceHigh >= ipo.priceLow && Number.isInteger(ipo.lotSize) && ipo.lotSize > 0;

export async function writeIssue(db, issue) {
  const collection = db.collection('ipos');
  const draft = collection.doc(draftId(issue));
  return db.runTransaction(async transaction => {
    const snapshots = await transaction.get(collection.where('exchangeIds.NSE', '==', issue.symbol));
    const matching = snapshots.docs.filter(doc => doc.data().dates?.open === issue.fields.dates.open);
    const mapped = matching.filter(doc => doc.id !== draft.id);
    if (mapped.length > 1 || (mapped.length && matching.some(doc => doc.id === draft.id && doc.data().published))) {
      throw new Error('Multiple IPOs match the symbol and open date');
    }
    let target = mapped[0] ?? matching[0];
    const sameCompany = doc => normalize(doc.data().name ?? '') === normalize(issue.fields.name);
    const sameDay = (await transaction.get(collection.where('dates.open', '==', issue.fields.dates.open))).docs;
    // An early SEBI RHP record for the same company and opening date becomes this issue's record, not a duplicate.
    const adopted = !target && sameDay.find(doc => doc.data().source?.kind === 'SEBI_RHP' && !doc.data().exchangeIds?.NSE && sameCompany(doc));
    if (adopted) target = adopted;
    if (!target && (await transaction.get(draft)).exists) return 'retained';
    const ref = target?.ref ?? draft;
    const stored = adopted ? { ...adopted.data(), exchangeIds: { ...adopted.data().exchangeIds, NSE: issue.symbol } } : target?.data();
    const healthRef = ref.collection('sourceHealth').doc('NSE');
    const previousHealth = issue.health ? (await transaction.get(healthRef)).data() : undefined;
    const patch = ipoPatch(issue, stored, { staleCheck: previousHealth?.checkedAt > issue.health?.checkedAt });
    if (patch && adopted) patch.exchangeIds = stored.exchangeIds;
    // Owner decision 2026-12-01: exchange and SEBI drafts go live on their own once the app can show them,
    // unless another record already holds this company and day (say, an admin IPO without an NSE symbol).
    const twin = sameDay.some(doc => doc.id !== ref.id && sameCompany(doc));
    if (patch && AUTO_PUBLISH.test(ref.id) && !stored?.published && !twin && showable({ ...stored, ...patch })) patch.published = true;
    const snapshot = issue.subscription;
    const history = snapshot && ref.collection('subscriptionHistory').doc(
      ['nse', snapshot.source.scope.toLowerCase(), snapshot.source.sourceAt].join('-'),
    );
    const historyExists = history && (await transaction.get(history)).exists;
    if (historyExists && patch?.subscription) {
      delete patch.subscription;
      if (Object.keys(patch).length === 1) delete patch.updatedAt;
    }
    if (issue.health) {
      const health = issueHealthPatch(issue.health, previousHealth);
      if (!isDeepStrictEqual(health, previousHealth)) transaction.set(healthRef, health);
    }
    if (history && !historyExists) transaction.create(history, snapshot);
    if (!patch || !Object.keys(patch).length) return 'retained';
    if (stored) transaction.update(ref, patch);
    else transaction.create(ref, patch);
    return stored ? 'updated' : 'draft';
  });
}

export async function writeRun(db, run) {
  const ref = db.collection('ingestionRuns').doc('latest');
  await db.runTransaction(async transaction => {
    const previous = (await transaction.get(ref)).data();
    if (!previous || previous.startedAt <= run.startedAt) transaction.set(ref, run);
  });
}

export async function writeListing(db, id, listing) {
  const ref = db.collection('ipos').doc(id);
  return db.runTransaction(async transaction => {
    const stored = (await transaction.get(ref)).data()?.listing;
    if (stored?.source && stored.source.sourceAt >= listing.source.sourceAt) return 'retained';
    if (stored && !stored.source && stored.at >= listing.source.sourceAt) return 'retained'; // manual entry not older
    transaction.update(ref, { listing, updatedAt: listing.at });
    return 'updated';
  });
}

/** Listing-day prices for IPOs mapped to an NSE symbol, from 10:00 India time when trading starts. */
export async function refreshListings({
  db, quote = fetchListingQuote, clock = () => new Date(), log = console.log, report = console.error,
}) {
  const now = clock();
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const counts = { listingChecks: 0, listingFailures: 0 };
  if (now < new Date(today + 'T10:00:00+05:30')) return counts;
  let docs;
  try {
    docs = (await db.collection('ipos').where('dates.listing', '==', today).get()).docs;
  } catch (error) {
    report('Listing lookup: ' + error.message);
    return { ...counts, listingFailures: 1 };
  }
  for (const doc of docs) {
    const data = doc.data();
    const symbol = data.exchangeIds?.NSE;
    if (!symbol) continue;
    counts.listingChecks += 1;
    try {
      const listing = await quote({ symbol, board: data.board, listing: today }, { clock });
      log(JSON.stringify({ action: await writeListing(db, doc.id, listing), symbol, listing }));
    } catch (error) {
      counts.listingFailures += 1;
      report('NSE listing ' + symbol + ': ' + error.message);
    }
  }
  return counts;
}

export async function refreshIssues({
  db, pull = fetchNse, listings = refreshListings, send, clock = () => new Date(), log = console.log, report = console.error,
} = {}) {
  const startedAt = clock().toISOString();
  const cache = db?.collection('ingestionCache');
  const result = await pull({
    clock,
    report,
    readDetails: cache && (async key => (await cache.doc(key).get()).data()),
    saveDetails: cache && ((key, entry) => cache.doc(key).set(entry)),
  });
  let writeFailures = 0;
  for (const issue of result.issues) {
    try {
      const action = db ? await writeIssue(db, issue) : 'dry run';
      log(JSON.stringify({
        action,
        symbol: issue.symbol,
        ...issue.fields,
        health: issue.health,
        subscription: issue.subscription,
      }));
    } catch (error) {
      writeFailures += 1;
      report(issue.symbol + ': ' + error.message);
    }
  }
  const listing = db ? await listings({ db, clock, log, report }) : { listingChecks: 0, listingFailures: 0 };
  const alerts = db && send ? await sendGmpAlerts({ db, send, clock, log, report }) : { gmpAlertsSent: 0, gmpAlertFailures: 0 };
  const failures = result.failures + writeFailures + listing.listingFailures + alerts.gmpAlertFailures;
  const { activeListStatus, upcomingListStatus } = result.health;
  const sourceUnavailable = activeListStatus === 'FAILED' && upcomingListStatus === 'FAILED';
  const writesUnavailable = writeFailures > 0 && writeFailures === result.issues.length;
  const run = {
    startedAt,
    finishedAt: clock().toISOString(),
    status: sourceUnavailable || writesUnavailable ? 'FAILED' : failures ? 'PARTIAL' : 'OK',
    ...result.health,
    issuesSeen: result.issues.length,
    writeFailures,
    ...listing,
    ...alerts,
  };
  if (db) await writeRun(db, run);
  log(JSON.stringify(run));
  return { run, failures };
}

async function main(args) {
  if (args.some(arg => arg !== '--write')) throw new Error('Usage: node scripts/refresh-ipos.js [--write]');
  const write = args.includes('--write');
  let db;
  let send;
  if (write) {
    const projectId = process.env.GOOGLE_CLOUD_PROJECT;
    const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
    if (emulator ? projectId !== 'demo-lotwise' : projectId !== 'lotwise-d8405') {
      throw new Error('Set GOOGLE_CLOUD_PROJECT to the matching Lotwise live or emulator project.');
    }
    if (!emulator && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      throw new Error('Live writes require an explicit service account credentials file.');
    }
    const { initializeApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    db = getFirestore(initializeApp({ projectId }));
    // The emulator has no FCM; push only from the live project.
    if (!emulator) {
      const { getMessaging } = await import('firebase-admin/messaging');
      send = message => getMessaging().send(message);
    }
  }
  // Partial misses (NSE throttling in market hours) are logged and retried next run; only a full failure fails the job.
  const { run } = await refreshIssues({ db, send });
  if (run.status === 'FAILED') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

