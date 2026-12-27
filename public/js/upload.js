import {
  api,
  escapeHtml,
  formatBytes,
  projectUrl,
  showToast
} from './common.js';

const ALLOWED_EXTENSIONS = new Set([
  '.yaml',
  '.yml',
  '.csv',
  '.ino',
  '.cpp',
  '.h',
  '.c',
  '.py',
  '.md',
  '.txt',
  '.json'
]);

const MAX_FILE_BYTES = 1 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

const dropzone = document.getElementById('dropzone');
const input = document.getElementById('folder-input');
const selectionBox = document.getElementById('selection-box');
const selectionTitle = document.getElementById('selection-title');
const selectionTotal = document.getElementById('selection-total');
const preview = document.getElementById('file-preview');
const issueList = document.getElementById('issue-list');
const uploadButton = document.getElementById('upload-button');
const resetButton = document.getElementById('reset-upload');
const progressWrap = document.getElementById('progress-wrap');
const progressBar = document.getElementById('progress-bar');
const result = document.getElementById('upload-result');
const staffPassword = document.getElementById('staff-password');
const manageList = document.getElementById('manage-list');
const manageStatus = document.getElementById('manage-status');
const manageRefresh = document.getElementById('manage-refresh');
const staffSignInButton = document.getElementById('staff-signin');
const staffSessionState = document.getElementById('staff-session-state');
const workshopAuth = document.getElementById('workshop-auth');
const workshopAuthFocus = document.getElementById('workshop-auth-focus');
const workshopBody = document.getElementById('workshop-body');
const workshopRefresh = document.getElementById('workshop-refresh');
const workshopMessage = document.getElementById('workshop-message');
const workshopStatePill = document.getElementById('workshop-state-pill');
const workshopTimer = document.getElementById('workshop-timer');
const workshopToggle = document.getElementById('workshop-toggle');
const workshopToggleHint = document.getElementById('workshop-toggle-hint');
const workshopPasscodeForm = document.getElementById('workshop-passcode-form');
const workshopPasscode = document.getElementById('workshop-passcode');
const workshopPasscodeSave = document.getElementById('workshop-passcode-save');
const workshopExpireForm = document.getElementById('workshop-expire-form');
const workshopExpire = document.getElementById('workshop-expire');
const workshopExpireSave = document.getElementById('workshop-expire-save');
const workshopLockAll = document.getElementById('workshop-lock-all');

let selectedFiles = [];
let selectedRoot = '';
let uploading = false;
let managedProjects = [];
let pendingDeleteId = null;
let deletingId = null;
let staffSignedIn = false;
let staffSigningIn = false;
let workshopState = null;
let workshopBusy = false;
let expirySyncing = false;

function stripCommonRoot(paths) {
  if (paths.length === 0) return { paths, root: '' };
  const firstSegments = paths.map((item) => item.split('/')[0]);
  const common = firstSegments[0];
  const canStrip =
    common &&
    paths.every((item) => item.includes('/')) &&
    firstSegments.every((segment) => segment === common);
  if (!canStrip) return { paths, root: '' };
  return {
    paths: paths.map((item) => item.split('/').slice(1).join('/')),
    root: common
  };
}

function extensionOf(fileName) {
  const match = /\.[^.]+$/.exec(fileName);
  return match ? match[0].toLowerCase() : '';
}

function validateSelection() {
  const issues = [];
  const seen = new Set();
  let total = 0;

  if (selectedFiles.length === 0) {
    return { issues: ['Choose a project folder to begin.'], total: 0 };
  }

  for (const item of selectedFiles) {
    const path = item.relativePath;
    if (!path || path.includes('..') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
      issues.push(`Unsafe relative path: ${path}`);
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      issues.push(`Duplicate file path: ${path}`);
    }
    seen.add(key);

    if (!ALLOWED_EXTENSIONS.has(extensionOf(path))) {
      issues.push(`File type not allowed: ${path}`);
    }
    if (item.file.size > MAX_FILE_BYTES) {
      issues.push(`${path} is ${formatBytes(item.file.size)}; the maximum is 1 MB per file.`);
    }
    total += item.file.size;
  }

  if (total > MAX_TOTAL_BYTES) {
    issues.push(`The folder is ${formatBytes(total)}; the maximum upload is 10 MB.`);
  }

  const lowerPaths = selectedFiles.map((item) => item.relativePath.toLowerCase());
  if (!lowerPaths.includes('project.yaml')) {
    issues.push('project.yaml is required at the root of the selected folder.');
  }
  if (!lowerPaths.includes('wiring.csv')) {
    issues.push('wiring.csv is required at the root of the selected folder.');
  }

  return { issues, total };
}

