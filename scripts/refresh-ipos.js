import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { draftId, fetchNse, ipoPatch } from './nse-ipo-refresh.js';

function issueHealthPatch(incoming, previous = {}) {
  const latest = previous.checkedAt > incoming.checkedAt ? previous : { ...previous, ...incoming };
  const merged = { ...latest };
  for (const field of ['attemptedAt', 'lastSuccessfulCheckAt', 'sourceAt']) {
    const best = [previous[field], incoming[field]].filter(Boolean).sort().at(-1);
    if (best) merged[field] = best;
  }
  return merged;
}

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
    const target = mapped[0] ?? matching[0];
    if (!target && (await transaction.get(draft)).exists) return 'retained';
    const ref = target?.ref ?? draft;
    const stored = target?.data();
    const healthRef = ref.collection('sourceHealth').doc('NSE');
    const previousHealth = issue.health ? (await transaction.get(healthRef)).data() : undefined;
    const patch = ipoPatch(issue, stored, { staleCheck: previousHealth?.checkedAt > issue.health?.checkedAt });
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

export async function refreshIssues({
  db, pull = fetchNse, clock = () => new Date(), log = console.log, report = console.error,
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
  const failures = result.failures + writeFailures;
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
  };
  if (db) await writeRun(db, run);
  log(JSON.stringify(run));
  return { run, failures };
}

async function main(args) {
  if (args.some(arg => arg !== '--write')) throw new Error('Usage: node scripts/refresh-ipos.js [--write]');
  const write = args.includes('--write');
  let db;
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
  }
  const { failures } = await refreshIssues({ db });
  if (failures) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

