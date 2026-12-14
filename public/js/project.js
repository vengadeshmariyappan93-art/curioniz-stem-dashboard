import {
  api,
  escapeHtml,
  fileUrl,
  formatBytes,
  projectUrl,
  safeHttpUrl,
  showToast
} from './common.js';
import {
  flashIntelHex,
  parseIntelHex,
  SerialLink
} from './serial.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BOARD_FQBN = 'arduino:avr:uno';
const UNO_APPLICATION_BYTES = 32_256;

const elements = {
  loading: document.getElementById('project-loading'),
  error: document.getElementById('project-error'),
  errorText: document.getElementById('project-error-text'),
  content: document.getElementById('project-content'),
  crumb: document.getElementById('crumb-name'),
  name: document.getElementById('project-name'),
  meta: document.getElementById('project-meta'),
  topics: document.getElementById('project-topics'),
  level: document.getElementById('fact-level'),
  time: document.getElementById('fact-time'),
  files: document.getElementById('fact-files'),
  sketches: document.getElementById('fact-sketches'),
  safety: document.getElementById('safety-card'),
  diagram: document.getElementById('diagram-container'),
  wireDetail: document.getElementById('wire-detail'),
  pinTable: document.getElementById('pin-table-body'),
  parts: document.getElementById('parts-list'),
  simulation: document.getElementById('simulation-box'),
  projectFiles: document.getElementById('project-files'),
  tabs: document.getElementById('ino-tabs'),
  editor: document.getElementById('code-editor'),
  lineNumbers: document.getElementById('line-numbers'),
  codeDot: document.getElementById('code-dot'),
  codeStatus: document.getElementById('code-status'),
  codeMeta: document.getElementById('code-meta'),
  reset: document.getElementById('reset-code'),
  copy: document.getElementById('copy-code'),
  verify: document.getElementById('verify-code'),
  connect: document.getElementById('connect-uno'),
  upload: document.getElementById('upload-uno'),
  consoleBox: document.getElementById('compile-console'),
  consoleOutput: document.getElementById('compile-output'),
  downloadHex: document.getElementById('download-hex'),
  hideConsole: document.getElementById('hide-console'),
  serialPanel: document.getElementById('serial-panel'),
  serialNote: document.getElementById('serial-note'),
  serialBadge: document.getElementById('serial-badge'),
  baud: document.getElementById('baud-rate'),
  monitorToggle: document.getElementById('monitor-toggle'),
  clearSerial: document.getElementById('clear-serial'),
  serialLog: document.getElementById('serial-log'),
  serialInput: document.getElementById('serial-input'),
  sendSerial: document.getElementById('send-serial'),
  usbDot: document.getElementById('usb-dot'),
  usbStatus: document.getElementById('usb-status-text')
};

const projectId = new URL(window.location.href).searchParams.get('id');
const serialSupported = Boolean(navigator.serial) && window.isSecureContext;
const secureContextProblem = Boolean(navigator.serial) && !window.isSecureContext;

let project = null;
let activeInoIndex = 0;
let codeByPath = new Map();
let originalByPath = new Map();
let compiledHex = null;
let compiledCode = null;
let compileBusy = false;
let flashBusy = false;

let port = null;
let link = null;
let monitorActive = false;
let monitorDecoder = null;
let serialText = '';

/* ------------------------------------------------------------------ */
/* Project rendering                                                   */
/* ------------------------------------------------------------------ */

function topicPills(topics) {
  if (!Array.isArray(topics) || topics.length === 0) {
    return '<span class="missing">Related topics not in project files</span>';
  }
  return topics
    .map((topic) => `<span class="topic-pill">${escapeHtml(topic)}</span>`)
    .join('');
}

function renderHero() {
  document.title = `${project.name} \u00b7 Curioniz STEM Dashboard`;
  elements.crumb.textContent = project.name;
  elements.name.textContent = project.name;
  elements.level.textContent = project.level || 'not in project files';
  elements.time.textContent = project.time || 'not in project files';
  elements.files.textContent = `${project.files.length} file${project.files.length === 1 ? '' : 's'}`;
  elements.sketches.textContent = `${project.inoFiles.length} sketch${project.inoFiles.length === 1 ? '' : 'es'}`;

  elements.meta.innerHTML = `
    <span class="badge badge-level">${escapeHtml(project.level || 'Level not in project files')}</span>
    <span class="badge badge-time">${escapeHtml(project.time || 'Time not in project files')}</span>
  `;
  elements.topics.innerHTML = topicPills(project.related_topics);

  elements.safety.innerHTML = `
    <div class="safety-card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M12 9v4"></path>
        <path d="M12 17h.01"></path>
        <path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"></path>
      </svg>
      <div>
        <strong>Safety note</strong>
        ${
          project.safety_note
            ? `<p>${escapeHtml(project.safety_note)}</p>`
            : '<p class="missing" style="color:#92400e">not in project files</p>'
        }
      </div>
    </div>
  `;
}

