const OBJECT_TYPES = ['Account', 'Opportunity', 'Lead', 'Contact', 'Case'];

const state = {
  user: null,
  selectedObject: 'Account',
  fields: [],
  records: [],
  nextCursor: null,
  hasMore: false,
  isLoadingInitial: false,
  isLoadingMore: false,
  abortController: null,
  formMode: 'create', // 'create' | 'edit'
  editingRecord: null,
  viewingRecord: null,
  deletingRecord: null,
  lastFocusedElement: null,
};

const els = {
  bootView: document.getElementById('boot-view'),
  loginView: document.getElementById('login-view'),
  workspaceView: document.getElementById('workspace-view'),
  userName: document.getElementById('user-name'),
  userUsername: document.getElementById('user-username'),
  logoutBtn: document.getElementById('logout-btn'),
  objectSelect: document.getElementById('object-select'),
  newRecordBtn: document.getElementById('new-record-btn'),
  recordSummary: document.getElementById('record-summary'),
  tableSkeleton: document.getElementById('table-skeleton'),
  errorState: document.getElementById('error-state'),
  errorStateMessage: document.getElementById('error-state-message'),
  retryLoadBtn: document.getElementById('retry-load-btn'),
  emptyState: document.getElementById('empty-state'),
  emptyStateTitle: document.getElementById('empty-state-title'),
  emptyCreateBtn: document.getElementById('empty-create-btn'),
  tableCard: document.getElementById('table-card'),
  tableHead: document.getElementById('table-head'),
  tableBody: document.getElementById('table-body'),
  scrollSentinel: document.getElementById('scroll-sentinel'),
  moreLoading: document.getElementById('more-loading'),
  endOfRecords: document.getElementById('end-of-records'),
  viewModal: document.getElementById('view-modal'),
  viewModalTitle: document.getElementById('view-modal-title'),
  viewModalBody: document.getElementById('view-modal-body'),
  viewToEditBtn: document.getElementById('view-to-edit-btn'),
  formModal: document.getElementById('form-modal'),
  formModalTitle: document.getElementById('form-modal-title'),
  formModalBody: document.getElementById('form-modal-body'),
  formErrorBanner: document.getElementById('form-error-banner'),
  recordForm: document.getElementById('record-form'),
  formSubmitBtn: document.getElementById('form-submit-btn'),
  deleteModal: document.getElementById('delete-modal'),
  deleteModalMessage: document.getElementById('delete-modal-message'),
  confirmDeleteBtn: document.getElementById('confirm-delete-btn'),
  toastContainer: document.getElementById('toast-container'),
};

let intersectionObserver = null;

function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

  const text = document.createElement('span');
  text.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.innerHTML = '&times;';
  closeBtn.addEventListener('click', () => toast.remove());

  toast.append(text, closeBtn);
  els.toastContainer.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, 5000);
}

async function apiFetch(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });

  const data = await response.json().catch(() => ({}));

  if (response.status === 401) {
    handleSessionExpired(data.error || 'Your Salesforce session expired. Please log in again.');
    const err = new Error(data.error || 'Unauthorized');
    err.status = 401;
    throw err;
  }

  if (!response.ok) {
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.fields = Array.isArray(data.fields) ? data.fields : [];
    throw err;
  }

  return data;
}

function handleSessionExpired(message) {
  state.user = null;
  closeAllModals();
  renderAuthView(false);
  if (message) {
    showToast(message, 'error');
  }
}

function renderAuthView(isAuthenticated) {
  els.bootView.classList.add('hidden');
  if (isAuthenticated) {
    els.loginView.classList.add('hidden');
    els.workspaceView.classList.remove('hidden');
    els.userName.textContent = state.user?.name || 'Salesforce User';
    els.userUsername.textContent = state.user?.username || state.user?.email || '';
  } else {
    els.workspaceView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
  }
}

function formatCellValue(value, field) {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (field?.type === 'currency' && typeof value === 'number') {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 2,
    }).format(value);
  }
  if (field?.type === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  return String(value);
}

function getRecordDisplayName(record) {
  if (!record) return '';
  if (record.Name) return record.Name;
  if (record.Subject) return record.Subject;
  const fullName = [record.FirstName, record.LastName].filter(Boolean).join(' ').trim();
  if (fullName) return fullName;
  return record.Id;
}

