/**
 * Curioniz STEM Project Dashboard
 * 100% offline Node.js server. No npm dependencies, no AI services, no API keys.
 *
 * Responsibilities:
 *  - Serve the static dashboard from public/
 *  - Store uploaded project folders under uploads/<projectId>/
 *  - Keep the project index in data/projects.json
 *  - Validate staff uploads strictly
 *  - Compile Arduino sketches with arduino-cli (when installed)
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SEED_DIR = path.join(ROOT, 'seed');
const SAMPLES_DIR = path.join(ROOT, 'samples');

// Cloud/container friendly layout: everything mutable lives under STORAGE_DIR.
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || ROOT);
const DATA_DIR = path.join(STORAGE_DIR, 'data');
const UPLOADS_DIR = path.join(STORAGE_DIR, 'uploads');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const STAFF_PASSWORD = process.env.STAFF_PASSWORD || '';

const MAX_FILE_BYTES = 1 * 1024 * 1024; // 1 MB per file
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB per upload
const MAX_MULTIPART_BYTES = MAX_TOTAL_BYTES + 2 * 1024 * 1024; // room for multipart headers
const MAX_JSON_BYTES = 1 * 1024 * 1024;
const MAX_CODE_BYTES = 400 * 1024;
const COMPILE_TIMEOUT_MS = 30_000;
const UNO_APPLICATION_BYTES = 32_256; // 32 KB flash minus the 512-byte Optiboot area
const BOARD_DEFAULT = 'arduino:avr:uno';
const DEFAULT_ARDUINO_USER_DIR = '/root/Arduino';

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

const WIRING_COLUMNS = ['device', 'board_pin', 'device_pin', 'signal', 'voltage', 'why'];

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.yaml', 'text/yaml; charset=utf-8'],
  ['.yml', 'text/yaml; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.ino', 'text/plain; charset=utf-8'],
  ['.cpp', 'text/plain; charset=utf-8'],
  ['.h', 'text/plain; charset=utf-8'],
  ['.c', 'text/plain; charset=utf-8'],
  ['.py', 'text/plain; charset=utf-8'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon']
]);

/* ------------------------------------------------------------------ */
/* Arduino library detection                                            */
/* ------------------------------------------------------------------ */

/**
 * Curioniz pre-installs workshop libraries inside the Arduino user folder.
 * Honour ARDUINO_DIRECTORIES_USER so Docker (/root/Arduino) and local setups
 * resolve the same folder. Returns the expected libraries directory.
 */
export function arduinoLibrariesDir(env = process.env) {
  const userDir = env.ARDUINO_DIRECTORIES_USER || DEFAULT_ARDUINO_USER_DIR;
  return path.join(userDir, 'libraries');
}

/**
 * Build the arduino-cli compile arguments. When the libraries folder exists,
 * --libraries makes every pre-installed library resolvable even if the CLI
 * configuration does not scan the user folder automatically.
 */
export function buildArduinoCompileArgs({ board, outputDir, sketchDir, librariesDir = null }) {
  const args = ['compile', '--fqbn', board];
  if (librariesDir) {
    args.push('--libraries', librariesDir);
  }
  args.push('--output-dir', outputDir, sketchDir);
  return args;
}

async function readInstalledLibraryNames(librariesDir) {
  let entries;
  try {
    entries = await fsp.readdir(librariesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const names = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let displayName = entry.name;
    try {
      const props = await fsp.readFile(path.join(librariesDir, entry.name, 'library.properties'), 'utf8');
      const nameLine = props.split(/\r?\n/).find((line) => /^name\s*=/.test(line));
      if (nameLine) {
        const parsed = nameLine.slice(nameLine.indexOf('=') + 1).trim();
        if (parsed) displayName = parsed;
      }
    } catch {
      /* fall back to the folder name */
    }
    names.push(displayName);
  }

  return names.sort((a, b) => a.localeCompare(b));
}

function arduinoCliAvailable() {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('arduino-cli', ['version'], {
        env: { ...process.env },
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch {
      resolve(false);
      return;
    }

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(false);
    }, 3000);

    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

async function logArduinoLibraryStatus() {
  const librariesDir = arduinoLibrariesDir();
  const cliAvailable = await arduinoCliAvailable();
  const exists = await pathExists(librariesDir);
  const names = exists ? await readInstalledLibraryNames(librariesDir) : [];

  if (!cliAvailable) {
    console.log(`Arduino libraries: ${librariesDir} ${exists ? 'found' : 'not found'} (arduino-cli is not on PATH).`);
    return;
  }

  if (!exists) {
    console.log(`Arduino libraries: ${librariesDir} not found; compiling with the bundled core only.`);
    return;
  }

  const list = names.length > 0 ? names.join(', ') : 'no libraries installed';
  console.log(`Arduino libraries: ${librariesDir} found (${names.length} installed: ${list}).`);
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function httpError(status, message, extra) {
  return new HttpError(status, message, extra);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'serial=(self)');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (!settled) {
          settled = true;
          reject(httpError(413, `Request body is larger than the ${Math.round(limit / (1024 * 1024))} MB limit.`));
        }
        req.resume();
        return;
      }
      if (!settled) chunks.push(chunk);
    });

    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function slugify(value) {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}

function asText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function asList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string' || typeof item === 'number') {
          return String(item).trim();
        }
        if (item && typeof item === 'object') {
          const name = asText(item.name ?? item.title ?? item.part ?? item.item);
          if (name) {
            const quantity = asText(item.quantity ?? item.qty ?? item.count);
            return quantity ? `${quantity} x ${name}` : name;
          }
        }
        return '';
      })
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Staff uploads are open by default. When STAFF_PASSWORD is set, every upload
 * and project delete must include a matching x-staff-password header.
 */
