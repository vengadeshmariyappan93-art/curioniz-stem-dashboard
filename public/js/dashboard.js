import {
  api,
  debounce,
  escapeHtml,
  projectUrl,
  searchProjects
} from './common.js';

const grid = document.getElementById('project-grid');
const summary = document.getElementById('search-summary');
const searchInput = document.getElementById('project-search');
const searchClear = document.getElementById('search-clear');
const loading = document.getElementById('projects-loading');

let allProjects = [];
let hasLoaded = false;

function topicsMarkup(project) {
  if (!Array.isArray(project.related_topics) || project.related_topics.length === 0) {
    return '<span class="missing">Topics not in project files</span>';
  }
  return project.related_topics
    .slice(0, 5)
    .map((topic) => `<span class="topic-pill">${escapeHtml(topic)}</span>`)
    .join('');
}

function cardMarkup(project) {
  const safety = project.safety_note
    ? `<p class="card-safety">${escapeHtml(project.safety_note)}</p>`
    : '<p class="card-safety missing">Safety note not in project files</p>';

  const fileCount = Number(project.fileCount) || 0;
  const inoCount = Number(project.inoCount) || 0;

  return `
    <article class="project-card">
      <div class="card-badges">
        <span class="badge badge-level">${escapeHtml(project.level || 'Level not in project files')}</span>
        <span class="badge badge-time">${escapeHtml(project.time || 'Time not in project files')}</span>
      </div>
      <h2><a href="${projectUrl(project.id)}">${escapeHtml(project.name)}</a></h2>
      <div class="card-topics">${topicsMarkup(project)}</div>
      ${safety}
      <div class="card-footer">
        <span>${fileCount} file${fileCount === 1 ? '' : 's'}${inoCount ? ` &middot; ${inoCount} sketch${inoCount === 1 ? '' : 'es'}` : ''}</span>
        <a class="open-link" href="${projectUrl(project.id)}">Open project &rarr;</a>
      </div>
    </article>
  `;
}

function updateClearButton() {
  if (!searchClear) return;
  searchClear.hidden = searchInput.value.length === 0;
}

function render() {
  if (!hasLoaded) return;
  const query = searchInput.value.trim();
  const visible = searchProjects(allProjects, query);

  updateClearButton();

  if (allProjects.length === 0) {
    summary.innerHTML = '<span><strong>0</strong> projects in the class library</span><span>Staff can add the first project from the Upload page.</span>';
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon" aria-hidden="true">+</div>
        <h2>No projects yet</h2>
        <p>Ask a staff member to upload a project folder with a project.yaml, wiring.csv, and sketch.</p>
        <a class="btn btn-primary" href="/upload">Staff Upload</a>
      </div>
    `;
    return;
  }

  const queryLabel = query
    ? ` for <span class="search-query">&ldquo;${escapeHtml(query)}&rdquo;</span>`
    : '';
  summary.innerHTML = `
    <span>Showing <strong>${visible.length}</strong> of <strong>${allProjects.length}</strong> projects${queryLabel}</span>
    <span>Search covers project names and topics.</span>
  `;

  if (visible.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon" aria-hidden="true">?</div>
        <h2>No matching projects</h2>
        <p>Try a shorter word, a project name, or a topic such as &ldquo;sensor&rdquo; or &ldquo;Arduino&rdquo;.</p>
        <button class="btn btn-secondary" type="button" id="empty-clear">Clear search</button>
      </div>
    `;
    const emptyClear = document.getElementById('empty-clear');
    emptyClear?.addEventListener('click', () => {
      searchInput.value = '';
      searchInput.focus();
      render();
      syncUrl();
    });
    return;
  }

  grid.innerHTML = visible.map(cardMarkup).join('');
}

function syncUrl() {
  const query = searchInput.value.trim();
  const url = new URL(window.location.href);
  if (query) url.searchParams.set('q', query);
  else url.searchParams.delete('q');
  window.history.replaceState(null, '', url);
}

async function loadProjects() {
  try {
    const data = await api('/api/projects');
    allProjects = Array.isArray(data.projects) ? data.projects : [];
    hasLoaded = true;
    if (loading) loading.hidden = true;
    render();
  } catch (error) {
    hasLoaded = false;
    if (loading) loading.hidden = true;
    summary.textContent = 'The project list could not be loaded.';
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon" aria-hidden="true">!</div>
        <h2>Could not load projects</h2>
        <p>${escapeHtml(error.message)}</p>
        <button class="btn btn-primary" type="button" id="retry-load">Try again</button>
      </div>
    `;
    document.getElementById('retry-load')?.addEventListener('click', () => {
      if (loading) loading.hidden = false;
      grid.innerHTML = '';
      summary.textContent = 'Loading projects...';
      loadProjects();
    });
  }
}

const startQuery = new URL(window.location.href).searchParams.get('q') || '';
searchInput.value = startQuery;
updateClearButton();

searchInput.addEventListener('input', debounce(() => {
  render();
  syncUrl();
}, 300));

searchInput.addEventListener('search', () => {
  render();
  syncUrl();
});

searchClear?.addEventListener('click', () => {
  searchInput.value = '';
  searchInput.focus();
  render();
  syncUrl();
});

loadProjects();