function renderSelection() {
  const { issues, total } = validateSelection();

  selectionBox.hidden = selectedFiles.length === 0 && issues.length === 0;
  selectionTitle.textContent = selectedRoot
    ? `${selectedRoot}`
    : `${selectedFiles.length} selected file${selectedFiles.length === 1 ? '' : 's'}`;
  selectionTotal.textContent = `${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} \u00b7 ${formatBytes(total)}`;

  const shown = selectedFiles.slice(0, 150);
  preview.innerHTML = shown
    .map((item) => `
      <li>
        <span>${escapeHtml(item.relativePath)}</span>
        <span class="file-size">${formatBytes(item.file.size)}</span>
      </li>
    `)
    .join('');

  if (selectedFiles.length > shown.length) {
    preview.insertAdjacentHTML(
      'beforeend',
      `<li><span class="missing">+ ${selectedFiles.length - shown.length} more files</span></li>`
    );
  }

  if (issues.length > 0) {
    issueList.hidden = false;
    issueList.innerHTML = issues.map((issue) => `<li>${escapeHtml(issue)}</li>`).join('');
  } else {
    issueList.hidden = true;
    issueList.innerHTML = '';
  }

  uploadButton.disabled = uploading || selectedFiles.length === 0 || issues.length > 0;
  resetButton.hidden = selectedFiles.length === 0 && !uploading;
}

function applyFiles(items) {
  const rawPaths = items.map((item) => item.relativePath);
  const stripped = stripCommonRoot(rawPaths);
  selectedRoot = stripped.root;
  selectedFiles = items.map((item, index) => ({
    file: item.file,
    relativePath: stripped.paths[index]
  }));
  renderSelection();
}

function filesFromInput(fileList) {
  return Array.from(fileList).map((file) => ({
    file,
    relativePath: (file.webkitRelativePath || file.name).replace(/\\/g, '/')
  }));
}

async function readDirectoryEntries(directoryEntry, prefix = '') {
  const reader = directoryEntry.createReader();
  const entries = [];

  while (true) {
    const batch = await new Promise((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) break;
    entries.push(...batch);
  }

  const collected = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      collected.push({ file, relativePath: path });
    } else if (entry.isDirectory) {
      collected.push(...(await readDirectoryEntries(entry, path)));
    }
  }
  return collected;
}

async function filesFromDrop(dataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length === 0) return filesFromInput(dataTransfer.files);

  const collected = [];
  for (const entry of entries) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      collected.push({ file, relativePath: entry.name });
    } else if (entry.isDirectory) {
      collected.push(...(await readDirectoryEntries(entry)));
    }
  }
  return collected;
}

input.addEventListener('change', () => {
  if (!input.files || input.files.length === 0) return;
  result.innerHTML = '';
  applyFiles(filesFromInput(input.files));
});

for (const eventName of ['dragenter', 'dragover']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    event.stopPropagation();
    dropzone.classList.add('dragover');
  });
}

for (const eventName of ['dragleave', 'dragend']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    event.stopPropagation();
    dropzone.classList.remove('dragover');
  });
}

dropzone.addEventListener('drop', async (event) => {
  event.preventDefault();
  event.stopPropagation();
  dropzone.classList.remove('dragover');
  if (uploading) return;
  try {
    const files = await filesFromDrop(event.dataTransfer);
    if (files.length === 0) {
      showToast('The dropped folder did not contain any files.', 'error');
      return;
    }
    result.innerHTML = '';
    applyFiles(files);
  } catch (error) {
    showToast(`Could not read the dropped folder: ${error.message}`, 'error');
  }
});

function setUploading(value) {
  uploading = value;
  uploadButton.disabled = value || selectedFiles.length === 0;
  resetButton.disabled = value;
  progressWrap.hidden = !value;
  if (!value) {
    progressBar.style.width = '0%';
    uploadButton.textContent = 'Upload project to student list';
  } else {
    uploadButton.textContent = 'Uploading...';
  }
}

