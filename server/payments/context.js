const validation_1 = require('./validation');

class PaymentContext {
  constructor(pool) {
    this.pool = pool;
    this.page = (rows, size) => ({
      rows: rows.slice(0, size),
      hasNext: rows.length > size,
    });
  }

  async organization(request, requested, required = false) {
    const { user } = request;
    if (!user) throw new validation_1.DomainError(401, 'Sign in is required');
    const platform = user.policy.policies.some(
      (p) => p.name === 'greenstand-admin',
    );
    let assigned = null;
    if (!platform) {
      if (
        !user.policy.policies.some((p) =>
          ['org', 'org-admin-saas'].includes(p.name),
        )
      )
        throw new validation_1.DomainError(
          403,
          'Organization access is required',
        );
      const id = user.policy.organization?.id;
      if (!Number.isSafeInteger(id))
        throw new validation_1.DomainError(
          403,
          'Approved organization membership is required',
        );
      const result = await this.pool.query(
        "SELECT id FROM stakeholder.stakeholder WHERE entity_id=$1 AND lower(type)='organization' AND active IS TRUE",
        [id],
      );
      if (result.rows.length !== 1)
        throw new validation_1.DomainError(
          403,
          'Organization membership could not be resolved',
        );
      assigned = result.rows[0].id;
    }
    const selected = requested
      ? (0, validation_1.uuid)(requested, 'Organization')
      : assigned;
    if (!platform && selected !== assigned)
      throw new validation_1.DomainError(
        403,
        'Organization is outside your membership',
      );
    if (required && !selected)
      throw new validation_1.DomainError(400, 'Choose an organization');
    if (selected) {
      const result = await this.pool.query(
        "SELECT id FROM stakeholder.stakeholder WHERE id=$1 AND lower(type)='organization' AND active IS TRUE",
        [selected],
      );
      if (!result.rowCount)
        throw new validation_1.DomainError(
          404,
          'Active organization not found',
        );
    }
    return selected;
  }

  async requirePermission(req, org, permission) {
    if (
      req.user?.policy.policies.some((p) =>
        ['greenstand-admin', 'org-admin-saas'].includes(p.name),
      )
    )
      return;
    const result = await this.pool.query(
      'SELECT permissions FROM stakeholder.organization_user WHERE organization_id=$1 AND keycloak_user_id=$2',
      [org, req.user?.id],
    );
    if (!result.rows[0]?.permissions?.includes(permission))
      throw new validation_1.DomainError(
        403,
        'Payment access is not permitted',
      );
  }
}
exports.PaymentContext = PaymentContext;
