const { Pool } = require('pg');
const { readFileSync } = require('fs');

function createPool() {
  return new Pool({
    connectionString:
      process.env.PAYMENT_DATABASE_URL || process.env.DATABASE_URL,
    max: 5,
    connectionTimeoutMillis: 7000,
    statement_timeout: 15000,
    ssl: process.env.PGSSLROOTCERT
      ? {
          ca: readFileSync(process.env.PGSSLROOTCERT, 'utf8'),
          rejectUnauthorized: true,
        }
      : undefined,
  });
}
module.exports = { createPool };
