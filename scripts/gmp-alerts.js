// GMP move alerts for Lotwise Plus. GMP is admin-entered, unofficial data; each change is pushed once
// to an FCM topic that only Plus phones with the alert switched on subscribe to.
export const GMP_TOPIC = 'gmp-moves';

const notListedYet = new Set(['UPCOMING', 'OPEN', 'CLOSED', 'ALLOTTED']);
const rupees = value => (value < 0 ? '−₹' : '+₹') + Math.abs(value).toLocaleString('en-IN');

/** IPOs whose GMP changed since the last alert, as { id, name, value, previous, at }. */
export function gmpAlertsDue(docs) {
  return docs.flatMap(({ id, data }) => {
    const gmp = data.gmp;
    if (!data.published || !notListedYet.has(data.status) || !Number.isFinite(gmp?.value) || typeof gmp.at !== 'string') return [];
    const last = data.gmpAlert;
    if (last && (last.value === gmp.value || last.at >= gmp.at)) return [];
    return [{ id, name: data.name, value: gmp.value, previous: last?.value, at: gmp.at }];
  });
}

export function gmpMessage(alert) {
  return {
    topic: GMP_TOPIC,
    android: { priority: 'high', ttl: 6 * 60 * 60 * 1000 },
    data: {
      ipoId: alert.id,
      title: `${alert.name}: GMP ${rupees(alert.value)}`,
      body: (alert.previous === undefined ? '' : `Was ${rupees(alert.previous)}. `) + 'GMP is unofficial grey-market data.',
    },
  };
}

/** Sends each due alert, then records it; a failed send is retried on the next run. */
export async function sendGmpAlerts({ db, send, clock = () => new Date(), log = console.log, report = console.error }) {
  const counts = { gmpAlertsSent: 0, gmpAlertFailures: 0 };
  let docs;
  try {
    docs = (await db.collection('ipos').where('published', '==', true).get()).docs.map(doc => ({ id: doc.id, data: doc.data() }));
  } catch (error) {
    report('GMP alert lookup: ' + error.message);
    return { ...counts, gmpAlertFailures: 1 };
  }
  for (const alert of gmpAlertsDue(docs)) {
    try {
      await send(gmpMessage(alert));
      await db.collection('ipos').doc(alert.id).update({ gmpAlert: { value: alert.value, at: alert.at, sentAt: clock().toISOString() } });
      counts.gmpAlertsSent += 1;
      log(JSON.stringify({ action: 'gmp alert', ipo: alert.id, value: alert.value }));
    } catch (error) {
      counts.gmpAlertFailures += 1;
      report('GMP alert ' + alert.id + ': ' + error.message);
    }
  }
  return counts;
}
