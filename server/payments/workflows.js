/* eslint-disable no-restricted-syntax -- Financial rows are processed sequentially under deterministic transaction locks. */
const { createHash, randomUUID } = require('crypto');
const { DomainError, uuid, text, paging } = require('./validation');

const decimal = (value) => {
  if (
    typeof value !== 'string' ||
    !/^\d{1,12}(?:\.\d{1,6})?$/.test(value) ||
    !/[1-9]/.test(value)
  )
    throw new DomainError(
      400,
      'Use a positive decimal amount with up to six decimal places',
    );
  return value;
};
function manager(req) {
  if (
    !req.user?.policy.policies.some((r) =>
      ['greenstand-admin', 'org-admin-saas'].includes(r.name),
    )
  )
    throw new DomainError(403, 'Payment management permission is required');
  return uuid(req.user.id, 'Actor');
}
const digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function scopedPayment(s, req, id, q = {}) {
  manager(req);
  const org = await s.organization(req, q.organizationId, true);
  const row = (
    await s.pool.query(
      'SELECT * FROM earnings.payment WHERE id=$1 AND organization_id=$2',
      [uuid(id), org],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, 'Payment not found');
  return row;
}
async function liabilities(s, req, q) {
  manager(req);
  const org = await s.organization(req, q.organizationId, true);
  const contract = uuid(q.contractId, 'Contract');
  const { rows } = await s.pool.query(
    `SELECT e.id,e.contract_id,e.worker_id,e.amount::text,e.currency::text,e.status,
    (e.status='paid' OR e.paid_at IS NOT NULL OR e.payment_confirmed_at IS NOT NULL) AS legacy_settled,
    coalesce(l.confirmed,0)::text AS confirmed,coalesce(l.reserved,0)::text AS reserved,
    CASE WHEN e.status='paid' OR e.paid_at IS NOT NULL OR e.payment_confirmed_at IS NOT NULL THEN 0
      ELSE greatest(e.amount-coalesce(l.confirmed,0),0) END::text AS outstanding,
    CASE WHEN e.status='calculated' AND e.paid_at IS NULL AND e.payment_confirmed_at IS NULL
      THEN greatest(e.amount-coalesce(l.reserved,0),0) ELSE 0 END::text AS available,
    (e.worker_id=g.id OR e.worker_id=g.person_id) AS recipient_linked
    FROM earnings.earnings e JOIN contracts.contract c ON c.id=e.contract_id
    JOIN contracts.agreement a ON a.id=c.agreement_id
    LEFT JOIN treetracker.grower_account g ON g.id=c.grower_account_id
    LEFT JOIN LATERAL (SELECT sum(pa.amount) FILTER(WHERE p.status='confirmed') AS confirmed,
      sum(pa.amount) FILTER(WHERE p.status IN ('recorded','confirmed')) AS reserved
      FROM earnings.payment_allocation pa JOIN earnings.payment p ON p.id=pa.payment_id WHERE pa.earnings_id=e.id) l ON true
    WHERE e.contract_id=$1 AND a.growing_organization_id=$2 AND e.active AND e.status IN ('calculated','paid')
    ORDER BY e.calculated_at,e.id LIMIT 501`,
    [contract, org],
  );
  if (rows.length > 500)
    throw new DomainError(
      409,
      'Too many liabilities; reconcile before recording payment',
    );
  return {
    rows,
    source: 'existing_calculated_earnings',
    note: 'Capture allocation alone does not create payable earnings. Recipient identity must be linked explicitly.',
  };
}
async function list(s, req, q) {
  manager(req);
  const org = await s.organization(req, q.organizationId, true);
  const { size, offset } = paging(q);
  const contract = q.contractId ? uuid(q.contractId) : null;
  const { rows } = await s.pool.query(
    `SELECT p.id,p.amount::text,p.currency,p.method,p.provider,p.transaction_reference,p.paid_at,p.status,p.created_at,
    (SELECT count(*)::int FROM earnings.payment_evidence proof WHERE proof.payment_id=p.id) AS evidence_count
    FROM earnings.payment p WHERE p.organization_id=$1 AND ($2::uuid IS NULL OR EXISTS(
      SELECT 1 FROM earnings.payment_allocation pa WHERE pa.payment_id=p.id AND pa.contract_id=$2))
    ORDER BY p.created_at DESC,p.id LIMIT $3 OFFSET $4`,
    [org, contract, size + 1, offset],
  );
  return s.page(rows, size);
}
async function record(s, req, b) {
  const actor = manager(req);
  const org = await s.organization(req, b.organizationId, true);
  const request = uuid(b.requestId, 'Request');
  if (
    !Array.isArray(b.allocations) ||
    !b.allocations.length ||
    b.allocations.length > 100
  )
    throw new DomainError(400, 'Select 1–100 earnings allocations');
  const allocations = b.allocations
    .map((a) => ({
      earnings_id: uuid(a.earnings_id, 'Earning'),
      amount: decimal(a.amount),
    }))
    .sort((a, c) => a.earnings_id.localeCompare(c.earnings_id));
  if (
    new Set(allocations.map((a) => a.earnings_id)).size !== allocations.length
  )
    throw new DomainError(400, 'Duplicate earning allocation');
  const amount = decimal(b.amount);
  const currency = text(b.currency, 'Currency', true, 3);
  const method = text(b.method, 'Method', true, 30);
  if (!['mobile_money', 'bank_transfer', 'cash', 'wallet'].includes(method))
    throw new DomainError(400, 'Choose a supported payment method');
  const provider = text(b.provider, 'Provider', true, 100);
  const reference = text(
    b.transaction_reference,
    'Transaction reference',
    true,
    160,
  );
  const paidAt = text(b.paid_at, 'External payment date', true, 40);
  const reason = text(b.reason, 'Reason', true, 2000);
  if (!Number.isFinite(Date.parse(paidAt)) || Date.parse(paidAt) > Date.now())
    throw new DomainError(
      400,
      'External payment date must be valid and not in the future',
    );
  const recipient = {
    registered_name: text(
      b.registered_name,
      'Registered recipient name',
      true,
      200,
    ),
    account_reference: text(
      b.account_reference,
      'Recipient account/reference',
      true,
      160,
    ),
  };
  const hash = digest({
    org,
    actor,
    allocations,
    amount,
    currency,
    method,
    provider,
    reference,
    paidAt,
    reason,
    recipient,
  });
  const db = await s.pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `payment-request:${request}`,
    ]);
    const prior = (
      await db.query(
        'SELECT id,request_hash FROM earnings.payment WHERE request_id=$1',
        [request],
      )
    ).rows[0];
    if (prior) {
      if (prior.request_hash !== hash)
        throw new DomainError(409, 'Request was already used');
      await db.query('COMMIT');
      return { id: prior.id, replayed: true };
    }
    const total = (
      await db.query(
        `SELECT sum((item->>'amount')::numeric)=$2::numeric AS matches FROM jsonb_array_elements($1::jsonb) item`,
        [JSON.stringify(allocations), amount],
      )
    ).rows[0];
    if (!total.matches)
      throw new DomainError(
        400,
        'Payment amount must equal the allocated total',
      );
    const ids = allocations.map((a) => a.earnings_id);
    const { rows } = await db.query(
      `SELECT e.*,a.growing_organization_id AS organization_id,g.id AS grower_id,g.person_id
      FROM earnings.earnings e JOIN contracts.contract c ON c.id=e.contract_id JOIN contracts.agreement a ON a.id=c.agreement_id
      LEFT JOIN treetracker.grower_account g ON g.id=c.grower_account_id
      WHERE e.id=ANY($1::uuid[]) AND a.growing_organization_id=$2 ORDER BY e.id FOR UPDATE OF e`,
      [ids, org],
    );
    if (rows.length !== ids.length)
      throw new DomainError(
        404,
        'Payable earnings not found in this organization',
      );
    const workers = new Set(rows.map((r) => r.worker_id));
    if (workers.size !== 1)
      throw new DomainError(400, 'One payment must have one recipient');
    for (const row of rows) {
      if (
        !row.active ||
        row.status !== 'calculated' ||
        row.paid_at ||
        row.payment_confirmed_at ||
        row.payment_confirmation_id
      )
        throw new DomainError(409, 'Earning is not available for settlement');
      if (row.currency !== currency)
        throw new DomainError(400, 'Payment currency must match every earning');
      if (row.worker_id !== row.grower_id && row.worker_id !== row.person_id)
        throw new DomainError(
          409,
          'Grower-to-payee identity needs explicit reconciliation before payment',
        );
      const requested = allocations.find(
        (a) => a.earnings_id === row.id,
      ).amount;
      const fits = (
        await db.query(
          `SELECT $2::numeric <= e.amount-coalesce((SELECT sum(pa.amount) FROM earnings.payment_allocation pa
        JOIN earnings.payment p ON p.id=pa.payment_id WHERE pa.earnings_id=e.id AND p.status IN ('recorded','confirmed')),0) AS fits
        FROM earnings.earnings e WHERE e.id=$1`,
          [row.id, requested],
        )
      ).rows[0];
      if (!fits.fits)
        throw new DomainError(
          409,
          'Amount exceeds the unreserved balance; refresh liabilities',
        );
    }
    const id = randomUUID();
    const worker = rows[0].worker_id;
    await db.query(
      `INSERT INTO earnings.payment(id,request_id,request_hash,organization_id,worker_id,amount,currency,method,provider,transaction_reference,paid_at,recipient_snapshot,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        request,
        hash,
        org,
        worker,
        amount,
        currency,
        method,
        provider,
        reference,
        paidAt,
        JSON.stringify({ ...recipient, worker_id: worker }),
        actor,
      ],
    );
    for (const a of allocations)
      await db.query(
        'INSERT INTO earnings.payment_allocation(payment_id,earnings_id,contract_id,amount) VALUES($1,$2,$3,$4)',
        [
          id,
          a.earnings_id,
          rows.find((r) => r.id === a.earnings_id).contract_id,
          a.amount,
        ],
      );
    await db.query(
      'INSERT INTO earnings.payment_event(payment_id,request_id,request_hash,status,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6)',
      [id, request, hash, 'recorded', actor, reason],
    );
    await db.query('COMMIT');
    return { id };
  } catch (e) {
    await db.query('ROLLBACK');
    if (e.code === '23505')
      throw new DomainError(
        409,
        'Payment request or transaction reference already exists',
      );
    throw e;
  } finally {
    db.release();
  }
}
async function transition(s, req, id, b) {
  const actor = manager(req);
  const org = await s.organization(req, b.organizationId, true);
  const payment = uuid(id);
  const request = uuid(b.requestId, 'Request');
  const reason = text(b.reason, 'Reason', true, 2000);
  const expected = text(b.expected_status, 'Expected status', true, 20);
  const status = text(b.status, 'Status', true, 20);
  const hash = digest({ payment, org, actor, expected, status, reason });
  const allowed = {
    recorded: ['confirmed', 'failed', 'voided'],
    confirmed: ['reversed'],
  };
  const db = await s.pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `payment-event:${request}`,
    ]);
    const prior = (
      await db.query(
        'SELECT payment_id,request_hash FROM earnings.payment_event WHERE request_id=$1',
        [request],
      )
    ).rows[0];
    if (prior) {
      if (prior.payment_id !== payment || prior.request_hash !== hash)
        throw new DomainError(409, 'Request was already used');
      await db.query('COMMIT');
      return { id: payment, replayed: true };
    }
    const row = (
      await db.query(
        'SELECT * FROM earnings.payment WHERE id=$1 AND organization_id=$2 FOR UPDATE',
        [payment, org],
      )
    ).rows[0];
    if (!row) throw new DomainError(404, 'Payment not found');
    if (row.status !== expected || !allowed[row.status]?.includes(status))
      throw new DomainError(
        409,
        'Payment status changed or transition is invalid',
      );
    const locked = (
      await db.query(
        `SELECT e.*,a.growing_organization_id AS organization_id,g.id AS grower_id,g.person_id FROM earnings.earnings e
      JOIN earnings.payment_allocation pa ON pa.earnings_id=e.id JOIN contracts.contract c ON c.id=e.contract_id
      JOIN contracts.agreement a ON a.id=c.agreement_id LEFT JOIN treetracker.grower_account g ON g.id=c.grower_account_id WHERE pa.payment_id=$1 ORDER BY e.id FOR UPDATE OF e`,
        [payment],
      )
    ).rows;
    if (status === 'confirmed')
      for (const earning of locked) {
        if (
          !earning.active ||
          earning.status !== 'calculated' ||
          earning.paid_at ||
          earning.payment_confirmed_at ||
          earning.payment_confirmation_id ||
          earning.organization_id !== org ||
          earning.worker_id !== row.worker_id ||
          (earning.worker_id !== earning.grower_id &&
            earning.worker_id !== earning.person_id) ||
          earning.currency !== row.currency
        )
          throw new DomainError(
            409,
            'Liability changed after recording; reconcile before confirming payment',
          );
        const fits = (
          await db.query(
            `SELECT coalesce(sum(pa.amount),0)<=$2::numeric AS fits FROM earnings.payment_allocation pa
        JOIN earnings.payment p ON p.id=pa.payment_id WHERE pa.earnings_id=$1 AND p.status IN ('recorded','confirmed')`,
            [earning.id, earning.amount],
          )
        ).rows[0];
        if (!fits.fits)
          throw new DomainError(
            409,
            'Liability balance changed; reconcile before confirming payment',
          );
      }
    await db.query(
      `UPDATE earnings.payment SET status=$2,confirmed_by=CASE WHEN $2='confirmed' THEN $3 ELSE confirmed_by END,
      confirmed_at=CASE WHEN $2='confirmed' THEN clock_timestamp() ELSE confirmed_at END WHERE id=$1`,
      [payment, status, actor],
    );
    await db.query(
      'INSERT INTO earnings.payment_event(payment_id,request_id,request_hash,previous_status,status,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [payment, request, hash, row.status, status, actor, reason],
    );
    await db.query('COMMIT');
    return { id: payment, status };
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function detail(s, req, id, q) {
  const row = await scopedPayment(s, req, id, q);
  const { size, offset } = paging(q);
  const allocations = (
    await s.pool.query(
      'SELECT earnings_id,contract_id,amount::text FROM earnings.payment_allocation WHERE payment_id=$1 ORDER BY earnings_id',
      [row.id],
    )
  ).rows;
  const events = (
    await s.pool.query(
      'SELECT id,actor_id,reason,previous_status,status,event_type,created_at FROM earnings.payment_event WHERE payment_id=$1 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3',
      [row.id, size + 1, offset],
    )
  ).rows;
  const evidence = (
    await s.pool.query(
      'SELECT id,filename,mime_type,byte_size,sha256,uploaded_at FROM earnings.payment_evidence WHERE payment_id=$1 ORDER BY uploaded_at,id',
      [row.id],
    )
  ).rows;
  delete row.request_hash;
  return {
    payment: row,
    allocations,
    events: events.slice(0, size),
    eventsHasNext: events.length > size,
    evidence,
  };
}
module.exports = {
  decimal,
  manager,
  scopedPayment,
  liabilities,
  list,
  record,
  transition,
  detail,
};