function updateObjectLabels() {
  const obj = state.selectedObject;
  els.newRecordBtn.textContent = `+ New ${obj}`;
  els.emptyCreateBtn.textContent = `+ New ${obj}`;
  els.emptyStateTitle.textContent = `No ${obj} records found`;
}

function updateSummaryAndFooter() {
  const count = state.records.length;
  if (state.isLoadingInitial) {
    els.recordSummary.textContent = `Loading ${state.selectedObject} records…`;
  } else if (count === 0) {
    els.recordSummary.textContent = `0 ${state.selectedObject} records`;
  } else {
    els.recordSummary.textContent = state.hasMore
      ? `Showing ${count} ${state.selectedObject} records (scroll for more)`
      : `Showing all ${count} ${state.selectedObject} records`;
  }

  const showSentinel = count > 0 && !state.isLoadingInitial;
  els.scrollSentinel.classList.toggle('hidden', !showSentinel);
  els.moreLoading.classList.toggle('hidden', !state.isLoadingMore);
  els.endOfRecords.classList.toggle('hidden', state.isLoadingMore || state.hasMore || count === 0);
  if (!state.isLoadingMore && !state.hasMore && count > 0) {
    els.endOfRecords.textContent = `End of records (${count} loaded)`;
  }
}

function renderTableHeader() {
  const tr = document.createElement('tr');
  for (const field of state.fields) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = field.label;
    tr.appendChild(th);
  }

  const actionsTh = document.createElement('th');
  actionsTh.scope = 'col';
  actionsTh.className = 'actions-col';
  actionsTh.textContent = 'Actions';
  tr.appendChild(actionsTh);

  els.tableHead.replaceChildren(tr);
}

function buildRecordRow(record) {
  const tr = document.createElement('tr');
  tr.dataset.recordId = record.Id;

  for (const field of state.fields) {
    const td = document.createElement('td');
    const formatted = formatCellValue(record[field.name], field);
    td.textContent = formatted;
    if (formatted !== '—') {
      td.title = formatted;
    }
    tr.appendChild(td);
  }

  const actionsTd = document.createElement('td');
  actionsTd.className = 'actions-col';

  const group = document.createElement('div');
  group.className = 'row-actions';

  const viewBtn = document.createElement('button');
  viewBtn.type = 'button';
  viewBtn.className = 'btn btn-secondary btn-xs';
  viewBtn.textContent = 'View';
  viewBtn.addEventListener('click', () => openViewModal(record.Id, viewBtn));

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'btn btn-secondary btn-xs';
  editBtn.textContent = 'Edit';
  editBtn.addEventListener('click', () => openFormModal('edit', record, editBtn));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-danger-outline btn-xs';
  deleteBtn.textContent = 'Delete';
  deleteBtn.addEventListener('click', () => openDeleteModal(record, deleteBtn));

  group.append(viewBtn, editBtn, deleteBtn);
  actionsTd.appendChild(group);
  tr.appendChild(actionsTd);

  return tr;
}

function renderAllRows() {
  const fragment = document.createDocumentFragment();
  for (const record of state.records) {
    fragment.appendChild(buildRecordRow(record));
  }
  els.tableBody.replaceChildren(fragment);

  const hasRows = state.records.length > 0;
  els.tableCard.classList.toggle('hidden', !hasRows);
  els.emptyState.classList.toggle('hidden', hasRows || state.isLoadingInitial);
  updateSummaryAndFooter();
}

function appendRows(newRecords) {
  const fragment = document.createDocumentFragment();
  for (const record of newRecords) {
    fragment.appendChild(buildRecordRow(record));
  }
  els.tableBody.appendChild(fragment);
  els.tableCard.classList.remove('hidden');
  els.emptyState.classList.add('hidden');
  updateSummaryAndFooter();
}

/**
 * Loads object metadata (describe) and the first page of 20 records for the selected object.
 */