function renderParts() {
  if (!Array.isArray(project.parts) || project.parts.length === 0) {
    elements.parts.innerHTML = '<li class="missing" style="padding-left:0">not in project files</li>';
    return;
  }
  elements.parts.innerHTML = project.parts
    .map((part) => `<li>${escapeHtml(part)}</li>`)
    .join('');
}

function renderSimulation() {
  const simulationUrl = safeHttpUrl(project.simulation_url);

  if (simulationUrl) {
    let host = '';
    try {
      host = new URL(simulationUrl).host;
    } catch {
      host = '';
    }
    elements.simulation.innerHTML = `
      <p>This project supplies a circuit simulation link in <code>project.yaml</code>.</p>
      <a class="btn btn-primary" href="${escapeHtml(simulationUrl)}" target="_blank" rel="noopener noreferrer">
        Launch circuit simulation &nearr;
      </a>
      ${host ? `<p class="missing" style="font-style:normal">${escapeHtml(host)}</p>` : ''}
    `;
    return;
  }

  if (project.hasDiagramJson) {
    elements.simulation.innerHTML = `
      <div class="sim-note">
        <span aria-hidden="true">&#128196;</span>
        <span>
          <code>diagram.json</code> is included in this project folder.
          <a href="${fileUrl(project.id, 'diagram.json', true)}">Download it</a>.
        </span>
      </div>
    `;
    return;
  }

  elements.simulation.innerHTML = '<p class="missing">not in project files</p>';
}

function renderFileList() {
  if (project.files.length === 0) {
    elements.projectFiles.innerHTML = '<li class="missing">not in project files</li>';
    return;
  }
  elements.projectFiles.innerHTML = project.files
    .map((file) => `
      <li>
        <span class="file-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>
        <a class="file-download" href="${fileUrl(project.id, file.path, true)}">${formatBytes(file.size)} &darr;</a>
      </li>
    `)
    .join('');
}

function classifyWire(row) {
  const signal = String(row.signal || '').toLowerCase();
  const boardPin = String(row.board_pin || '').toLowerCase();
  const devicePin = String(row.device_pin || '').toLowerCase();
  const voltage = String(row.voltage || '').toLowerCase();

  if (/gnd|ground/.test(signal) || /gnd|ground/.test(boardPin) || /gnd|ground/.test(devicePin)) {
    return 'ground';
  }
  if (/(^|\b)(5v|3v3|3\.3v|vcc|vin|power|supply)(\b|$)/.test(signal) || /(^|\b)(5v|3v3|vin|vcc)(\b|$)/.test(boardPin)) {
    return 'power';
  }
  if (/ground/.test(voltage) || /^0\s*v$/.test(voltage.trim())) return 'ground';
  return 'signal';
}

function svgElement(tag, attributes = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) {
    node.setAttribute(name, String(value));
  }
  return node;
}

function truncate(value, length) {
  const text = String(value);
  return text.length > length ? `${text.slice(0, length - 1)}\u2026` : text;
}