function requireStaffPassword(req) {
  if (!STAFF_PASSWORD) return;

  const header = req.headers['x-staff-password'];
  const provided = Buffer.from(typeof header === 'string' ? header : '');
  const expected = Buffer.from(STAFF_PASSWORD);

  if (
    provided.length !== expected.length ||
    !crypto.timingSafeEqual(provided, expected)
  ) {
    throw httpError(401, 'Staff password is missing or incorrect.');
  }
}

function decodeUtf8(buffer) {
  return stripBom(buffer.toString('utf8')).replace(/\r\n?/g, '\n');
}

function isPathInside(base, target) {
  const normalBase = path.resolve(base);
  const normalTarget = path.resolve(target);
  return normalTarget === normalBase || normalTarget.startsWith(normalBase + path.sep);
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(root) {
  const results = [];
  async function walk(dir, prefix) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const stat = await fsp.stat(full);
        results.push({ path: rel, size: stat.size });
      }
    }
  }
  await walk(root, '');
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

/* ------------------------------------------------------------------ */
/* Minimal YAML parser (enough for project.yaml)                       */
/* ------------------------------------------------------------------ */

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === "'" && !inDouble) inSingle = !inSingle;
    else if (char === '"' && !inSingle) inDouble = !inDouble;
    else if (char === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitInlineList(value) {
  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      current += char;
      if (char === quote && value[i - 1] !== '\\') quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ',') {
      items.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseYamlScalar(raw) {
  const value = String(raw).trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitInlineList(value.slice(1, -1)).map((item) => parseYamlScalar(item));
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseProjectYaml(text) {
  const rawLines = stripBom(String(text)).split(/\r?\n/);
  const lines = [];

  rawLines.forEach((raw, index) => {
    if (raw.includes('\t')) {
      throw httpError(400, `project.yaml line ${index + 1} contains a tab. Use spaces for indentation.`);
    }
    const withoutComment = stripYamlComment(raw).replace(/\s+$/, '');
    const trimmed = withoutComment.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') return;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({
      indent,
      text: withoutComment.slice(indent),
      lineNumber: index + 1
    });
  });

  if (lines.length === 0) throw httpError(400, 'project.yaml is empty.');

  let cursor = 0;

  function parseBlock(indent) {
    if (cursor >= lines.length || lines[cursor].indent < indent) return null;
    const isList = /^-(?:\s|$)/.test(lines[cursor].text);
    return isList ? parseList(indent) : parseMap(indent);
  }

  function parseMap(indent) {
    const result = {};
    while (
      cursor < lines.length &&
      lines[cursor].indent === indent &&
      !/^-(?:\s|$)/.test(lines[cursor].text)
    ) {
      const line = lines[cursor];
      const match = /^([^:]+):(.*)$/.exec(line.text);
      if (!match) {
        throw httpError(400, `project.yaml line ${line.lineNumber} is not a valid "key: value" entry.`);
      }
      const key = match[1].trim();
      const rest = match[2].trim();
      cursor += 1;

      if (/^[|>][+-]?$/.test(rest)) {
        const folded = rest[0] === '>';
        const collected = [];
        while (cursor < lines.length && lines[cursor].indent > indent) {
          collected.push(lines[cursor].text.trim());
          cursor += 1;
        }
        result[key] = folded ? collected.join(' ').trim() : collected.join('\n').trim();
      } else if (rest === '') {
        if (cursor < lines.length && lines[cursor].indent > indent) {
          result[key] = parseBlock(lines[cursor].indent);
        } else {
          result[key] = null;
        }
      } else {
        result[key] = parseYamlScalar(rest);
      }
    }
    return result;
  }

  function parseList(indent) {
    const result = [];
    while (
      cursor < lines.length &&
      lines[cursor].indent === indent &&
      /^-(?:\s|$)/.test(lines[cursor].text)
    ) {
      const line = lines[cursor];
      const rest = line.text.replace(/^-\s?/, '');
      cursor += 1;

      if (rest === '') {
        if (cursor < lines.length && lines[cursor].indent > indent) {
          result.push(parseBlock(lines[cursor].indent));
        } else {
          result.push(null);
        }
      } else if (/^[^:]+:(\s|$)/.test(rest) && !/^[^:]+:\/\//.test(rest)) {
        const item = {};
        const match = /^([^:]+):(.*)$/.exec(rest);
        item[match[1].trim()] = match[2].trim() === '' ? null : parseYamlScalar(match[2].trim());
        if (cursor < lines.length && lines[cursor].indent > indent) {
          const extra = parseBlock(lines[cursor].indent);
          if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            Object.assign(item, extra);
          }
        }
        result.push(item);
      } else {
        result.push(parseYamlScalar(rest));
      }
    }
    return result;
  }

  const parsed = parseBlock(lines[0].indent);
  if (cursor < lines.length) {
    throw httpError(
      400,
      `project.yaml line ${lines[cursor].lineNumber} has unexpected indentation.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'project.yaml must contain top-level "key: value" fields.');
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* CSV parser + wiring validation                                      */
/* ------------------------------------------------------------------ */

function parseCsv(text) {
  const source = stripBom(String(text));
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let justClosedQuote = false;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];

    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      if (field.trim() === '' && !justClosedQuote) {
        field = '';
        inQuotes = true;
      } else {
        field += char;
      }
      justClosedQuote = false;
    } else if (char === ',') {
      row.push(field);
      field = '';
      justClosedQuote = false;
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      justClosedQuote = false;
    } else if (char === '\r') {
      if (source[i + 1] !== '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        justClosedQuote = false;
      }
    } else {
      if (justClosedQuote && !/\s/.test(char)) {
        justClosedQuote = false;
      }
      field += char;
    }
  }

  if (inQuotes) throw httpError(400, 'wiring.csv has an unterminated quoted field.');

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function parseWiringCsv(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw httpError(400, 'wiring.csv is empty.');

  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  if (header.length !== WIRING_COLUMNS.length) {
    throw httpError(
      400,
      `wiring.csv must have exactly 6 columns: ${WIRING_COLUMNS.join(', ')}.`
    );
  }

  const seen = new Set();
  for (const column of WIRING_COLUMNS) {
    if (!header.includes(column)) {
      throw httpError(400, `wiring.csv is missing the "${column}" column.`);
    }
    if (seen.has(column)) throw httpError(400, `wiring.csv repeats the "${column}" column.`);
    seen.add(column);
  }

  const columnIndex = Object.fromEntries(WIRING_COLUMNS.map((column) => [column, header.indexOf(column)]));
  const wiring = [];

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.every((cell) => cell.trim() === '')) continue;
    if (row.length !== header.length) {
      throw httpError(
        400,
        `wiring.csv row ${i + 1} has ${row.length} columns; expected exactly ${header.length}.`
      );
    }

    const entry = {};
    for (const column of WIRING_COLUMNS) {
      entry[column] = (row[columnIndex[column]] || '').trim();
      if (!entry[column]) {
        if (column === 'why') {
          throw httpError(400, `wiring.csv row ${i + 1} must have a non-empty "why" reason.`);
        }
        throw httpError(400, `wiring.csv row ${i + 1} has an empty "${column}" value.`);
      }
    }
    wiring.push(entry);
  }

  if (wiring.length === 0) {
    throw httpError(400, 'wiring.csv must contain at least one connection row.');
  }

  return wiring;
}

/* ------------------------------------------------------------------ */
/* Upload validation                                                   */
/* ------------------------------------------------------------------ */

function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw httpError(400, 'Every upload needs a relative file path.');
  }
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized) throw httpError(400, 'A file has an empty relative path.');
  if (normalized.includes('\0')) throw httpError(400, `Unsafe relative path: "${rawPath}".`);
  if (normalized.includes('..')) throw httpError(400, `Relative path must not contain "..": "${rawPath}".`);
  if (/^[A-Za-z]:/.test(normalized)) {
    throw httpError(400, `Absolute drive paths are not allowed: "${rawPath}".`);
  }
  if (normalized.startsWith('/') || normalized.startsWith('//')) {
    throw httpError(400, `Absolute paths are not allowed: "${rawPath}".`);
  }

  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw httpError(400, `Invalid relative path: "${rawPath}".`);
  }
  if (segments.some((segment) => segment.length > 160)) {
    throw httpError(400, `A file name or folder is too long: "${rawPath}".`);
  }
  if (normalized.length > 500) throw httpError(400, 'A relative file path is too long.');

  const candidate = path.resolve(UPLOADS_DIR, '__project_check__', ...segments);
  if (!isPathInside(path.resolve(UPLOADS_DIR, '__project_check__'), candidate)) {
    throw httpError(400, `Path resolves outside the project folder: "${rawPath}".`);
  }

  const ext = path.extname(normalized).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw httpError(
      400,
      `File type "${ext || '(none)'}" is not allowed (${normalized}). Allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}.`
    );
  }

  return segments.join('/');
}

function parseRelativePaths(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, 'relativePaths must be a JSON array of strings.');
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw httpError(400, 'relativePaths must be a JSON array of strings.');
  }
  return parsed;
}

function validateProjectMeta(yamlSource) {
  let yaml;
  try {
    yaml = parseProjectYaml(yamlSource);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw httpError(400, `project.yaml could not be parsed: ${err.message}`);
  }

  const name = asText(yaml.name);
  const level = asText(yaml.level);
  const time = asText(yaml.time);

  if (!name) throw httpError(400, 'project.yaml must include a non-empty "name".');
  if (!level) throw httpError(400, 'project.yaml must include a non-empty "level".');
  if (!time) throw httpError(400, 'project.yaml must include a non-empty "time".');

  const simulationUrl = asText(yaml.simulation_url);
  if (simulationUrl) {
    let parsedUrl = null;
    try {
      parsedUrl = new URL(simulationUrl);
    } catch {
      throw httpError(400, 'project.yaml "simulation_url" must be a valid http:// or https:// URL.');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw httpError(400, 'project.yaml "simulation_url" must start with http:// or https://.');
    }
  }

  return {
    name,
    level,
    time,
    related_topics: asList(yaml.related_topics),
    safety_note: asText(yaml.safety_note),
    parts: asList(yaml.parts),
    simulation_url: simulationUrl
  };
}

function validateProjectFiles(files) {
  if (files.length === 0) throw httpError(400, 'No files were uploaded.');

  let totalBytes = 0;
  const seenPaths = new Set();
  const preparedFiles = [];

  for (const file of files) {
    const relativePath = sanitizeRelativePath(file.relativePath);
    const pathKey = relativePath.toLowerCase();
    if (seenPaths.has(pathKey)) {
      throw httpError(400, `Duplicate file path in upload: "${relativePath}".`);
    }
    seenPaths.add(pathKey);

    if (file.data.length > MAX_FILE_BYTES) {
      throw httpError(
        400,
        `"${relativePath}" is ${(file.data.length / (1024 * 1024)).toFixed(2)} MB. The maximum is 1 MB per file.`
      );
    }

    totalBytes += file.data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw httpError(400, 'The upload is larger than 10 MB in total.');
    }

    preparedFiles.push({ path: relativePath, data: file.data });
  }

  const projectYamlFile = preparedFiles.find((file) => file.path.toLowerCase() === 'project.yaml');
  if (!projectYamlFile) {
    throw httpError(400, 'project.yaml is required at the root of the uploaded folder.');
  }

  const wiringCsvFile = preparedFiles.find((file) => file.path.toLowerCase() === 'wiring.csv');
  if (!wiringCsvFile) {
    throw httpError(400, 'wiring.csv is required at the root of the uploaded folder.');
  }

  const meta = validateProjectMeta(decodeUtf8(projectYamlFile.data));
  const wiring = parseWiringCsv(decodeUtf8(wiringCsvFile.data));

  // Validate every text file decodes cleanly enough to serve.
  for (const file of preparedFiles) {
    const ext = path.extname(file.path).toLowerCase();
    if (['.yaml', '.yml', '.csv', '.ino', '.cpp', '.h', '.c', '.py', '.md', '.txt', '.json'].includes(ext)) {
      const text = decodeUtf8(file.data);
      if (text.includes('\u0000')) {
        throw httpError(400, `"${file.path}" looks like a binary file.`);
      }
    }
  }

  return {
    meta,
    wiring,
    files: preparedFiles,
    totalBytes
  };
}

function findProjectById(index, id) {
  return index.projects.find((project) => project.id === id) || null;
}

function uniqueProjectId(index, name, preferredId = null) {
  const used = new Set(index.projects.map((project) => project.id.toLowerCase()));
  if (preferredId) {
    if (!used.has(preferredId.toLowerCase()) && !fs.existsSync(path.join(UPLOADS_DIR, preferredId))) {
      return preferredId;
    }
    return null;
  }

  const base = slugify(name);
  let candidate = base;
  let counter = 2;
  while (used.has(candidate.toLowerCase()) || fs.existsSync(path.join(UPLOADS_DIR, candidate))) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

function projectDirectory(id) {
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/i.test(id)) {
    throw httpError(404, 'Project not found.');
  }
  const dir = path.join(UPLOADS_DIR, id);
  if (!isPathInside(UPLOADS_DIR, dir)) throw httpError(404, 'Project not found.');
  return dir;
}

async function persistProject(index, prepared, preferredId = null) {
  const id = uniqueProjectId(index, prepared.meta.name, preferredId);
  if (!id) return null;

  const dir = projectDirectory(id);
  const fileEntries = [];

  try {
    await fsp.mkdir(dir, { recursive: true });

    for (const file of prepared.files) {
      const dest = path.resolve(dir, ...file.path.split('/'));
      if (!isPathInside(dir, dest)) {
        throw httpError(400, `Path resolves outside the project folder: "${file.path}".`);
      }
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, file.data);
      fileEntries.push({
        path: file.path,
        size: file.data.length,
        ext: path.extname(file.path).toLowerCase()
      });
    }

    const inoFiles = fileEntries
      .filter((file) => file.ext === '.ino')
      .map((file) => ({ name: path.basename(file.path), path: file.path }));

    const now = new Date().toISOString();
    const project = {
      id,
      ...prepared.meta,
      wiring: prepared.wiring,
      files: fileEntries,
      inoFiles,
      hasDiagramJson: fileEntries.some((file) => file.path.toLowerCase() === 'diagram.json'),
      totalBytes: prepared.totalBytes,
      createdAt: now,
      updatedAt: now
    };

    index.projects.push(project);
    try {
      await writeIndex(index);
    } catch (err) {
      index.projects = index.projects.filter((item) => item.id !== id);
      throw err;
    }

    return project;
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Project index                                                       */
/* ------------------------------------------------------------------ */

function emptyIndex() {
  return { version: 1, projects: [] };
}

async function readIndex() {
  let raw;
  try {
    raw = await fsp.readFile(PROJECTS_FILE, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyIndex();
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (err) {
    throw new Error(`data/projects.json is not valid JSON: ${err.message}`);
  }

  if (!parsed || !Array.isArray(parsed.projects)) {
    throw new Error('data/projects.json must contain a "projects" array.');
  }

  return { version: 1, projects: parsed.projects };
}

async function writeIndex(index) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${PROJECTS_FILE}.${process.pid}.tmp`;
  const payload = JSON.stringify({ version: 1, projects: index.projects }, null, 2);
  await fsp.writeFile(tmp, payload, 'utf8');
  await fsp.rename(tmp, PROJECTS_FILE);
}

function createUploadLock() {
  let tail = Promise.resolve();
  return function withUploadLock(task) {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
}

const withUploadLock = createUploadLock();

function summaryFromProject(project) {
  return {
    id: project.id,
    name: project.name,
    level: project.level,
    time: project.time,
    related_topics: Array.isArray(project.related_topics) ? project.related_topics : [],
    safety_note: project.safety_note || null,
    parts: Array.isArray(project.parts) ? project.parts : [],
    simulation_url: project.simulation_url || null,
    fileCount: Array.isArray(project.files) ? project.files.length : 0,
    inoCount: Array.isArray(project.inoFiles) ? project.inoFiles.length : 0,
    hasDiagramJson: Boolean(project.hasDiagramJson),
    createdAt: project.createdAt || null
  };
}

/* ------------------------------------------------------------------ */
/* Seed project                                                        */
/* ------------------------------------------------------------------ */

async function ensureSeedProject() {
  const index = await readIndex();
  if (index.projects.length > 0) return;

  const seedProjectDir = path.join(SEED_DIR, 'temperature-humidity-logger');
  if (!(await pathExists(seedProjectDir))) {
    await writeIndex(index);
    return;
  }

  const files = await listFilesRecursive(seedProjectDir);
  const preparedFiles = [];
  for (const file of files) {
    const data = await fsp.readFile(path.join(seedProjectDir, ...file.path.split('/')));
    preparedFiles.push({ relativePath: file.path, data });
  }

  const prepared = validateProjectFiles(preparedFiles);
  const project = await persistProject(index, prepared, 'temperature-humidity-logger');
  if (project) {
    console.log(`Seeded project: ${project.name} (${project.id})`);
  }
}

/* ------------------------------------------------------------------ */
/* Multipart parser                                                    */
/* ------------------------------------------------------------------ */

function parseMultipart(body, boundary) {
  const marker = Buffer.from(`--${boundary}`);
  const nextMarker = Buffer.from(`\r\n--${boundary}`);
  const parts = [];
  let position = body.indexOf(marker);

  if (position === -1) {
    throw httpError(400, 'Malformed upload: multipart boundary was not found.');
  }

  while (position !== -1) {
    let cursor = position + marker.length;

    if (body[cursor] === 45 && body[cursor + 1] === 45) break; // closing "--"
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;

    const headerEnd = body.indexOf('\r\n\r\n', cursor);
    if (headerEnd === -1) {
      throw httpError(400, 'Malformed upload: part headers are incomplete.');
    }

    const rawHeaders = body.slice(cursor, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = body.indexOf(nextMarker, dataStart);
    if (next === -1) {
      throw httpError(400, 'Malformed upload: multipart part is incomplete.');
    }

    const headers = {};
    for (const line of rawHeaders.split('\r\n')) {
      const separator = line.indexOf(':');
      if (separator > 0) {
        headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
      }
    }

    const disposition = headers['content-disposition'] || '';
    const nameMatch = /(?:^|;\s*)name="([^"]*)"/i.exec(disposition);
    const filenameMatch = /(?:^|;\s*)filename="([^"]*)"/i.exec(disposition);

    parts.push({
      name: nameMatch ? nameMatch[1] : null,
      filename: filenameMatch ? filenameMatch[1] : null,
      headers,
      data: body.slice(dataStart, next)
    });

    position = next + 2; // move to the start of the next boundary marker
  }

  return parts;
}

