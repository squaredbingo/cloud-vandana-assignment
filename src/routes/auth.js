import express from 'express';
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  fetchUserInfo,
  generatePkcePair,
  generateState,
  revokeToken,
  verifyState,
} from '../services/salesforceClient.js';

const router = express.Router();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function redirectWithAuthError(res, message) {
  const params = new URLSearchParams({ authError: message });
  return res.redirect(`/?${params.toString()}`);
}

function saveSession(session) {
  return new Promise((resolve, reject) => {
    session.save((err) => (err ? reject(err) : resolve()));
  });
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * GET /auth/login
 * Starts OAuth 2.0 Authorization Code flow with PKCE.
 * Generates a cryptographic `state` and PKCE `code_verifier`/`code_challenge`,
 * persists them in the server-side session, and redirects to Salesforce.
 */
router.get('/auth/login', async (req, res, next) => {
  try {
    if (!process.env.SF_CLIENT_ID || !process.env.SF_CALLBACK_URL) {
      return redirectWithAuthError(
        res,
        'Server is missing SF_CLIENT_ID or SF_CALLBACK_URL configuration.'
      );
    }

    const state = generateState();
    const { codeVerifier, codeChallenge } = generatePkcePair();

    req.session.oauth = {
      state,
      codeVerifier,
      createdAt: Date.now(),
    };

    await saveSession(req.session);
    const authorizeUrl = buildAuthorizationUrl({ state, codeChallenge });
    return res.redirect(authorizeUrl);
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /auth/callback
 * Validates the OAuth `state` parameter, exchanges the authorization code + PKCE verifier
 * for access/refresh tokens server-side, fetches user profile, and establishes a session.
 */
router.get('/auth/callback', async (req, res) => {
  const { code, state, error, error_description: errorDescription } = req.query;

  const savedOAuth = req.session.oauth;
  delete req.session.oauth;

  if (error) {
    return redirectWithAuthError(res, String(errorDescription || error));
  }

  if (!savedOAuth || !savedOAuth.state || !savedOAuth.codeVerifier) {
    return redirectWithAuthError(res, 'OAuth session expired or missing. Please try logging in again.');
  }

  if (Date.now() - savedOAuth.createdAt > OAUTH_STATE_TTL_MS) {
    return redirectWithAuthError(res, 'Login request timed out. Please try again.');
  }

  if (!verifyState(savedOAuth.state, String(state || ''))) {
    return redirectWithAuthError(res, 'Invalid OAuth state parameter. Login aborted for security.');
  }

  if (!code || typeof code !== 'string') {
    return redirectWithAuthError(res, 'Missing authorization code from Salesforce.');
  }

  try {
    const tokens = await exchangeCodeForTokens({
      code,
      codeVerifier: savedOAuth.codeVerifier,
    });

    const user = await fetchUserInfo(tokens.access_token, tokens.instance_url, tokens.id);

    // Regenerate session ID upon authentication to prevent session fixation
    await regenerateSession(req);
    req.session.sf = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      instanceUrl: tokens.instance_url,
      user,
    };

    await saveSession(req.session);
    return res.redirect('/');
  } catch (err) {
    const message = err?.message || 'Salesforce authentication failed.';
    return redirectWithAuthError(res, message);
  }
});

async function handleLogout(req, res) {
  const tokenToRevoke = req.session?.sf?.refreshToken || req.session?.sf?.accessToken;
  await revokeToken(tokenToRevoke);

  return new Promise((resolve) => {
    req.session.destroy(() => {
      res.clearCookie('sf.sid');
      resolve();
    });
  });
}

router.post('/auth/logout', async (req, res) => {
  await handleLogout(req, res);
  res.json({ ok: true });
});

router.get('/auth/logout', async (req, res) => {
  await handleLogout(req, res);
  res.redirect('/');
});

/**
 * GET /api/me
 * Returns the authenticated user's profile (never exposes OAuth tokens or instance secrets).
 */
router.get('/api/me', (req, res) => {
  const sf = req.session?.sf;
  if (!sf?.accessToken || !sf?.instanceUrl) {
    return res.status(401).json({
      authenticated: false,
      error: 'Not authenticated.',
    });
  }

  return res.json({
    authenticated: true,
    user: sf.user,
  });
});

export default router;