async function loadSelectedObject() {
  if (state.abortController) {
    state.abortController.abort();
  }
  const controller = new AbortController();
  state.abortController = controller;

  state.fields = [];
  state.records = [];
  state.nextCursor = null;
  state.hasMore = false;
  state.isLoadingInitial = true;
  state.isLoadingMore = false;

  updateObjectLabels();
  els.tableSkeleton.classList.remove('hidden');
  els.errorState.classList.add('hidden');
  els.emptyState.classList.add('hidden');
  els.tableCard.classList.add('hidden');
  els.scrollSentinel.classList.add('hidden');
  updateSummaryAndFooter();

  try {
    const [describeRes, pageRes] = await Promise.all([
      apiFetch(`/api/objects/${encodeURIComponent(state.selectedObject)}/describe`, {
        signal: controller.signal,
      }),
      apiFetch(`/api/objects/${encodeURIComponent(state.selectedObject)}/records`, {
        signal: controller.signal,
      }),
    ]);

    state.fields = describeRes.fields || [];
    state.records = pageRes.records || [];
    state.hasMore = Boolean(pageRes.hasMore);
    state.nextCursor = pageRes.nextCursor || null;
    state.isLoadingInitial = false;

    els.tableSkeleton.classList.add('hidden');
    renderTableHeader();
    renderAllRows();
    refreshObserver();
  } catch (err) {
    if (err.name === 'AbortError' || err.status === 401) return;
    state.isLoadingInitial = false;
    els.tableSkeleton.classList.add('hidden');
    els.errorStateMessage.textContent = err.message || 'Failed to load records.';
    els.errorState.classList.remove('hidden');
    updateSummaryAndFooter();
    showToast(err.message || 'Failed to load records.', 'error');
  }
}

/**
 * Keyset infinite scroll loader: passes the last record's Salesforce Id as `?after=<nextCursor>`.
 */
async function loadNextPage() {
  if (!state.hasMore || !state.nextCursor || state.isLoadingInitial || state.isLoadingMore) {
    return;
  }

  state.isLoadingMore = true;
  updateSummaryAndFooter();

  const currentObject = state.selectedObject;
  const cursor = state.nextCursor;

  try {
    const pageRes = await apiFetch(
      `/api/objects/${encodeURIComponent(currentObject)}/records?after=${encodeURIComponent(cursor)}`,
      { signal: state.abortController?.signal }
    );

    // Guard against object switch race conditions
    if (currentObject !== state.selectedObject) return;

    const incoming = pageRes.records || [];
    state.records.push(...incoming);
    state.hasMore = Boolean(pageRes.hasMore);
    state.nextCursor = pageRes.nextCursor || null;
    state.isLoadingMore = false;

    appendRows(incoming);
    refreshObserver();
  } catch (err) {
    if (err.name === 'AbortError' || err.status === 401) return;
    state.isLoadingMore = false;
    updateSummaryAndFooter();
    showToast(err.message || 'Failed to load more records.', 'error');
  }
}

function setupIntersectionObserver() {
  if (intersectionObserver) {
    intersectionObserver.disconnect();
  }

  intersectionObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        loadNextPage();
      }
    },
    {
      root: null,
      rootMargin: '150px 0px',
      threshold: 0,
    }
  );
}

function refreshObserver() {
  if (!intersectionObserver) return;
  intersectionObserver.unobserve(els.scrollSentinel);
  if (state.hasMore && state.records.length > 0) {
    intersectionObserver.observe(els.scrollSentinel);
  }
}

/* ---------------- Modal Management & Accessibility ---------------- */

function openModal(modalEl, triggerEl) {
  state.lastFocusedElement = triggerEl || document.activeElement;
  modalEl.classList.remove('hidden');

  const firstFocusable = modalEl.querySelector(
    'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])'
  );
  if (firstFocusable) {
    firstFocusable.focus();
  }
}

function closeModal(modalEl) {
  if (!modalEl || modalEl.classList.contains('hidden')) return;
  modalEl.classList.add('hidden');
  if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === 'function') {
    state.lastFocusedElement.focus();
  }
  state.lastFocusedElement = null;
}

function closeAllModals() {
  for (const modalEl of [els.viewModal, els.formModal, els.deleteModal]) {
    modalEl.classList.add('hidden');
  }
}

function renderViewDetails(record) {
  els.viewModalTitle.textContent = `${state.selectedObject}: ${getRecordDisplayName(record)}`;

  const dl = document.createElement('dl');
  dl.className = 'detail-list';

  const idItem = document.createElement('div');
  idItem.className = 'detail-item detail-item-full';
  const idDt = document.createElement('dt');
  idDt.textContent = 'Record ID';
  const idDd = document.createElement('dd');
  idDd.textContent = record.Id;
  idItem.append(idDt, idDd);
  dl.appendChild(idItem);

  for (const field of state.fields) {
    const item = document.createElement('div');
    item.className = `detail-item${field.type === 'textarea' ? ' detail-item-full' : ''}`;

    const dt = document.createElement('dt');
    dt.textContent = field.label;

    const dd = document.createElement('dd');
    dd.textContent = formatCellValue(record[field.name], field);

    item.append(dt, dd);
    dl.appendChild(item);
  }

  els.viewModalBody.replaceChildren(dl);
}