async function handleUpload(req, res) {
  requireStaffPassword(req);

  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!contentType.toLowerCase().startsWith('multipart/form-data') || !boundaryMatch) {
    throw httpError(400, 'Uploads must use multipart/form-data.');
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const body = await readBody(req, MAX_MULTIPART_BYTES);
  const parts = parseMultipart(body, boundary);

  let relativePathsRaw = null;
  let sawFiles = false;
  let sawRelativePaths = false;
  const seenNames = new Map();
  const fileParts = [];

  for (const part of parts) {
    if (part.filename !== null && part.filename !== undefined) {
      sawFiles = true;
      fileParts.push(part);
      const count = (seenNames.get(part.filename) || 0) + 1;
      seenNames.set(part.filename, count);
      continue;
    }

    if (part.name === 'relativePaths') {
      if (sawFiles) {
        throw httpError(400, 'relativePaths must be sent before the files.');
      }
      if (sawRelativePaths) {
        throw httpError(400, 'relativePaths was sent more than once.');
      }
      sawRelativePaths = true;
      relativePathsRaw = part.data.toString('utf8');
    }
  }

  if (!sawRelativePaths || relativePathsRaw === null) {
    throw httpError(400, 'relativePaths is required and must be sent before the files.');
  }

  const relativePaths = parseRelativePaths(relativePathsRaw);
  if (relativePaths.length !== fileParts.length) {
    throw httpError(
      400,
      `relativePaths count (${relativePaths.length}) does not match uploaded file count (${fileParts.length}).`
    );
  }

  const files = fileParts.map((part, index) => ({
    relativePath: relativePaths[index],
    data: part.data
  }));

  const prepared = validateProjectFiles(files);

  const project = await withUploadLock(async () => {
    const index = await readIndex();
    return persistProject(index, prepared);
  });

  if (!project) throw httpError(409, 'Could not allocate a project folder.');

  sendJson(res, 201, {
    ok: true,
    message: 'Project uploaded to the student list.',
    project: summaryFromProject(project)
  });
}

