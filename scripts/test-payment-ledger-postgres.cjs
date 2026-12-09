const { randomUUID } = require('crypto'),
  assert = require('assert/strict');
// Supply DATABASE_URL and PGSSLROOTCERT externally. Verified dev only; all fixtures roll back.
const pool = require('../server/payments/database').createPool(),
  { PaymentContext } = require('../server/payments/context');
const flow = require('../server/payments/workflows'),
  proof = require('../server/payments/evidence');
(async () => {
  const db = await pool.connect();
  try {
    const ident = (
      await db.query(
        'select current_database() db,inet_server_addr()::text server',
      )
    ).rows[0];
    assert.equal(ident.db, 'treetracker');
    assert.equal(ident.server, '64.227.49.124/32');
    await db.query('BEGIN');
    const project = (
        await db.query(
          "select id,organization_id from stakeholder.project where status='active' limit 1",
        )
      ).rows[0],
      org = project.organization_id;
    const rule = (
      await db.query(
        'select id from contracts.consolidation_rule where listed limit 1',
      )
    ).rows[0].id;
    const grower = randomUUID(),
      agreement = randomUUID(),
      contract = randomUUID(),
      earning = randomUUID();
    await db.query(
      "insert into treetracker.grower_account(id,wallet,first_name,image_url,first_registration_at,updated_at) values($1,$2,'Rollback payment fixture','https://example.org/test.jpg',now(),now())",
      [grower, 'fixture-' + grower],
    );
    await db.query(
      "insert into contracts.agreement(id,type,owner_id,funder_id,growing_organization_id,consolidation_rule_id,name,status,capture_payment,capture_payment_currency,max_captures) values($1,'grower',$2,$2,$2,$3,'Rollback payment terms','open',0.1,'USD',100)",
      [agreement, org, rule],
    );
    await db.query(
      "insert into contracts.contract(id,agreement_id,worker_id,grower_account_id,project_id,capture_quota,status,signed_at) values($1,$2,$3,$3,$4,100,'signed',now()-interval '1 day')",
      [contract, agreement, grower, project.id],
    );
    await db.query(
      "insert into earnings.earnings(id,worker_id,contract_id,funder_id,amount,currency,calculated_at,consolidation_rule_id,consolidation_period_start,consolidation_period_end,status,captures_count) values($1,$2,$3,$4,0.30,'USD',now(),$5,now()-interval '1 day',now(),'calculated',3)",
      [earning, grower, contract, org, rule],
    );
    let i = 0,
      sp;
    const wrapped = {
      release() {},
      query(sql, args) {
        if (sql === 'BEGIN') {
          sp = 'payment_fixture_' + ++i;
          return db.query('SAVEPOINT ' + sp);
        }
        if (sql === 'COMMIT') return db.query('RELEASE SAVEPOINT ' + sp);
        if (sql === 'ROLLBACK') return db.query('ROLLBACK TO SAVEPOINT ' + sp);
        return db.query(sql, args);
      },
    };
    const context = new PaymentContext({
      query: db.query.bind(db),
      connect: async () => wrapped,
    });
    const actor = randomUUID(),
      req = {
        user: {
          id: actor,
          policy: { policies: [{ name: 'greenstand-admin' }] },
        },
        headers: { 'x-file-name': 'receipt.pdf' },
      };
    const base = {
      organizationId: org,
      currency: 'USD',
      method: 'mobile_money',
      provider: 'FixturePay',
      transaction_reference: randomUUID(),
      paid_at: new Date(Date.now() - 60000).toISOString(),
      registered_name: 'Synthetic recipient',
      account_reference: 'TEST-ACCOUNT',
      reason: 'Rollback fixture; no money sent',
    };
    const body = {
      ...base,
      requestId: randomUUID(),
      amount: '0.10',
      allocations: [{ earnings_id: earning, amount: '0.10' }],
    };
    const first = await flow.record(context, req, body);
    assert(first.id);
    assert((await flow.record(context, req, body)).replayed);
    const rows = () =>
      flow
        .liabilities(context, req, {
          organizationId: org,
          contractId: contract,
        })
        .then((r) => r.rows[0]);
    assert.equal(Number((await rows()).outstanding), 0.3);
    assert.equal(Number((await rows()).available), 0.2);
    await assert.rejects(
      flow.record(context, req, {
        ...body,
        requestId: randomUUID(),
        transaction_reference: randomUUID(),
        amount: '0.21',
        allocations: [{ earnings_id: earning, amount: '0.21' }],
      }),
      (e) => e.statusCode === 409,
    );
    await assert.rejects(
      flow.record(context, req, {
        ...body,
        requestId: randomUUID(),
        provider: 'fixturepay',
      }),
      (e) => e.statusCode === 409,
    );
    const event = {
      organizationId: org,
      requestId: randomUUID(),
      expected_status: 'recorded',
      status: 'confirmed',
      reason: 'Confirm synthetic external payment',
    };
    await db.query(
      'update contracts.contract set grower_account_id=null where id=$1',
      [contract],
    );
    await assert.rejects(
      flow.transition(context, req, first.id, event),
      (e) => e.statusCode === 409,
    );
    await db.query(
      'update contracts.contract set grower_account_id=$2 where id=$1',
      [contract, grower],
    );
    await flow.transition(context, req, first.id, event);
    assert((await flow.transition(context, req, first.id, event)).replayed);
    assert.equal(Number((await rows()).outstanding), 0.2);
    const objects = new Map(),
      storage = {
        async put(k, b) {
          objects.set(k, b);
        },
        async get(k) {
          return objects.get(k);
        },
        async remove(k) {
          objects.delete(k);
        },
      };
    const bytes = Buffer.from(
      '%PDF-1.7\nSynthetic proof; no payment was sent.',
    );
    const evidence = await proof.upload(
      context,
      req,
      first.id,
      { organizationId: org },
      bytes,
      storage,
    );
    assert(
      (
        await proof.upload(
          context,
          req,
          first.id,
          { organizationId: org },
          bytes,
          storage,
        )
      ).replayed,
    );
    assert(
      (
        await proof.download(
          context,
          req,
          first.id,
          evidence.id,
          { organizationId: org },
          storage,
        )
      ).bytes.equals(bytes),
    );
    const detail = await flow.detail(context, req, first.id, {
      organizationId: org,
    });
    assert.equal(detail.evidence.length, 1);
    assert(detail.events.some((e) => e.event_type === 'evidence_downloaded'));
    await db.query(
      `insert into earnings.payment_event(payment_id,request_id,request_hash,status,actor_id,reason) select $1,uuid_generate_v4(),'fixture','confirmed',$2,'Synthetic pagination history' from generate_series(1,26)`,
      [first.id, actor],
    );
    const page1 = await flow.detail(context, req, first.id, {
        organizationId: org,
        size: '25',
      }),
      page2 = await flow.detail(context, req, first.id, {
        organizationId: org,
        size: '25',
        page: '1',
      });
    assert.equal(page1.events.length, 25);
    assert(page1.eventsHasNext);
    assert(page2.events.length > 0);
    assert(!page2.eventsHasNext);
    await flow.transition(context, req, first.id, {
      organizationId: org,
      requestId: randomUUID(),
      expected_status: 'confirmed',
      status: 'reversed',
      reason: 'Reverse synthetic confirmation',
    });
    assert.equal(Number((await rows()).outstanding), 0.3);
    for (const terminal of ['failed', 'voided']) {
      const temporary = await flow.record(context, req, {
        ...base,
        transaction_reference: randomUUID(),
        requestId: randomUUID(),
        amount: '0.10',
        allocations: [{ earnings_id: earning, amount: '0.10' }],
      });
      await flow.transition(context, req, temporary.id, {
        organizationId: org,
        requestId: randomUUID(),
        expected_status: 'recorded',
        status: terminal,
        reason: 'Synthetic terminal status',
      });
      assert.equal(Number((await rows()).available), 0.3);
    }
    const full = await flow.record(context, req, {
      ...base,
      transaction_reference: randomUUID(),
      requestId: randomUUID(),
      amount: '0.30',
      allocations: [{ earnings_id: earning, amount: '0.30' }],
    });
    await flow.transition(context, req, full.id, {
      organizationId: org,
      requestId: randomUUID(),
      expected_status: 'recorded',
      status: 'confirmed',
      reason: 'Full synthetic settlement',
    });
    assert.equal(Number((await rows()).outstanding), 0);
    assert.equal(
      (
        await db.query('select status from earnings.earnings where id=$1', [
          earning,
        ])
      ).rows[0].status,
      'calculated',
    );
    await assert.rejects(
      flow.record(
        context,
        { user: { id: actor, policy: { policies: [{ name: 'org' }] } } },
        body,
      ),
      (e) => e.statusCode === 403,
    );
    assert.equal(objects.size, 1);
    objects.clear();
    console.log(
      'PASS: exact partial/full balances, reservation/overpayment protection, replay, case-normalized duplicate references, confirmations/reversals, private evidence upload/replay/download/audit and verification-only staff denial. All synthetic DB/file fixtures rolled back; no money sent.',
    );
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
