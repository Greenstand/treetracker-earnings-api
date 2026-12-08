class DomainError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
function uuid(value, name = 'ID') {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
  )
    throw new DomainError(400, `${name} must be a UUID`);
  return value.toLowerCase();
}
function text(value, name, required = false, max = 2048) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new DomainError(400, `${name} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.trim().length > max)
    throw new DomainError(400, `Invalid ${name}`);
  if (required && !value.trim())
    throw new DomainError(400, `${name} is required`);
  return value.trim() || null;
}
function count(value) {
  if (value === null || value === undefined || value === '') return null;
  if (
    !/^\d+$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) > 2147483647
  )
    throw new DomainError(400, 'Targets must be nonnegative whole numbers');
  return Number(value);
}
function paging(query) {
  const page = Number(query.page ?? 0);
  const size = Number(query.size ?? 25);
  if (
    !Number.isInteger(page) ||
    page < 0 ||
    page > 100000 ||
    ![25, 50, 100].includes(size)
  )
    throw new DomainError(400, 'Invalid pagination');
  return { size, offset: page * size };
}
module.exports = { DomainError, uuid, text, count, paging };