/* ------------------------------------------------------------------ */
/* Project API                                                         */
/* ------------------------------------------------------------------ */

async function handleProjectsList(res) {
  const index = await readIndex();
  const projects = index.projects
    .map(summaryFromProject)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  sendJson(res, 200, { ok: true, projects });
}

function cleanDoubtText(value, maxLength = 4000) {
  if (value === null || value === undefined) return '';
  return stripBom(String(value)).replace(/\r\n?/g, '\n').trim().slice(0, maxLength);
}

function normalizeDoubtEntry(entry, source) {
  const question = cleanDoubtText(entry.question, 600);
  const answer = cleanDoubtText(entry.answer);
  if (!question && !answer) return null;

  const rawKeywords = Array.isArray(entry.keywords)
    ? entry.keywords
    : typeof entry.keywords === 'string'
      ? entry.keywords.split(/[,;]+/)
      : [];
  const keywords = rawKeywords
    .map((keyword) => cleanDoubtText(keyword, 80).toLowerCase())
    .filter(Boolean)
    .slice(0, 24);

  return { question, answer: answer || question, keywords, source };
}

function doubtEntriesFromJson(data, source) {
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.doubts)
      ? data.doubts
      : Array.isArray(data?.items)
        ? data.items
        : data && typeof data === 'object'
          ? Object.entries(data).map(([key, value]) => {
              if (value && typeof value === 'object' && !Array.isArray(value)) {
                return {
                  question: value.question ?? value.q ?? value.title ?? key,
                  answer: value.answer ?? value.a ?? value.hint ?? value.text ?? value.content ?? '',
                  keywords: value.keywords ?? value.tags ?? value.match ?? value.keys ?? key
                };
              }
              return { question: key, answer: value, keywords: key };
            })
          : [];

  const entries = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const normalized = normalizeDoubtEntry({ answer: item }, source);
      if (normalized) entries.push(normalized);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const normalized = normalizeDoubtEntry(
      {
        question: item.question ?? item.q ?? item.title ?? item.topic ?? '',
        answer: item.answer ?? item.a ?? item.hint ?? item.text ?? item.content ?? '',
        keywords: item.keywords ?? item.tags ?? item.match ?? item.keys ?? []
      },
      source
    );
    if (normalized) entries.push(normalized);
  }
  return entries;
}

