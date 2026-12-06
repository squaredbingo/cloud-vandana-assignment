import express from 'express';
import {
  ALLOWED_OBJECT_NAMES,
  PAGE_SIZE,
  getConfiguredFields,
  isValidObject,
  isValidSalesforceId,
  validateAndSanitizePayload,
} from '../config/salesforceObjects.js';
import { SalesforceApiError, sfRequest } from '../services/salesforceClient.js';

const router = express.Router();

function requireAuth(req, res, next) {
  if (!req.session?.sf?.accessToken || !req.session?.sf?.instanceUrl) {
    return res.status(401).json({
      error: 'Authentication required. Please log in with Salesforce.',
      code: 'UNAUTHENTICATED',
    });
  }
  return next();
}

function validateObjectParam(req, res, next) {
  const { object } = req.params;
  if (!isValidObject(object)) {
    return res.status(400).json({
      error: `Unsupported object "${object}". Allowed objects: ${ALLOWED_OBJECT_NAMES.join(', ')}.`,
      code: 'INVALID_OBJECT',
    });
  }
  return next();
}

function stripAttributes(record) {
  if (!record || typeof record !== 'object') return record;
  const { attributes: _attributes, ...rest } = record;
  return rest;
}

router.use('/api/objects', requireAuth);

/**
 * GET /api/objects/:object/describe
 * Returns metadata for the 5-10 whitelisted fields on :object from Salesforce's describe endpoint.
 */