function uploadProject() {
  if (uploading) return;
  const { issues } = validateSelection();
  if (issues.length > 0) {
    renderSelection();
    return;
  }

  result.innerHTML = '';
  setUploading(true);
  progressBar.style.width = '2%';

  const formData = new FormData();
  // The server requires relativePaths to arrive before the file parts.
  formData.append('relativePaths', JSON.stringify(selectedFiles.map((item) => item.relativePath)));
  for (const item of selectedFiles) {
    formData.append('files', item.file, item.file.name);
  }

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/projects/upload');
  xhr.responseType = 'json';

  const password = staffPassword ? staffPassword.value.trim() : '';
  if (password) xhr.setRequestHeader('x-staff-password', password);

  xhr.upload.addEventListener('progress', (event) => {
    if (!event.lengthComputable) return;
    const percent = Math.max(2, Math.min(96, Math.round((event.loaded / event.total) * 100)));
    progressBar.style.width = `${percent}%`;
  });

  xhr.addEventListener('load', () => {
    setUploading(false);
    let payload = xhr.response;
    if (!payload && xhr.responseText) {
      try {
        payload = JSON.parse(xhr.responseText);
      } catch {
        payload = { error: xhr.responseText };
      }
    }

    if (xhr.status >= 200 && xhr.status < 300 && payload && payload.project) {
      progressWrap.hidden = false;
      progressBar.style.width = '100%';
      result.innerHTML = `
        <div class="alert alert-success">
          <div>
            <strong>Project uploaded to the student list</strong>
            ${escapeHtml(payload.project.name)} is ready for students.
            <a href="${projectUrl(payload.project.id)}">Open the project &rarr;</a>
          </div>
        </div>
      `;
      resetButton.hidden = false;
      uploadButton.disabled = true;
      showToast('Project uploaded.', 'success');
      if (!staffSignedIn) loadWorkshopStatus({ silent: true });
      loadManagedProjects();
      return;
    }

    const message = (payload && payload.error) || `Upload failed with HTTP ${xhr.status}.`;
    result.innerHTML = `
      <div class="alert alert-error">
        <div>
          <strong>Upload not accepted</strong>
          ${escapeHtml(message)}
        </div>
      </div>
    `;
    if (xhr.status === 401 && staffPassword) staffPassword.focus();
    showToast('Upload not accepted. Check the requirements.', 'error');
  });

  xhr.addEventListener('error', () => {
    setUploading(false);
    result.innerHTML = `
      <div class="alert alert-error">
        <div>
          <strong>Upload failed</strong>
          The server could not be reached. Check that the local Node.js server is running.
        </div>
      </div>
    `;
  });

  xhr.addEventListener('abort', () => {
    setUploading(false);
    showToast('Upload cancelled.', 'info');
  });

  xhr.send(formData);
}

uploadButton.addEventListener('click', uploadProject);

resetButton.addEventListener('click', () => {
  if (uploading) return;
  selectedFiles = [];
  selectedRoot = '';
  input.value = '';
  result.innerHTML = '';
  progressBar.style.width = '0%';
  progressWrap.hidden = true;
  selectionBox.hidden = true;
  issueList.hidden = true;
  uploadButton.disabled = true;
  resetButton.hidden = true;
  input.focus();
});

/* ------------------------------------------------------------------ */
/* Manage existing projects (staff delete)                             */
/* ------------------------------------------------------------------ */

function setManageStatus(message, kind = '') {
  manageStatus.textContent = message || '';
  manageStatus.className = `manage-status${kind ? ` is-${kind}` : ''}`;
}