function doubtEntriesFromText(text, source) {
  const lines = cleanDoubtText(text, 200_000).split('\n');
  const entries = [];

  const hasQaPairs = lines.some((line) => /^\s*(?:Q|Question)\s*:/i.test(line));
  if (hasQaPairs) {
    let current = null;
    const pushCurrent = () => {
      if (!current) return;
      const normalized = normalizeDoubtEntry(current, source);
      if (normalized) entries.push(normalized);
      current = null;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      const questionMatch = /^(?:Q|Question)\s*:\s*(.*)$/i.exec(line);
      const answerMatch = /^(?:A|Answer|Hint)\s*:\s*(.*)$/i.exec(line);

      if (questionMatch) {
        pushCurrent();
        const question = questionMatch[1].trim();
        const keywords = /\[([^\]]+)\]/.exec(question);
        current = {
          question: question.replace(/\s*\[[^\]]+\]\s*$/, '').trim(),
          answer: '',
          keywords: keywords ? keywords[1] : []
        };
      } else if (answerMatch) {
        if (!current) current = { question: '', answer: '', keywords: [] };
        current.answer = current.answer ? `${current.answer}\n${answerMatch[1]}` : answerMatch[1];
      } else if (current && current.answer) {
        if (line) current.answer += `\n${line}`;
      } else if (current && line) {
        current.keywords = [current.keywords, line].flat().filter(Boolean);
      }
    }
    pushCurrent();
    return entries;
  }

  // Blank-line separated blocks: "question | answer" or a question line followed by its answer.
  const blocks = cleanDoubtText(text, 200_000)
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  for (const block of blocks) {
    const blockLines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    if (blockLines.length === 0) continue;

    if (blockLines.length === 1 && /^[-*]\s+/.test(blockLines[0])) {
      const normalized = normalizeDoubtEntry({ answer: blockLines[0].replace(/^[-*]\s+/, '') }, source);
      if (normalized) entries.push(normalized);
      continue;
    }

    const first = blockLines[0].replace(/^[-*]\s+/, '');
    const separatorMatch = /\s*(?:=>|\||::)\s*/.exec(first);
    if (separatorMatch && blockLines.length === 1) {
      const left = first.slice(0, separatorMatch.index).trim();
      const right = first.slice(separatorMatch.index + separatorMatch[0].length).trim();
      const normalized = normalizeDoubtEntry({ question: left, answer: right || left, keywords: left }, source);
      if (normalized) entries.push(normalized);
      continue;
    }

    if (blockLines.length >= 2) {
      const normalized = normalizeDoubtEntry(
        { question: first, answer: blockLines.slice(1).join('\n'), keywords: first },
        source
      );
      if (normalized) entries.push(normalized);
    } else {
      const normalized = normalizeDoubtEntry({ answer: first }, source);
      if (normalized) entries.push(normalized);
    }
  }
  return entries;
}

