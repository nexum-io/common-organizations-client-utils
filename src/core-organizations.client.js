const axios = require('axios');

const { CoreOrganizationsError } = require('./core-organizations-error');
const { outboundTraceHeaders } = require('./outbound-trace-headers');
const { withRetry } = require('./with-retry');

const BARE_ORIGIN_TRAP_RE = /\/api(\/v\d+)?\/?$/;

// Calls that mint a new API key secret are never retried: a retry after a lost
// response could issue a second key the caller never sees.
const NO_RETRY = Object.freeze({ maxRetries: 0 });

/**
 * Options of a create (organization, invite): no retry unless the caller gave an idempotency key, which must be a
 * non-empty string; the server validates its format.
 */
function createOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const key = typeof opts.idempotencyKey === 'string' && opts.idempotencyKey !== '' ? opts.idempotencyKey : undefined;
  return key ? { ...opts, idempotencyKey: key } : { ...opts, ...NO_RETRY, idempotencyKey: undefined };
}

/**
 * HTTP transport to core-organizations-ms internal API.
 * Contract: core-organizations-ms/docs/openapi/internal-api.openapi.yaml
 *
 * Trust-boundary: constructor reads NO process.env — consumers resolve
 * config → constructor args. `baseUrl` is bare origin only; this client
 * appends `/api/v1/internal` once.
 */
class CoreOrganizationsClient {
  constructor({
    baseUrl,
    apiKey,
    logger,
    timeoutMs = 30000,
    maxRetries = 2,
    retryBaseDelayMs = 250,
    apiPath = '/api/v1/internal',
    getDelegationJwt = null,
  } = {}) {
    const resolvedBaseUrl = (baseUrl ?? '').trim().replace(/\/+$/, '');
    const resolvedApiKey = apiKey ?? null;

    if (!logger) {
      throw new Error('Logger is required for CoreOrganizationsClient');
    }

    if (resolvedBaseUrl && BARE_ORIGIN_TRAP_RE.test(resolvedBaseUrl)) {
      throw new Error(
        `Core organizations client baseUrl must be the bare service origin, not pre-suffixed with `
        + `/api or /api/vN (got "${resolvedBaseUrl}") — this client appends `
        + `"${apiPath}" itself`
      );
    }

    this.logger = logger;
    this.baseUrl = resolvedBaseUrl;
    this.apiKey = resolvedApiKey;
    this.enabled = Boolean(resolvedBaseUrl && resolvedApiKey);
    this.apiRoot = this.enabled ? `${resolvedBaseUrl}${apiPath}` : null;
    this.defaultTimeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.getDelegationJwt = typeof getDelegationJwt === 'function' ? getDelegationJwt : null;
  }

