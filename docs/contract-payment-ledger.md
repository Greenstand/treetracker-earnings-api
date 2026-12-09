# NDM contract payment ledger

Development implementation for [Earnings issue 121](https://github.com/Greenstand/treetracker-earnings-api/issues/121). Migration: `20261207120000-contract-payment-ledger`. **Manual record/confirmation only: this service sends no money.** The existing calculated earning is the liability authority; capture quota is not converted into invented earnings.

## Boundaries and identity

The earnings/payment service owns payment, allocation, status and proof writes. Admin API only forwards the original bearer token (including binary proof requests), and the owner independently verifies RS256 signatures, issuer, expiry and authorized client. Access requires Greenstand platform administration or organization SaaS administration and the organization's Base/Crown entitlement (platform operational exemption). Other organization staff cannot access private recipient data or proof files.

Requested organization UUIDs are scope, not authority: a non-platform caller must match their verified numeric organization claim resolved through Stakeholder. All selected earnings must belong to the requested organization, one payee and one currency. A liability's worker must already equal the contract grower UUID or the grower's explicit person link. No legacy worker identity is guessed or rewritten. Unresolved identities are blocked until reconciled through the appropriate workflow.

An earning must be active, calculated and not already paid/confirmed by the old workflow. The module does not create earnings or execute arbitrary consolidation rules. Current test contracts may therefore show **no calculated earnings** even after approved capture quota advances. NDM earnings generation remains separate work; tests use rollback-only synthetic liabilities, never fabricated live debt.

## Exact balances and lifecycle

`recorded → confirmed / failed / voided`; `confirmed → reversed`. Terminal records do not reopen. Recording requires external paid date (not future), method/provider/reference, registered recipient/account snapshot, exact amount, positive earning allocations and an audit reason. Supported method labels are mobile money, bank transfer, cash and wallet; these are records of external transactions, not provider integrations.

Amounts are decimal strings (up to six places) handled with PostgreSQL numeric arithmetic. One command can allocate to 1–100 earnings; the current contract UI records one liability per command and supports partial payments. Allocation sum must exactly equal the payment amount. Earnings rows are locked in UUID order; recorded and confirmed allocations reserve balance. Only confirmed allocations reduce outstanding debt. Failed/voided/reversed records release their contribution without deleting history. Confirmation rechecks current liability, owner, worker, currency and reserved total before changing state.

Request IDs plus canonical hashes make retries idempotent; changed payloads conflict. Provider/reference uniqueness is case-insensitive within organization/method. Never invent a new provider transaction reference to bypass a duplicate error. Metadata amendment is not an edit-in-place feature: incorrect immutable details need explicit operational reconciliation. No automatic mutation retry is made after an ambiguous timeout; refresh the ledger first.

The source earning's legacy `status`, paid dates and worker fields remain unchanged. New settlement status is a separate ledger projection. Updated Admin Dashboard debt subtracts confirmed ledger allocations and restores debt after reversal, keeping currencies separate. **Reaching capture quota, setting beta contract status to completed, uploading proof and confirming payment are different facts.** Settlement reports cover calculated liabilities known so far, not unknown future earnings.

```mermaid
erDiagram
    CONTRACT ||--o{ EARNING : liability
    EARNING ||--o{ PAYMENT_ALLOCATION : settled_by
    PAYMENT ||--o{ PAYMENT_ALLOCATION : allocates
    PAYMENT ||--o{ PAYMENT_EVENT : audit
    PAYMENT ||--o{ PAYMENT_EVIDENCE : private_proof
    PAYMENT {
      uuid id PK
      uuid request_id UK
      uuid organization_id
      uuid worker_id
      numeric amount
      string currency
      string method
      string transaction_reference
      string status
    }
```

## Private evidence

Optional PDF, PNG and JPEG uploads are limited to 10 MiB at browser/proxy/owner boundaries. The owner checks content signatures, strips unsafe filename characters, chooses random storage keys and records SHA-256, size, MIME, uploader and time. Identical content for one payment is idempotent. Upload metadata and audit are transactional; failed metadata writes remove the newly stored object. Uploading proof never confirms payment.

Evidence is stored in a **private filesystem backend**, not an application image, public URL or web directory. Local development uses a private directory; Docker uses a persistent named volume. Files are mode 0600 inside a mode-0700 directory. Only authenticated, authorized scoped download endpoints read them, verify the hash and return an attachment with `no-store` and `nosniff`. Upload/download audit events retain actor/time. They are audit writes even in a read-only business demo. The checks are not an antivirus or full document-rendering validation; files are never rendered inline by the application.

Back up receipt storage **and** database metadata together; Plesk's website backup does not automatically guarantee named-volume contents. Do not use `docker compose down -v` as an update command. Private object storage/presigned downloads can replace this backend later; existing S3 CSV code has not been presented as implemented PDF/image receipt storage.

## HTTP and compatibility

All new routes are under `/admin/payments`: list/create, `/liabilities?contractId=...`, `/:id` detail/status, `/:id/evidence` raw upload, and `/:id/evidence/:evidenceId` authorized attachment download. The admin proxy exposes matching `/api/admin-domain/payments` routes. Use `.env.payments.example` as a placeholder-only guide.

When the legacy earnings app enables `PAYMENT_ADMIN_ENABLED=true`, old full-payment PATCH and batch-export endpoints refuse operations; they cannot correctly express partial settlements and must not bypass the ledger. Historical read APIs remain under their existing gateway controls and expose legacy source fields; they are not the authoritative new settlement projection. The legacy model also locks an earning and refuses ledger-managed records. **A mixed deployment with an unmodified old financial writer is not production-ready.** Coordinate all mutation callers and CSV workflows before production rollout. The standalone demo image exposes only the independently authenticated new payment routes.

## Rollout and checks

Apply the migration before updating the owning service, Admin API and client. Node 22 is required for the maintained JOSE module. Server configuration and credentials stay outside images; proof data persists outside containers. The Plesk package adds a fourth owner container sharing the API's loopback network namespace, without another public port. No provider webhook, Stripe payment, Keycloak mutation or production DB change is performed.

Focused tests cover bearer/client/issuer rejection, organization/role/tier boundaries, exact decimal validation, file signature/size/path rules and read-only refusal. A verified-dev outer-transaction fixture exercises partial/full balances, reservations, idempotent replay, overpayment/duplicate rejection, confirmations/reversals and proof upload/replay/download/audit, then rolls back all synthetic records/files. The explicit `node scripts/test-payment-ledger-postgres.cjs` command requires externally supplied database/TLS settings and refuses any server other than the verified dev database; it is not an automatic CI migration or production test. Local services can exercise the feature against shared dev data; no container-image build or Plesk update is implied by a code commit.

The repository's existing CI workflows still target older Node versions. `npm run test-payments` is the new focused suite; `docs/payment-ledger-ci.patch` contains the CI runtime/test change for a maintainer to apply with workflow-authorized credentials. No claim is made that the full legacy DB/API suite or production payment integration has passed.
