import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import createMemoryStore from 'memorystore';
import authRoutes from './src/routes/auth.js';
import objectRoutes from './src/routes/objects.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;

if (isProduction && !process.env.SESSION_SECRET) {
  console.warn('[warn] SESSION_SECRET is not set in production; set a strong secret in environment variables.');
}

// Trust Render's reverse proxy so secure cookies and protocol detection work properly in production
app.set('trust proxy', 1);

const MemoryStore = createMemoryStore(session);

app.use(express.json({ limit: '1mb' }));

// Store Salesforce OAuth tokens strictly inside the server-side session; never expose them to the browser
app.use(
  session({
    name: 'sf.sid',
    secret: process.env.SESSION_SECRET || 'dev-insecure-session-secret-change-me',
    resave: false,
    saveUninitialized: false,
    proxy: isProduction,
    store: new MemoryStore({
      checkPeriod: 1000 * 60 * 60, // Prune expired sessions hourly
    }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction,
      maxAge: 1000 * 60 * 60 * 8, // 8 hours
    },
  })
);

// Health check endpoint for Render
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.use(authRoutes);
app.use(objectRoutes);

// Serve static frontend files with no build step
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

// Fallback to index.html for non-API routes
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
    return res.status(404).json({ error: 'Endpoint not found.', code: 'NOT_FOUND' });
  }
  return res.sendFile(path.join(publicDir, 'index.html'));
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[server error]', err);
  res.status(err?.status || 500).json({
    error: err?.message || 'Internal server error.',
    code: err?.code || 'INTERNAL_SERVER_ERROR',
  });
});

app.listen(PORT, () => {
  console.log(`Salesforce CRUD Explorer running on http://localhost:${PORT}`);
});