function parseDoubtsFile(fileName, text) {
  const entries = fileName.toLowerCase().endsWith('.json')
    ? (() => {
        try {
          return doubtEntriesFromJson(JSON.parse(stripBom(String(text || ''))), fileName);
        } catch {
          return [];
        }
      })()
    : doubtEntriesFromText(text, fileName);
  return entries.slice(0, 100);
}

async function readProjectDoubts(dir, diskFiles) {
  const candidates = diskFiles
    .filter((file) => /^doubts\.(json|txt)$/i.test(path.posix.basename(file.path)))
    .sort((a, b) => {
      const aRoot = a.path.includes('/') ? 1 : 0;
      const bRoot = b.path.includes('/') ? 1 : 0;
      return aRoot - bRoot || a.path.localeCompare(b.path);
    })
    .slice(0, 4);

  const entries = [];
  const sources = [];
  for (const file of candidates) {
    try {
      const text = decodeUtf8(await fsp.readFile(path.join(dir, ...file.path.split('/'))));
      entries.push(...parseDoubtsFile(path.posix.basename(file.path), text));
      sources.push(file.path);
    } catch {
      /* an unreadable optional file should not break the project page */
    }
  }
  return { entries: entries.slice(0, 150), sources };
}

async function handleProjectDetail(res, id) {
  const index = await readIndex();
  const indexed = findProjectById(index, id);
  if (!indexed) throw httpError(404, 'Project not found.');

  const dir = projectDirectory(id);
  if (!(await pathExists(dir))) throw httpError(404, 'Project folder not found on disk.');

  const projectYamlPath = path.join(dir, 'project.yaml');
  const wiringCsvPath = path.join(dir, 'wiring.csv');
  if (!(await pathExists(projectYamlPath))) {
    throw httpError(500, 'project.yaml is missing from this project folder.');
  }
  if (!(await pathExists(wiringCsvPath))) {
    throw httpError(500, 'wiring.csv is missing from this project folder.');
  }

  const meta = validateProjectMeta(decodeUtf8(await fsp.readFile(projectYamlPath)));
  const wiring = parseWiringCsv(decodeUtf8(await fsp.readFile(wiringCsvPath)));
  const diskFiles = await listFilesRecursive(dir);

  const inoFiles = [];
  for (const file of diskFiles) {
    if (path.extname(file.path).toLowerCase() !== '.ino') continue;
    const code = await fsp.readFile(path.join(dir, ...file.path.split('/')), 'utf8');
    inoFiles.push({
      name: path.basename(file.path),
      path: file.path,
      code: stripBom(code).replace(/\r\n?/g, '\n')
    });
  }

  const hasDiagramJson = diskFiles.some((file) => file.path.toLowerCase() === 'diagram.json');
  const doubts = await readProjectDoubts(dir, diskFiles);

  sendJson(res, 200, {
    ok: true,
    project: {
      id: indexed.id,
      ...meta,
      wiring,
      files: diskFiles,
      inoFiles,
      hasDiagramJson,
      doubts: doubts.entries,
      doubtsFiles: doubts.sources,
      diagramJsonUrl: hasDiagramJson
        ? `/api/projects/${encodeURIComponent(indexed.id)}/files/diagram.json`
        : null,
      totalBytes: diskFiles.reduce((sum, file) => sum + file.size, 0),
      createdAt: indexed.createdAt || null,
      updatedAt: indexed.updatedAt || null
    }
  });
}

