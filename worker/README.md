# TERAPHON License Worker

Source for the existing Cloudflare Worker `teraphon-license` and D1 database `teraphon-licenses` (binding `DB`). The existing website checkout, Creem webhook, payment email, Android trial and Gift Admin stay on their current routes.

| Plan | Price |
| --- | --- |
| Monthly | €3.50 |
| Yearly | €30 |
| Lifetime | €60 |
| Gift | Lifetime access |

Keep the existing Worker variables and secrets, including `BILLING_ENABLED`, `EMAIL_ENABLED`, Creem credentials, `ACTIVATION_ENCRYPTION_KEY` and `GIFT_ADMIN_KEY`. The workflow generates a temporary Wrangler configuration with `keep_vars = true` and resolves the D1 database by its existing name.

## Verification

Run these commands from the repository root with Node.js 22 or later.

```sh
node --check worker/teraphon-license.js
node --no-warnings --test worker/test-teraphon-worker.mjs
node --no-warnings worker/test-payment-hooks.mjs
```

The tests use local SQLite, generated test credentials and mocked Creem and mail calls. They do not use customer records or make purchases.

## ZIP and workflow

The package retains the six paths enforced by the existing `TERAPHON-CF` unpack workflow. That workflow places the bundled deployment YAML under `worker/`. To adopt this version, update the active `.github/workflows/teraphon-license-deploy.yml` from the ZIP in the same reviewed change as the Worker source. The previous active YAML does not apply the new migration.

The manual deploy workflow runs the tests, finds the existing D1 database, applies only the additive section marked `BEGIN TERAPHON_WEB_DEVICE_MIGRATION_V1` in `worker/schema.sql`, and then deploys only the license Worker. The existing Cloudflare token needs permission to execute SQL on that database. Keep `WEB_DEVICE_LINK_ENABLED` unset on production. Scope this package to staging verification until the integrated release is verified on signed Android apps, Windows, real browsers and the existing payment infrastructure.

## Web device linking API for testing

The following routes are available when `WEB_DEVICE_LINK_ENABLED=true`. Requests use `Authorization: Bearer <64 lowercase hexadecimal characters>`. For browsers, the only allowed Origin is `https://player.teraphonia.com`.

| Request | Credential | Result |
| --- | --- | --- |
| `POST /v2/web/link/prepare` | Fresh browser token | Five-minute single-use challenge |
| `POST /v2/web/link/approve` with `{"challenge":"…"}` | Existing active registered installation | Attaches the browser to the approved paid or Gift slot |
| `GET /v2/web/entitlement` | Browser token | Current entitlement, plan, expiration and slot count for its linked licence |

The new web clients post that challenge to their local TERA service. Native `/v2/web/native/` routes cover explicit trial start, linking, TP1 activation, listing and removing devices, checkout, and the billing portal. TERA holds the native credential. The Android main app provider checks the installed companion's package and certificate before performing an operation for that same device. It can retain the earlier Android trial date. The Windows adapter retains a credential under the current Windows user profile. It does not attest a TPM or guarantee recovery after deleting the user profile or reinstalling Windows.

Production readiness requires abuse limits and recovery coverage, a signed Android test, the Windows runtime and browser matrix, and controlled Creem payment verification. Ordinary unmodified browsers on a machine reuse the same native registration. An authenticated remote approval or copied bearer credential cannot establish that two machines share the same physical hardware.

Removing a paid installation deletes its browser links and prevents a subsequent Creem delivery from silently registering that installation again. An explicit activation with a valid code can register it again if there is a free slot. The browser must establish a fresh link after such reactivation.
