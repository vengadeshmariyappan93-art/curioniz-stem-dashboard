/* Shared helpers for the Curioniz STEM dashboard. */

export async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...options,
    headers
  });

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const error = new Error((data && data.error) || `Request failed with HTTP ${response.status}.`);
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data || {};
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

export function debounce(fn, delay) {
  let timer = null;
  return function debounced(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
}

export function normalizeSearch(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function fuzzyScore(text, term) {
  const haystack = normalizeSearch(text);
  const needle = normalizeSearch(term);
  if (!needle) return 1;
  if (!haystack) return 0;

  if (haystack === needle) return 120;
  const direct = haystack.indexOf(needle);
  if (direct === 0) return 100;
  if (direct > 0) return 82 - Math.min(direct, 24);

  // Subsequence match with penalties for gaps and a late first character.
  let haystackIndex = 0;
  let gapCount = 0;
  let firstMatch = -1;
  for (let i = 0; i < needle.length; i += 1) {
    const found = haystack.indexOf(needle[i], haystackIndex);
    if (found === -1) return 0;
    if (firstMatch === -1) firstMatch = found;
    if (found > haystackIndex && haystackIndex > 0) gapCount += found - haystackIndex;
    haystackIndex = found + 1;
  }
  return Math.max(12, 60 - gapCount - firstMatch);
}

/**
 * Fuzzy search across project name and related_topics only.
 * Every query term must match at least one field.
 */
export function searchProjects(projects, query) {
  const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return projects.slice();

  const results = [];
  for (const project of projects) {
    const fields = [
      { text: project.name, weight: 3 },
      ...(Array.isArray(project.related_topics) ? project.related_topics : []).map((topic) => ({
        text: topic,
        weight: 2
      }))
    ];

    let total = 0;
    let matchedAll = true;
    for (const term of terms) {
      let best = 0;
      for (const field of fields) {
        best = Math.max(best, fuzzyScore(field.text, term) * field.weight);
      }
      if (best <= 0) {
        matchedAll = false;
        break;
      }
      total += best;
    }

    if (matchedAll) results.push({ project, score: total });
  }

  results.sort((a, b) => b.score - a.score || a.project.name.localeCompare(b.project.name));
  return results.map((item) => item.project);
}

export function projectUrl(id) {
  return `/project.html?id=${encodeURIComponent(id)}`;
}

export function fileUrl(projectId, relativePath, download = false) {
  const encoded = String(relativePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `/api/projects/${encodeURIComponent(projectId)}/files/${encoded}${download ? '?download=1' : ''}`;
}

export function safeHttpUrl(value) {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    /* not a URL */
  }
  return null;
}

export function showToast(message, kind = 'info', duration = 3800) {
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }

  const toast = document.createElement('div');
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  stack.appendChild(toast);

  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    window.setTimeout(() => toast.remove(), 220);
  }, duration);
}

export function setButtonBusy(button, busy, textWhenBusy = 'Working...') {
  if (!button) return;
  if (busy) {
    if (!button.dataset.originalHtml) button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" aria-hidden="true"></span>${escapeHtml(textWhenBusy)}`;
  } else {
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}
