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
import { arduinoLibrariesDir, buildArduinoCompileArgs } from '../server.js';
import { parsePlotValues } from '../public/js/serial.js';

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

function getSetCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie();
  }
  const raw = response.headers.get('set-cookie');
  if (!raw) return [];
  return raw
    .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Find a Set-Cookie entry, returning its Cookie-header pair and attributes. */
function findCookie(response, name) {
  for (const setCookie of getSetCookies(response)) {
    const [pair, ...attributes] = setCookie.split(';').map((part) => part.trim());
    if (!pair.startsWith(`${name}=`)) continue;
    return {
      header: setCookie,
      pair,
      value: pair.slice(name.length + 1),
      attributes
    };
  }
  return null;
}

function pngDimensions(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) {
    throw new Error('File does not start with a PNG signature.');
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const SIX_COLUMNS = 'device,board_pin,device_pin,signal,voltage,why';

function projectYaml(overrides = {}) {
  const name = overrides.name ?? 'Test Project';
  const level = overrides.level ?? 'Beginner';
  const time = overrides.time ?? '45 minutes';
  const lines = [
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
    '  - 220 ohm resistor'
  ];
  if (overrides.control !== undefined) {
    lines.splice(3, 0, `control: ${overrides.control}`);
  }
  lines.push('');
  return lines.join('\n');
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

section('Desktop PWA assets');

await check('GET /manifest.json describes an installable Curioniz app', async () => {
  const { response, json } = await request('/manifest.json');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /application\/json/);
  assert.equal(json.name, 'Curioniz STEM Dashboard');
  assert.equal(json.short_name, 'Curioniz');
  assert.equal(json.display, 'standalone');
  assert.equal(json.start_url, '/');
  assert.equal(json.theme_color, '#7c3aed');
  assert.equal(json.background_color, '#ffffff');

  assert.ok(Array.isArray(json.icons));
  const icons192 = json.icons.filter((icon) => icon.sizes === '192x192');
  const icons512 = json.icons.filter((icon) => icon.sizes === '512x512');
  assert.ok(icons192.length >= 1, 'manifest needs a 192x192 icon');
  assert.ok(icons512.length >= 1, 'manifest needs a 512x512 icon');
  assert.ok(icons192.some((icon) => icon.src === '/icons/icon-192.png' && icon.type === 'image/png'));
  assert.ok(icons512.some((icon) => icon.src === '/icons/icon-512.png' && icon.type === 'image/png'));
  assert.ok(json.icons.some((icon) => String(icon.purpose || '').includes('any')));
  assert.ok(json.icons.some((icon) => String(icon.purpose || '').includes('maskable')));
});

await check('PWA icons are square 192x192 and 512x512 PNGs', async () => {
  for (const [pathname, size] of [
    ['/icons/icon-192.png', 192],
    ['/icons/icon-512.png', 512]
  ]) {
    const response = await fetch(`${base}${pathname}`);
    assert.equal(response.status, 200, `${pathname} should return 200`);
    assert.match(response.headers.get('content-type') || '', /image\/png/);
    const bytes = Buffer.from(await response.arrayBuffer());
    const dims = pngDimensions(bytes);
    assert.equal(dims.width, size, `${pathname} width`);
    assert.equal(dims.height, size, `${pathname} height`);
  }
});

await check('GET /sw.js is a safe network-first service worker for pages and APIs', async () => {
  const { response, text } = await request('/sw.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  assert.match(text, /addEventListener\('fetch'/);
  assert.match(text, /request\.mode === 'navigate'/);
  assert.match(text, /pathname\.startsWith\('\/api\/'\)/);
  assert.match(text, /\.html/);
  assert.doesNotMatch(text, /CORE_ASSETS\s*=\s*\[[^\]]*\.html/s);
  assert.doesNotMatch(text, /CORE_ASSETS\s*=\s*\[[^\]]*\/api\//s);
});

await check('Dashboard, upload, and project pages link the manifest, theme color, icons, and install button', async () => {
  for (const pathname of ['/', '/upload', '/project.html']) {
    const { response, text } = await request(pathname);
    assert.equal(response.status, 200, `${pathname} should return 200`);
    assert.match(text, /<link rel="manifest" href="\/manifest\.json">/, `${pathname} manifest`);
    assert.match(text, /<meta name="theme-color" content="#7c3aed">/, `${pathname} theme-color`);
    assert.match(text, /href="\/icons\/icon-192\.png"/, `${pathname} 192 icon`);
    assert.match(text, /href="\/icons\/icon-512\.png"/, `${pathname} 512 icon`);
    assert.match(text, /id="install-app"[^>]*hidden/, `${pathname} install button`);
    assert.match(text, /src="\/js\/pwa\.js"/, `${pathname} PWA script`);
  }
});

section('Car Control (Web Bluetooth)');

await check('GET /control serves the offline Car Control panel with PWA tags and no external CDNs', async () => {
  for (const pathname of ['/control', '/control/']) {
    const { response, text } = await request(pathname);
    assert.equal(response.status, 200, `${pathname} should return 200`);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    assert.match(text, /id="ble-control-page"/);
    assert.match(text, /id="ble-connect"[^>]*>Connect Car</);
    assert.match(text, /id="ble-status-pill"[^>]*>Disconnected</);
    assert.match(text, /id="ble-unsupported"[^>]*hidden/);
    assert.match(text, /id="ble-dpad"/);
    assert.match(text, /id="ble-stop"/);
    assert.match(text, /id="ble-log"/);
    assert.match(text, /id="ble-led-toggle"/);
    assert.match(text, /id="ble-horn"/);
    assert.match(text, /src="\/js\/ble-control\.js"/);
    assert.match(text, /href="\/css\/ble-control\.css"/);
    assert.match(text, /<link rel="manifest" href="\/manifest\.json">/);
    assert.match(text, /<meta name="theme-color" content="#7c3aed">/);
    assert.match(text, /id="install-app"[^>]*hidden/);
    assert.match(text, /src="\/js\/pwa\.js"/);
    assert.doesNotMatch(text, /(?:src|href)=["']https?:\/\//i);
  }
});

await check('Car Control UI includes the D-Pad, stop, speed, LED/horn controls and NUS UUIDs', async () => {
  const { text } = await request('/control');
  for (const command of ['F', 'B', 'L', 'R', 'S']) {
    assert.match(text, new RegExp(`data-command="${command}"`), `missing ${command} control`);
  }
  for (const command of ['V1', 'V2', 'V3']) {
    assert.match(text, new RegExp(`data-command="${command}"`), `missing ${command} control`);
  }
  assert.match(text, /Slow/);
  assert.match(text, /Medium/);
  assert.match(text, /Fast/);
  assert.match(text, /6e400001-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /6e400002-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /6e400003-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /H1/);
  assert.match(text, /H0/);
  assert.match(text, /Horn/);
  assert.match(text, /Web Bluetooth is not available in this browser/);
});

await check('Car Control page is linked from the header navigation on every page', async () => {
  for (const pathname of ['/', '/project.html', '/upload', '/control']) {
    const { response, text } = await request(pathname);
    assert.equal(response.status, 200, `${pathname} should return 200`);
    assert.match(text, /class="nav-link[^"]*" href="\/control"[^>]*>Car Control<\/a>/, `${pathname} nav link`);
  }
});

await check('ble-control.js uses Web Bluetooth, NUS characteristics, safety release and has no external URLs', async () => {
  const { response, text } = await request('/js/ble-control.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  assert.match(text, /6e400001-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /6e400002-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /6e400003-b5a3-f393-e0a9-e50e24dcca9e/);
  assert.match(text, /navigator\.bluetooth/);
  assert.match(text, /requestDevice/);
  assert.match(text, /getPrimaryService/);
  assert.match(text, /getCharacteristic/);
  assert.match(text, /startNotifications/);
  assert.match(text, /characteristicvaluechanged/);
  assert.match(text, /pointerdown/);
  assert.match(text, /pointerup/);
  assert.match(text, /pointercancel/);
  assert.match(text, /lostpointercapture/);
  assert.match(text, /D-Pad release safety/);
  assert.match(text, /'S'/);
  assert.match(text, /V1/);
  assert.match(text, /V2/);
  assert.match(text, /V3/);
  assert.match(text, /H1/);
  assert.match(text, /H0/);
  assert.match(text, /K/);
  assert.doesNotMatch(text, /https?:\/\//i);
});

await check('Car Control stylesheet serves Curioniz purple/amber styling and service worker caches the control shell', async () => {
  const css = await request('/css/ble-control.css');
  assert.equal(css.response.status, 200);
  assert.match(css.response.headers.get('content-type') || '', /text\/css/);
  assert.match(css.text, /\.ble-status-pill/);
  assert.match(css.text, /\.ble-dpad/);
  assert.match(css.text, /\.ble-stop-btn/);
  assert.match(css.text, /\.ble-log/);
  assert.match(css.text, /var\(--purple\)/);
  assert.match(css.text, /var\(--amber\)/);

  const sw = await request('/sw.js');
  assert.equal(sw.response.status, 200);
  const core = sw.text.match(/CORE_ASSETS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(core, 'service worker should define CORE_ASSETS');
  assert.match(core[1], /'\/control'/);
  assert.match(core[1], /'\/js\/ble-control\.js'/);
  assert.match(core[1], /'\/css\/ble-control\.css'/);
  assert.match(core[1], /'\/css\/styles\.css'/);
  assert.match(sw.text, /isControlPage/);
  assert.match(sw.text, /cache\.match\('\/control'\)/);
});

section('Arduino library detection');

await check('Libraries folder follows ARDUINO_DIRECTORIES_USER with a /root/Arduino default', async () => {
  assert.equal(
    arduinoLibrariesDir({ ARDUINO_DIRECTORIES_USER: '/custom/Arduino' }),
    path.join('/custom/Arduino', 'libraries')
  );
  assert.equal(arduinoLibrariesDir({}), path.join('/root/Arduino', 'libraries'));
  assert.equal(
    arduinoLibrariesDir({ ARDUINO_DIRECTORIES_USER: '' }),
    path.join('/root/Arduino', 'libraries')
  );
});

await check('Compile args add --libraries only when the libraries folder is supplied', async () => {
  const withLibraries = buildArduinoCompileArgs({
    board: 'arduino:avr:uno',
    outputDir: '/tmp/out',
    sketchDir: '/tmp/sketch',
    librariesDir: '/root/Arduino/libraries'
  });
  assert.deepEqual(withLibraries, [
    'compile',
    '--fqbn',
    'arduino:avr:uno',
    '--libraries',
    '/root/Arduino/libraries',
    '--output-dir',
    '/tmp/out',
    '/tmp/sketch'
  ]);

  const withoutLibraries = buildArduinoCompileArgs({
    board: 'arduino:avr:uno',
    outputDir: '/tmp/out',
    sketchDir: '/tmp/sketch'
  });
  assert.equal(withoutLibraries.includes('--libraries'), false);
  assert.deepEqual(withoutLibraries, [
    'compile',
    '--fqbn',
    'arduino:avr:uno',
    '--output-dir',
    '/tmp/out',
    '/tmp/sketch'
  ]);
});

await check('Server startup logs the Arduino libraries folder status', async () => {
  assert.match(serverStdout, /Arduino libraries: .+ (found|not found)/);
});

await check('Serial Plotter parser reads single numbers and comma-separated values', async () => {
  assert.deepEqual(parsePlotValues('512'), [512]);
  assert.deepEqual(parsePlotValues('24.5, 60'), [24.5, 60]);
  assert.deepEqual(parsePlotValues('Temp: 24.5, Humidity: 60, Light: 310'), [24.5, 60, 310]);
  assert.deepEqual(parsePlotValues('1 2 3'), [1, 2, 3]);
  assert.deepEqual(parsePlotValues('-12.5; 0; 3.25'), [-12.5, 0, 3.25]);
  assert.deepEqual(parsePlotValues('D6: 512'), [512]);
  assert.deepEqual(parsePlotValues('no numbers here'), []);
  assert.deepEqual(parsePlotValues(''), []);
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
  assert.equal(project.control, null);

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
  assert.equal(detail.json.project.control, null);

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

section('Optional doubts files');

await check('Project detail extracts doubts.json and doubts.txt for Doubts & Hints', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'Doubts Extraction Check' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() },
    {
      path: 'doubts.json',
      content: JSON.stringify([
        {
          keywords: ['battery', 'power'],
          question: 'Can I use a battery?',
          answer: 'Use a 9V battery on VIN, never on a signal pin.'
        }
      ])
    },
    {
      path: 'doubts.txt',
      content: 'Q: [buzzer] Why is my buzzer quiet?\nA: Check the piezo polarity and the series resistor.\n'
    }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 201);
  assert.equal(json.project.id, 'doubts-extraction-check');

  const detail = await request('/api/projects/doubts-extraction-check');
  assert.equal(detail.response.status, 200);
  const doubts = detail.json.project.doubts;
  assert.ok(Array.isArray(doubts));
  assert.equal(doubts.length, 2);
  assert.ok(
    doubts.some((entry) => /9V battery on VIN/.test(entry.answer) && entry.keywords.includes('battery'))
  );
  assert.ok(
    doubts.some((entry) => /buzzer quiet/i.test(entry.question) && /piezo polarity/.test(entry.answer))
  );
  assert.deepEqual(detail.json.project.doubtsFiles.slice().sort(), ['doubts.json', 'doubts.txt']);
});

section('Project-aware Car Control');

await check('Project with control: ble-car exposes control in the API without changing Uno compile behavior', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'ESP32 BLE Car', control: 'ble-car' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 201);
  assert.equal(json.ok, true);
  assert.equal(json.project.id, 'esp32-ble-car');
  assert.equal(json.project.control, 'ble-car');

  const detail = await request('/api/projects/esp32-ble-car');
  assert.equal(detail.response.status, 200);
  assert.equal(detail.json.project.control, 'ble-car');
  assert.equal(detail.json.project.name, 'ESP32 BLE Car');
  assert.equal(detail.json.project.inoFiles.length, 1);

  const list = await request('/api/projects');
  const listed = list.json.projects.find((project) => project.id === 'esp32-ble-car');
  assert.ok(listed, 'control project is missing from /api/projects');
  assert.equal(listed.control, 'ble-car');

  const controlPage = await request('/control?project=esp32-ble-car');
  assert.equal(controlPage.response.status, 200);
  assert.match(controlPage.text, /id="ble-control-page"/);
  assert.match(controlPage.text, /id="ble-project-context"/);
});

await check('Projects without control stay control-free and default to null', async () => {
  const detail = await request(`/api/projects/${uploadedId}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.json.project.control, null);

  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'Plain Uno Project' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 201);
  assert.equal(json.project.control, null);
  const plainDetail = await request(`/api/projects/${json.project.id}`);
  assert.equal(plainDetail.json.project.control, null);
});

await check('Invalid control values are rejected with a clear project.yaml error', async () => {
  const files = [
    { path: 'project.yaml', content: projectYaml({ name: 'Bad Control Project', control: 'ble car!' }) },
    { path: 'wiring.csv', content: wiringCsv() },
    { path: 'blink.ino', content: blinkCode() }
  ];
  const { response, json } = await uploadFiles(files);
  assert.equal(response.status, 400);
  assert.match(json.error, /control/i);
});

await check('Project page renders a hidden Web Bluetooth card below the Mini-IDE for control projects', async () => {
  const page = await request('/project.html');
  assert.equal(page.response.status, 200);
  const html = page.text;
  assert.match(html, /<section class="card car-control-card" id="project-control-card"[^>]*hidden>/);
  assert.match(html, /Control This Car \(Web Bluetooth\)/);
  assert.match(html, /Power on ESP32/);
  assert.match(html, /Tap Connect Car/);
  assert.match(html, /Drive with D-Pad/);
  assert.match(html, /Auto-stops on release/i);
  assert.match(html, /Android Chrome/);
  assert.match(html, /id="project-control-link"[^>]*href="\/control"/);
  assert.ok(html.indexOf('id="ide-card"') < html.indexOf('id="project-control-card"'));
  assert.ok(html.indexOf('id="project-control-card"') < html.indexOf('id="doubts-card"'));

  const script = await request('/js/project.js');
  assert.equal(script.response.status, 200);
  assert.match(script.text, /project\.control === 'ble-car'/);
  assert.match(script.text, /\/control\?project=\$\{encodeURIComponent\(project\.id\)\}/);
  assert.match(script.text, /elements\.controlCard\.hidden = !isBleCar/);

  const css = await request('/css/styles.css');
  assert.match(css.text, /\.car-control-card/);
  assert.match(css.text, /\.car-control-steps/);

  const controlScript = await request('/js/ble-control.js');
  assert.match(controlScript.text, /new URL\(window\.location\.href\)\.searchParams\.get\('project'\)/);
  assert.match(controlScript.text, /\/api\/projects\/\$\{encodeURIComponent\(slug\)\}/);
});

section('Staff delete project');

await check('DELETE rejects malformed and path-traversal project ids', async () => {
  const malformed = await request('/api/projects/bad$id', { method: 'DELETE' });
  assert.equal(malformed.response.status, 400);
  assert.match(malformed.json.error, /invalid project id/i);

  const traversal = await request('/api/projects/..%2F..%2Fdata%2Fprojects.json', {
    method: 'DELETE'
  });
  assert.equal(traversal.response.status, 400);
  assert.match(traversal.json.error, /invalid project id/i);

  // The index must be untouched after rejected deletes.
  const index = await request('/api/projects');
  assert.equal(index.response.status, 200);
  assert.ok(index.json.projects.some((project) => project.id === 'doubts-extraction-check'));
});

await check('DELETE returns 404 for an unknown project', async () => {
  const { response, json } = await request('/api/projects/does-not-exist', {
    method: 'DELETE'
  });
  assert.equal(response.status, 404);
  assert.equal(json.ok, false);
});

await check('DELETE removes the project folder and index entry', async () => {
  const target = 'doubts-extraction-check';
  const deleted = await request(`/api/projects/${target}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200);
  assert.equal(deleted.json.ok, true);
  assert.equal(deleted.json.deleted.id, target);
  assert.equal(deleted.json.deleted.filesRemoved, true);

  const folderExists = await fsp
    .stat(path.join(uploadsDir, target))
    .then(() => true)
    .catch(() => false);
  assert.equal(folderExists, false, 'uploaded project folder should be removed');

  const detail = await request(`/api/projects/${target}`);
  assert.equal(detail.response.status, 404);

  const list = await request('/api/projects');
  assert.ok(!list.json.projects.some((project) => project.id === target));

  const uploads = await fsp.readdir(uploadsDir);
  assert.equal(uploads.includes(target), false);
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
    const protectedId = correct.json.project.id;

    const list = await fetch(`${passwordBase}/api/projects`);
    assert.equal(list.status, 200);

    const deleteUrl = `${passwordBase}/api/projects/${protectedId}`;
    const deleteMissing = await fetch(deleteUrl, { method: 'DELETE' });
    assert.equal(deleteMissing.status, 401);
    const deleteWrong = await fetch(deleteUrl, {
      method: 'DELETE',
      headers: { 'x-staff-password': 'not-the-password' }
    });
    assert.equal(deleteWrong.status, 401);

    // Rejected deletes must not remove the project.
    const stillThere = await fetch(deleteUrl);
    assert.equal(stillThere.status, 200);

    const deleteCorrect = await fetch(deleteUrl, {
      method: 'DELETE',
      headers: { 'x-staff-password': 'classroom-secret' }
    });
    assert.equal(deleteCorrect.status, 200);
    const deleteJson = await deleteCorrect.json();
    assert.equal(deleteJson.ok, true);
    assert.equal(deleteJson.deleted.id, protectedId);

    const afterDelete = await fetch(deleteUrl);
    assert.equal(afterDelete.status, 404);
    const folderExists = await fsp
      .stat(path.join(passwordRoot, 'uploads', protectedId))
      .then(() => true)
      .catch(() => false);
    assert.equal(folderExists, false);

    /* ---------------------------------------------------------------- */
    /* Workshop Access Lock                                             */
    /* ---------------------------------------------------------------- */

    section('Workshop Access Lock');

    const workshopFile = path.join(passwordRoot, 'data', 'workshop.json');
    const readWorkshopFile = async () => JSON.parse(await fsp.readFile(workshopFile, 'utf8'));
    const wsFetch = (pathname, options = {}) => fetch(`${passwordBase}${pathname}`, options);
    const wsPost = (pathname, payload, cookiePair = '') =>
      wsFetch(pathname, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cookiePair ? { Cookie: cookiePair } : {})
        },
        body: JSON.stringify(payload)
      });

    let defaultWorkshop = null;
    let staffPair = '';
    let studentPair = '';
    let closedSessionId = '';
    let unlockedPair = '';
    let afterLockPair = '';

    await check('Workshop lock defaults to open and persists data/workshop.json', async () => {
      defaultWorkshop = await readWorkshopFile();
      assert.equal(defaultWorkshop.open, true);
      assert.equal(defaultWorkshop.expiresAt, null);
      assert.equal(defaultWorkshop.passcode, '');
      assert.match(defaultWorkshop.sessionId, /^[a-f0-9]{16,}$/);

      const openPage = await wsFetch('/');
      assert.equal(openPage.status, 200);
      const html = await openPage.text();
      assert.match(html, /Projects your students can build/);

      const student = findCookie(openPage, 'curioniz_student');
      assert.ok(student, 'open workshop should issue a student cookie');
      assert.ok(student.attributes.includes('HttpOnly'));
      assert.ok(student.attributes.includes('SameSite=Lax'));
      studentPair = student.pair;

      const list = await wsFetch('/api/projects', { headers: { Cookie: studentPair } });
      assert.equal(list.status, 200);
      await list.text();
    });

    await check('Staff sign-in issues an HttpOnly SameSite=Lax staff cookie and rejects wrong passwords', async () => {
      const wrongRes = await wsPost('/api/staff/signin', { password: 'wrong-password' });
      assert.equal(wrongRes.status, 401);
      assert.equal(findCookie(wrongRes, 'curioniz_staff'), null);
      await wrongRes.text();

      const okRes = await wsPost('/api/staff/signin', { password: 'classroom-secret' });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.ok, true);
      assert.equal(okJson.staff, true);
      const staff = findCookie(okRes, 'curioniz_staff');
      assert.ok(staff, 'staff sign-in should set a staff cookie');
      assert.ok(staff.attributes.includes('HttpOnly'));
      assert.ok(staff.attributes.includes('SameSite=Lax'));
      assert.ok(staff.attributes.includes('Path=/'));
      staffPair = staff.pair;

      const noAuth = await wsFetch('/api/workshop/status');
      assert.equal(noAuth.status, 401);
      await noAuth.text();

      const studentAuth = await wsFetch('/api/workshop/status', { headers: { Cookie: studentPair } });
      assert.equal(studentAuth.status, 401);
      await studentAuth.text();

      const status = await wsFetch('/api/workshop/status', { headers: { Cookie: staffPair } });
      assert.equal(status.status, 200);
      const statusJson = await status.json();
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.workshop.open, true);
      assert.equal(statusJson.workshop.sessionId, defaultWorkshop.sessionId);
      assert.equal(statusJson.workshop.staffPasswordRequired, true);

      // A signed-in staff cookie alone protects uploads and deletes.
      const files = baseFiles();
      const form = new FormData();
      form.append('relativePaths', JSON.stringify(files.map((file) => file.path)));
      for (const file of files) {
        form.append('files', textBlob(file.content), file.name ?? path.basename(file.path));
      }
      const cookieUpload = await wsFetch('/api/projects/upload', {
        method: 'POST',
        headers: { Cookie: staffPair },
        body: form
      });
      assert.equal(cookieUpload.status, 201);
      const cookieUploadJson = await cookieUpload.json();
      assert.ok(cookieUploadJson.project && cookieUploadJson.project.id);
      const cookieDelete = await wsFetch(
        `/api/projects/${encodeURIComponent(cookieUploadJson.project.id)}`,
        { method: 'DELETE', headers: { Cookie: staffPair } }
      );
      assert.equal(cookieDelete.status, 200);
      await cookieDelete.text();
    });

    await check('Closing the workshop shows the lock page and returns 403 JSON on protected APIs', async () => {
      const closeRes = await wsPost('/api/workshop/settings', { open: false }, staffPair);
      assert.equal(closeRes.status, 200);
      const closeJson = await closeRes.json();
      assert.equal(closeJson.ok, true);
      assert.equal(closeJson.workshop.open, false);
      assert.notEqual(closeJson.workshop.sessionId, defaultWorkshop.sessionId);
      closedSessionId = closeJson.workshop.sessionId;

      const onDisk = await readWorkshopFile();
      assert.equal(onDisk.open, false);
      assert.equal(onDisk.sessionId, closedSessionId);

      const closedPage = await wsFetch('/');
      assert.equal(closedPage.status, 200);
      assert.match(closedPage.headers.get('content-type') || '', /text\/html/);
      const closedHtml = await closedPage.text();
      assert.match(closedHtml, /Workshop session closed/);
      assert.match(closedHtml, /see you at the next Curioniz lab!/);
      assert.match(closedHtml, /Staff sign in/);
      assert.match(closedHtml, /id="workshop-lock"/);
      assert.match(closedHtml, /rel="manifest" href="\/manifest\.json"/);
      assert.doesNotMatch(closedHtml, /js\/dashboard\.js/);

      const closedProject = await wsFetch('/project.html?id=temperature-humidity-logger');
      assert.equal(closedProject.status, 200);
      assert.match(await closedProject.text(), /Workshop session closed/);

      for (const pathname of ['/api/projects', '/api/projects/temperature-humidity-logger']) {
        const blocked = await wsFetch(pathname, { headers: { Cookie: studentPair } });
        assert.equal(blocked.status, 403, `${pathname} should be locked`);
        const payload = await blocked.json();
        assert.equal(payload.ok, false);
        assert.equal(payload.code, 'WORKSHOP_CLOSED');
      }

      const blockedUpload = await wsFetch('/api/projects', { method: 'POST' });
      assert.equal(blockedUpload.status, 403);
      assert.equal((await blockedUpload.json()).code, 'WORKSHOP_CLOSED');

      const blockedCompile = await wsPost('/api/compile', { code: blinkCode() });
      assert.equal(blockedCompile.status, 403);
      assert.equal((await blockedCompile.json()).code, 'WORKSHOP_CLOSED');

      const blockedFile = await wsFetch('/api/projects/temperature-humidity-logger/files/wiring.csv');
      assert.equal(blockedFile.status, 403);
      await blockedFile.text();

      for (const pathname of [
        '/api/health',
        '/manifest.json',
        '/sw.js',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
        '/logo-curioniz.jpeg',
        '/css/styles.css',
        '/upload'
      ]) {
        const res = await wsFetch(pathname);
        assert.equal(res.status, 200, `${pathname} should stay reachable while locked`);
        await res.text();
      }
      const uploadPage = await (await wsFetch('/upload')).text();
      assert.match(uploadPage, /Workshop Access Control/);

      // Staff always bypass the closed lock.
      const staffHome = await wsFetch('/', { headers: { Cookie: staffPair } });
      assert.equal(staffHome.status, 200);
      const staffHomeHtml = await staffHome.text();
      assert.match(staffHomeHtml, /Projects your students can build/);
      assert.doesNotMatch(staffHomeHtml, /Workshop session closed/);

      const staffList = await wsFetch('/api/projects', { headers: { Cookie: staffPair } });
      assert.equal(staffList.status, 200);
      assert.equal((await staffList.json()).ok, true);

      const staffProject = await wsFetch('/project.html', { headers: { Cookie: staffPair } });
      assert.equal(staffProject.status, 200);
      assert.match(await staffProject.text(), /Arduino Uno Mini-IDE/);

      const headerBypass = await wsFetch('/api/projects', {
        headers: { 'x-staff-password': 'classroom-secret' }
      });
      assert.equal(headerBypass.status, 200);
      assert.equal((await headerBypass.json()).ok, true);
    });

    await check('Reopening the workshop unlocks students with a fresh session-bound cookie', async () => {
      const openRes = await wsPost('/api/workshop/settings', { open: true, expireHours: 0 }, staffPair);
      assert.equal(openRes.status, 200);
      const openJson = await openRes.json();
      assert.equal(openJson.workshop.open, true);
      assert.equal(openJson.workshop.expired, false);
      assert.equal(openJson.workshop.expiresAt, null);
      assert.notEqual(openJson.workshop.sessionId, closedSessionId);

      const fresh = await wsFetch('/');
      assert.equal(fresh.status, 200);
      const html = await fresh.text();
      assert.match(html, /Projects your students can build/);
      const cookie = findCookie(fresh, 'curioniz_student');
      assert.ok(cookie, 'reopened workshop should issue a fresh student cookie');
      assert.ok(cookie.attributes.includes('HttpOnly'));
      assert.ok(cookie.attributes.includes('SameSite=Lax'));
      studentPair = cookie.pair;

      const list = await wsFetch('/api/projects', { headers: { Cookie: studentPair } });
      assert.equal(list.status, 200);
      await list.text();
    });

    await check('Temporary passcode locks new students until they unlock', async () => {
      const saveRes = await wsPost('/api/workshop/settings', { passcode: 'LAB101' }, staffPair);
      assert.equal(saveRes.status, 200);
      const saveJson = await saveRes.json();
      assert.equal(saveJson.workshop.passcodeSet, true);
      assert.equal(saveJson.workshop.passcode, 'LAB101');

      // A student already bound to the current session stays signed in.
      const existing = await wsFetch('/api/projects', { headers: { Cookie: studentPair } });
      assert.equal(existing.status, 200);
      await existing.text();

      const lockedPage = await wsFetch('/');
      assert.equal(lockedPage.status, 200);
      const lockedHtml = await lockedPage.text();
      assert.match(lockedHtml, /Workshop passcode required/);
      assert.match(lockedHtml, /id="lock-passcode-form"/);
      assert.doesNotMatch(lockedHtml, /js\/dashboard\.js/);

      const lockedApi = await wsFetch('/api/projects');
      assert.equal(lockedApi.status, 403);
      assert.equal((await lockedApi.json()).code, 'WORKSHOP_PASSCODE_REQUIRED');

      const lockedProject = await wsFetch('/project.html');
      assert.equal(lockedProject.status, 200);
      assert.match(await lockedProject.text(), /Workshop passcode required/);

      const wrongUnlock = await wsPost('/api/workshop/unlock', { passcode: 'NOPE' });
      assert.equal(wrongUnlock.status, 401);
      assert.equal(findCookie(wrongUnlock, 'curioniz_student'), null);
      await wrongUnlock.text();

      const unlock = await wsPost('/api/workshop/unlock', { passcode: 'LAB101' });
      assert.equal(unlock.status, 200);
      const unlockJson = await unlock.json();
      assert.equal(unlockJson.ok, true);
      assert.equal(unlockJson.workshop.open, true);
      const cookie = findCookie(unlock, 'curioniz_student');
      assert.ok(cookie, 'passcode unlock should issue a student cookie');
      assert.ok(cookie.attributes.includes('HttpOnly'));
      assert.ok(cookie.attributes.includes('SameSite=Lax'));
      unlockedPair = cookie.pair;

      const list = await wsFetch('/api/projects', { headers: { Cookie: unlockedPair } });
      assert.equal(list.status, 200);
      await list.text();

      const home = await wsFetch('/', { headers: { Cookie: unlockedPair } });
      assert.equal(home.status, 200);
      assert.match(await home.text(), /Projects your students can build/);

      // Student cookies cannot control the workshop.
      const studentSettings = await wsPost('/api/workshop/settings', { open: false }, unlockedPair);
      assert.equal(studentSettings.status, 401);
      await studentSettings.text();
      const studentLockAll = await wsPost('/api/workshop/lock-all', {}, unlockedPair);
      assert.equal(studentLockAll.status, 401);
      await studentLockAll.text();
    });

    await check('Lock All rotates sessionId and invalidates existing student cookies', async () => {
      const before = await readWorkshopFile();
      const lockRes = await wsPost('/api/workshop/lock-all', {}, staffPair);
      assert.equal(lockRes.status, 200);
      const lockJson = await lockRes.json();
      assert.equal(lockJson.ok, true);
      assert.notEqual(lockJson.workshop.sessionId, before.sessionId);
      const after = await readWorkshopFile();
      assert.equal(after.sessionId, lockJson.workshop.sessionId);

      for (const pair of [studentPair, unlockedPair]) {
        const blocked = await wsFetch('/api/projects', { headers: { Cookie: pair } });
        assert.equal(blocked.status, 403);
        assert.equal((await blocked.json()).code, 'WORKSHOP_PASSCODE_REQUIRED');

        const page = await wsFetch('/', { headers: { Cookie: pair } });
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Workshop passcode required/);
      }

      const unlock = await wsPost('/api/workshop/unlock', { passcode: 'LAB101' });
      assert.equal(unlock.status, 200);
      const cookie = findCookie(unlock, 'curioniz_student');
      assert.ok(cookie);
      afterLockPair = cookie.pair;

      const list = await wsFetch('/api/projects', { headers: { Cookie: afterLockPair } });
      assert.equal(list.status, 200);
      await list.text();
    });

    await check('Closing the workshop immediately invalidates valid student cookies', async () => {
      const closeRes = await wsPost('/api/workshop/settings', { open: false }, staffPair);
      assert.equal(closeRes.status, 200);
      const closeJson = await closeRes.json();
      assert.equal(closeJson.workshop.open, false);

      const blocked = await wsFetch('/api/projects', { headers: { Cookie: afterLockPair } });
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json()).code, 'WORKSHOP_CLOSED');

      const page = await wsFetch('/', { headers: { Cookie: afterLockPair } });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Workshop session closed/);
      assert.match(html, /see you at the next Curioniz lab!/);
      assert.match(html, /id="lock-passcode-form"/);
    });

    await check('Student passcode can reopen a closed workshop from the lock page', async () => {
      const page = await wsFetch('/');
      const html = await page.text();
      assert.match(html, /Workshop session closed/);
      assert.match(html, /id="lock-passcode-form"/);
      assert.match(html, /Staff sign in/);

      const unlock = await wsPost('/api/workshop/unlock', { passcode: 'LAB101' });
      assert.equal(unlock.status, 200);
      const unlockJson = await unlock.json();
      assert.equal(unlockJson.ok, true);
      assert.equal(unlockJson.workshop.open, true);
      const cookie = findCookie(unlock, 'curioniz_student');
      assert.ok(cookie);
      assert.ok(cookie.attributes.includes('HttpOnly'));

      const home = await wsFetch('/', { headers: { Cookie: cookie.pair } });
      assert.equal(home.status, 200);
      assert.match(await home.text(), /Projects your students can build/);
    });

    await check('Auto-expire timer locks students out while staff keep bypassing', async () => {
      const clearRes = await wsPost('/api/workshop/settings', { passcode: '' }, staffPair);
      assert.equal(clearRes.status, 200);
      await clearRes.text();

      // About 1.4 seconds, so the real timer can expire inside the test.
      const timerRes = await wsPost('/api/workshop/settings', { open: true, expireHours: 0.0004 }, staffPair);
      assert.equal(timerRes.status, 200);
      const timerJson = await timerRes.json();
      assert.equal(timerJson.workshop.open, true);
      assert.equal(timerJson.workshop.expired, false);
      assert.equal(typeof timerJson.workshop.expiresAt, 'number');
      assert.ok(timerJson.workshop.remainingMs > 0);

      const studentHome = await wsFetch('/');
      assert.equal(studentHome.status, 200);
      const studentHtml = await studentHome.text();
      assert.match(studentHtml, /Projects your students can build/);
      const studentCookie = findCookie(studentHome, 'curioniz_student');
      assert.ok(studentCookie, 'open timed workshop should issue a student cookie');
      const timedPair = studentCookie.pair;

      const beforeExpiry = await wsFetch('/api/projects', { headers: { Cookie: timedPair } });
      assert.equal(beforeExpiry.status, 200);
      await beforeExpiry.text();

      await new Promise((resolve) => setTimeout(resolve, 1800));

      const expiredApi = await wsFetch('/api/projects', { headers: { Cookie: timedPair } });
      assert.equal(expiredApi.status, 403);
      assert.equal((await expiredApi.json()).code, 'WORKSHOP_EXPIRED');

      const expiredPage = await wsFetch('/', { headers: { Cookie: timedPair } });
      assert.equal(expiredPage.status, 200);
      const expiredHtml = await expiredPage.text();
      assert.match(expiredHtml, /Workshop session closed/);
      assert.match(expiredHtml, /auto-expire timer has finished/);

      const expiredCompile = await wsPost('/api/compile', { code: blinkCode() });
      assert.equal(expiredCompile.status, 403);
      assert.equal((await expiredCompile.json()).code, 'WORKSHOP_EXPIRED');

      // Staff cookie always bypasses the expired timer.
      const staffHome = await wsFetch('/', { headers: { Cookie: staffPair } });
      assert.equal(staffHome.status, 200);
      assert.match(await staffHome.text(), /Projects your students can build/);
      const staffList = await wsFetch('/api/projects', { headers: { Cookie: staffPair } });
      assert.equal(staffList.status, 200);
      await staffList.text();
      const staffStatus = await wsFetch('/api/workshop/status', { headers: { Cookie: staffPair } });
      assert.equal(staffStatus.status, 200);
      const staffJson = await staffStatus.json();
      assert.equal(staffJson.workshop.open, false);
      assert.equal(staffJson.workshop.expired, true);
      assert.equal(staffJson.workshop.remainingMs, 0);

      // Reopening rotates sessionId and restores student access.
      const reopen = await wsPost('/api/workshop/settings', { open: true, expireHours: 0 }, staffPair);
      assert.equal(reopen.status, 200);
      const reopenJson = await reopen.json();
      assert.equal(reopenJson.workshop.open, true);
      assert.equal(reopenJson.workshop.expired, false);
      assert.notEqual(reopenJson.workshop.sessionId, timerJson.workshop.sessionId);

      const fresh = await wsFetch('/');
      assert.equal(fresh.status, 200);
      assert.match(await fresh.text(), /Projects your students can build/);
    });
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