async function openViewModal(recordId, triggerEl) {
  const cachedRecord = state.records.find((r) => r.Id === recordId);
  if (!cachedRecord) return;

  state.viewingRecord = cachedRecord;
  renderViewDetails(cachedRecord);
  openModal(els.viewModal, triggerEl);

  const objAtOpen = state.selectedObject;
  try {
    const res = await apiFetch(
      `/api/objects/${encodeURIComponent(objAtOpen)}/records/${encodeURIComponent(recordId)}`
    );
    if (objAtOpen !== state.selectedObject || els.viewModal.classList.contains('hidden')) return;
    if (res.record) {
      state.viewingRecord = res.record;
      renderViewDetails(res.record);
    }
  } catch {
    // Keep cached record displayed if background refresh fails
  }
}

function createFieldInput(field, mode, initialValue) {
  const inputId = `field-input-${field.name}`;
  const editable = mode === 'create' ? field.createable : field.updateable;
  const isRequired = mode === 'create' ? field.required : !field.nillable && field.updateable;

  let control;

  if (field.type === 'picklist' || field.type === 'multipicklist') {
    control = document.createElement('select');
    control.className = 'form-input';

    if (!isRequired) {
      const blankOpt = document.createElement('option');
      blankOpt.value = '';
      blankOpt.textContent = '— Select —';
      control.appendChild(blankOpt);
    } else {
      const promptOpt = document.createElement('option');
      promptOpt.value = '';
      promptOpt.textContent = `Select ${field.label}…`;
      control.appendChild(promptOpt);
    }

    for (const option of field.picklistValues || []) {
      const optEl = document.createElement('option');
      optEl.value = option.value;
      optEl.textContent = option.label;
      control.appendChild(optEl);
    }

    control.value = initialValue ?? '';
  } else if (field.type === 'textarea') {
    control = document.createElement('textarea');
    control.className = 'form-input';
    control.rows = 3;
    control.value = initialValue ?? '';
  } else if (field.type === 'boolean') {
    control = document.createElement('input');
    control.type = 'checkbox';
    control.checked = Boolean(initialValue);
  } else {
    control = document.createElement('input');
    control.className = 'form-input';

    switch (field.type) {
      case 'date':
        control.type = 'date';
        break;
      case 'datetime':
        control.type = 'datetime-local';
        break;
      case 'email':
        control.type = 'email';
        break;
      case 'url':
        control.type = 'url';
        control.placeholder = 'https://example.com';
        break;
      case 'phone':
        control.type = 'tel';
        break;
      case 'currency':
      case 'double':
      case 'percent':
        control.type = 'number';
        control.step = 'any';
        break;
      case 'int':
        control.type = 'number';
        control.step = '1';
        break;
      default:
        control.type = 'text';
        break;
    }

    if (field.length && control.type === 'text') {
      control.maxLength = field.length;
    }
    control.value = initialValue ?? '';
  }

  control.id = inputId;
  control.name = field.name;
  control.dataset.fieldType = field.type;
  control.disabled = !editable;
  if (isRequired && editable && field.type !== 'boolean') {
    control.required = true;
  }

  return { control, inputId, isRequired, editable };
}

function openFormModal(mode, record = null, triggerEl = null) {
  state.formMode = mode;
  state.editingRecord = record;

  els.formModalTitle.textContent =
    mode === 'create'
      ? `New ${state.selectedObject}`
      : `Edit ${state.selectedObject}: ${getRecordDisplayName(record)}`;
  els.formSubmitBtn.textContent = mode === 'create' ? `Create ${state.selectedObject}` : 'Save Changes';
  els.formErrorBanner.classList.add('hidden');
  els.formErrorBanner.textContent = '';

  const fragment = document.createDocumentFragment();

  for (const field of state.fields) {
    const wrapper = document.createElement('div');
    wrapper.className = `form-field${field.type === 'textarea' ? ' form-field-full' : ''}`;

    const initialValue =
      mode === 'create'
        ? field.defaultValue ?? ''
        : record?.[field.name] ?? '';

    const { control, inputId, isRequired, editable } = createFieldInput(field, mode, initialValue);

    const label = document.createElement('label');
    label.htmlFor = inputId;
    label.className = 'form-label';
    label.textContent = field.label;

    if (isRequired && editable) {
      const star = document.createElement('span');
      star.className = 'required-star';
      star.setAttribute('aria-hidden', 'true');
      star.textContent = '*';
      label.appendChild(star);
    }

    const errorEl = document.createElement('span');
    errorEl.className = 'field-error';
    errorEl.id = `field-error-${field.name}`;

    if (field.type === 'boolean') {
      const row = document.createElement('div');
      row.className = 'checkbox-row';
      row.append(control, label);
      wrapper.append(row, errorEl);
    } else {
      wrapper.append(label, control, errorEl);
    }

    fragment.appendChild(wrapper);
  }

  els.formModalBody.replaceChildren(fragment);
  openModal(els.formModal, triggerEl);
}

