# Lotwise IPO feed

A standalone, independently written Node 24 IPO ingestion job. The native Lotwise app and private repository history are not part of this package.

## Coverage

NSE active/forthcoming issues and validated subscriptions. Mainboard uses the consolidated book where available; SME is explicitly exchange-only. Direct BSE-only ingestion is not implemented. Public endpoints can change or block access. No CAPTCHA or access-control bypass is provided.

## Guarantees tested by the project

- Stable issue identity, unpublished discovery drafts, explicit admin mapping and opt-out.
- Atomic snapshot/history persistence; repeated source observations do not duplicate history.
- Retain all history. There is no deletion, TTL or six-month expiry.
- Source observation time is distinct from retrieval/check health. Last good data survives failures.
- Preserve editorial fields and newer manual corrections.

## Local use

Run npm ci, npm test, then npm run preview. Preview does not initialize Firestore and needs no credentials. Production writing uses npm run refresh and explicitly requires GOOGLE_CLOUD_PROJECT=lotwise-d8405 plus GOOGLE_APPLICATION_CREDENTIALS. The emulator project is demo-lotwise; see the source project checks before adapting.

## Activation

This package is generated locally for review, not automatically published. The minimal production dependency lockfile is included in the reviewed manifest. Review PUBLICATION-MANIFEST.json and all files. Manual workflow runs perform a read-only preview while PIPELINE_ENABLED is unset or false. Scheduled jobs skip until enabled. Create a new public repository from this directory only; do not push the private app's Git history. Store FIREBASE_SERVICE_ACCOUNT as a repository secret, FIREBASE_PROJECT_ID as a variable, and set PIPELINE_ENABLED=true only after a successful manual test. Disable the old private schedule first. Do not enable secrets for untrusted pull requests.

Standard GitHub-hosted runners in public repositories currently have free compute. Other service quotas, storage and upstream data rights are separate. Keep Firebase on a non-billable plan for a strict no-overage requirement; a budget alert alone does not cap charges. No unlimited uptime or unlimited storage is promised.

## References

Architectural references, not copied code: https://github.com/hedaprateek/ipo-tracker (scheduled snapshots/history/health), https://github.com/awesome-et/IPOFetch (adapter pipeline), https://github.com/anudeepgunna/ipo-tracker (provider boundaries and history). MIT covers this package's code only, not exchange or third-party data.
