/**
 * Curioniz STEM Dashboard verification suite.
 *
 * Runs the real server with throwaway data/upload folders, then exercises the
 * project API, sample downloads, compile endpoint, upload validation, and a
 * full valid upload.
 *
 * Usage: npm run verify   (or: node tests/verify.mjs)
 */

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const results = [];
let failures = 0;

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    results.push({ name, ok: false, error });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${String(error && error.message ? error.message : error).split('\n').join('\n        ')}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

/* ------------------------------------------------------------------ */
/* Server bootstrap                                                    */
/* ------------------------------------------------------------------ */

const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'curioniz-verify-'));
const uploadsDir = path.join(tempRoot, 'uploads');

const server = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    STORAGE_DIR: tempRoot,
    PORT: '0',
    HOST: '127.0.0.1',
    STAFF_PASSWORD: ''
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true
});

let serverStdout = '';
let serverStderr = '';
server.stdout.on('data', (chunk) => {
  serverStdout += chunk.toString('utf8');
});
server.stderr.on('data', (chunk) => {
  serverStderr += chunk.toString('utf8');
});

function waitForServer(timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = /CURIONIZ_LISTENING (\d+)/.exec(serverStdout);
      if (match) {
        clearInterval(timer);
        resolve(Number(match[1]));
      } else if (server.exitCode !== null) {
        clearInterval(timer);
        reject(new Error(`Server exited early (code ${server.exitCode}).\n${serverStdout}\n${serverStderr}`));
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Server did not start within ${timeoutMs} ms.\n${serverStdout}\n${serverStderr}`));
      }
    }, 120);
  });
}

let base = '';
let port = 0;

try {
  port = await waitForServer();
  base = `http://127.0.0.1:${port}`;
  console.log(`Server listening on ${base}`);
} catch (error) {
  console.error(error.message);
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(1);
}

async function request(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, options);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { response, text, json };
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const SIX_COLUMNS = 'device,board_pin,device_pin,signal,voltage,why';

function projectYaml(overrides = {}) {
  const name = overrides.name ?? 'Test Project';
  const level = overrides.level ?? 'Beginner';
  const time = overrides.time ?? '45 minutes';
  return [
    `name: ${name}`,
    `level: ${level}`,
    `time: ${time}`,
    'related_topics:',
    '  - Arduino Uno',
    '  - Sensors',
    'safety_note: Keep the board dry and disconnect USB before rewiring.',
    'parts:',
    '  - Arduino Uno R3',
    '  - LED',
    '  - 220 ohm resistor',
    ''
  ].join('\n');
}

function wiringCsv(overrides = {}) {
  const header = overrides.header ?? SIX_COLUMNS;
  const row =
    overrides.row ??
    'LED,13,Anode,Digital signal,5V logic,"Pin 13 drives the LED through a 220 ohm resistor."';
  return `${header}\n${row}\n`;
}

function blinkCode() {
  return [
    'void setup() {',
    '  pinMode(LED_BUILTIN, OUTPUT);',
    '}',
    '',
    'void loop() {',
    '  digitalWrite(LED_BUILTIN, HIGH);',
    '  delay(500);',
    '  digitalWrite(LED_BUILTIN, LOW);',
    '  delay(500);',
    '}',
    ''
  ].join('\n');
}

function textBlob(content) {
  return new Blob([content], { type: 'text/plain' });
}

/**
 * Upload a set of { path, content } entries as multipart/form-data.
 * relativePaths can be overridden to simulate malformed uploads.
 */
async function uploadFiles(
  files,
  { paths, filesFirst = false, endpoint = '/api/projects', password = null } = {}
) {
  const form = new FormData();
  const relativePaths = paths ?? files.map((file) => file.path);
  const pathsPart = JSON.stringify(relativePaths);

  const appendFiles = () => {
    for (const file of files) {
      form.append('files', textBlob(file.content), file.name ?? path.basename(file.path));
    }
  };

  if (filesFirst) {
    appendFiles();
    form.append('relativePaths', pathsPart);
  } else {
    form.append('relativePaths', pathsPart);
    appendFiles();
  }

  const options = { method: 'POST', body: form };
  if (password !== null) options.headers = { 'x-staff-password': password };

  return request(endpoint, options);
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

section('Static pages and health');

await check('GET / serves the dashboard HTML', async () => {
  const { response, text } = await request('/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  assert.match(text, /Curioniz STEM Dashboard/);
  assert.match(text, /STEM Project Dashboard/);
});

await check('GET /upload serves the staff upload page', async () => {
  const { response, text } = await request('/upload');
  assert.equal(response.status, 200);
  assert.match(text, /What Staff Need to Include/);
});

await check('GET /api/health reports ok', async () => {
  const { response, json } = await request('/api/health');
  assert.equal(response.status, 200);
  assert.equal(json.ok, true);
});

section('Seeded project from uploaded files');

await check('GET /api/projects lists the seeded project', async () => {
  const { response, json } = await request('/api/projects');
  assert.equal(response.status, 200);
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.projects));
  const seed = json.projects.find((project) => project.id === 'temperature-humidity-logger');
  assert.ok(seed, 'seeded project is missing from the list');
  assert.equal(seed.name, 'Temperature and Humidity Logger');
  assert.equal(seed.level, 'Intermediate');
  assert.equal(seed.time, '90 minutes');
  assert.ok(seed.related_topics.includes('DHT11'));
});

await check('GET /api/projects/:id returns pins and code from the files', async () => {
  const { response, json } = await request('/api/projects/temperature-humidity-logger');
  assert.equal(response.status, 200);
  const project = json.project;

  assert.equal(project.name, 'Temperature and Humidity Logger');
  assert.equal(project.level, 'Intermediate');
  assert.equal(project.time, '90 minutes');
  assert.ok(project.safety_note.length > 0);
  assert.ok(Array.isArray(project.parts) && project.parts.length >= 3);

  assert.equal(project.wiring.length, 3);
  for (const row of project.wiring) {
    for (const column of ['device', 'board_pin', 'device_pin', 'signal', 'voltage', 'why']) {
      assert.ok(row[column] && row[column].length > 0, `wiring row is missing ${column}`);
    }
  }
  assert.deepEqual(
    project.wiring.map((row) => row.board_pin).sort(),
    ['2', '5V', 'GND']
  );

  assert.equal(project.inoFiles.length, 1);
  assert.match(project.inoFiles[0].code, /DHT_PIN\s*=\s*2/);
  assert.match(project.inoFiles[0].code, /Serial\.begin\(9600\)/);
  assert.equal(project.hasDiagramJson, true);
});

await check('Seeded project can be downloaded file by file', async () => {
  const { response, text } = await request('/api/projects/temperature-humidity-logger/files/wiring.csv');
  assert.equal(response.status, 200);
  assert.match(text, /^device,board_pin,device_pin,signal,voltage,why/);

  const diagram = await request('/api/projects/temperature-humidity-logger/files/diagram.json');
  assert.equal(diagram.response.status, 200);
  assert.equal(diagram.json.schema, 'curioniz.diagram/1');
});

await check('Project file route rejects path traversal', async () => {
  const { response } = await request(
    '/api/projects/temperature-humidity-logger/files/..%2F..%2Fdata%2Fprojects.json'
  );
  assert.equal(response.status, 404);
});

await check('Unknown project returns 404', async () => {
  const { response } = await request('/api/projects/does-not-exist');
  assert.equal(response.status, 404);
});

section('Sample downloads');

await check('Sample project.yaml downloads', async () => {
  const { response, text } = await request('/api/samples/project.yaml');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition') || '', /attachment/);
  assert.match(text, /^name:\s+Temperature and Humidity Logger/m);
});

await check('Sample wiring.csv downloads with all 6 columns', async () => {
  const { response, text } = await request('/api/samples/wiring.csv');
  assert.equal(response.status, 200);
  assert.equal(text.trim().split(/\r?\n/)[0], 'device,board_pin,device_pin,signal,voltage,why');
});

section('Compile endpoint');

await check('Compile rejects invalid JSON', async () => {
  const { response, json } = await request('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json'
  });
  assert.equal(response.status, 400);
  assert.equal(json.ok, false);
});

