const express = require('express');
const Sentry = require('@sentry/node');
const cors = require('cors');
const log = require('loglevel');
const HttpError = require('./utils/HttpError');

const router = require('./routes');
const { sentryDSN } = require('../config/config');
const { errorHandler, handlerWrapper } = require('./utils/utils');

const app = express();

if (process.env.NODE_ENV === 'development') {
  log.info('disable cors');
  app.use(cors());
}

Sentry.init({ dsn: sentryDSN });

/*
 * Check request
 */
app.use(
  handlerWrapper(async (req, _res, next) => {
    if(req.method==='POST' && /^\/admin\/payments\/[^/]+\/evidence$/.test(req.path))return next();
    if (req.path === '/earnings/batch' && req.method === 'PATCH') {
      if (!req.headers['content-type'].includes('multipart/form-data')) {
        throw new HttpError(
          415,
          'Invalid content type. Endpoint only supports multipart/form-data',
        );
      }
      return next();
    }
    if (
      req.method === 'POST' ||
      req.method === 'PATCH' ||
      req.method === 'PUT'
    ) {
      if (req.headers['content-type'] !== 'application/json') {
        throw new HttpError(
          415,
          'Invalid content type. API only supports application/json',
        );
      }
    }
    return next();
  }),
);

app.use(express.urlencoded({ extended: false })); // parse application/x-www-form-urlencoded
app.use(express.json()); // parse application/json

// routers;
if(process.env.PAYMENT_ADMIN_ENABLED==='true'){
  const paymentPool=require('./payments/database').createPool();
  app.use('/admin/payments',require('./payments/router').createPaymentRouter({pool:paymentPool}));
  app.use((req,res,next)=>{
    const path=req.path.toLowerCase().replace(/\/$/,'');
    if((req.method==='PATCH'&&['/earnings','/earnings/batch'].includes(path))||(req.method==='GET'&&path==='/earnings/batch'))
      return res.status(409).json({error:'Use the payment ledger; legacy full-payment writes and batch exports do not support partial settlement'});
    return next();
  });
}
app.use('/', router);

// Global error handler
app.use(errorHandler);

const { version } = require('../package.json');

app.get('*', function (req, res) {
  res.status(200).send(version);
});

module.exports = app;
