const fs = require('fs/promises');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { DomainError, uuid } = require('./validation');
const { manager, scopedPayment } = require('./workflows');

function detect(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.length > 10485760)
    throw new DomainError(
      400,
      'Upload a nonempty PDF, PNG or JPEG up to 10 MB',
    );
  if (bytes.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return 'image/jpeg';
  throw new DomainError(415, 'Only PDF, PNG or JPEG content is accepted');
}
function filename(value) {
  let name;
  try {
    name = decodeURIComponent(value || 'proof');
  } catch {
    throw new DomainError(400, 'Invalid filename');
  }
  name = [...path.basename(name)]
    .filter(
      (character) =>
        character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    )
    .join('')
    .slice(0, 180);
  return name || 'proof';
}
function privateFiles(root = process.env.PAYMENT_EVIDENCE_ROOT) {
  if (!root || !path.isAbsolute(root))
    throw new DomainError(503, 'Private evidence storage is not configured');
  const keyPath = (key) => {
    if (!/^[0-9a-f-]{36}$/.test(key))
      throw new DomainError(400, 'Invalid evidence key');
    return path.join(root, key);
  };
  return {
    async put(key, bytes) {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      await fs.chmod(root, 0o700);
      await fs.writeFile(keyPath(key), bytes, { flag: 'wx', mode: 0o600 });
    },
    get: (key) => fs.readFile(keyPath(key)),
    async remove(key) {
      await fs.unlink(keyPath(key)).catch(() => {});
    },
  };
}
async function upload(s, req, paymentId, q, bytes, storage = privateFiles()) {
  const actor = manager(req);
  const payment = await scopedPayment(s, req, paymentId, q);
  const mime = detect(bytes);
  const suppliedName = filename(req.headers['x-file-name']);
  const extension = {
    'application/pdf': '.pdf',
    'image/png': '.png',
    'image/jpeg': '.jpg',
  }[mime];
  const name = suppliedName.toLowerCase().endsWith(extension)
    ? suppliedName
    : suppliedName + extension;
  const hash = createHash('sha256').update(bytes).digest('hex');
  const prior = (
    await s.pool.query(
      'SELECT id FROM earnings.payment_evidence WHERE payment_id=$1 AND sha256=$2',
      [payment.id, hash],
    )
  ).rows[0];
  if (prior) return { id: prior.id, replayed: true };
  const id = randomUUID();
  await storage.put(id, bytes);
  const db = await s.pool.connect();
  try {
    await db.query('BEGIN');
    const result = await db.query(
      `INSERT INTO earnings.payment_evidence(id,payment_id,storage_key,filename,mime_type,byte_size,sha256,uploaded_by)
      VALUES($1::uuid,$2::uuid,$1::text,$3,$4,$5,$6,$7) ON CONFLICT(payment_id,sha256) DO NOTHING RETURNING id`,
      [id, payment.id, name, mime, bytes.length, hash, actor],
    );
    if (!result.rowCount) {
      await db.query('ROLLBACK');
      await storage.remove(id);
      return {
        id: (
          await s.pool.query(
            'SELECT id FROM earnings.payment_evidence WHERE payment_id=$1 AND sha256=$2',
            [payment.id, hash],
          )
        ).rows[0].id,
        replayed: true,
      };
    }
    await db.query(
      `INSERT INTO earnings.payment_event(payment_id,request_id,request_hash,status,actor_id,reason,event_type) VALUES($1,$2,$3,$4,$5,'Proof of payment uploaded','evidence_uploaded')`,
      [payment.id, randomUUID(), hash, payment.status, actor],
    );
    await db.query('COMMIT');
    return { id };
  } catch (e) {
    await db.query('ROLLBACK');
    await storage.remove(id);
    throw e;
  } finally {
    db.release();
  }
}
async function download(
  s,
  req,
  paymentId,
  evidenceId,
  q,
  storage = privateFiles(),
) {
  const payment = await scopedPayment(s, req, paymentId, q);
  const row = (
    await s.pool.query(
      'SELECT storage_key,filename,mime_type,sha256 FROM earnings.payment_evidence WHERE id=$1 AND payment_id=$2',
      [uuid(evidenceId), payment.id],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, 'Evidence not found');
  let bytes;
  try {
    bytes = await storage.get(row.storage_key);
  } catch {
    throw new DomainError(503, 'Evidence file is unavailable');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== row.sha256)
    throw new DomainError(503, 'Evidence integrity check failed');
  await s.pool.query(
    `INSERT INTO earnings.payment_event(payment_id,request_id,request_hash,status,actor_id,reason,event_type) VALUES($1,$2,$3,$4,$5,'Proof of payment downloaded','evidence_downloaded')`,
    [payment.id, randomUUID(), row.sha256, payment.status, manager(req)],
  );
  return { bytes, filename: row.filename, mime: row.mime_type };
}
module.exports = { detect, filename, privateFiles, upload, download };