function manageItemHtml(project) {
  const isPending = pendingDeleteId === project.id;
  const isDeleting = deletingId === project.id;
  const metaBits = [];
  if (project.level) metaBits.push(escapeHtml(project.level));
  if (project.time) metaBits.push(escapeHtml(project.time));
  const fileCount = Number(project.fileCount);
  if (Number.isFinite(fileCount)) {
    metaBits.push(`${fileCount} file${fileCount === 1 ? '' : 's'}`);
  }

  const meta = [
    metaBits.length > 0 ? metaBits.join(' &middot; ') : '',
    `id: <code>${escapeHtml(project.id)}</code>`
  ]
    .filter(Boolean)
    .join(' &middot; ');

  const actions = isPending
    ? `
        <div class="manage-confirm">
          <span class="manage-confirm-note">Delete "${escapeHtml(project.name)}" from the student list and its uploaded folder? This cannot be undone.</span>
          <button class="btn btn-danger-solid btn-sm" type="button" data-action="confirm-delete" data-id="${escapeHtml(project.id)}"${isDeleting ? ' disabled' : ''}>${isDeleting ? 'Deleting...' : 'Confirm delete'}</button>
          <button class="btn btn-secondary btn-sm" type="button" data-action="cancel-delete"${isDeleting ? ' disabled' : ''}>Cancel</button>
        </div>
      `
    : `
        <a class="btn btn-secondary btn-sm" href="${escapeHtml(projectUrl(project.id))}">Open</a>
        <button class="btn btn-danger btn-sm" type="button" data-action="ask-delete" data-id="${escapeHtml(project.id)}">Delete</button>
      `;

  return `
    <li class="manage-item">
      <div class="manage-item-main">
        <span class="manage-item-name"><a href="${escapeHtml(projectUrl(project.id))}">${escapeHtml(project.name || project.id)}</a></span>
        <span class="manage-item-meta">${meta}</span>
      </div>
      <div class="manage-item-actions">${actions}</div>
    </li>
  `;
}

function renderManageList() {
  if (!Array.isArray(managedProjects) || managedProjects.length === 0) {
    manageList.innerHTML = '<li class="manage-empty">No uploaded projects yet. Upload a folder above to add one.</li>';
    return;
  }
  manageList.innerHTML = managedProjects.map(manageItemHtml).join('');
}

async function loadManagedProjects() {
  manageRefresh.disabled = true;
  if (managedProjects.length === 0) {
    manageList.innerHTML = '<li class="manage-empty">Loading projects...</li>';
  }

  try {
    const data = await api('/api/projects');
    managedProjects = Array.isArray(data.projects) ? data.projects : [];
    if (pendingDeleteId && !managedProjects.some((project) => project.id === pendingDeleteId)) {
      pendingDeleteId = null;
    }
    renderManageList();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      setManageStatus(
        'Staff sign-in is required to manage projects while the workshop is closed or passcode-protected.',
        'error'
      );
      manageList.innerHTML =
        '<li class="manage-empty">Enter the staff password above and choose Sign in to view and delete projects.</li>';
    } else {
      setManageStatus(`Could not load the project list: ${error.message}`, 'error');
      manageList.innerHTML = '<li class="manage-empty">The project list could not be loaded.</li>';
    }
  } finally {
    manageRefresh.disabled = false;
  }
}

async function deleteManagedProject(id) {
  if (deletingId) return;
  const project = managedProjects.find((item) => item.id === id);
  if (!project) return;

  deletingId = id;
  renderManageList();
  setManageStatus(`Deleting "${project.name || id}"...`);

  try {
    const headers = {};
    const password = staffPassword ? staffPassword.value.trim() : '';
    if (password) headers['x-staff-password'] = password;

    const data = await api(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers
    });

    managedProjects = managedProjects.filter((item) => item.id !== id);
    pendingDeleteId = null;
    setManageStatus(data.message || `Deleted "${project.name || id}".`, 'success');
    showToast(`Project "${project.name || id}" deleted.`, 'success');
    if (!staffSignedIn) loadWorkshopStatus({ silent: true });
  } catch (error) {
    setManageStatus(`Could not delete "${project.name || id}": ${error.message}`, 'error');
    showToast('Project was not deleted.', 'error');
    if (error.status === 401 && staffPassword) {
      staffPassword.focus();
      staffPassword.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  } finally {
    deletingId = null;
    renderManageList();
  }
}

manageList.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || deletingId) return;

  const id = button.dataset.id || '';
  const action = button.dataset.action;

  if (action === 'ask-delete') {
    pendingDeleteId = id;
    setManageStatus('');
    renderManageList();
    const confirmButton = manageList.querySelector('[data-action="confirm-delete"]');
    if (confirmButton) confirmButton.focus();
  } else if (action === 'cancel-delete') {
    pendingDeleteId = null;
    renderManageList();
  } else if (action === 'confirm-delete') {
    deleteManagedProject(id);
  }
});

manageRefresh.addEventListener('click', () => {
  if (deletingId) return;
  pendingDeleteId = null;
  loadManagedProjects();
});