await check('Compile rejects an empty code string', async () => {
  const { response, json } = await request('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '   ' })
  });
  assert.equal(response.status, 400);
  assert.equal(json.ok, false);
});

await check('Compile rejects an invalid board FQBN', async () => {
  const { response, json } = await request('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: blinkCode(), board: 'arduino avr uno; rm -rf /' })
  });
  assert.equal(response.status, 400);
  assert.equal(json.ok, false);
  assert.match(json.error, /board/i);
});

await check('Compile Blink with the default board', async () => {
  const { response, json } = await request('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: blinkCode() })
  });

  if (response.status === 200) {
    assert.equal(json.ok, true);
    assert.equal(typeof json.hex, 'string');
    assert.match(json.hex, /^:[0-9A-F]{2}/i);
    assert.match(json.hex, /\n:00000001FF/);
    console.log('        arduino-cli is installed: compiled Blink to Intel HEX.');
    return;
  }

  assert.equal(response.status, 400);
  assert.equal(json.ok, false);
  assert.match(json.error, /arduino-cli/i);
  console.log('        arduino-cli is not installed; received the expected 400 error.');
});

section('Upload validation');

const baseFiles = () => [
  { path: 'project.yaml', content: projectYaml() },
  { path: 'wiring.csv', content: wiringCsv() },
  { path: 'blink.ino', content: blinkCode() }
];

