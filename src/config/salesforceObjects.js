/**
 * Server-side whitelist of supported Salesforce standard objects and fields.
 * Any object or field outside this map is strictly rejected before reaching SOQL or REST calls.
 */
export const SF_API_VERSION = 'v62.0';
export const PAGE_SIZE = 20;

// Salesforce record IDs are 15-character case-sensitive or 18-character case-insensitive alphanumeric strings.
export const SF_ID_REGEX = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

export const ALLOWED_OBJECTS = Object.freeze({
  Account: Object.freeze([
    'Name',
    'Type',
    'Industry',
    'Phone',
    'Website',
    'BillingCity',
    'Rating',
  ]),
  Opportunity: Object.freeze([
    'Name',
    'StageName',
    'CloseDate',
    'Amount',
    'Type',
    'LeadSource',
  ]),
  Lead: Object.freeze([
    'FirstName',
    'LastName',
    'Company',
    'Email',
    'Phone',
    'Status',
    'LeadSource',
  ]),
  Contact: Object.freeze([
    'FirstName',
    'LastName',
    'Email',
    'Phone',
    'Title',
    'Department',
  ]),
  Case: Object.freeze([
    'Subject',
    'Status',
    'Priority',
    'Origin',
    'Type',
    'Description',
  ]),
});

export const ALLOWED_OBJECT_NAMES = Object.freeze(Object.keys(ALLOWED_OBJECTS));

export function isValidObject(objectName) {
  return typeof objectName === 'string' && Object.hasOwn(ALLOWED_OBJECTS, objectName);
}

export function getConfiguredFields(objectName) {
  return isValidObject(objectName) ? ALLOWED_OBJECTS[objectName] : null;
}

export function isValidSalesforceId(id) {
  return typeof id === 'string' && SF_ID_REGEX.test(id);
}

/**
 * Validates that every key in `body` belongs to the configured field whitelist for `objectName`.
 * Normalizes empty strings according to operation mode (omit on create, null on update).
 */
export function validateAndSanitizePayload(objectName, body, { mode = 'create' } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object.' };
  }

  const allowedFields = new Set(getConfiguredFields(objectName) || []);
  const unknownFields = Object.keys(body).filter((key) => !allowedFields.has(key));

  if (unknownFields.length > 0) {
    return {
      error: `Disallowed or unknown field(s) for ${objectName}: ${unknownFields.join(', ')}`,
      fields: unknownFields,
    };
  }

  const payload = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;

    if (value === '') {
      // On create, omitting blank optional fields lets Salesforce apply defaults cleanly.
      // On update, sending null explicitly clears the field in Salesforce.
      if (mode === 'update') {
        payload[key] = null;
      }
      continue;
    }

    payload[key] = value;
  }

  return { payload };
}