/* ------------------------------------------------------------------ */
/* Staff session (signed HttpOnly cookie from STAFF_PASSWORD)          */
/* ------------------------------------------------------------------ */

function renderStaffSession() {
  if (staffSessionState) {
    if (staffSignedIn) {
      staffSessionState.textContent = 'Staff session active on this browser. Workshop controls and staff tools are unlocked.';
      staffSessionState.className = 'field-hint is-active';
    } else {
      staffSessionState.textContent =
        'Sign in once to unlock workshop controls and staff tools on this browser. No password is needed when the server leaves STAFF_PASSWORD unset.';
      staffSessionState.className = 'field-hint';
    }
  }

  if (staffSignInButton) {
    staffSignInButton.textContent = staffSignedIn ? 'Signed in' : 'Sign in';
    staffSignInButton.disabled = staffSignedIn || staffSigningIn;
  }
}

function showStaffError(message) {
  if (!staffSessionState) return;
  staffSessionState.textContent = message;
  staffSessionState.className = 'field-hint is-error';
}

async function signInStaff({ quiet = false } = {}) {
  if (staffSigningIn || staffSignedIn) return staffSignedIn;

  staffSigningIn = true;
  if (staffSignInButton) {
    staffSignInButton.disabled = true;
    staffSignInButton.textContent = 'Signing in...';
  }

  const password = staffPassword ? staffPassword.value.trim() : '';
  try {
    const data = await api('/api/staff/signin', {
      method: 'POST',
      body: JSON.stringify({ password })
    });
    staffSignedIn = true;
    staffSigningIn = false;
    if (staffPassword) staffPassword.removeAttribute('aria-invalid');
    renderStaffSession();
    if (!quiet) showToast(data.message || 'Staff session active.', 'success');
    await loadWorkshopStatus();
    await loadManagedProjects();
    return true;
  } catch (error) {
    staffSignedIn = false;
    staffSigningIn = false;
    renderStaffSession();
    showStaffError(error.message || 'Staff sign-in failed.');
    if (staffPassword) {
      staffPassword.setAttribute('aria-invalid', 'true');
      if (!quiet) staffPassword.focus();
    }
    if (!quiet) showToast(error.message || 'Staff sign-in failed.', 'error');
    return false;
  }
}

if (staffSignInButton) {
  staffSignInButton.addEventListener('click', () => signInStaff());
}

