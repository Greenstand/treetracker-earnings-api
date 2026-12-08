const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'),
  os = require('node:os'),
  path = require('node:path');
const express = require('express'),
  http = require('supertest');
const {
  generateKeyPair,
  SignJWT,
  exportJWK,
  createLocalJWKSet,
} = require('jose');
const { authentication } = require('./authentication'),
  { createPaymentRouter } = require('./router');
const { decimal } = require('./workflows'),
  { detect, filename, privateFiles } = require('./evidence');
const { entitlement } = require('./entitlement');
const org = '11111111-2222-4333-8444-555555555555',
  actor = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  issuer = 'https://identity.example/realms/test';
let pair, auth;
before(async () => {
  pair = await generateKeyPair('RS256');
  const key = await exportJWK(pair.publicKey);
  key.kid = 'test';
  auth = authentication({
    issuer,
    clientIds: ['payment-fixture'],
    keySet: createLocalJWKSet({ keys: [key] }),
  });
});
async function token(roles = ['greenstand-admin'], overrides = {}) {
  return new SignJWT({
    azp: 'payment-fixture',
    organization_id: '3488',
    realm_access: { roles },
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setSubject(actor)
    .setIssuer(overrides.iss || issuer)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(pair.privateKey);
}
function app(
  pool = {
    query: async () => ({ rows: [{ id: org, entity_id: 3488 }], rowCount: 1 }),
  },
) {
  const app = express();
  app.use(express.json());
  app.use(
    '/admin/payments',
    createPaymentRouter({
      pool,
      authenticate: auth,
      authorizeSubscription: async () => {},
    }),
  );
  return app;
}
test('missing or forged bearer identity cannot reach the ledger', async () => {
  const r = await http(app())
    .get('/admin/payments')
    .set('X-Role', 'greenstand-admin');
  assert.equal(r.status, 401);
});
test('a token for another client or issuer is refused', async () => {
  for (const override of [{ azp: 'wrong' }, { iss: 'https://other.example' }]) {
    const r = await http(app())
      .get('/admin/payments')
      .set('Authorization', 'Bearer ' + (await token(undefined, override)));
    assert.equal(r.status, 401);
  }
});
test('ordinary verification staff cannot access payments', async () => {
  const r = await http(app())
    .get('/admin/payments')
    .set('Authorization', 'Bearer ' + (await token(['org'])));
  assert.equal(r.status, 403);
});
test('an organization manager cannot select another organization', async () => {
  const r = await http(app())
    .get('/admin/payments?organizationId=' + actor)
    .set('Authorization', 'Bearer ' + (await token(['org-admin-saas'])));
  assert.equal(r.status, 403);
});
test('amount validation preserves decimal strings and refuses imprecise or invalid values', () => {
  assert.equal(decimal('0.10'), '0.10');
  for (const value of [0.1, '0', '-1', '1e2', '1.1234567', 'NaN'])
    assert.throws(() => decimal(value));
});
test('receipt detection checks bytes rather than a caller supplied MIME label', () => {
  assert.equal(detect(Buffer.from('%PDF-1.7\nfixture')), 'application/pdf');
  assert.equal(
    detect(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/png',
  );
  assert.throws(() => detect(Buffer.from('<html>not a receipt</html>')));
  assert.throws(() => detect(Buffer.alloc(10485761)));
});
test('upload names cannot contain traversal or control characters', () => {
  assert.equal(filename('../receipt%0D%0A.pdf'), 'receipt.pdf');
  assert.throws(() => filename('%broken'));
});
test('private filesystem storage refuses path escape and keeps evidence separate from images', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'payment-proof-'));
  try {
    const store = privateFiles(folder),
      id = actor;
    assert.throws(() => store.get('../../etc/passwd'));
    await store.put(id, Buffer.from('fixture'));
    assert.equal((await store.get(id)).toString(), 'fixture');
    const stat = await fs.stat(path.join(folder, id));
    assert.equal(stat.mode & 0o777, 0o600);
    await store.remove(id);
    await assert.rejects(store.get(id));
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
test('read-only mode refuses recording without touching the database', async () => {
  const old = process.env.DEMO_READ_ONLY;
  process.env.DEMO_READ_ONLY = 'true';
  try {
    const r = await http(
      app({
        query() {
          throw Error('Must not query');
        },
      }),
    )
      .post('/admin/payments')
      .set('Authorization', 'Bearer ' + (await token()))
      .send({});
    assert.equal(r.status, 403);
  } finally {
    if (old === undefined) delete process.env.DEMO_READ_ONLY;
    else process.env.DEMO_READ_ONLY = old;
  }
});
test('payment subscription checks allow Base/Crown recovery states and fail closed otherwise', async () => {
  const saved = {
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
      STRIPE_PRICE_BASE: process.env.STRIPE_PRICE_BASE,
    },
    originalFetch = global.fetch;
  try {
    process.env.STRIPE_SECRET_KEY = 'rk_test_fixture';
    process.env.STRIPE_PRICE_BASE = 'price_base_fixture';
    const context = {
      organization: async () => org,
      pool: { query: async () => ({ rows: [{ entity_id: 3488 }] }) },
    };
    const req = {
      user: { policy: { policies: [{ name: 'org-admin-saas' }] } },
    };
    let status = 'active',
      price = 'price_base_fixture';
    global.fetch = async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes('customers/search')
          ? {
              data: [{ id: 'customer', metadata: { organization_uuid: org } }],
              has_more: false,
            }
          : {
              data: [
                {
                  status,
                  items: { data: [{ quantity: 1, price: { id: price } }] },
                },
              ],
              has_more: false,
            },
    });
    for (const state of ['active', 'trialing', 'past_due']) {
      status = state;
      await entitlement(context, req, { organizationId: org });
    }
    status = 'canceled';
    await assert.rejects(
      entitlement(context, req, {}),
      (e) => e.statusCode === 403,
    );
    status = 'active';
    price = 'price_seed_fixture';
    await assert.rejects(
      entitlement(context, req, {}),
      (e) => e.statusCode === 403,
    );
    global.fetch = async () => {
      throw Error('unavailable');
    };
    await assert.rejects(
      entitlement(context, req, {}),
      (e) => e.statusCode === 503,
    );
  } finally {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
