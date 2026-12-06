import 'dotenv/config';
import http from 'node:http';
import { exec } from 'node:child_process';
import { SF_API_VERSION } from './src/config/salesforceObjects.js';
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  generatePkcePair,
  generateState,
  normalizeSalesforceError,
  verifyState,
} from './src/services/salesforceClient.js';

const SEED_PORT = Number(process.env.SEED_PORT) || 3000;
const SEED_CALLBACK_URL =
  process.env.SEED_CALLBACK_URL || `http://localhost:${SEED_PORT}/auth/callback`;
const SKIP_CLEAN = process.argv.includes('--no-clean');
const CLEAR_ONLY = process.argv.includes('--clear-only');

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {
    // Ignore errors in headless environments; the URL is printed to stdout.
  });
}

/**
 * Obtains a temporary OAuth 2.0 access_token + instance_url via PKCE in the browser,
 * using http://localhost:3000/auth/callback (which is registered in the External Client App).
 */
async function authenticateInteractive() {
  if (process.env.SF_ACCESS_TOKEN && process.env.SF_INSTANCE_URL) {
    return {
      accessToken: process.env.SF_ACCESS_TOKEN,
      instanceUrl: process.env.SF_INSTANCE_URL,
    };
  }

  if (!process.env.SF_CLIENT_ID) {
    throw new Error('Missing SF_CLIENT_ID in .env. Please configure your .env file first.');
  }

  const state = generateState();
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const authorizeUrl = buildAuthorizationUrl({
    state,
    codeChallenge,
    redirectUri: SEED_CALLBACK_URL,
  });

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, `http://localhost:${SEED_PORT}`);
      if (reqUrl.pathname !== '/auth/callback') {
        res.writeHead(302, { Location: authorizeUrl });
        res.end();
        return;
      }

      const error = reqUrl.searchParams.get('error');
      const errorDesc = reqUrl.searchParams.get('error_description');
      const code = reqUrl.searchParams.get('code');
      const returnedState = reqUrl.searchParams.get('state');

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(`<h2>Salesforce OAuth Error</h2><p>${errorDesc || error}</p>`);
        server.close();
        reject(new Error(errorDesc || error));
        return;
      }

      if (!verifyState(state, returnedState || '') || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<h2>Invalid OAuth state or missing code.</h2>');
        server.close();
        reject(new Error('Invalid OAuth state or missing authorization code.'));
        return;
      }

      try {
        const tokens = await exchangeCodeForTokens({
          code,
          codeVerifier,
          redirectUri: SEED_CALLBACK_URL,
        });
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<h2>Salesforce authenticated!</h2><p>Seeding sample records now. You can close this tab and check your terminal.</p>'
        );
        server.close();
        resolve({
          accessToken: tokens.access_token,
          instanceUrl: tokens.instance_url,
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(`<h2>Token exchange failed</h2><pre>${err.message}</pre>`);
        server.close();
        reject(err);
      }
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Port ${SEED_PORT} is already in use (stop "npm start" first or set SEED_PORT if registered).`
          )
        );
      } else {
        reject(err);
      }
    });

    server.listen(SEED_PORT, () => {
      console.log('\nOpening Salesforce login in your browser to authorize seeding...');
      console.log(`If it does not open automatically, visit:\n${authorizeUrl}\n`);
      openBrowser(authorizeUrl);
    });
  });
}

async function sfApi(auth, path, { method = 'GET', body } = {}) {
  const url = `${auth.instanceUrl}/services/data/${SF_API_VERSION}${path}`;
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
  };
  const opts = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  const res = await fetch(url, opts);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw normalizeSalesforceError(res.status, data);
  }
  return data;
}

/**
 * Reads active picklist values for an object from Salesforce describe metadata
 * so seeded records always use valid picklist options in the target org.
 */
async function getPicklistMap(auth, objectName) {
  const describe = await sfApi(auth, `/sobjects/${objectName}/describe`);
  const map = {};
  for (const field of describe.fields || []) {
    if (Array.isArray(field.picklistValues) && field.picklistValues.length > 0) {
      map[field.name] = field.picklistValues
        .filter((p) => p.active !== false)
        .map((p) => p.value);
    }
  }
  return map;
}

function pick(picklists, fieldName, index, fallback = undefined) {
  const values = picklists[fieldName];
  if (Array.isArray(values) && values.length > 0) {
    return values[index % values.length];
  }
  return fallback;
}

function futureDate(daysFromNow) {
  const d = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * Inserts a record and automatically retries without rejected optional fields
 * if the target Salesforce org enforces custom validation or picklist rules.
 */
async function createWithFallback(auth, objectName, record) {
  try {
    return await sfApi(auth, `/sobjects/${objectName}`, { method: 'POST', body: record });
  } catch (err) {
    if (Array.isArray(err.fields) && err.fields.length > 0) {
      const cleaned = { ...record };
      for (const badField of err.fields) {
        delete cleaned[badField];
      }
      if (Object.keys(cleaned).length > 0) {
        console.warn(
          `[warn] ${objectName}: stripped rejected field(s) [${err.fields.join(', ')}] (${err.message})`
        );
        return await sfApi(auth, `/sobjects/${objectName}`, { method: 'POST', body: cleaned });
      }
    }
    throw err;
  }
}

/**
 * Deletes existing records across all 5 objects in child-first dependency order
 * (Case -> Opportunity -> Contact -> Lead -> Account) so parent Accounts can be removed cleanly.
 */
async function clearAllRecords(auth) {
  const deleteOrder = ['Case', 'Opportunity', 'Contact', 'Lead', 'Account'];

  for (const obj of deleteOrder) {
    let deletedTotal = 0;
    let skippedTotal = 0;

    while (true) {
      const soql = `SELECT Id FROM ${obj} ORDER BY Id ASC LIMIT 200`;
      const res = await sfApi(auth, `/query?q=${encodeURIComponent(soql)}`);
      const rows = res.records || [];
      if (rows.length === 0) break;

      let deletedThisBatch = 0;
      for (const row of rows) {
        try {
          await sfApi(auth, `/sobjects/${obj}/${row.Id}`, { method: 'DELETE' });
          deletedTotal += 1;
          deletedThisBatch += 1;
        } catch (err) {
          skippedTotal += 1;
          console.warn(`[warn] Could not delete ${obj} ${row.Id}: ${err.message}`);
        }
      }

      // Stop looping if remaining records could not be deleted (e.g. protected org records)
      if (deletedThisBatch === 0) break;
    }

    const suffix = skippedTotal > 0 ? ` (${skippedTotal} skipped)` : '';
    console.log(`Cleared ${deletedTotal} ${obj} record(s)${suffix}`);
  }
}

function buildSampleData(picklists) {
  const cities = [
    'San Francisco',
    'New York',
    'Austin',
    'Seattle',
    'Chicago',
    'Boston',
    'Denver',
    'Toronto',
    'London',
    'Bengaluru',
  ];

  const accountNames = [
    'Acme Cloud Systems',
    'Northstar Logistics',
    'Verdant BioLabs',
    'Apex Fintech Group',
    'BlueRidge Energy',
    'Cascade Retail Co',
    'Summit Health Partners',
    'Ironclad Security Inc',
    'Lumen Robotics',
    'Harborline Shipping',
    'Crescent Media Lab',
    'Solaris CleanTech',
    'Keystone Construction',
    'Vanguard Aerospace',
    'Meridian Telecom',
    'Redwood Analytics',
    'Atlas Manufacturing',
    'Horizon Hospitality',
    'Silverline Pharma',
    'Pinnacle Consulting',
    'Cobalt AI Labs',
    'Evergreen Foods',
    'Stratos Aviation',
    'Nexus Semiconductors',
    'Pacific Ventures',
  ];

  const accounts = accountNames.map((name, i) => ({
    Name: name,
    Type: pick(picklists.Account, 'Type', i),
    Industry: pick(picklists.Account, 'Industry', i),
    Phone: `(415) 555-${String(1010 + i).padStart(4, '0')}`,
    Website: `https://www.${name.toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`,
    BillingCity: cities[i % cities.length],
    Rating: pick(picklists.Account, 'Rating', i),
  }));

  const oppNames = [
    'Enterprise CRM Rollout',
    'Global Support Cloud Expansion',
    'Q3 Platform Renewal',
    'AI Analytics Add-On',
    'Multi-Region Integration Suite',
    'Mobile Field Service Pilot',
    'Security & Compliance Upgrade',
    'Partner Portal Modernization',
    'Data Warehouse Sync License',
    'Annual Enterprise Subscription',
  ];

  const opportunities = oppNames.map((name, i) => ({
    Name: name,
    StageName: pick(picklists.Opportunity, 'StageName', i, 'Prospecting'),
    CloseDate: futureDate(15 + i * 12),
    Amount: 15000 + i * 22500,
    Type: pick(picklists.Opportunity, 'Type', i),
    LeadSource: pick(picklists.Opportunity, 'LeadSource', i),
  }));

  const leadProfiles = [
    ['Maya', 'Patel', 'Quantum Retail'],
    ['Liam', 'OConnor', 'Emerald Freight'],
    ['Sofia', 'Martinez', 'Solstice Energy'],
    ['Noah', 'Kim', 'Kinetix Health'],
    ['Aria', 'Sharma', 'CloudPeak Labs'],
    ['Ethan', 'Brooks', 'Riverstone Capital'],
    ['Chloe', 'Nguyen', 'BrightPath EdTech'],
    ['Lucas', 'Weber', 'Alpen Robotics'],
    ['Zara', 'Ali', 'Crescent Fintech'],
    ['Daniel', 'Foster', 'Vector Security'],
  ];

  const leads = leadProfiles.map(([first, last, company], i) => ({
    FirstName: first,
    LastName: last,
    Company: company,
    Email: `${first.toLowerCase()}.${last.toLowerCase()}@${company.toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`,
    Phone: `(650) 555-${String(2010 + i).padStart(4, '0')}`,
    Status: pick(picklists.Lead, 'Status', i),
    LeadSource: pick(picklists.Lead, 'LeadSource', i),
  }));

  const contactProfiles = [
    ['Elena', 'Rostova', 'VP of Engineering', 'Engineering'],
    ['Marcus', 'Vance', 'Director of Operations', 'Operations'],
    ['Priya', 'Nair', 'Head of Product', 'Product'],
    ['Julian', 'Mercer', 'Chief Financial Officer', 'Finance'],
    ['Hannah', 'Cho', 'IT Systems Manager', 'Information Technology'],
    ['Omar', 'Hassan', 'Sales Operations Lead', 'Sales'],
    ['Claire', 'Bennett', 'Customer Success Director', 'Customer Success'],
    ['Devon', 'Cole', 'Principal Architect', 'Engineering'],
    ['Nadia', 'Kowalski', 'Procurement Lead', 'Procurement'],
    ['Samuel', 'Wright', 'Security Compliance Officer', 'Security'],
  ];

  const contacts = contactProfiles.map(([first, last, title, dept], i) => ({
    FirstName: first,
    LastName: last,
    Email: `${first.toLowerCase()}.${last.toLowerCase()}@example.com`,
    Phone: `(212) 555-${String(3010 + i).padStart(4, '0')}`,
    Title: title,
    Department: dept,
  }));

  const caseSubjects = [
    [
      'SSO login redirect failing on sandbox',
      'Users see a redirect_uri_mismatch error when authenticating via OAuth PKCE.',
    ],
    [
      'Invoice PDF export timing out',
      'Large monthly billing exports exceed 30 seconds on Enterprise accounts.',
    ],
    [
      'API rate limit spike during nightly sync',
      'Bulk integration job hit concurrent request threshold around 02:00 UTC.',
    ],
    [
      'Request to enable field history tracking',
      'Customer wants audit history enabled for StageName and Amount on Opportunity.',
    ],
    [
      'Dashboard filter resets on page reload',
      'Selected region filter does not persist after refreshing the executive view.',
    ],
    [
      'Mobile app push notifications delayed',
      'Case assignment alerts arrive 10-15 minutes late on iOS devices.',
    ],
    [
      'Custom report missing closed-won deals',
      'Filter criteria excluded opportunities closed on the last day of the quarter.',
    ],
    [
      'Need additional sandbox user licenses',
      'Onboarding five new QA engineers for upcoming Q4 release testing.',
    ],
    [
      'Webhook signature verification mismatch',
      'HMAC header check fails when payload contains escaped Unicode characters.',
    ],
    [
      'CSV import failing on UTF-8 characters',
      'Accented contact names throw encoding errors during batch upload.',
    ],
  ];

  const cases = caseSubjects.map(([subject, description], i) => ({
    Subject: subject,
    Status: pick(picklists.Case, 'Status', i),
    Priority: pick(picklists.Case, 'Priority', i),
    Origin: pick(picklists.Case, 'Origin', i),
    Type: pick(picklists.Case, 'Type', i),
    Description: description,
  }));

  return { Account: accounts, Opportunity: opportunities, Lead: leads, Contact: contacts, Case: cases };
}