  #assertEnabled() {
    if (!this.enabled) {
      // Canonical product ENV for hosts mapping into constructor baseUrl/apiKey
      // (package does not read process.env; BASE_URL callers still pass baseUrl).
      throw new Error(
        'Core organizations client is not configured '
        + '(CORE_ORGANIZATIONS_API_ENDPOINT / CORE_ORGANIZATIONS_API_KEY)'
      );
    }
  }

  async #headers(userSubject, { delegationJwt, idempotencyKey } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'api-key': this.apiKey,
      ...outboundTraceHeaders(),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };
    if (!userSubject) {
      return headers;
    }

    let token = typeof delegationJwt === 'string' ? delegationJwt.trim() : '';
    if (!token && this.getDelegationJwt) {
      const resolved = await this.getDelegationJwt({ userSubject });
      token = typeof resolved === 'string' ? resolved.trim() : '';
    }
    if (!token) {
      throw new Error(
        'X-Delegation-JWT is required for user-scoped Core organizations calls '
        + '(pass options.delegationJwt or constructor getDelegationJwt)'
      );
    }
    headers['X-Delegation-JWT'] = token;
    return headers;
  }

  #unwrapResponse(response) {
    return response.data;
  }

  #wrapError(error, method, path) {
    const response = error.response;
    const envelope = response?.data?.error;
    const statusCode = response?.status ?? 502;
    const fallbackMessage = envelope?.message ?? error.message ?? 'Core organizations request failed';
    const details = Array.isArray(envelope?.errors) && envelope.errors.length > 0
      ? envelope.errors
      : [fallbackMessage];

    return new CoreOrganizationsError(
      `Core organizations ${method} ${path} failed (${statusCode}): ${fallbackMessage}`,
      statusCode,
      details,
      {
        coreCode: envelope?.code ?? null,
        coreMessage: envelope?.message ?? error.message ?? null,
        noResponse: !response,
      }
    );
  }

  async #withRetry(method, path, requestFn, { maxRetries = this.maxRetries } = {}) {
    return withRetry(
      async () => {
        try {
          return await requestFn();
        } catch (error) {
          throw this.#wrapError(error, method, path);
        }
      },
      {
        maxRetries,
        baseDelay: this.retryBaseDelayMs,
        shouldRetry: (error) => error.statusCode === 429 || error.statusCode >= 500,
        onRetry: (attempt, error, delayMs) => {
          this.logger.warn('Core organizations HTTP request retry', {
            context: {
              method,
              path,
              attempt,
              delayMs,
              statusCode: error.statusCode,
              message: error.message,
            },
          });
        },
      }
    );
  }

  async #request(method, path, { userSubject, body, params, options } = {}) {
    options = options && typeof options === 'object' ? options : {};
    this.#assertEnabled();
    const timeout = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const url = `${this.apiRoot}${path}`;
    const headers = await this.#headers(userSubject, {
      delegationJwt: options.delegationJwt,
      idempotencyKey: options.idempotencyKey,
    });
    const config = {
      headers,
      timeout,
      params,
      validateStatus: (status) => status >= 200 && status < 300,
    };

    return this.#withRetry(method, path, () => {
      const promise = method === 'GET'
        ? axios.get(url, config)
        : method === 'POST'
          ? axios.post(url, body ?? {}, config)
          : axios.patch(url, body ?? {}, config);
      return promise.then((response) => this.#unwrapResponse(response));
    }, { maxRetries });
  }

  // User-scoped methods take an optional trailing `options`:
  // `options.delegationJwt` (string) is the per-call X-Delegation-JWT and wins
  // over the constructor `getDelegationJwt`. `timeoutMs` / `maxRetries` are
  // honoured as well. Key-minting calls ignore a caller `maxRetries` (never retried).

  /** The organizations of the delegation `sub`: `userSubject` only selects the token, it is not sent (DEV-3760). */
  listUserOrganizations(userSubject, options) {
    return this.#request('GET', '/organizations', { userSubject, options });
  }

  /**
   * DEV-2838: a create is retried only under `options.idempotencyKey` (sent as `Idempotency-Key`; Core answers a
   * repeat with what the first call created). Without a key it is sent once: a retry after a lost response would
   * create a second organization with the caller as OWNER.
   */
  createOrganization(userSubject, body, options) {
    return this.#request('POST', '/organizations', { userSubject, body, options: createOptions(options) });
  }

  getOrganization(userSubject, orgId, options) {
    return this.#request('GET', `/organizations/${orgId}`, { userSubject, options });
  }

  updateOrganization(userSubject, orgId, body, options) {
    return this.#request('PATCH', `/organizations/${orgId}`, { userSubject, body, options });
  }

  archiveOrganization(userSubject, orgId, options) {
    return this.#request('POST', `/organizations/${orgId}/archive`, { userSubject, body: {}, options });
  }

  listOrganizationMembers(userSubject, orgId, options) {
    return this.#request('GET', `/organizations/${orgId}/members`, { userSubject, options });
  }

  updateOrganizationMember(userSubject, orgId, memberUserSubject, body, options) {
    const encoded = encodeURIComponent(memberUserSubject);
    return this.#request('PATCH', `/organizations/${orgId}/members/${encoded}`, {
      userSubject,
      body,
      options,
    });
  }

  getOrganizationMembership(userSubject, orgId, memberUserSubject, options) {
    const encoded = encodeURIComponent(memberUserSubject);
    return this.#request('GET', `/organizations/${orgId}/memberships/${encoded}`, {
      userSubject,
      options,
    });
  }

  authorizeOrganizationAction(userSubject, orgId, body, options) {
    return this.#request('POST', `/organizations/${orgId}/authorize`, { userSubject, body, options });
  }

  listOrganizationInvites(userSubject, orgId, options) {
    return this.#request('GET', `/organizations/${orgId}/invites`, { userSubject, options });
  }

  /** DEV-2838: retried only under `options.idempotencyKey`, see `createOrganization`. */
  createOrganizationInvite(userSubject, orgId, body, options) {
    return this.#request('POST', `/organizations/${orgId}/invites`, {
      userSubject,
      body,
      options: createOptions(options),
    });
  }

  revokeOrganizationInvite(userSubject, orgId, inviteId, options) {
    return this.#request('POST', `/organizations/${orgId}/invites/${inviteId}/revoke`, {
      userSubject,
      body: {},
      options,
    });
  }

  previewInvite(token) {
    const encoded = encodeURIComponent(token);
    return this.#request('GET', `/invites/${encoded}`, {});
  }

  acceptInvite(userSubject, token, options) {
    const encoded = encodeURIComponent(token);
    return this.#request('POST', `/invites/${encoded}/accept`, { userSubject, body: {}, options });
  }

  listOrganizationApiKeys(userSubject, orgId, options) {
    const encodedOrgId = encodeURIComponent(orgId);
    return this.#request('GET', `/organizations/${encodedOrgId}/api-keys`, { userSubject, options });
  }

  createOrganizationApiKey(userSubject, orgId, body, options) {
    const encodedOrgId = encodeURIComponent(orgId);
    return this.#request('POST', `/organizations/${encodedOrgId}/api-keys`, {
      userSubject,
      body,
      options: { ...options, ...NO_RETRY },
    });
  }

  renameOrganizationApiKey(userSubject, orgId, keyId, body, options) {
    const encodedOrgId = encodeURIComponent(orgId);
    const encodedKeyId = encodeURIComponent(keyId);
    return this.#request('PATCH', `/organizations/${encodedOrgId}/api-keys/${encodedKeyId}`, {
      userSubject,
      body,
      options,
    });
  }

  rotateOrganizationApiKey(userSubject, orgId, keyId, body, options) {
    const encodedOrgId = encodeURIComponent(orgId);
    const encodedKeyId = encodeURIComponent(keyId);
    return this.#request('POST', `/organizations/${encodedOrgId}/api-keys/${encodedKeyId}/rotate`, {
      userSubject,
      body,
      options: { ...options, ...NO_RETRY },
    });
  }

  revokeOrganizationApiKey(userSubject, orgId, keyId, options) {
    const encodedOrgId = encodeURIComponent(orgId);
    const encodedKeyId = encodeURIComponent(keyId);
    return this.#request('POST', `/organizations/${encodedOrgId}/api-keys/${encodedKeyId}/revoke`, {
      userSubject,
      body: {},
      options,
    });
  }

  // S2S only (no X-User-Subject). The presented key goes in the body, never in
  // the path: paths are echoed into error messages and retry logs.
  introspectApiKey(presentedKey) {
    return this.#request('POST', '/api-keys/introspect', { body: { apiKey: presentedKey } });
  }

  // S2S only (arbitrator consumer): no X-Delegation-JWT, no X-User-Subject.
  // Strict boolean: `true` only for `{ data: { active: true } }`, `false` only for
  // `{ data: { active: false } }`. Any other body throws (never coerced), and so do
  // transport/HTTP errors. Callers must treat every throw as "deny".
  async isActiveOrganizationMember(organizationId, userSubject, options) {
    for (const [name, value] of [['organizationId', organizationId], ['userSubject', userSubject]]) {
      if (typeof value !== 'string' || value.trim() === '' || value === '.' || value === '..') {
        throw new CoreOrganizationsError(
          `isActiveOrganizationMember: ${name} must be a non-empty string and not a dot segment`,
          400,
          [`${name} is required`],
          { coreCode: null, coreMessage: null, noResponse: true }
        );
      }
    }
    const path = `/organizations/${encodeURIComponent(organizationId)}`
      + `/members/${encodeURIComponent(userSubject)}/membership`;
    const body = await this.#request('GET', path, { options });
    const own = (obj, key) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
      && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
    const active = own(own(body, 'data'), 'active');
    if (typeof active !== 'boolean') {
      throw new CoreOrganizationsError(
        'Core organizations GET membership check returned a malformed body (expected { data: { active: boolean } })',
        502,
        ['malformed membership response'],
        { coreCode: null, coreMessage: null, noResponse: false, malformedResponse: true }
      );
    }
    return active;
  }

  // S2S only (arbitrator consumer), same trust model as isActiveOrganizationMember.
  // Asks Core whether the member is active AND holds `permission` (Core resolves
  // role -> permission). Returns `{ active, allowed }` only for a body with both
  // booleans; any other body throws (never coerced), as do transport/HTTP errors.
  // Callers must treat every throw as "deny".
  async checkOrganizationPermission(organizationId, userSubject, permission, options) {
    for (const [name, value] of [
      ['organizationId', organizationId],
      ['userSubject', userSubject],
      ['permission', permission],
    ]) {
      const isDotSegment = name !== 'permission' && (value === '.' || value === '..');
      if (typeof value !== 'string' || value.trim() === '' || isDotSegment) {
        throw new CoreOrganizationsError(
          `checkOrganizationPermission: ${name} must be a non-empty string`
          + `${name === 'permission' ? '' : ' and not a dot segment'}`,
          400,
          [`${name} is required`],
          { coreCode: null, coreMessage: null, noResponse: true }
        );
      }
    }
    const path = `/organizations/${encodeURIComponent(organizationId)}`
      + `/members/${encodeURIComponent(userSubject)}/membership`;
    const body = await this.#request('GET', path, { params: { permission }, options });
    const own = (obj, key) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
      && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
    const data = own(body, 'data');
    const active = own(data, 'active');
    const allowed = own(data, 'allowed');
    if (typeof active !== 'boolean' || typeof allowed !== 'boolean') {
      throw new CoreOrganizationsError(
        'Core organizations GET membership permission check returned a malformed body '
        + '(expected { data: { active: boolean, allowed: boolean } })',
        502,
        ['malformed membership response'],
        { coreCode: null, coreMessage: null, noResponse: false, malformedResponse: true }
      );
    }
    return { active, allowed };
  }

  // Platform Admin only (admin consumer). No X-Delegation-JWT.
  listAdminOrganizations({ q, limit, cursor } = {}) {
    const params = {};
    if (q != null && String(q).length) params.q = String(q);
    if (limit != null) params.limit = limit;
    if (cursor != null && String(cursor).length) params.cursor = String(cursor);
    return this.#request('GET', '/admin/organizations', { params });
  }

  getAdminOrganization(orgId) {
    const encodedOrgId = encodeURIComponent(orgId);
    return this.#request('GET', `/admin/organizations/${encodedOrgId}`);
  }

  patchAdminOrganizationArbitration(orgId, arbitrationEnabled) {
    const encodedOrgId = encodeURIComponent(orgId);
    return this.#request('PATCH', `/admin/organizations/${encodedOrgId}`, {
      body: { arbitrationEnabled },
    });
  }
}

module.exports = CoreOrganizationsClient;
