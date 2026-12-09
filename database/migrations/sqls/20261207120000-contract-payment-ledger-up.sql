-- New NDM settlement records; historical earnings/confirmations are not backfilled.
CREATE TABLE earnings.payment (
 id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
 request_id uuid NOT NULL UNIQUE, request_hash varchar(64) NOT NULL,
 organization_id uuid NOT NULL, worker_id uuid NOT NULL,
 amount numeric NOT NULL CHECK(amount>0), currency varchar(3) NOT NULL,
 method text NOT NULL CHECK(method IN ('mobile_money','bank_transfer','cash','wallet')),
 provider text NOT NULL, transaction_reference text NOT NULL,
 paid_at timestamptz NOT NULL, recipient_snapshot jsonb NOT NULL,
 status text NOT NULL DEFAULT 'recorded' CHECK(status IN ('recorded','confirmed','failed','voided','reversed')),
 created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 confirmed_by uuid, confirmed_at timestamptz
);
CREATE UNIQUE INDEX payment_unique_external_reference ON earnings.payment(organization_id,method,lower(provider),lower(transaction_reference));
CREATE TABLE earnings.payment_allocation (
 payment_id uuid NOT NULL REFERENCES earnings.payment(id),
 earnings_id uuid NOT NULL REFERENCES earnings.earnings(id),
 contract_id uuid NOT NULL, amount numeric NOT NULL CHECK(amount>0),
 PRIMARY KEY(payment_id,earnings_id)
);
CREATE INDEX payment_allocation_earning ON earnings.payment_allocation(earnings_id,payment_id);
CREATE INDEX payment_allocation_contract ON earnings.payment_allocation(contract_id,payment_id);
CREATE INDEX payment_organization_created ON earnings.payment(organization_id,created_at DESC,id);
CREATE TABLE earnings.payment_event (
 id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), payment_id uuid NOT NULL REFERENCES earnings.payment(id),
 request_id uuid NOT NULL UNIQUE, request_hash varchar(64) NOT NULL,
 previous_status text, status text NOT NULL, actor_id uuid NOT NULL,
 event_type text NOT NULL DEFAULT 'status' CHECK(event_type IN ('status','evidence_uploaded','evidence_downloaded')),
 reason text NOT NULL CHECK(length(btrim(reason))>0), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE earnings.payment_evidence (
 id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES earnings.payment(id),
 storage_key text NOT NULL UNIQUE, filename text NOT NULL, mime_type text NOT NULL,
 byte_size integer NOT NULL CHECK(byte_size>0 AND byte_size<=10485760),
 sha256 varchar(64) NOT NULL, uploaded_by uuid NOT NULL,
 uploaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(payment_id,sha256)
);