router.get('/api/objects/:object/describe', validateObjectParam, async (req, res, next) => {
  try {
    const { object } = req.params;
    const configuredFields = getConfiguredFields(object);
    const describe = await sfRequest(req, `/sobjects/${object}/describe`);

    const fieldMap = new Map((describe.fields || []).map((f) => [f.name, f]));
    const fields = configuredFields
      .map((fieldName) => fieldMap.get(fieldName))
      .filter(Boolean)
      .map((f) => {
        const activePicklist = Array.isArray(f.picklistValues)
          ? f.picklistValues
              .filter((p) => p.active !== false)
              .map((p) => ({
                label: p.label,
                value: p.value,
                defaultValue: Boolean(p.defaultValue),
              }))
          : [];

        const defaultPicklist = activePicklist.find((p) => p.defaultValue)?.value ?? null;

        return {
          name: f.name,
          label: f.label,
          type: f.type,
          length: f.length || null,
          required: Boolean(f.createable && !f.nillable && !f.defaultedOnCreate),
          nillable: Boolean(f.nillable),
          defaultedOnCreate: Boolean(f.defaultedOnCreate),
          createable: Boolean(f.createable),
          updateable: Boolean(f.updateable),
          defaultValue: f.defaultValue ?? defaultPicklist,
          picklistValues: activePicklist,
        };
      });

    return res.json({
      object,
      label: describe.label || object,
      labelPlural: describe.labelPlural || `${object}s`,
      fields,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/objects/:object/records?after=<lastId>
 * Keyset pagination ordered by Id ascending:
 *   SELECT Id, <fields> FROM <object> [WHERE Id > '<after>'] ORDER BY Id ASC LIMIT 21
 * Queries PAGE_SIZE + 1 (21) rows so we know deterministically if another page exists
 * without issuing a separate COUNT() query, then returns at most 20 records.
 */
router.get('/api/objects/:object/records', validateObjectParam, async (req, res, next) => {
  try {
    const { object } = req.params;
    const after = typeof req.query.after === 'string' ? req.query.after.trim() : '';

    if (after && !isValidSalesforceId(after)) {
      return res.status(400).json({
        error: 'Invalid "after" cursor. Expected a 15- or 18-character Salesforce ID.',
        code: 'INVALID_CURSOR',
      });
    }

    const configuredFields = getConfiguredFields(object);
    const selectClause = ['Id', ...configuredFields].join(', ');
    const whereClause = after ? ` WHERE Id > '${after}'` : '';
    const soql = `SELECT ${selectClause} FROM ${object}${whereClause} ORDER BY Id ASC LIMIT ${PAGE_SIZE + 1}`;

    const result = await sfRequest(req, `/query?q=${encodeURIComponent(soql)}`);
    const rawRecords = Array.isArray(result.records) ? result.records : [];

    const hasMore = rawRecords.length > PAGE_SIZE;
    const pageRecords = (hasMore ? rawRecords.slice(0, PAGE_SIZE) : rawRecords).map(stripAttributes);
    const nextCursor = hasMore && pageRecords.length > 0 ? pageRecords[pageRecords.length - 1].Id : null;

    return res.json({
      records: pageRecords,
      hasMore,
      nextCursor,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/objects/:object/records/:id
 */
router.get('/api/objects/:object/records/:id', validateObjectParam, async (req, res, next) => {
  try {
    const { object, id } = req.params;
    if (!isValidSalesforceId(id)) {
      return res.status(400).json({
        error: 'Invalid Salesforce record ID.',
        code: 'INVALID_ID',
      });
    }

    const fields = ['Id', ...getConfiguredFields(object)].join(',');
    const record = await sfRequest(req, `/sobjects/${object}/${id}?fields=${encodeURIComponent(fields)}`);

    return res.json({ record: stripAttributes(record) });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/objects/:object/records
 */
router.post('/api/objects/:object/records', validateObjectParam, async (req, res, next) => {
  try {
    const { object } = req.params;
    const { payload, error, fields: badFields } = validateAndSanitizePayload(object, req.body, {
      mode: 'create',
    });

    if (error) {
      return res.status(400).json({
        error,
        code: 'INVALID_PAYLOAD',
        fields: badFields || [],
      });
    }

    const created = await sfRequest(req, `/sobjects/${object}`, {
      method: 'POST',
      body: payload,
    });

    const configuredFields = ['Id', ...getConfiguredFields(object)].join(',');
    let record;
    try {
      const fetched = await sfRequest(
        req,
        `/sobjects/${object}/${created.id}?fields=${encodeURIComponent(configuredFields)}`
      );
      record = stripAttributes(fetched);
    } catch {
      record = { Id: created.id, ...payload };
    }

    return res.status(201).json({
      id: created.id,
      record,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * PATCH /api/objects/:object/records/:id
 */
router.patch('/api/objects/:object/records/:id', validateObjectParam, async (req, res, next) => {
  try {
    const { object, id } = req.params;
    if (!isValidSalesforceId(id)) {
      return res.status(400).json({
        error: 'Invalid Salesforce record ID.',
        code: 'INVALID_ID',
      });
    }

    const { payload, error, fields: badFields } = validateAndSanitizePayload(object, req.body, {
      mode: 'update',
    });

    if (error) {
      return res.status(400).json({
        error,
        code: 'INVALID_PAYLOAD',
        fields: badFields || [],
      });
    }

    if (Object.keys(payload).length === 0) {
      return res.status(400).json({
        error: 'No valid fields provided for update.',
        code: 'EMPTY_PAYLOAD',
      });
    }

    await sfRequest(req, `/sobjects/${object}/${id}`, {
      method: 'PATCH',
      body: payload,
    });

    const configuredFields = ['Id', ...getConfiguredFields(object)].join(',');
    const updated = await sfRequest(
      req,
      `/sobjects/${object}/${id}?fields=${encodeURIComponent(configuredFields)}`
    );

    return res.json({ record: stripAttributes(updated) });
  } catch (err) {
    return next(err);
  }
});

/**
 * DELETE /api/objects/:object/records/:id
 */
router.delete('/api/objects/:object/records/:id', validateObjectParam, async (req, res, next) => {
  try {
    const { object, id } = req.params;
    if (!isValidSalesforceId(id)) {
      return res.status(400).json({
        error: 'Invalid Salesforce record ID.',
        code: 'INVALID_ID',
      });
    }

    await sfRequest(req, `/sobjects/${object}/${id}`, { method: 'DELETE' });
    return res.json({ deleted: true, id });
  } catch (err) {
    return next(err);
  }
});

/**
 * Clean JSON error handler for Salesforce API and route errors.
 */
router.use((err, _req, res, _next) => {
  if (err instanceof SalesforceApiError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      fields: err.fields,
      details: err.details,
    });
  }

  return res.status(500).json({
    error: err?.message || 'An unexpected server error occurred.',
    code: 'INTERNAL_SERVER_ERROR',
  });
});

export default router;