function clearFormErrors() {
  els.formErrorBanner.classList.add('hidden');
  els.formErrorBanner.textContent = '';
  for (const field of state.fields) {
    const input = document.getElementById(`field-input-${field.name}`);
    const errEl = document.getElementById(`field-error-${field.name}`);
    if (input) input.classList.remove('invalid');
    if (errEl) errEl.textContent = '';
  }
}

function collectAndValidateForm() {
  clearFormErrors();
  const payload = {};
  let hasValidationError = false;

  for (const field of state.fields) {
    const input = document.getElementById(`field-input-${field.name}`);
    const errEl = document.getElementById(`field-error-${field.name}`);
    if (!input || input.disabled) continue;

    if (field.type === 'boolean') {
      payload[field.name] = Boolean(input.checked);
      continue;
    }

    const raw = input.value.trim();

    if (input.required && raw === '') {
      hasValidationError = true;
      input.classList.add('invalid');
      if (errEl) errEl.textContent = `${field.label} is required.`;
      continue;
    }

    if (raw !== '' && !input.checkValidity()) {
      hasValidationError = true;
      input.classList.add('invalid');
      if (errEl) errEl.textContent = input.validationMessage || `Invalid ${field.label}.`;
      continue;
    }

    if (['currency', 'double', 'percent', 'int'].includes(field.type)) {
      if (raw === '') {
        payload[field.name] = '';
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          hasValidationError = true;
          input.classList.add('invalid');
          if (errEl) errEl.textContent = `${field.label} must be a valid number.`;
          continue;
        }
        payload[field.name] = num;
      }
    } else {
      payload[field.name] = raw;
    }
  }

  return { payload, hasValidationError };
}

