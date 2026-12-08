const express = require('express');
const { PaymentContext } = require('./context');
const { authentication } = require('./authentication');
const { entitlement } = require('./entitlement');
const flows = require('./workflows');
const evidence = require('./evidence');

function createPaymentRouter({
  pool,
  authenticate = authentication(),
  authorizeSubscription = entitlement,
  storage,
}) {
  const router = express.Router();
  const context = new PaymentContext(pool);
  router.use(authenticate);
  router.use((req, res, next) => {
    try {
      flows.manager(req);
      if (
        process.env.DEMO_READ_ONLY === 'true' &&
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      )
        return res.status(403).json({
          error: 'This designer demo is read-only. Changes are disabled.',
        });
    } catch (e) {
      return next(e);
    }
    return Promise.resolve(
      authorizeSubscription(context, req, {
        organizationId: req.query.organizationId || req.body?.organizationId,
      }),
    )
      .then(() => next())
      .catch(next);
  });
  const route = (fn) => (req, res, next) =>
    Promise.resolve()
      .then(() => fn(req))
      .then((value) => res.json(value))
      .catch(next);
  router.get(
    '/liabilities',
    route((r) => flows.liabilities(context, r, r.query)),
  );
  router.get(
    '/',
    route((r) => flows.list(context, r, r.query)),
  );
  router.post(
    '/',
    route((r) => flows.record(context, r, r.body)),
  );
  router.get(
    '/:id',
    route((r) => flows.detail(context, r, r.params.id, r.query)),
  );
  router.patch(
    '/:id',
    route((r) => flows.transition(context, r, r.params.id, r.body)),
  );
  router.post(
    '/:id/evidence',
    express.raw({
      type: ['application/pdf', 'image/png', 'image/jpeg'],
      limit: '10mb',
    }),
    route((r) =>
      evidence.upload(context, r, r.params.id, r.query, r.body, storage),
    ),
  );
  router.get('/:id/evidence/:evidenceId', (req, res, next) => {
    evidence
      .download(
        context,
        req,
        req.params.id,
        req.params.evidenceId,
        req.query,
        storage,
      )
      .then((file) => {
        res
          .set({
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(
              file.filename,
            )}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          })
          .send(file.bytes);
      })
      .catch(next);
  });
  router.use((error, _req, res, _next) => {
    if (error.type === 'entity.too.large')
      return res.status(413).json({ error: 'Evidence must be at most 10 MB' });
    return res.status(error.statusCode || 503).json({
      error: error.statusCode ? error.message : 'Payment service unavailable',
    });
  });
  return router;
}
module.exports = { createPaymentRouter };
