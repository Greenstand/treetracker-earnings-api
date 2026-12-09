const { Pool } = require('pg');
const { readFileSync } = require('fs');

function createPool() {
  const pool = new Pool({
    connectionString:
      process.env.PAYMENT_DATABASE_URL || process.env.DATABASE_URL,
    max: 5,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    connectionTimeoutMillis: 7000,
    statement_timeout: 15000,
    ssl: process.env.PGSSLROOTCERT
      ? {
          ca: readFileSync(process.env.PGSSLROOTCERT, 'utf8'),
          rejectUnauthorized: true,
        }
      : undefined,
  });
  pool.on('error', () => {
    // pg-pool discards the failed idle client; a later request opens another.
    // Never log the error/client object: it can contain connection credentials.
    console.error(
      'Payment service: idle database connection lost; reconnecting on demand',
    );
  });
  return pool;
}
module.exports = { createPool };