async function handleFormSubmit(event) {
  event.preventDefault();
  const { payload, hasValidationError } = collectAndValidateForm();
  if (hasValidationError) {
    const firstInvalid = els.formModalBody.querySelector('.invalid');
    firstInvalid?.focus();
    return;
  }

  els.formSubmitBtn.disabled = true;
  const originalBtnText = els.formSubmitBtn.textContent;
  els.formSubmitBtn.textContent = state.formMode === 'create' ? 'Creating…' : 'Saving…';

  try {
    if (state.formMode === 'create') {
      const res = await apiFetch(`/api/objects/${encodeURIComponent(state.selectedObject)}/records`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      const created = res.record;
      state.records.unshift(created);
      const newRow = buildRecordRow(created);
      els.tableBody.prepend(newRow);
      els.tableCard.classList.remove('hidden');
      els.emptyState.classList.add('hidden');
      updateSummaryAndFooter();

      closeModal(els.formModal);
      showToast(`${state.selectedObject} created successfully.`);
    } else {
      const id = state.editingRecord.Id;
      const res = await apiFetch(
        `/api/objects/${encodeURIComponent(state.selectedObject)}/records/${encodeURIComponent(id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
        }
      );

      const updated = res.record;
      const index = state.records.findIndex((r) => r.Id === id);
      if (index !== -1) {
        state.records[index] = updated;
      }

      const existingRow = els.tableBody.querySelector(`tr[data-record-id="${CSS.escape(id)}"]`);
      if (existingRow) {
        existingRow.replaceWith(buildRecordRow(updated));
      }

      closeModal(els.formModal);
      showToast(`${state.selectedObject} updated successfully.`);
    }
  } catch (err) {
    if (err.status === 401) return;
    els.formErrorBanner.textContent = err.message || 'Failed to save record.';
    els.formErrorBanner.classList.remove('hidden');

    if (Array.isArray(err.fields)) {
      for (const fieldName of err.fields) {
        const input = document.getElementById(`field-input-${fieldName}`);
        const errEl = document.getElementById(`field-error-${fieldName}`);
        if (input) input.classList.add('invalid');
        if (errEl && !errEl.textContent) errEl.textContent = err.message;
      }
    }

    showToast(err.message || 'Failed to save record.', 'error');
  } finally {
    els.formSubmitBtn.disabled = false;
    els.formSubmitBtn.textContent = originalBtnText;
  }
}

function openDeleteModal(record, triggerEl) {
  state.deletingRecord = record;
  const label = getRecordDisplayName(record);
  els.deleteModalMessage.textContent = `Delete ${state.selectedObject} "${label}"? This action cannot be undone.`;
  openModal(els.deleteModal, triggerEl);
}

async function handleConfirmDelete() {
  const record = state.deletingRecord;
  if (!record) return;

  els.confirmDeleteBtn.disabled = true;
  els.confirmDeleteBtn.textContent = 'Deleting…';

  try {
    await apiFetch(
      `/api/objects/${encodeURIComponent(state.selectedObject)}/records/${encodeURIComponent(record.Id)}`,
      { method: 'DELETE' }
    );

    state.records = state.records.filter((r) => r.Id !== record.Id);
    const row = els.tableBody.querySelector(`tr[data-record-id="${CSS.escape(record.Id)}"]`);
    row?.remove();

    const hasRows = state.records.length > 0;
    els.tableCard.classList.toggle('hidden', !hasRows);
    els.emptyState.classList.toggle('hidden', hasRows);
    updateSummaryAndFooter();

    closeModal(els.deleteModal);
    showToast(`${state.selectedObject} deleted.`);
  } catch (err) {
    if (err.status === 401) return;
    showToast(err.message || 'Failed to delete record.', 'error');
  } finally {
    els.confirmDeleteBtn.disabled = false;
    els.confirmDeleteBtn.textContent = 'Delete';
    state.deletingRecord = null;
  }
}

async function handleLogout() {
  els.logoutBtn.disabled = true;
  try {
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    // Ignore network errors on logout and clear local UI
  } finally {
    els.logoutBtn.disabled = false;
    state.user = null;
    state.records = [];
    renderAuthView(false);
    showToast('Logged out of Salesforce.');
  }
}

function bindEvents() {
  els.logoutBtn.addEventListener('click', handleLogout);

  els.objectSelect.addEventListener('change', (e) => {
    const nextObj = e.target.value;
    if (OBJECT_TYPES.includes(nextObj)) {
      state.selectedObject = nextObj;
      loadSelectedObject();
    }
  });

  els.newRecordBtn.addEventListener('click', () => openFormModal('create', null, els.newRecordBtn));
  els.emptyCreateBtn.addEventListener('click', () => openFormModal('create', null, els.emptyCreateBtn));
  els.retryLoadBtn.addEventListener('click', loadSelectedObject);

  els.viewToEditBtn.addEventListener('click', () => {
    const record = state.viewingRecord;
    closeModal(els.viewModal);
    if (record) {
      openFormModal('edit', record);
    }
  });

  els.recordForm.addEventListener('submit', handleFormSubmit);
  els.confirmDeleteBtn.addEventListener('click', handleConfirmDelete);

  // Close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-close-modal');
      closeModal(document.getElementById(targetId));
    });
  });

  for (const modalEl of [els.viewModal, els.formModal, els.deleteModal]) {
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) {
        closeModal(modalEl);
      }
    });
  }

  // Keyboard Escape closes the topmost visible modal
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const modalEl of [els.deleteModal, els.formModal, els.viewModal]) {
      if (!modalEl.classList.contains('hidden')) {
        closeModal(modalEl);
        break;
      }
    }
  });
}

async function init() {
  bindEvents();
  setupIntersectionObserver();

  // Surface any OAuth callback error redirected from /auth/callback
  const url = new URL(window.location.href);
  const authError = url.searchParams.get('authError');
  if (authError) {
    url.searchParams.delete('authError');
    window.history.replaceState({}, document.title, url.pathname + url.search);
    showToast(authError, 'error');
  }

  try {
    const response = await fetch('/api/me', { credentials: 'same-origin' });
    if (!response.ok) {
      renderAuthView(false);
      return;
    }

    const data = await response.json();
    if (data.authenticated && data.user) {
      state.user = data.user;
      renderAuthView(true);
      await loadSelectedObject();
    } else {
      renderAuthView(false);
    }
  } catch {
    renderAuthView(false);
    showToast('Unable to reach the server.', 'error');
  }
}

init();