async function handleDeleteProject(req, res, rawId) {
  requireStaffPassword(req);

  let id;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    throw httpError(400, 'Invalid project id.');
  }

  if (!/^[a-z0-9][a-z0-9-]{0,80}$/i.test(id)) {
    throw httpError(400, 'Invalid project id. Use only letters, numbers, and hyphens.');
  }

  const dir = projectDirectory(id);
  if (!isPathInside(UPLOADS_DIR, dir)) {
    throw httpError(400, 'Invalid project id.');
  }

  const deleted = await withUploadLock(async () => {
    const index = await readIndex();
    const position = index.projects.findIndex((project) => project.id === id);
    if (position === -1) {
      throw httpError(404, 'Project not found.');
    }

    const project = index.projects[position];
    const hadFolder = await pathExists(dir);
    if (hadFolder) {
      await fsp.rm(dir, { recursive: true, force: true });
    }

    index.projects.splice(position, 1);
    await writeIndex(index);

    return {
      id: project.id,
      name: project.name,
      filesRemoved: hadFolder
    };
  });

  sendJson(res, 200, {
    ok: true,
    message: 'Project deleted from the student list.',
    deleted
  });
}

async function handleProjectFile(res, id, relativePath, download) {
  const index = await readIndex();
  if (!findProjectById(index, id)) throw httpError(404, 'Project not found.');

  const normalized = String(relativePath || '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0') || normalized.includes('..') || normalized.startsWith('/')) {
    throw httpError(404, 'File not found.');
  }

  const dir = projectDirectory(id);
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw httpError(404, 'File not found.');
  }

  const filePath = path.resolve(dir, ...segments);
  if (!isPathInside(dir, filePath)) throw httpError(404, 'File not found.');

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw httpError(404, 'File not found.');
  }
  if (!stat.isFile()) throw httpError(404, 'File not found.');

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME_TYPES.get(ext) || 'application/octet-stream';
  const fileName = path.basename(filePath);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${fileName.replace(/["\\]/g, '_')}"`
  });
  fs.createReadStream(filePath).pipe(res);
}

/* ------------------------------------------------------------------ */
/* Sample downloads                                                    */
/* ------------------------------------------------------------------ */

async function handleSample(res, fileName) {
  const samplePath = path.join(SAMPLES_DIR, fileName);
  if (!(await pathExists(samplePath))) throw httpError(404, 'Sample not found.');
  const stat = await fsp.stat(samplePath);
  const ext = path.extname(samplePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES.get(ext) || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${fileName}"`
  });
  fs.createReadStream(samplePath).pipe(res);
}

/* ------------------------------------------------------------------ */
/* Arduino compile endpoint                                            */
/* ------------------------------------------------------------------ */

function killProcessTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {});
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
}

async function runArduinoCompile(code, board) {
  const tempRoot = path.join(os.tmpdir(), `curioniz-sketch-${crypto.randomUUID()}`);
  const sketchDir = path.join(tempRoot, 'sketch');
  const outputDir = path.join(tempRoot, 'out');

  try {
    await fsp.mkdir(sketchDir, { recursive: true });
    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(path.join(sketchDir, 'sketch.ino'), code, 'utf8');

    const librariesDir = arduinoLibrariesDir();
    const librariesAvailable = await pathExists(librariesDir);
    const args = buildArduinoCompileArgs({
      board,
      outputDir,
      sketchDir,
      librariesDir: librariesAvailable ? librariesDir : null
    });

    const execution = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('arduino-cli', args, {
          env: { ...process.env },
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        resolve({
          spawnError: err,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: false
        });
        return;
      }

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, COMPILE_TIMEOUT_MS);

      child.stdout?.on('data', (chunk) => {
        stdout = (stdout + chunk.toString('utf8')).slice(-200_000);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-200_000);
      });

      child.on('error', (err) => {
        finish({
          spawnError: err,
          exitCode: null,
          stdout,
          stderr,
          timedOut
        });
      });

      child.on('close', (exitCode) => {
        finish({ exitCode, stdout, stderr, timedOut });
      });
    });

    if (execution.spawnError) {
      const missing = execution.spawnError.code === 'ENOENT';
      return {
        status: 400,
        body: {
          ok: false,
          error: missing
            ? 'arduino-cli is not installed or is not on PATH. Install arduino-cli and the arduino:avr core, then try again.'
            : `Could not start arduino-cli: ${execution.spawnError.message}`,
          stderr: execution.stderr || execution.spawnError.message
        }
      };
    }

    if (execution.timedOut) {
      return {
        status: 400,
        body: {
          ok: false,
          error: 'Compilation timed out after 30 seconds.',
          stderr: execution.stderr || 'arduino-cli did not finish within the 30-second limit.'
        }
      };
    }

    const entries = await fsp.readdir(outputDir);
    const hexName =
      entries.find((entry) => entry.toLowerCase().endsWith('.ino.hex')) ||
      entries.find((entry) => entry.toLowerCase().endsWith('.hex'));

    if (execution.exitCode !== 0) {
      return {
        status: 400,
        body: {
          ok: false,
          error:
            (execution.stderr || execution.stdout || '').trim() ||
            `arduino-cli exited with code ${execution.exitCode}.`,
          stderr: execution.stderr || '',
          stdout: execution.stdout || ''
        }
      };
    }

    if (!hexName) {
      return {
        status: 400,
        body: {
          ok: false,
          error: 'arduino-cli reported success but no .hex file was produced.',
          stderr: execution.stderr || '',
          stdout: execution.stdout || ''
        }
      };
    }

    const hex = await fsp.readFile(path.join(outputDir, hexName), 'utf8');
    return {
      status: 200,
      body: {
        ok: true,
        hex,
        stdout: execution.stdout || '',
        stderr: execution.stderr || '',
        board
      }
    };
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleCompile(req, res) {
  const raw = await readBody(req, MAX_JSON_BYTES);
  let payload;
  try {
    payload = JSON.parse(stripBom(raw.toString('utf8')));
  } catch {
    throw httpError(400, 'The compile request must be valid JSON.');
  }

  if (!payload || typeof payload.code !== 'string' || !payload.code.trim()) {
    throw httpError(400, 'The compile request needs a non-empty "code" string.');
  }
  if (Buffer.byteLength(payload.code, 'utf8') > MAX_CODE_BYTES) {
    throw httpError(400, 'The sketch is larger than the 400 KB compile limit.');
  }

  const board = payload.board === undefined || payload.board === null || payload.board === ''
    ? BOARD_DEFAULT
    : String(payload.board);

  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(board)) {
    throw httpError(400, 'The "board" value is not a valid Arduino FQBN.');
  }

  const result = await runArduinoCompile(payload.code, board);
  sendJson(res, result.status, result.body);
}