if (staffPassword) {
  staffPassword.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    signInStaff();
  });

  // Entering the staff password on /upload signs in and stores the staff cookie.
  staffPassword.addEventListener('change', () => {
    if (!staffSignedIn && !staffSigningIn && staffPassword.value.trim()) {
      signInStaff({ quiet: true });
    }
  });

  staffPassword.addEventListener('input', () => {
    staffPassword.removeAttribute('aria-invalid');
    if (staffSessionState && staffSessionState.classList.contains('is-error')) {
      renderStaffSession();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Workshop Access Control (staff-protected)                           */
/* ------------------------------------------------------------------ */

let passcodeDirty = false;
let expireDirty = false;

function setWorkshopMessage(message, kind = '') {
  if (!workshopMessage) return;
  workshopMessage.textContent = message || '';
  workshopMessage.className = `manage-status${kind ? ` is-${kind}` : ''}`;
}

function formatRemaining(ms) {
  if (ms === null || ms === undefined) return 'No auto-expire limit';
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  if (totalSeconds <= 0) return 'Timer finished — students locked out';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return `Auto-locks in ${parts.join(' ')}`;
}

function renderWorkshopTimer() {
  if (!workshopTimer || !workshopState) return;
  const expiresAt = workshopState.expiresAt;
  if (expiresAt === null || expiresAt === undefined) {
    workshopTimer.textContent = 'No auto-expire limit';
    workshopTimer.className = 'workshop-timer';
    return;
  }

  const remaining = Math.max(0, expiresAt - Date.now());
  workshopTimer.textContent = formatRemaining(remaining);
  workshopTimer.className = `workshop-timer${remaining > 0 && remaining <= 10 * 60 * 1000 ? ' is-warning' : ''}${remaining <= 0 ? ' is-expired' : ''}`;

  if (remaining <= 0 && workshopState.open && !expirySyncing && !workshopBusy) {
    expirySyncing = true;
    loadWorkshopStatus({ silent: true }).finally(() => {
      expirySyncing = false;
    });
  }
}

function syncExpireSelect() {
  if (!workshopExpire || !workshopState) return;
  if (workshopState.expiresAt === null || workshopState.expiresAt === undefined) {
    workshopExpire.value = '0';
    return;
  }
  const hours = Math.max(0, (workshopState.expiresAt - Date.now()) / 3600000);
  if (hours <= 0) {
    workshopExpire.value = '0';
    return;
  }
  let best = '1';
  let bestDiff = Infinity;
  for (const option of ['1', '2', '4', '8']) {
    const diff = Math.abs(Number(option) - hours);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = option;
    }
  }
  workshopExpire.value = best;
}

function renderWorkshop() {
  const workshop = workshopState;
  if (!workshop) return;

  const isOpen = Boolean(workshop.open);
  if (workshopStatePill) {
    workshopStatePill.textContent = isOpen
      ? 'Open for students'
      : workshop.expired
        ? 'Expired — locked'
        : 'Closed to students';
    workshopStatePill.className = `workshop-pill ${isOpen ? 'is-open' : 'is-closed'}`;
  }

  if (workshopToggle) {
    workshopToggle.disabled = workshopBusy;
    workshopToggle.textContent = isOpen
      ? 'Close workshop for students'
      : 'Open workshop for students';
    workshopToggle.className = `btn btn-sm ${isOpen ? 'btn-danger' : 'btn-primary'}`;
  }

  if (workshopToggleHint) {
    workshopToggleHint.textContent = isOpen
      ? 'Students can open the dashboard. Close it to lock every student browser.'
      : workshop.expired
        ? 'The timer expired, so students are locked out until you reopen the workshop.'
        : 'Students see the Curioniz workshop-closed page until you reopen it.';
  }

  if (workshopPasscode && !passcodeDirty && document.activeElement !== workshopPasscode) {
    workshopPasscode.value = workshop.passcode || '';
  }
  if (workshopPasscodeSave) workshopPasscodeSave.disabled = workshopBusy;
  if (workshopExpire) workshopExpire.disabled = workshopBusy;
  if (workshopExpireSave) workshopExpireSave.disabled = workshopBusy;
  if (workshopLockAll) workshopLockAll.disabled = workshopBusy;

  renderWorkshopTimer();
}

async function loadWorkshopStatus({ silent = false } = {}) {
  if (workshopRefresh) workshopRefresh.disabled = true;
  try {
    const data = await api('/api/workshop/status');
    staffSignedIn = true;
    renderStaffSession();
    if (workshopAuth) workshopAuth.hidden = true;
    if (workshopBody) workshopBody.hidden = false;
    workshopState = data.workshop;
    if (!silent) {
      passcodeDirty = false;
      expireDirty = false;
      syncExpireSelect();
    }
    renderWorkshop();
    if (!silent) setWorkshopMessage('');
    return data.workshop;
  } catch (error) {
    if (error.status === 401) {
      staffSignedIn = false;
      renderStaffSession();
      workshopState = null;
      if (workshopBody) workshopBody.hidden = true;
      if (workshopAuth) workshopAuth.hidden = false;
      if (!silent && !staffSessionState?.classList.contains('is-error')) {
        setWorkshopMessage('Enter the staff password above and sign in to manage student access.', 'error');
      }
    } else if (!silent) {
      setWorkshopMessage(`Could not load workshop status: ${error.message}`, 'error');
    }
    return null;
  } finally {
    if (workshopRefresh) workshopRefresh.disabled = false;
  }
}

async function runWorkshopAction(request, busyButton) {
  if (workshopBusy) return null;
  workshopBusy = true;
  if (busyButton) busyButton.disabled = true;
  renderWorkshop();

  try {
    const data = await request();
    if (data && data.workshop) {
      workshopState = data.workshop;
      if (!expireDirty) syncExpireSelect();
      renderWorkshop();
    }
    return data;
  } catch (error) {
    if (error.status === 401) {
      staffSignedIn = false;
      renderStaffSession();
      if (workshopBody) workshopBody.hidden = true;
      if (workshopAuth) workshopAuth.hidden = false;
      setWorkshopMessage('Staff sign-in required to change workshop access.', 'error');
    } else {
      setWorkshopMessage(error.message || 'The workshop setting could not be saved.', 'error');
    }
    return null;
  } finally {
    workshopBusy = false;
    renderWorkshop();
  }
}

if (workshopToggle) {
  workshopToggle.addEventListener('click', async () => {
    if (!workshopState || workshopBusy || !staffSignedIn) return;
    setWorkshopMessage('');

    const opening = !workshopState.open;
    const expireHours = workshopExpire ? Number(workshopExpire.value) || 0 : 0;
    const payload = opening ? { open: true, expireHours } : { open: false };

    const data = await runWorkshopAction(
      () => api('/api/workshop/settings', { method: 'POST', body: JSON.stringify(payload) }),
      workshopToggle
    );
    if (data) {
      if (opening) expireDirty = false;
      const message = opening
        ? expireHours > 0
          ? `Workshop opened for students and will auto-lock after ${expireHours} hour${expireHours === 1 ? '' : 's'}.`
          : 'Workshop opened for students with no auto-expire limit.'
        : 'Workshop closed for students. Every student browser is locked out.';
      setWorkshopMessage(message, 'success');
      showToast(message, 'success');
    }
  });
}

if (workshopPasscodeForm) {
  workshopPasscodeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!staffSignedIn || workshopBusy) return;
    setWorkshopMessage('');

    const passcode = workshopPasscode ? workshopPasscode.value.trim() : '';
    const data = await runWorkshopAction(
      () => api('/api/workshop/settings', { method: 'POST', body: JSON.stringify({ passcode }) }),
      workshopPasscodeSave
    );
    if (data) {
      passcodeDirty = false;
      if (workshopPasscode) workshopPasscode.value = data.workshop?.passcode || '';
      const message = passcode
        ? 'Temporary student passcode saved. Students without a session must enter it.'
        : 'Student passcode cleared. The workshop is open access while it stays open.';
      setWorkshopMessage(message, 'success');
      showToast(message, 'success');
    }
  });
}

