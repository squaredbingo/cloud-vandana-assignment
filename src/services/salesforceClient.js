import crypto from 'node:crypto';
import { SF_API_VERSION } from '../config/salesforceObjects.js';

/**
 * Custom error representing an HTTP or Salesforce REST API failure in a clean JSON-serializable shape.
 */
export class SalesforceApiError extends Error {
  constructor(status, message, { code = 'SALESFORCE_ERROR', fields = [], details = null } = {}) {
    super(message);
    this.name = 'SalesforceApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.details = details;
  }
}

// Track in-flight token refreshes per session ID so concurrent 401 responses share one refresh call.
const inflightRefreshes = new Map();

export function getLoginUrl() {
  return (process.env.SF_LOGIN_URL || 'https://login.salesforce.com').replace(/\/+$/, '');
}

/**
 * Generates a PKCE code_verifier and its S256 code_challenge.
 * PKCE binds the authorization code to the client session that initiated the login,
 * preventing authorization code interception attacks.
 */
export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');

  return { codeVerifier, codeChallenge };
}

/**
 * Generates an unpredictable CSRF protection `state` token stored in the session.
 */
export function generateState() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Constant-time string comparison for OAuth `state` validation.
 */
export function verifyState(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function buildAuthorizationUrl({ state, codeChallenge, redirectUri = process.env.SF_CALLBACK_URL || '' }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.SF_CLIENT_ID || '',
    redirect_uri: redirectUri,
    scope: 'api refresh_token openid',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  return `${getLoginUrl()}/services/oauth2/authorize?${params.toString()}`;
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Normalizes Salesforce REST API and OAuth error payloads into a single clean SalesforceApiError.
 */
export function normalizeSalesforceError(status, body, fallbackMessage = 'Salesforce API request failed.') {
  if (Array.isArray(body) && body.length > 0) {
    const first = body[0];
    const message = body.map((e) => e.message).filter(Boolean).join('; ') || fallbackMessage;
    const fields = body.flatMap((e) => (Array.isArray(e.fields) ? e.fields : []));
    return new SalesforceApiError(status, message, {
      code: first.errorCode || 'SALESFORCE_API_ERROR',
      fields: [...new Set(fields)],
      details: body,
    });
  }

  if (body && typeof body === 'object') {
    const message = body.error_description || body.message || body.error || fallbackMessage;
    const code = body.errorCode || body.error || 'SALESFORCE_API_ERROR';
    return new SalesforceApiError(status, message, {
      code,
      fields: Array.isArray(body.fields) ? body.fields : [],
      details: body,
    });
  }

  return new SalesforceApiError(status, fallbackMessage);
}

/**
 * Exchanges the authorization code + PKCE code_verifier for tokens server-side.
 */
export async function exchangeCodeForTokens({
  code,
  codeVerifier,
  redirectUri = process.env.SF_CALLBACK_URL || '',
}) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: process.env.SF_CLIENT_ID || '',
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  if (process.env.SF_CLIENT_SECRET) {
    params.set('client_secret', process.env.SF_CLIENT_SECRET);
  }

  const response = await fetch(`${getLoginUrl()}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const data = await parseJsonSafe(response);
  if (!response.ok) {
    throw normalizeSalesforceError(response.status, data, 'Failed to exchange authorization code for tokens.');
  }

  return data;
}

/**
 * Fetches basic user identity details using the OIDC userinfo endpoint (with identity URL fallback).
 */
export async function fetchUserInfo(accessToken, instanceUrl, identityUrl) {
  const headers = { Authorization: `Bearer ${accessToken}` };

  const userInfoRes = await fetch(`${instanceUrl}/services/oauth2/userinfo`, { headers });
  if (userInfoRes.ok) {
    const info = await parseJsonSafe(userInfoRes);
    return {
      userId: info.user_id || info.sub || '',
      organizationId: info.organization_id || '',
      name: info.name || info.preferred_username || 'Salesforce User',
      username: info.preferred_username || '',
      email: info.email || '',
    };
  }

  if (identityUrl) {
    const idRes = await fetch(identityUrl, { headers });
    if (idRes.ok) {
      const info = await parseJsonSafe(idRes);
      return {
        userId: info.user_id || '',
        organizationId: info.organization_id || '',
        name: info.display_name || info.username || 'Salesforce User',
        username: info.username || '',
        email: info.email || '',
      };
    }
  }

  return {
    userId: '',
    organizationId: '',
    name: 'Salesforce User',
    username: '',
    email: '',
  };
}

/**
 * Best-effort token revocation on logout.
 */
export async function revokeToken(token) {
  if (!token) return;
  try {
    const params = new URLSearchParams({ token });
    await fetch(`${getLoginUrl()}/services/oauth2/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
  } catch {
    // Ignore revocation network failures during logout
  }
}

function saveSession(session) {
  return new Promise((resolve, reject) => {
    session.save((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Refreshes the Salesforce access_token using the stored refresh_token.
 * Deduplicates concurrent refreshes for the same session ID.
 */
async function refreshSessionToken(req) {
  const sessionId = req.sessionID;
  if (inflightRefreshes.has(sessionId)) {
    return inflightRefreshes.get(sessionId);
  }

  const refreshPromise = (async () => {
    const sf = req.session?.sf;
    if (!sf?.refreshToken) {
      throw new SalesforceApiError(401, 'Salesforce session expired. Please log in again.', {
        code: 'NO_REFRESH_TOKEN',
      });
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: sf.refreshToken,
      client_id: process.env.SF_CLIENT_ID || '',
    });

    if (process.env.SF_CLIENT_SECRET) {
      params.set('client_secret', process.env.SF_CLIENT_SECRET);
    }

    const response = await fetch(`${getLoginUrl()}/services/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const data = await parseJsonSafe(response);
    if (!response.ok || !data?.access_token) {
      delete req.session.sf;
      await saveSession(req.session).catch(() => {});
      throw new SalesforceApiError(401, 'Salesforce session expired. Please log in again.', {
        code: data?.error || 'REFRESH_FAILED',
        details: data,
      });
    }

    req.session.sf = {
      ...sf,
      accessToken: data.access_token,
      instanceUrl: data.instance_url || sf.instanceUrl,
      // Keep existing refresh_token unless Salesforce rotates and returns a new one
      refreshToken: data.refresh_token || sf.refreshToken,
    };

    await saveSession(req.session);
    return req.session.sf.accessToken;
  })();

  inflightRefreshes.set(sessionId, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    inflightRefreshes.delete(sessionId);
  }
}

/**
 * Executes an authenticated Salesforce REST API request.
 * Automatically refreshes the access token once on a 401 Unauthorized response and retries once.
 */
export async function sfRequest(req, relativePath, { method = 'GET', body = undefined } = {}) {
  const sf = req.session?.sf;
  if (!sf?.accessToken || !sf?.instanceUrl) {
    throw new SalesforceApiError(401, 'Not authenticated with Salesforce.', {
      code: 'UNAUTHENTICATED',
    });
  }

  const execute = async (accessToken, instanceUrl) => {
    const url = `${instanceUrl}/services/data/${SF_API_VERSION}${relativePath}`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };

    const fetchOptions = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(body);
    }

    const response = await fetch(url, fetchOptions);
    const data = response.status === 204 ? null : await parseJsonSafe(response);
    return { response, data };
  };

  let { response, data } = await execute(sf.accessToken, sf.instanceUrl);

  // On 401 from Salesforce, refresh the access token once and retry the request once.
  if (response.status === 401) {
    const newAccessToken = await refreshSessionToken(req);
    const updatedInstanceUrl = req.session.sf.instanceUrl;
    ({ response, data } = await execute(newAccessToken, updatedInstanceUrl));

    if (response.status === 401) {
      delete req.session.sf;
      await saveSession(req.session).catch(() => {});
      throw new SalesforceApiError(401, 'Salesforce session expired. Please log in again.', {
        code: 'SESSION_EXPIRED',
        details: data,
      });
    }
  }

  if (!response.ok) {
    throw normalizeSalesforceError(response.status, data);
  }

  return data;
}