function renderDiagram() {
  const wiring = Array.isArray(project.wiring) ? project.wiring : [];
  elements.diagram.innerHTML = '';
  elements.wireDetail.innerHTML = '<div class="wire-placeholder">Select a wire in the diagram to see its pin, voltage, and reason.</div>';

  if (wiring.length === 0) {
    elements.diagram.innerHTML = '<p class="missing" style="padding:20px">not in project files</p>';
    return;
  }

  const width = 900;
  const boardX = 28;
  const boardWidth = 220;
  const deviceX = 630;
  const deviceWidth = 245;
  const top = 18;
  const boardHeader = 56;
  const boardRow = 42;
  const deviceHeader = 36;
  const deviceRow = 34;

  const boardPins = [];
  for (const row of wiring) {
    if (!boardPins.includes(row.board_pin)) boardPins.push(row.board_pin);
  }

  const deviceOrder = [];
  const devices = new Map();
  for (const row of wiring) {
    if (!devices.has(row.device)) {
      const device = { name: row.device, pins: [] };
      devices.set(row.device, device);
      deviceOrder.push(device);
    }
    const device = devices.get(row.device);
    if (!device.pins.includes(row.device_pin)) device.pins.push(row.device_pin);
  }

  const boardHeight = boardHeader + boardPins.length * boardRow + 14;
  const boardPinPositions = new Map(
    boardPins.map((pin, index) => [
      pin,
      {
        x: boardX + boardWidth,
        y: top + boardHeader + index * boardRow + boardRow / 2
      }
    ])
  );

  let deviceY = top;
  const deviceLayout = new Map();
  for (const device of deviceOrder) {
    const height = deviceHeader + device.pins.length * deviceRow + 12;
    const pinPositions = new Map(
      device.pins.map((pin, index) => [
        pin,
        {
          x: deviceX,
          y: deviceY + deviceHeader + index * deviceRow + deviceRow / 2
        }
      ])
    );
    deviceLayout.set(device.name, {
      ...device,
      y: deviceY,
      height,
      pinPositions
    });
    deviceY += height + 16;
  }

  const contentBottom = Math.max(top + boardHeight, deviceY - 16);
  const height = contentBottom + 26;

  const svg = svgElement('svg', {
    class: 'wiring-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': 'Wiring diagram generated from wiring.csv'
  });

  const wireLayer = svgElement('g', { class: 'wire-layer' });
  const componentLayer = svgElement('g', { class: 'component-layer' });
  const anchorLayer = svgElement('g', { class: 'anchor-layer' });
  svg.append(wireLayer, componentLayer, anchorLayer);

  // Wires first, then the board/device cards cover the line ends.
  wiring.forEach((row, index) => {
    const start = boardPinPositions.get(row.board_pin);
    const device = deviceLayout.get(row.device);
    const end = device?.pinPositions.get(row.device_pin);
    if (!start || !end) return;

    const kind = classifyWire(row);
    const control = Math.max(60, (end.x - start.x) * 0.48);
    const pathData = `M ${start.x} ${start.y} C ${start.x + control} ${start.y}, ${end.x - control} ${end.y}, ${end.x} ${end.y}`;

    const group = svgElement('g', {
      class: `wire-group ${kind}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${row.board_pin} to ${row.device} ${row.device_pin}: ${row.signal}, ${row.voltage}. ${row.why}`
    });
    group.dataset.wireIndex = String(index);

    const title = svgElement('title');
    title.textContent = `${row.board_pin} \u2192 ${row.device} ${row.device_pin} | ${row.signal} | ${row.voltage}`;
    group.append(title);

    group.append(svgElement('path', { class: 'wire-hit', d: pathData }));
    group.append(svgElement('path', { class: `wire ${kind}`, d: pathData }));

    const selectWire = () => {
      for (const selected of svg.querySelectorAll('.wire-group.selected')) {
        selected.classList.remove('selected');
      }
      group.classList.add('selected');
      renderWireDetail(row);
    };

    group.addEventListener('click', selectWire);
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectWire();
      }
    });

    wireLayer.append(group);
  });

  // Arduino board card.
  componentLayer.append(
    svgElement('rect', {
      class: 'board-body',
      x: boardX,
      y: top,
      width: boardWidth,
      height: boardHeight,
      rx: 18
    })
  );

  const boardTitle = svgElement('text', {
    class: 'board-title',
    x: boardX + 16,
    y: top + 25
  });
  boardTitle.textContent = 'Arduino Uno';
  componentLayer.append(boardTitle);

  const boardSubtitle = svgElement('text', {
    class: 'board-subtitle',
    x: boardX + 16,
    y: top + 42
  });
  boardSubtitle.textContent = 'board pins from wiring.csv';
  componentLayer.append(boardSubtitle);

  componentLayer.append(
    svgElement('line', {
      x1: boardX + 14,
      x2: boardX + boardWidth - 14,
      y1: top + boardHeader - 8,
      y2: top + boardHeader - 8,
      stroke: '#e3d8fb',
      'stroke-width': '1'
    })
  );

  for (const pin of boardPins) {
    const position = boardPinPositions.get(pin);
    const label = svgElement('text', {
      class: 'board-pin-label',
      x: boardX + boardWidth - 16,
      y: position.y + 4,
      'text-anchor': 'end'
    });
    label.textContent = pin;
    componentLayer.append(label);
  }

  // Device cards.
  for (const device of deviceOrder) {
    const layout = deviceLayout.get(device.name);
    componentLayer.append(
      svgElement('rect', {
        class: 'device-body',
        x: deviceX,
        y: layout.y,
        width: deviceWidth,
        height: layout.height,
        rx: 14
      })
    );

    const deviceTitle = svgElement('text', {
      class: 'device-title',
      x: deviceX + 14,
      y: layout.y + 23
    });
    deviceTitle.textContent = truncate(device.name, 30);
    const titleNode = svgElement('title');
    titleNode.textContent = device.name;
    deviceTitle.append(titleNode);
    componentLayer.append(deviceTitle);

    componentLayer.append(
      svgElement('line', {
        x1: deviceX + 1,
        x2: deviceX + deviceWidth - 1,
        y1: layout.y + deviceHeader - 1,
        y2: layout.y + deviceHeader - 1,
        stroke: '#e3d8fb',
        'stroke-width': '1'
      })
    );

    for (const pin of device.pins) {
      const position = layout.pinPositions.get(pin);
      const label = svgElement('text', {
        class: 'device-pin-label',
        x: deviceX + 16,
        y: position.y + 4
      });
      label.textContent = pin;
      componentLayer.append(label);
    }
  }

  // Endpoint dots sit above the cards.
  wiring.forEach((row) => {
    const start = boardPinPositions.get(row.board_pin);
    const device = deviceLayout.get(row.device);
    const end = device?.pinPositions.get(row.device_pin);
    const kind = classifyWire(row);
    if (start) {
      anchorLayer.append(
        svgElement('circle', {
          class: `pin-anchor ${kind}`,
          cx: start.x,
          cy: start.y,
          r: 4
        })
      );
    }
    if (end) {
      anchorLayer.append(
        svgElement('circle', {
          class: `pin-anchor ${kind}`,
          cx: end.x,
          cy: end.y,
          r: 4
        })
      );
    }
  });

  elements.diagram.append(svg);
}