async function main() {
  const auth = await authenticateInteractive();
  console.log(`Connected to Salesforce instance: ${auth.instanceUrl}`);

  if (!SKIP_CLEAN || CLEAR_ONLY) {
    console.log('Clearing existing records across all 5 objects...');
    await clearAllRecords(auth);
  }

  if (CLEAR_ONLY) {
    console.log('\nAll records cleared (--clear-only).');
    return;
  }

  console.log('Fetching object picklist metadata from Salesforce...');
  const objects = ['Account', 'Opportunity', 'Lead', 'Contact', 'Case'];
  const picklists = {};
  for (const obj of objects) {
    picklists[obj] = await getPicklistMap(auth, obj);
  }

  const datasets = buildSampleData(picklists);
  const summary = {};

  for (const obj of objects) {
    const rows = datasets[obj];
    let createdCount = 0;
    process.stdout.write(`Seeding ${rows.length} ${obj} records... `);

    for (const row of rows) {
      try {
        await createWithFallback(auth, obj, row);
        createdCount += 1;
      } catch (err) {
        console.error(`\n[error] Failed to create ${obj}: ${err.message}`);
      }
    }

    summary[obj] = `${createdCount}/${rows.length}`;
    console.log(`done (${summary[obj]})`);
  }

  console.log('\nSeed complete! Summary:', summary);
}

main().catch((err) => {
  console.error('\nSeed failed:', err.message);
  process.exit(1);
});