await check('Upload rejects a disallowed .js file', async () => {
  const files = [...baseFiles(), { path: 'script.js', content: 'console.log(1);' }];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /not allowed/);
});

await check('Upload rejects a missing "level" field', async () => {
  const files = baseFiles();
  files[0].content = projectYaml().replace(/^level:.*\n/m, '');
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /level/);
});

await check('Upload rejects a missing "time" field', async () => {
  const files = baseFiles();
  files[0].content = projectYaml().replace(/^time:.*\n/m, '');
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /time/);
});

await check('Upload rejects a missing wiring column', async () => {
  const files = baseFiles();
  files[1].content = wiringCsv({
    header: 'device,board_pin,device_pin,signal,voltage,reason'
  });
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /"why" column/);
});

await check('Upload rejects a wiring row with an empty why', async () => {
  const files = baseFiles();
  files[1].content = wiringCsv({
    row: 'LED,13,Anode,Digital signal,5V logic,'
  });
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /why/);
});

await check('Upload rejects "..\\evil.csv" style paths', async () => {
  const files = [...baseFiles(), { path: 'evil.csv', content: 'a,b\n1,2\n' }];
  const { response, json } = await uploadFiles(files, {
    paths: ['project.yaml', 'wiring.csv', 'blink.ino', '..\\evil.csv']
  });
  assert.equal(response.status, 400);
  assert.match(json.error, /must not contain "\.\."/);
});

await check('Upload rejects absolute paths', async () => {
  const files = [...baseFiles(), { path: 'evil.csv', content: 'a,b\n1,2\n' }];
  const { response, json } = await uploadFiles(files, {
    paths: ['project.yaml', 'wiring.csv', 'blink.ino', '/etc/evil.csv']
  });
  assert.equal(response.status, 400);
  assert.match(json.error, /Absolute paths/);
});

await check('Upload rejects drive-letter paths', async () => {
  const files = [...baseFiles(), { path: 'evil.csv', content: 'a,b\n1,2\n' }];
  const { response, json } = await uploadFiles(files, {
    paths: ['project.yaml', 'wiring.csv', 'blink.ino', 'C:\\temp\\evil.csv']
  });
  assert.equal(response.status, 400);
  assert.match(json.error, /drive|Absolute/i);
});

await check('Upload rejects relativePaths sent after the files', async () => {
  const { response, json } = await uploadFiles(baseFiles(), { filesFirst: true });
  assert.equal(response.status, 400);
  assert.match(json.error, /before the files/);
});

await check('Upload rejects a relativePaths count mismatch', async () => {
  const { response, json } = await uploadFiles(baseFiles(), {
    paths: ['project.yaml', 'wiring.csv']
  });
  assert.equal(response.status, 400);
  assert.match(json.error, /does not match/);
});

await check('Upload rejects a file larger than 1 MB', async () => {
  const files = [
    ...baseFiles(),
    { path: 'notes.md', content: 'x'.repeat(1 * 1024 * 1024 + 20) }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /1 MB/);
});

await check('Upload rejects a folder without wiring.csv', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /wiring\.csv is required/);
});

section('Valid upload');

let uploadedId = null;

