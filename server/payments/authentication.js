const { createRemoteJWKSet, jwtVerify } = require('jose');
const { DomainError, uuid } = require('./validation');

function authentication(options = {}) {
  const issuer =
    options.issuer ||
    (process.env.KEYCLOAK_URL && process.env.KEYCLOAK_REALM
      ? `${process.env.KEYCLOAK_URL.replace(/\/$/, '')}/realms/${
          process.env.KEYCLOAK_REALM
        }`
      : '');
  const clientIds =
    options.clientIds ||
    (process.env.KEYCLOAK_ACCEPTED_CLIENT_IDS || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  if (!issuer || !clientIds.length)
    throw new Error(
      'Contract service requires Keycloak issuer and accepted client IDs',
    );
  const keys =
    options.keySet ||
    createRemoteJWKSet(new URL(`${issuer}/protocol/openid-connect/certs`), {
      timeoutDuration: 5000,
    });
  return async (req, _res, next) => {
    try {
      const auth = req.headers.authorization;
      if (!auth?.startsWith('Bearer ')) throw new Error('Missing token');
      const { payload } = await jwtVerify(auth.slice(7), keys, {
        issuer,
        algorithms: ['RS256'],
        audience:
          options.audience || process.env.KEYCLOAK_AUDIENCE || undefined,
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      if (!clientIds.includes(payload.azp))
        throw new Error('Invalid authorized client');
      const roles = Array.isArray(payload.realm_access?.roles)
        ? payload.realm_access.roles.filter((r) => typeof r === 'string')
        : [];
      if (
        !roles.some((r) =>
          ['greenstand-admin', 'org-admin-saas', 'org'].includes(r),
        )
      )
        return next(new DomainError(403, 'Organization access is required'));
      const numeric = Number(payload.organization_id);
      req.user = {
        id: uuid(payload.sub, 'Reviewer'),
        policy: {
          policies: roles.map((name) => ({ name })),
          organization:
            Number.isSafeInteger(numeric) && numeric > 0
              ? { id: numeric }
              : undefined,
        },
      };
      return next();
    } catch {
      return next(
        new DomainError(
          401,
          'Valid contract-service authentication is required',
        ),
      );
    }
  };
}
module.exports = { authentication };
