import {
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

let selectedFiles = [];
let selectedRoot = '';
let uploading = false;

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

renderSelection();