await check('Valid project folder uploads and is indexed', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'LED Blink Basics' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() },
    { path: 'notes/readme.md', content: '# LED Blink Basics\n' }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 201);
  assert.equal(json.ok, true);
  assert.ok(json.project && json.project.id);
  uploadedId = json.project.id;
  assert.equal(uploadedId, 'led-blink-basics');
  assert.equal(json.project.name, 'LED Blink Basics');
  assert.equal(json.project.fileCount, 4);

  const detail = await request(`/api/projects/${uploadedId}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.json.project.files.length, 4);
  assert.equal(detail.json.project.inoFiles[0].code, blinkCode());
  assert.equal(detail.json.project.hasDiagramJson, false);
  assert.equal(detail.json.project.simulation_url, null);

  const onDisk = await fsp.readFile(
    path.join(uploadsDir, uploadedId, 'notes', 'readme.md'),
    'utf8'
  );
  assert.equal(onDisk, '# LED Blink Basics\n');
});

await check('Uploaded project appears in the dashboard list', async () => {
  const { json } = await request('/api/projects');
  const found = json.projects.find((project) => project.id === uploadedId);
  assert.ok(found, 'uploaded project is missing from /api/projects');
  assert.equal(found.level, 'Beginner');
});

await check('A second upload with the same name gets a unique id', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'LED Blink Basics' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 201);
  assert.equal(json.project.id, 'led-blink-basics-2');
});

await check('Upload endpoint /api/projects/upload works when no password is set', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'Alias Route Check' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files, { endpoint: '/api/projects/upload' });
  assert.equal(response.status, 201);
  assert.equal(json.project.id, 'alias-route-check');
});

section('Staff password protection');

await check('STAFF_PASSWORD requires a matching x-staff-password header', async () => {
  const passwordRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'curioniz-verify-pw-'));
  const passwordServer = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      STORAGE_DIR: passwordRoot,
      PORT: '0',
      HOST: '127.0.0.1',
      STAFF_PASSWORD: 'classroom-secret'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let passwordStdout = '';
  passwordServer.stdout.on('data', (chunk) => {
    passwordStdout += chunk.toString('utf8');
  });
  passwordServer.stderr.on('data', () => {});

  try {
    const passwordPort = await new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const match = /CURIONIZ_LISTENING (\d+)/.exec(passwordStdout);
        if (match) {
          clearInterval(timer);
          resolve(Number(match[1]));
        } else if (passwordServer.exitCode !== null) {
          clearInterval(timer);
          reject(new Error('Password-protected server exited early.'));
        } else if (Date.now() - started > 20000) {
          clearInterval(timer);
          reject(new Error('Password-protected server did not start in time.'));
        }
      }, 120);
    });

    const passwordBase = `http://127.0.0.1:${passwordPort}`;
    const files = baseFiles();

    const postPasswordUpload = async (password) => {
      const form = new FormData();
      form.append('relativePaths', JSON.stringify(files.map((file) => file.path)));
      for (const file of files) {
        form.append('files', textBlob(file.content), file.name ?? path.basename(file.path));
      }
      const options = { method: 'POST', body: form };
      if (password !== null) options.headers = { 'x-staff-password': password };
      const response = await fetch(`${passwordBase}/api/projects/upload`, options);
      return { status: response.status, json: await response.json() };
    };

    const missing = await postPasswordUpload(null);
    assert.equal(missing.status, 401);
    assert.match(missing.json.error, /password/i);

    const wrong = await postPasswordUpload('not-the-password');
    assert.equal(wrong.status, 401);

    const correct = await postPasswordUpload('classroom-secret');
    assert.equal(correct.status, 201);
    assert.equal(correct.json.ok, true);

    const list = await fetch(`${passwordBase}/api/projects`);
    assert.equal(list.status, 200);
  } finally {
    passwordServer.kill();
    await new Promise((resolve) => {
      if (passwordServer.exitCode !== null) return resolve();
      const timer = setTimeout(resolve, 3000);
      passwordServer.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await fsp.rm(passwordRoot, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* Teardown + summary                                                  */
/* ------------------------------------------------------------------ */

server.kill();
await new Promise((resolve) => {
  if (server.exitCode !== null) return resolve();
  const timer = setTimeout(resolve, 3000);
  server.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
});

await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});

console.log('');
console.log('------------------------------------------------------------');
if (failures === 0) {
  console.log(`All ${results.length} checks passed.`);
  process.exit(0);
} else {
  console.log(`${failures} of ${results.length} checks failed.`);
  if (serverStderr.trim()) {
    console.log('\nServer stderr:');
    console.log(serverStderr.trim());
  }
  process.exit(1);
}
