/* global AbortSignal */
const { DomainError } = require('./validation');

async function stripe(path) {
  if (!process.env.STRIPE_SECRET_KEY)
    throw new DomainError(
      503,
      'Payment subscription verification is unavailable',
    );
  let response;
  try {
    response = await global.fetch(`https://api.stripe.com/v1${path}`, {
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new DomainError(
      503,
      'Payment subscription verification is unavailable',
    );
  }
  if (!response.ok)
    throw new DomainError(
      503,
      'Payment subscription verification is unavailable',
    );
  return response.json();
}
async function entitlement(context, req, q) {
  if (req.user.policy.policies.some((p) => p.name === 'greenstand-admin'))
    return;
  const org = await context.organization(req, q.organizationId, true);
  const row = (
    await context.pool.query(
      'SELECT entity_id FROM stakeholder.stakeholder WHERE id=$1',
      [org],
    )
  ).rows[0];
  if (!row?.entity_id)
    throw new DomainError(
      403,
      'Contract payments require a Base or Crown subscription',
    );
  const search = new URLSearchParams({
    query: `metadata['organization_id']:'${row.entity_id}'`,
    limit: '2',
  });
  const customers = await stripe(`/customers/search?${search}`);
  if (customers.has_more || customers.data.length > 1)
    throw new DomainError(
      409,
      'Subscription organization mapping needs reconciliation',
    );
  const customer = customers.data[0];
  if (!customer)
    throw new DomainError(
      403,
      'Contract payments require a Base or Crown subscription',
    );
  if (
    customer.metadata.organization_uuid &&
    customer.metadata.organization_uuid !== org
  )
    throw new DomainError(
      409,
      'Subscription organization mapping needs reconciliation',
    );
  const subs = await stripe(
    `/subscriptions?${new URLSearchParams({
      customer: customer.id,
      status: 'all',
      limit: '100',
    })}`,
  );
  if (subs.has_more)
    throw new DomainError(409, 'Subscription history needs reconciliation');
  const prices = [
    process.env.STRIPE_PRICE_BASE || 'price_1Tl0C7GmNPVjwaUKGsnSveav',
    process.env.STRIPE_PRICE_CROWN || 'price_1Tl0DGGmNPVjwaUKFszdG7t4',
  ];
  if (
    !subs.data.some(
      (s) =>
        ['active', 'trialing', 'past_due'].includes(s.status) &&
        !s.items?.has_more &&
        s.items.data.some(
          (item) => item.quantity > 0 && prices.includes(item.price.id),
        ),
    )
  )
    throw new DomainError(
      403,
      'Contract payments require a Base or Crown subscription',
    );
}
module.exports = { entitlement };