/* ------------------------------------------------------------------ */
/* Static files + routing                                              */
/* ------------------------------------------------------------------ */

function sendNotFound(res, message = 'Not found.') {
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(message);
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw httpError(400, 'Invalid URL.');
  }

  if (decoded === '/' || decoded === '') decoded = '/index.html';
  if (decoded === '/upload' || decoded === '/upload/') decoded = '/upload.html';
  if (decoded === '/project' || decoded === '/project/') decoded = '/project.html';

  if (decoded.includes('\0')) throw httpError(400, 'Invalid URL.');
  const relative = decoded.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (!isPathInside(PUBLIC_DIR, filePath)) throw httpError(404, 'Not found.');

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw httpError(404, 'Not found.');
  }

  if (stat.isDirectory()) {
    const indexFile = path.join(filePath, 'index.html');
    if (await pathExists(indexFile)) return serveStatic(req, res, `/${path.relative(PUBLIC_DIR, indexFile).replace(/\\/g, '/')}`);
    throw httpError(404, 'Not found.');
  }
  if (!stat.isFile()) throw httpError(404, 'Not found.');

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME_TYPES.get(ext) || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache'
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

async function handleRequest(req, res) {
  applySecurityHeaders(res);
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/health') {
    if (method !== 'GET') throw httpError(405, 'Method not allowed.');
    sendJson(res, 200, { ok: true, service: 'curioniz-stem-dashboard' });
    return;
  }

  if (pathname === '/api/projects') {
    if (method === 'GET') return handleProjectsList(res);
    if (method === 'POST') return handleUpload(req, res);
    throw httpError(405, 'Method not allowed.');
  }

  if (pathname === '/api/projects/upload') {
    if (method !== 'POST') throw httpError(405, 'Method not allowed.');
    return handleUpload(req, res);
  }

  if (pathname === '/api/compile') {
    if (method !== 'POST') throw httpError(405, 'Method not allowed.');
    return handleCompile(req, res);
  }

  if (pathname === '/api/samples/project.yaml') {
    if (method !== 'GET') throw httpError(405, 'Method not allowed.');
    return handleSample(res, 'project.yaml');
  }

  if (pathname === '/api/samples/wiring.csv') {
    if (method !== 'GET') throw httpError(405, 'Method not allowed.');
    return handleSample(res, 'wiring.csv');
  }

  const projectFileMatch = /^\/api\/projects\/([^/]+)\/files\/(.+)$/.exec(pathname);
  if (projectFileMatch) {
    if (method !== 'GET') throw httpError(405, 'Method not allowed.');
    const id = decodeURIComponent(projectFileMatch[1]);
    const relativePath = decodeURIComponent(projectFileMatch[2]);
    return handleProjectFile(res, id, relativePath, url.searchParams.get('download') === '1');
  }

  const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
  if (projectMatch) {
    if (method === 'GET') {
      const id = decodeURIComponent(projectMatch[1]);
      return handleProjectDetail(res, id);
    }
    if (method === 'DELETE') {
      return handleDeleteProject(req, res, projectMatch[1]);
    }
    throw httpError(405, 'Method not allowed.');
  }

  if (pathname.startsWith('/api/')) {
    throw httpError(404, 'API route not found.');
  }

  if (method !== 'GET' && method !== 'HEAD') {
    throw httpError(405, 'Method not allowed.');
  }

  return serveStatic(req, res, pathname);
}

/* ------------------------------------------------------------------ */
/* Server bootstrap                                                    */
/* ------------------------------------------------------------------ */

async function main() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });

  // If the index is corrupt, preserve it and start clean rather than crashing forever.
  try {
    await readIndex();
  } catch (err) {
    console.error(`Project index could not be read: ${err.message}`);
    if (await pathExists(PROJECTS_FILE)) {
      const backup = `${PROJECTS_FILE}.corrupt-${Date.now()}`;
      await fsp.rename(PROJECTS_FILE, backup).catch(() => {});
      console.error(`Moved the unreadable index to ${backup}`);
    }
    await writeIndex(emptyIndex());
  }

  await ensureSeedProject();
  await logArduinoLibraryStatus();

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error(err);
      sendJson(res, status, {
        ok: false,
        error: err instanceof HttpError ? err.message : 'The server could not complete this request.',
        ...(err && err.extra ? err.extra : {})
      });
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the other server or set CURIONIZ_PORT.`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  });

  server.listen(PORT, HOST, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : PORT;
    console.log('');
    console.log('  Curioniz STEM Project Dashboard');
    console.log(`  Local:   http://localhost:${actualPort}`);
    console.log(`  Host:    ${HOST}:${actualPort}`);
    console.log('  Offline: no AI services, no API keys, no npm dependencies.');
    console.log('');
    console.log(`CURIONIZ_LISTENING ${actualPort}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Only start the HTTP server when this file is run directly (`node server.js`).
// Importing the helpers for tests must not bind a port.
const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectRun) {
  main().catch((err) => {
    console.error('Server failed to start:', err);
    process.exitCode = 1;
  });
}