if (workshopExpireForm) {
  workshopExpireForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!staffSignedIn || workshopBusy) return;
    setWorkshopMessage('');

    const expireHours = workshopExpire ? Number(workshopExpire.value) || 0 : 0;
    const data = await runWorkshopAction(
      () => api('/api/workshop/settings', { method: 'POST', body: JSON.stringify({ expireHours }) }),
      workshopExpireSave
    );
    if (data) {
      expireDirty = false;
      syncExpireSelect();
      const message = expireHours > 0
        ? `Students will auto-lock after ${expireHours} hour${expireHours === 1 ? '' : 's'}.`
        : 'Auto-expire limit removed. The workshop stays open until closed.';
      setWorkshopMessage(message, 'success');
      showToast(message, 'success');
    }
  });
}

if (workshopLockAll) {
  workshopLockAll.addEventListener('click', async () => {
    if (!staffSignedIn || workshopBusy) return;
    setWorkshopMessage('');

    const data = await runWorkshopAction(
      () => api('/api/workshop/lock-all', { method: 'POST' }),
      workshopLockAll
    );
    if (data) {
      const message = 'All existing student sessions were locked out.';
      setWorkshopMessage(message, 'success');
      showToast(message, 'success');
    }
  });
}

if (workshopRefresh) {
  workshopRefresh.addEventListener('click', async () => {
    setWorkshopMessage('');
    const state = await loadWorkshopStatus();
    if (state) showToast('Workshop status refreshed.', 'info');
  });
}

if (workshopAuthFocus) {
  workshopAuthFocus.addEventListener('click', () => {
    if (!staffPassword) return;
    staffPassword.scrollIntoView({ behavior: 'smooth', block: 'center' });
    staffPassword.focus();
  });
}

if (workshopPasscode) {
  workshopPasscode.addEventListener('input', () => {
    passcodeDirty = true;
  });
}

if (workshopExpire) {
  workshopExpire.addEventListener('change', () => {
    expireDirty = true;
  });
}

window.setInterval(renderWorkshopTimer, 1000);
window.setInterval(() => {
  if (document.hidden || workshopBusy || staffSigningIn) return;
  loadWorkshopStatus({ silent: true });
}, 15000);

async function initPage() {
  renderSelection();
  renderStaffSession();
  await loadWorkshopStatus();
  await loadManagedProjects();
}

initPage();