function renderWireDetail(row) {
  const kind = classifyWire(row);
  elements.wireDetail.innerHTML = `
    <div class="wire-detail-box">
      <span>Board pin</span>
      <strong>${escapeHtml(row.board_pin)}</strong>
    </div>
    <div class="wire-detail-box">
      <span>Device pin</span>
      <strong>${escapeHtml(row.device_pin)}</strong>
    </div>
    <div class="wire-detail-box">
      <span>Voltage</span>
      <strong>${escapeHtml(row.voltage)}</strong>
    </div>
    <div class="wire-detail-box">
      <span>Signal</span>
      <strong>${escapeHtml(row.signal)}</strong>
    </div>
    <div class="wire-why">
      <strong>${escapeHtml(row.device)} &middot; why this wire exists:</strong>
      ${escapeHtml(row.why)}
      <span class="badge badge-neutral" style="margin-left:6px">${escapeHtml(kind)}</span>
    </div>
  `;
}

function renderPinTable() {
  const wiring = Array.isArray(project.wiring) ? project.wiring : [];
  if (wiring.length === 0) {
    elements.pinTable.innerHTML = '<tr><td colspan="6" class="missing">not in project files</td></tr>';
    return;
  }

  elements.pinTable.innerHTML = wiring
    .map((row) => {
      const kind = classifyWire(row);
      return `
        <tr>
          <td>${escapeHtml(row.device)}</td>
          <td class="mono-cell">${escapeHtml(row.board_pin)}</td>
          <td class="mono-cell">${escapeHtml(row.device_pin)}</td>
          <td>
            <span class="signal-cell">
              <span class="signal-dot ${kind}" aria-hidden="true"></span>
              ${escapeHtml(row.signal)}
            </span>
          </td>
          <td>${escapeHtml(row.voltage)}</td>
          <td class="why-cell">${escapeHtml(row.why)}</td>
        </tr>
      `;
    })
    .join('');
}

/* ------------------------------------------------------------------ */
/* Mini-IDE state                                                      */
/* ------------------------------------------------------------------ */

function activeIno() {
  return project?.inoFiles?.[activeInoIndex] || null;
}

function currentCode() {
  const ino = activeIno();
  return ino ? codeByPath.get(ino.path) || '' : '';
}

function originalCode() {
  const ino = activeIno();
  return ino ? originalByPath.get(ino.path) || '' : '';
}

function isDirty() {
  return currentCode() !== originalCode();
}

function lineCount(code) {
  return String(code).split('\n').length;
}

function updateLineNumbers() {
  const count = Math.max(1, lineCount(elements.editor.value));
  elements.lineNumbers.textContent = Array.from({ length: count }, (_, index) => index + 1).join('\n');
  elements.lineNumbers.scrollTop = elements.editor.scrollTop;
}

function updateEditorMeta() {
  const code = elements.editor.value;
  elements.codeMeta.textContent = `${lineCount(code)} lines \u00b7 ${code.length} chars`;
  updateLineNumbers();
}

function setCodeStatus(text, dirty = false) {
  elements.codeStatus.textContent = text;
  elements.codeDot.classList.toggle('dirty', Boolean(dirty));
}

function defaultCodeStatus() {
  if (!activeIno()) return 'No .ino sketch in project files.';
  if (flashBusy) return 'Uploading to the Arduino Uno...';
  if (compileBusy) return 'Compiling the sketch...';
  if (isDirty()) return 'Edited copy. Reset Code restores the uploaded file.';
  if (compiledCode !== null && compiledCode === currentCode()) {
    return 'Compiled successfully. Ready to upload.';
  }
  return 'Original uploaded code.';
}

function refreshCodeStatus() {
  setCodeStatus(defaultCodeStatus(), isDirty());
}

function setEditorValue(value) {
  elements.editor.value = value;
  elements.editor.scrollTop = 0;
  elements.editor.scrollLeft = 0;
  updateEditorMeta();
  refreshCodeStatus();
}

function activateIno(index, focus = false) {
  if (!project?.inoFiles?.length) return;
  if (index < 0 || index >= project.inoFiles.length) return;
  activeInoIndex = index;

  for (const tab of elements.tabs.querySelectorAll('.file-tab')) {
    const selected = Number(tab.dataset.index) === index;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }

  setEditorValue(currentCode());
  if (focus) elements.editor.focus();
}

function renderIdeTabs() {
  elements.tabs.innerHTML = '';
  if (!project.inoFiles.length) {
    elements.tabs.innerHTML = '<span class="missing" style="padding:4px 6px 10px">No .ino sketch in project files</span>';
    elements.editor.value = '';
    elements.editor.disabled = true;
    updateEditorMeta();
    setCodeStatus('No .ino sketch in project files.', false);
    return;
  }

  project.inoFiles.forEach((ino, index) => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'file-tab';
    tab.dataset.index = String(index);
    tab.id = `ino-tab-${index}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', 'code-editor');
    tab.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
    tab.tabIndex = index === 0 ? 0 : -1;
    tab.textContent = ino.name;
    tab.addEventListener('click', () => activateIno(index, true));
    tab.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        const next = (index + direction + project.inoFiles.length) % project.inoFiles.length;
        activateIno(next, true);
        document.getElementById(`ino-tab-${next}`)?.focus();
      }
    });
    elements.tabs.append(tab);
  });

  elements.editor.disabled = false;
  activateIno(0);
}

function renderIde() {
  codeByPath = new Map(project.inoFiles.map((ino) => [ino.path, ino.code]));
  originalByPath = new Map(project.inoFiles.map((ino) => [ino.path, ino.code]));
  compiledHex = null;
  compiledCode = null;
  renderIdeTabs();
  updateControls();
}

/* ------------------------------------------------------------------ */
/* Compiling                                                           */
/* ------------------------------------------------------------------ */

function writeConsole(text, kind = '') {
  elements.consoleOutput.textContent = text;
  elements.consoleOutput.className = kind;
  elements.consoleBox.hidden = false;
  elements.consoleOutput.scrollTop = 0;
}

function appendConsole(text) {
  const existing = elements.consoleOutput.textContent;
  elements.consoleOutput.className = '';
  elements.consoleOutput.textContent = existing ? `${existing}\n${text}` : text;
  elements.consoleBox.hidden = false;
  elements.consoleOutput.scrollTop = elements.consoleOutput.scrollHeight;
}

function compileErrorMessage(error) {
  const parts = [];
  if (error.message) parts.push(error.message);
  const stderr = error.data?.stderr ? String(error.data.stderr).trim() : '';
  const stdout = error.data?.stdout ? String(error.data.stdout).trim() : '';
  if (stderr && !error.message.includes(stderr)) parts.push(`STDERR:\n${stderr}`);
  if (stdout && !error.message.includes(stdout)) parts.push(`STDOUT:\n${stdout}`);
  return parts.join('\n\n') || 'Compilation failed with an unknown error.';
}

async function compileSketch() {
  if (!activeIno()) {
    showToast('There is no .ino sketch to compile in this project.', 'error');
    return null;
  }
  if (compileBusy || flashBusy) return null;

  const code = currentCode();
  compileBusy = true;
  updateControls();
  refreshCodeStatus();
  writeConsole('Compiling for arduino:avr:uno with arduino-cli...', '');
  elements.consoleBox.hidden = false;

  try {
    const data = await api('/api/compile', {
      method: 'POST',
      body: JSON.stringify({ code, board: BOARD_FQBN })
    });

    if (!data.hex) throw new Error('The compiler did not return an Intel HEX file.');

    let byteCount = 0;
    try {
      byteCount = parseIntelHex(data.hex, UNO_APPLICATION_BYTES).maxAddress;
    } catch {
      byteCount = 0;
    }

    compiledHex = data.hex;
    compiledCode = code;
    elements.downloadHex.hidden = false;

    const summary = `Compiled successfully for arduino:avr:uno${byteCount ? ` \u00b7 ${byteCount} bytes of flash` : ''}.`;
    const output = [summary];
    if (data.stdout && data.stdout.trim()) output.push(data.stdout.trim());
    if (data.stderr && data.stderr.trim()) output.push(`Warnings:\n${data.stderr.trim()}`);
    output.push('Intel HEX is ready. Click "Upload to Uno" to flash the connected board.');
    writeConsole(output.join('\n\n'), 'success');
    refreshCodeStatus();
    showToast('Sketch compiled successfully.', 'success');
    return data;
  } catch (error) {
    compiledHex = null;
    compiledCode = null;
    elements.downloadHex.hidden = true;
    writeConsole(compileErrorMessage(error), 'error');
    setCodeStatus('Compile failed. See the compiler output below.', true);
    showToast('Compile failed. Check the compiler output.', 'error');
    return null;
  } finally {
    compileBusy = false;
    updateControls();
    refreshCodeStatus();
  }
}

/* ------------------------------------------------------------------ */
/* Serial monitor + USB flashing                                       */
/* ------------------------------------------------------------------ */

function serialNoteHtml() {
  if (!serialSupported) {
    const reason = secureContextProblem
      ? 'Web Serial needs a secure page. Open this dashboard at <strong>http://localhost</strong> (or HTTPS), not a LAN IP address.'
      : 'Web Serial is not available in this browser. Use <strong>Chrome or Edge</strong> on this computer to flash the Uno and use the Serial Monitor.';
    return `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="12" cy="12" r="9"></circle>
        <path d="M12 8v4m0 4h.01"></path>
      </svg>
      <span>${reason} <strong>Verify / Compile and Copy still work.</strong></span>
    `;
  }
  return '';
}

function configureSerialAvailability() {
  if (serialSupported) return;
  elements.serialNote.hidden = false;
  elements.serialNote.innerHTML = serialNoteHtml();
  elements.serialPanel.open = true;
  elements.connect.title = 'Web Serial is unavailable. Use Chrome or Edge on localhost.';
  elements.upload.title = 'Web Serial is unavailable. Use Chrome or Edge on localhost.';
  elements.monitorToggle.title = 'Web Serial is unavailable. Use Chrome or Edge on localhost.';
}

function updateUsbStatus() {
  const selected = Boolean(port);
  elements.usbDot.classList.toggle('connected', selected);

  if (!selected) {
    elements.usbStatus.textContent = 'No Arduino selected';
  } else if (monitorActive) {
    elements.usbStatus.textContent = `Monitor open at ${elements.baud.value} baud`;
  } else {
    let info = '';
    try {
      const portInfo = port.getInfo?.() || {};
      if (portInfo.usbVendorId || portInfo.usbProductId) {
        const vid = portInfo.usbVendorId ? `0x${portInfo.usbVendorId.toString(16).padStart(4, '0')}` : '?';
        const pid = portInfo.usbProductId ? `0x${portInfo.usbProductId.toString(16).padStart(4, '0')}` : '?';
        info = ` \u00b7 USB ${vid}:${pid}`;
      }
    } catch {
      info = '';
    }
    elements.usbStatus.textContent = `Arduino Uno selected${info}`;
  }
}

function updateSerialUi() {
  elements.serialBadge.textContent = monitorActive ? 'Live' : 'Stopped';
  elements.serialBadge.classList.toggle('live', monitorActive);
  elements.monitorToggle.textContent = monitorActive ? 'Stop Monitor' : 'Start Monitor';
  elements.serialInput.disabled = !monitorActive || flashBusy || compileBusy;
  elements.sendSerial.disabled = !monitorActive || flashBusy || compileBusy;
  updateUsbStatus();
}

function updateControls() {
  const ready = Boolean(project);
  const hasCode = Boolean(project?.inoFiles?.length);
  const busy = compileBusy || flashBusy;

  elements.reset.disabled = !ready || !hasCode || busy;
  elements.copy.disabled = !ready || !hasCode || flashBusy;
  elements.verify.disabled = !ready || !hasCode || busy;

  elements.connect.disabled = !ready || !serialSupported || busy || Boolean(port);
  elements.upload.disabled = !ready || !serialSupported || !hasCode || busy;
  elements.monitorToggle.disabled = !ready || !serialSupported || busy;
  elements.baud.disabled = !ready || !serialSupported || busy || monitorActive;

  elements.connect.textContent = port ? 'Arduino Uno selected' : 'Connect Arduino Uno (USB)';
  updateSerialUi();
}

async function connectUno() {
  if (!serialSupported) {
    showToast(
      secureContextProblem
        ? 'Open the dashboard at http://localhost to use Web Serial.'
        : 'Use Chrome or Edge on http://localhost to use Web Serial.',
      'error'
    );
    return false;
  }
  if (port) return true;

  try {
    port = await navigator.serial.requestPort();
    updateControls();
    updateUsbStatus();
    showToast('Arduino Uno USB port selected.', 'success');
    return true;
  } catch (error) {
    if (error.name !== 'NotFoundError') {
      showToast(`Could not connect to the Arduino: ${error.message}`, 'error');
    }
    return false;
  }
}

function appendSerial(text) {
  if (!text) return;
  serialText += text;
  if (serialText.length > 90_000) serialText = serialText.slice(-90_000);
  elements.serialLog.textContent = serialText;
  elements.serialLog.scrollTop = elements.serialLog.scrollHeight;
}

async function stopMonitor(quiet = false) {
  const wasActive = monitorActive;
  monitorActive = false;
  monitorDecoder = null;
  const current = link;
  link = null;

  if (current) {
    current.onData = null;
    current.onError = null;
    try {
      await current.close();
    } catch {
      /* port may already be gone */
    }
  }

  if (wasActive && !quiet) appendSerial(`\n--- Monitor stopped ---\n`);
  updateControls();
}

async function startMonitor() {
  if (!serialSupported) return false;
  if (monitorActive) return true;
  if (compileBusy || flashBusy) return false;

  const connected = await connectUno();
  if (!connected || !port) return false;

  const baudRate = Number(elements.baud.value) || 9600;
  try {
    const nextLink = new SerialLink(port);
    const decoder = new TextDecoder('utf-8', { fatal: false });
    nextLink.onData = (chunk) => {
      const text = decoder.decode(chunk, { stream: true });
      if (text) appendSerial(text);
    };
    nextLink.onError = (error) => {
      appendSerial(`\n[serial error] ${error.message}\n`);
      if (monitorActive) showToast(`Serial connection lost: ${error.message}`, 'error');
    };

    await nextLink.open(baudRate);
    link = nextLink;
    monitorDecoder = decoder;
    monitorActive = true;
    if (elements.serialLog.textContent.trim() === 'Serial output appears here...') {
      serialText = '';
      elements.serialLog.textContent = '';
    }
    appendSerial(`--- Serial Monitor started at ${baudRate} baud ---\n`);
    elements.serialPanel.open = true;
    updateControls();
    showToast(`Serial Monitor started at ${baudRate} baud.`, 'success');
    return true;
  } catch (error) {
    link = null;
    monitorActive = false;
    updateControls();
    showToast(`Could not open the Serial Monitor: ${error.message}`, 'error');
    return false;
  }
}

async function toggleMonitor() {
  if (monitorActive) await stopMonitor();
  else await startMonitor();
}

async function sendSerialLine() {
  if (!monitorActive || !link || !link.isOpen) {
    showToast('Start the Serial Monitor before sending a line.', 'error');
    return;
  }
  const text = elements.serialInput.value;
  if (!text) return;

  try {
    await link.write(new TextEncoder().encode(`${text}\r\n`));
    appendSerial(`> ${text}\n`);
    elements.serialInput.value = '';
    elements.serialInput.focus();
  } catch (error) {
    showToast(`Could not send the line: ${error.message}`, 'error');
  }
}

async function uploadToUno() {
  if (!serialSupported) {
    showToast('Web Serial is unavailable. Use Chrome or Edge on http://localhost.', 'error');
    return;
  }
  if (!activeIno()) {
    showToast('There is no .ino sketch to upload in this project.', 'error');
    return;
  }
  if (compileBusy || flashBusy) return;

  // Ask for the port first, while the click still counts as user activation.
  const connected = await connectUno();
  if (!connected || !port) return;

  const wasMonitoring = monitorActive;
  const compiled = await compileSketch();
  if (!compiled || !compiled.hex) {
    refreshCodeStatus();
    return;
  }

  if (wasMonitoring) await stopMonitor(true);

  flashBusy = true;
  updateControls();
  refreshCodeStatus();
  appendConsole('\n--- Upload to Uno ---');

  let currentLink = null;
  try {
    currentLink = new SerialLink(port);
    await currentLink.open(115200);

    await flashIntelHex(currentLink, compiled.hex, {
      onLog: (line) => appendConsole(line),
      onProgress: (progress) => {
        if (progress.page === 1 || progress.page === progress.totalPages || progress.page % 16 === 0) {
          appendConsole(
            `Progress: page ${progress.page}/${progress.totalPages} (${progress.bytesWritten}/${progress.totalBytes} bytes).`
          );
        }
      }
    });

    elements.downloadHex.hidden = false;
    appendConsole('Upload complete. The sketch was written and verified.');
    showToast('Sketch uploaded to the Arduino Uno.', 'success');
    setCodeStatus('Uploaded and verified on the Arduino Uno.', false);
  } catch (error) {
    appendConsole(`\nUpload failed:\n${error.message}`);
    showToast(`Upload failed: ${error.message}`, 'error');
    setCodeStatus('Upload failed. See the compiler output below.', true);
  } finally {
    if (currentLink) {
      try {
        await currentLink.close();
      } catch {
        /* device may already be gone */
      }
    }
    flashBusy = false;
    updateControls();

    if (wasMonitoring) {
      await new Promise((resolve) => window.setTimeout(resolve, 650));
      try {
        await startMonitor();
      } catch {
        /* user can start the monitor manually */
      }
    }

    refreshCodeStatus();
  }
}

function handleSerialDisconnect(event) {
  const disconnectedPort = event.port || event.target;
  if (!port || disconnectedPort !== port) return;

  monitorActive = false;
  monitorDecoder = null;
  if (link) {
    const current = link;
    link = null;
    current.onData = null;
    current.onError = null;
    current.close().catch(() => {});
  }
  port = null;
  appendSerial('\n--- Arduino disconnected ---\n');
  updateControls();
  updateUsbStatus();
  showToast('Arduino disconnected from USB.', 'info');
}

/* ------------------------------------------------------------------ */
/* Editor events                                                       */
/* ------------------------------------------------------------------ */

function syncUrlForTab() {
  if (!activeIno()) return;
  const url = new URL(window.location.href);
  url.searchParams.set('file', activeIno().name);
  window.history.replaceState(null, '', url);
}

elements.editor.addEventListener('input', () => {
  const ino = activeIno();
  if (!ino) return;
  codeByPath.set(ino.path, elements.editor.value);
  updateEditorMeta();

  if (compiledCode !== null && compiledCode !== elements.editor.value) {
    compiledHex = null;
    compiledCode = null;
    elements.downloadHex.hidden = true;
  }

  refreshCodeStatus();
});

elements.editor.addEventListener('scroll', () => {
  elements.lineNumbers.scrollTop = elements.editor.scrollTop;
});

elements.editor.addEventListener('keydown', (event) => {
  if (event.key === 'Tab') {
    event.preventDefault();
    const start = elements.editor.selectionStart;
    const end = elements.editor.selectionEnd;
    const value = elements.editor.value;
    elements.editor.value = `${value.slice(0, start)}  ${value.slice(end)}`;
    elements.editor.selectionStart = start + 2;
    elements.editor.selectionEnd = start + 2;
    elements.editor.dispatchEvent(new Event('input'));
  } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    compileSketch();
  }
});

elements.reset.addEventListener('click', () => {
  if (!activeIno()) return;
  if (isDirty() && !window.confirm('Discard your edits and restore the original uploaded code?')) return;
  codeByPath.set(activeIno().path, originalCode());
  elements.editor.value = originalCode();
  elements.editor.scrollTop = 0;
  updateEditorMeta();
  compiledHex = null;
  compiledCode = null;
  elements.downloadHex.hidden = true;
  refreshCodeStatus();
  showToast('Original uploaded code restored.', 'info');
});

async function copyEditorCode() {
  const code = currentCode();
  let copied = false;

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    const helper = document.createElement('textarea');
    helper.value = code;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    helper.remove();
    elements.editor.focus();
  }

  showToast(copied ? 'Sketch copied to the clipboard.' : 'Could not copy the sketch.', copied ? 'success' : 'error');
}

elements.copy.addEventListener('click', copyEditorCode);
elements.verify.addEventListener('click', () => compileSketch());
elements.connect.addEventListener('click', () => connectUno());
elements.upload.addEventListener('click', uploadToUno);
elements.monitorToggle.addEventListener('click', toggleMonitor);
elements.baud.addEventListener('change', () => {
  if (monitorActive) showToast('Stop the monitor before changing its baud rate.', 'info');
  updateUsbStatus();
});
elements.sendSerial.addEventListener('click', sendSerialLine);
elements.serialInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    sendSerialLine();
  }
});
elements.clearSerial.addEventListener('click', () => {
  serialText = '';
  elements.serialLog.textContent = '';
  elements.serialLog.scrollTop = 0;
});
elements.hideConsole.addEventListener('click', () => {
  elements.consoleBox.hidden = true;
});
elements.downloadHex.addEventListener('click', () => {
  if (!compiledHex) return;
  const blob = new Blob([compiledHex], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'sketch.hex';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
});

if (serialSupported) {
  navigator.serial.addEventListener('disconnect', handleSerialDisconnect);
}

window.addEventListener('pagehide', () => {
  if (link) {
    link.onData = null;
    link.onError = null;
    link.close().catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* Load                                                                */
/* ------------------------------------------------------------------ */

async function loadProject() {
  if (!projectId) {
    elements.loading.hidden = true;
    elements.error.hidden = false;
    elements.errorText.textContent = 'No project id was supplied in the URL.';
    return;
  }

  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectId)}`);
    project = data.project;

    renderHero();
    renderParts();
    renderSimulation();
    renderFileList();
    renderDiagram();
    renderPinTable();
    renderIde();
    configureSerialAvailability();
    updateControls();

    elements.loading.hidden = true;
    elements.content.hidden = false;

    const requestedFile = new URL(window.location.href).searchParams.get('file');
    if (requestedFile) {
      const requestedIndex = project.inoFiles.findIndex((ino) => ino.name === requestedFile);
      if (requestedIndex >= 0) activateIno(requestedIndex);
    }
  } catch (error) {
    elements.loading.hidden = true;
    elements.error.hidden = false;
    elements.errorText.textContent = error.message;
  }
}

loadProject();
