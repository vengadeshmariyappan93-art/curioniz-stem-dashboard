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
  parsePlotValues,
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
  serialModeMonitor: document.getElementById('serial-mode-monitor'),
  serialModePlotter: document.getElementById('serial-mode-plotter'),
  serialSend: document.getElementById('serial-send'),
  plotter: document.getElementById('serial-plotter'),
  plotCanvas: document.getElementById('plot-canvas'),
  plotLatest: document.getElementById('plot-latest'),
  plotMax: document.getElementById('plot-max'),
  plotMin: document.getElementById('plot-min'),
  plotPause: document.getElementById('plot-pause'),
  plotClear: document.getElementById('plot-clear'),
  controlCard: document.getElementById('project-control-card'),
  controlLink: document.getElementById('project-control-link'),
  doubtsCard: document.getElementById('doubts-card'),
  doubtsQuick: document.getElementById('doubts-quick'),
  doubtsForm: document.getElementById('doubts-form'),
  doubtsInput: document.getElementById('doubts-input'),
  doubtsAnswer: document.getElementById('doubts-answer'),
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
let selectedWireIndex = -1;
let lastCompileError = '';

// Live Serial Plotter state. Three value channels map to the brand palette.
const PLOT_COLORS = ['#7c3aed', '#f59e0b', '#0ea5e9'];
const PLOT_MAX_POINTS = 260;
const plotSeries = PLOT_COLORS.map(() => []);
let serialView = 'monitor';
let serialLineBuffer = '';
let plotPaused = false;
let plotDrawQueued = false;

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

function renderControlCard() {
  if (!elements.controlCard) return;

  const isBleCar = project && project.control === 'ble-car';
  elements.controlCard.hidden = !isBleCar;
  if (!isBleCar) return;

  if (elements.controlLink) {
    elements.controlLink.href = `/control?project=${encodeURIComponent(project.id)}`;
    elements.controlLink.setAttribute(
      'aria-label',
      `Control ${project.name || 'this project'} with Web Bluetooth`
    );
  }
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
      selectedWireIndex = index;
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
    lastCompileError = '';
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
    lastCompileError = compileErrorMessage(error);
    setCodeStatus('Compile failed. See the compiler output below.', true);
    showToast('Compile failed. Check the compiler output.', 'error');
    showCompileHint(lastCompileError);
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

function appendSerial(text, fromDevice = false) {
  if (!text) return;
  if (fromDevice) feedPlotterText(text);
  serialText += text;
  if (serialText.length > 90_000) serialText = serialText.slice(-90_000);
  elements.serialLog.textContent = serialText;
  elements.serialLog.scrollTop = elements.serialLog.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* Serial Plotter (plain canvas, no libraries)                          */
/* ------------------------------------------------------------------ */

function formatPlotNumber(value) {
  if (!Number.isFinite(value)) return '--';
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

function plotRange() {
  const active = plotSeries.filter((series) => series.length > 0);
  const all = active.flat();
  if (all.length === 0) return null;

  let min = Math.min(...all);
  let max = Math.max(...all);
  if (min === max) {
    const spread = Math.abs(min) > 1 ? Math.abs(min) * 0.1 : 1;
    min -= spread;
    max += spread;
  } else {
    const padding = (max - min) * 0.12;
    min -= padding;
    max += padding;
  }
  return { min, max, span: max - min, active };
}

function updatePlotLabels() {
  const range = plotRange();
  if (!range) {
    elements.plotMax.textContent = 'max --';
    elements.plotMin.textContent = 'min --';
    elements.plotLatest.textContent = 'Latest: waiting for numbers...';
    return;
  }

  elements.plotMax.textContent = `max ${formatPlotNumber(range.max)}`;
  elements.plotMin.textContent = `min ${formatPlotNumber(range.min)}`;
  const multi = range.active.length > 1;
  const chips = range.active.map((series) => {
    const channel = plotSeries.indexOf(series);
    const value = formatPlotNumber(series[series.length - 1]);
    const label = multi ? `Ch${channel + 1} ` : '';
    return `<span class="plot-val"><span class="plot-swatch" style="background:${PLOT_COLORS[channel]}"></span>${escapeHtml(label + value)}</span>`;
  });
  elements.plotLatest.innerHTML = `<span>Latest:</span>${chips.join('')}`;
}

function queuePlotDraw() {
  if (plotDrawQueued) return;
  plotDrawQueued = true;
  window.requestAnimationFrame(() => {
    plotDrawQueued = false;
    drawPlotter();
  });
}

function drawPlotter() {
  const canvas = elements.plotCanvas;
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(rect.width * dpr);
  const pixelHeight = Math.round(rect.height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = rect.width;
  const height = rect.height;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const pad = { top: 16, right: 16, bottom: 16, left: 16 };
  const plotWidth = Math.max(1, width - pad.left - pad.right);
  const plotHeight = Math.max(1, height - pad.top - pad.bottom);

  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  for (let row = 0; row <= 4; row += 1) {
    const y = pad.top + (plotHeight * row) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotWidth, y);
    ctx.stroke();
  }
  for (let column = 0; column <= 6; column += 1) {
    const x = pad.left + (plotWidth * column) / 6;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + plotHeight);
    ctx.stroke();
  }

  const range = plotRange();
  if (!range) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 13px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      plotPaused ? 'Plot paused. Resume to see new numbers.' : 'Waiting for numbers from the Uno...',
      width / 2,
      height / 2
    );
    return;
  }

  const maxLength = Math.max(...plotSeries.map((series) => series.length));
  const offset = PLOT_MAX_POINTS - maxLength;
  const windowSpan = Math.max(PLOT_MAX_POINTS - 1, 1);

  plotSeries.forEach((series, channel) => {
    if (series.length === 0) return;
    const color = PLOT_COLORS[channel] || PLOT_COLORS[0];
    const pointAt = (index) => ({
      x: pad.left + ((offset + index) / windowSpan) * plotWidth,
      y: pad.top + (1 - (series[index] - range.min) / range.span) * plotHeight
    });

    if (series.length === 1) {
      const only = pointAt(0);
      ctx.beginPath();
      ctx.arc(only.x, only.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      return;
    }

    const first = pointAt(0);
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (let index = 1; index < series.length - 1; index += 1) {
      const current = pointAt(index);
      const next = pointAt(index + 1);
      ctx.quadraticCurveTo(current.x, current.y, (current.x + next.x) / 2, (current.y + next.y) / 2);
    }
    const last = pointAt(series.length - 1);
    ctx.lineTo(last.x, last.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(last.x, last.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  });
}

function ingestPlotLine(line) {
  const values = parsePlotValues(line);
  if (values.length === 0) return;

  values.slice(0, PLOT_COLORS.length).forEach((value, channel) => {
    const series = plotSeries[channel];
    series.push(value);
    if (series.length > PLOT_MAX_POINTS) {
      series.splice(0, series.length - PLOT_MAX_POINTS);
    }
  });

  if (plotPaused) return;
  updatePlotLabels();
  queuePlotDraw();
}

function feedPlotterText(text) {
  serialLineBuffer += String(text).replace(/\r/g, '\n');
  const lines = serialLineBuffer.split('\n');
  serialLineBuffer = lines.pop() || '';
  if (serialLineBuffer.length > 4000) serialLineBuffer = serialLineBuffer.slice(-4000);
  for (const line of lines) ingestPlotLine(line);
}

function clearPlot() {
  for (const series of plotSeries) series.length = 0;
  serialLineBuffer = '';
  updatePlotLabels();
  queuePlotDraw();
}

function setPlotPaused(paused) {
  plotPaused = Boolean(paused);
  elements.plotPause.textContent = plotPaused ? 'Resume' : 'Pause';
  elements.plotPause.setAttribute('aria-pressed', String(plotPaused));
  if (!plotPaused) updatePlotLabels();
  queuePlotDraw();
}

function setSerialView(view) {
  serialView = view === 'plotter' ? 'plotter' : 'monitor';
  const showPlotter = serialView === 'plotter';

  elements.serialLog.hidden = showPlotter;
  elements.serialSend.hidden = showPlotter;
  elements.clearSerial.hidden = showPlotter;
  elements.plotter.hidden = !showPlotter;
  elements.serialModeMonitor.classList.toggle('active', !showPlotter);
  elements.serialModePlotter.classList.toggle('active', showPlotter);
  elements.serialModeMonitor.setAttribute('aria-selected', String(!showPlotter));
  elements.serialModePlotter.setAttribute('aria-selected', String(showPlotter));

  if (showPlotter) {
    updatePlotLabels();
    queuePlotDraw();
  }
}

async function stopMonitor(quiet = false) {
  const wasActive = monitorActive;
  monitorActive = false;
  monitorDecoder = null;
  serialLineBuffer = '';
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
      if (text) appendSerial(text, true);
    };
    nextLink.onError = (error) => {
      appendSerial(`\n[serial error] ${error.message}\n`);
      if (monitorActive) showToast(`Serial connection lost: ${error.message}`, 'error');
    };

    await nextLink.open(baudRate);
    link = nextLink;
    monitorDecoder = decoder;
    monitorActive = true;
    serialLineBuffer = '';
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
  serialLineBuffer = '';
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
/* Doubts & Hints (100% offline keyword matching)                       */
/* ------------------------------------------------------------------ */

const DOUBT_STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'and', 'or',
  'in', 'on', 'for', 'this', 'that', 'it', 'its', 'my', 'me', 'how', 'why',
  'what', 'when', 'where', 'which', 'with', 'does', 'do', 'did', 'can', 'could',
  'should', 'would', 'i', 'you', 'we', 'they', 'not', 'working', 'work', 'fix',
  'last', 'error', 'errors', 'change', 'please', 'explain', 'about', 'tell',
  'help', 'from', 'at', 'by', 'as', 'if', 'then', 'than', 'so', 'there', 'here',
  'use', 'used', 'using', 'need', 'needs', 'want', 'get', 'make', 'problem',
  'issue', 'wrong', 'failed', 'fail'
]);

const WIRING_QUERY_IGNORE = new Set([
  'pin', 'pins', 'wire', 'wires', 'wiring', 'connect', 'connected', 'connection',
  'board', 'arduino', 'uno', 'which', 'what', 'why', 'where', 'use', 'used'
]);

const BUILTIN_HINTS = [
  {
    title: "Missing semicolon (;)",
    match: /expected\s+['\u2018\u2019"]?;['\u2018\u2019"]?|expected\s+.*\bbefore\b|missing\s+semicolon|semicolon/i,
    body: 'Arduino C++ needs a semicolon (;) at the end of almost every statement. The compiler usually points to the line where it noticed the problem, so check the end of that line and the line just before it.',
    tips: [
      'Open the line number shown in the compiler output above.',
      'Add ; after the statement, for example: digitalWrite(13, HIGH);',
      'Check that every ( has a matching ) and every { has a matching }.',
      'Click Verify / Compile again to re-check the sketch.'
    ]
  },
  {
    title: 'Variable or function was not declared',
    match: /was not declared|not declared in this scope|undeclared|unknown identifier/i,
    body: 'Arduino C++ must know a name before it is used. This usually means a spelling mistake, a missing variable declaration, or a missing #include at the top of the sketch.',
    tips: [
      'Check the exact spelling and capital letters of the name (LED_BUILTIN is not led_builtin).',
      'Declare variables before setup(), for example: const int ledPin = 13;',
      'If the name comes from a library, add its #include line at the top.',
      'Make sure every { and } pair is balanced so setup() and loop() close properly.'
    ]
  },
  {
    title: 'Library or header file not found',
    match: /no such file or directory|file or directory not found|fatal error:/i,
    body: 'A #include line names a file that the compiler could not find. Check the header name, or install the matching Arduino library on the server.',
    tips: [
      'Check the spelling in the #include line, including the .h at the end.',
      'Built-in headers include #include <Servo.h>, #include <Wire.h>, and #include <SPI.h>.',
      'Sensor libraries such as DHT or Adafruit NeoPixel must be installed before they can be used.',
      'Remove duplicate or unused #include lines if the file is not needed.'
    ]
  },
  {
    title: 'USB port or connection problem',
    match: /\bport\b|\busb\b|avrdude|failed to open|access is denied|\bbusy\b|disconnected|serial monitor|stk500|bootloader/i,
    body: 'The computer could not talk to the Arduino Uno over USB. This is usually a cable, port selection, or another program holding the port.',
    tips: [
      'Use a data-capable USB cable and plug it directly into the computer.',
      'Click Connect Arduino Uno (USB) again and choose the Uno in the browser list.',
      'Close the Arduino IDE Serial Monitor or any other serial program using the same port.',
      'Unplug and replug the Uno, try another USB port, then upload again.',
      'On Windows, check Device Manager for the COM port driver if no port appears.'
    ]
  },
  {
    title: 'Playing a tone with tone()',
    match: /\btone\s*\(|\bnotone\b|\btone\b|buzzer|piezo/i,
    body: 'tone(pin, frequency) starts a square wave on a digital pin for a buzzer or piezo speaker. tone(pin, frequency, duration) stops it after duration milliseconds, and noTone(pin) stops it manually.',
    tips: [
      'Set the pin as an output once in setup(): pinMode(8, OUTPUT);',
      'Start a 1000 Hz beep with tone(8, 1000); and stop it with noTone(8);',
      'Use a frequency from about 31 to 4978 Hz; a higher number gives a higher pitch.',
      'A small piezo buzzer needs a series resistor (about 100 to 220 ohm) and a connection to GND.'
    ]
  },
  {
    title: 'Reading an analog value with analogRead()',
    match: /analogread|analog\s*(pin|read|input|sensor)|\ba0\b|analog\s*to\s*digital|\badc\b/i,
    body: 'analogRead(pin) reads a voltage on an analog input and returns a whole number from 0 to 1023 on the Uno (0 V to 5 V). No pinMode() call is needed for analogRead().',
    tips: [
      'Use an analog input such as A0: int value = analogRead(A0);',
      'Convert the reading to volts: float volts = value * 5.0 / 1023.0;',
      'Convert to a percentage: int percent = map(value, 0, 1023, 0, 100);',
      'The Uno only has analog inputs A0 to A5; digital pins such as D6 or D11 cannot be used with analogRead().'
    ]
  }
];

function tokenizeDoubtQuery(value) {
  const words = String(value || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return [...new Set(words.filter((word) => !DOUBT_STOP_WORDS.has(word)))];
}

function findBuiltinHints(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return [];
  return BUILTIN_HINTS.filter((hint) => hint.match.test(lower));
}

function wireSummary(row) {
  return `${row.device} (${row.device_pin}) connects to board pin ${row.board_pin}. Signal: ${row.signal}. Voltage: ${row.voltage}. Why: ${row.why}`;
}

function findWiringMatches(query) {
  const wiring = Array.isArray(project?.wiring) ? project.wiring : [];
  const raw = String(query || '').toLowerCase();
  const tokens = tokenizeDoubtQuery(query).filter((token) => !WIRING_QUERY_IGNORE.has(token));
  if (tokens.length === 0) return [];

  return wiring.filter((row) => {
    const pinFields = [String(row.board_pin || '').toLowerCase(), String(row.device_pin || '').toLowerCase()];
    const joined = [row.device, row.board_pin, row.device_pin, row.signal, row.voltage, row.why]
      .map((value) => String(value || '').toLowerCase())
      .join(' ');

    return tokens.some((token) => {
      if (joined.includes(token)) return true;
      // Treat D6 and pin 6 as the same pin, and A0 / D0 style names alike.
      if (/^d\d+$/.test(token)) {
        const bare = token.slice(1);
        return pinFields.some((field) => field === token || field === bare);
      }
      if (/^\d+$/.test(token)) {
        return pinFields.some((field) => field === token || field === `d${token}`);
      }
      return false;
    });
  });
}

function findPartMatches(query) {
  const parts = Array.isArray(project?.parts) ? project.parts : [];
  const tokens = tokenizeDoubtQuery(query).filter(
    (token) => token.length >= 3 && !WIRING_QUERY_IGNORE.has(token) && token !== 'battery' && token !== 'batteries'
  );
  if (tokens.length === 0) return [];
  return parts.filter((part) => {
    const lowerPart = String(part).toLowerCase();
    return tokens.some((token) => lowerPart.includes(token) || token.includes(lowerPart));
  });
}

function findProjectDoubtMatches(query) {
  const entries = Array.isArray(project?.doubts) ? project.doubts : [];
  const tokens = tokenizeDoubtQuery(query);
  const lower = String(query || '').toLowerCase().trim();
  if (tokens.length === 0 || entries.length === 0) return [];

  return entries
    .map((entry) => {
      const keywords = Array.isArray(entry.keywords) ? entry.keywords.map((keyword) => String(keyword).toLowerCase()) : [];
      const haystack = `${entry.question || ''} ${keywords.join(' ')} ${entry.answer || ''}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (haystack.includes(token)) score += 1;
        if (keywords.some((keyword) => keyword === token || (keyword.length >= 3 && lower.includes(keyword)))) {
          score += 2;
        }
      }
      if (entry.question && lower && String(entry.question).toLowerCase() === lower) score += 4;
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((item) => item.entry);
}

function powerWiringRows() {
  const wiring = Array.isArray(project?.wiring) ? project.wiring : [];
  return wiring.filter((row) => {
    // Only rows that actually carry power or ground: a logic row with "5V logic"
    // in its voltage column is a signal, not a supply connection.
    const signal = String(row.signal || '').toLowerCase();
    const boardPin = String(row.board_pin || '').toLowerCase();
    const devicePin = String(row.device_pin || '').toLowerCase();
    return (
      /\b(power|ground|gnd|supply|battery|vin|vcc|vbus|3v3|3\.3v)\b/.test(signal) ||
      /^(gnd|ground|5v|3v3|3\.3v|vin|vcc|vbus)$/.test(boardPin) ||
      /^(gnd|ground|vin|vcc|vbus)$/.test(devicePin)
    );
  });
}

function doubtReplyHtml(reply) {
  const parts = [`<div class="doubt-reply${reply.isError ? ' is-error' : ''}">`];
  parts.push(`<h3>${escapeHtml(reply.title || 'Hint')}</h3>`);
  for (const paragraph of reply.paragraphs || []) {
    if (paragraph) parts.push(`<p>${escapeHtml(paragraph)}</p>`);
  }
  if (Array.isArray(reply.tips) && reply.tips.length > 0) {
    parts.push(`<ul>${reply.tips.map((tip) => `<li>${escapeHtml(tip)}</li>`).join('')}</ul>`);
  }
  if (Array.isArray(reply.list) && reply.list.length > 0) {
    parts.push(`<ul>${reply.list.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`);
  }
  if (reply.source) parts.push(`<span class="doubt-source">Source: ${escapeHtml(reply.source)}</span>`);
  parts.push('</div>');
  return parts.join('');
}

function showDoubtReplies(replies) {
  const list = Array.isArray(replies) ? replies : [replies];
  elements.doubtsAnswer.innerHTML = list.map((reply) => doubtReplyHtml(reply)).join('');
}

function compileErrorHint(errorText) {
  const text = String(errorText || '').trim();
  const hits = findBuiltinHints(text);
  const firstErrorLine =
    text.split('\n').map((line) => line.trim()).find((line) => /\berror\b/i.test(line)) ||
    text.split('\n').map((line) => line.trim()).find(Boolean) ||
    '';

  if (hits.length === 0) {
    return {
      title: 'Compile failed: how to read the error',
      paragraphs: [
        firstErrorLine ? `Compiler message: ${firstErrorLine.slice(0, 240)}` : '',
        'Look at the first line that says "error:" in the compiler output above. The file name and line number before "error:" tell you where to look in the Mini-IDE.',
        'Check for a missing ; or } near that line, a misspelled name, or a #include for a library that is not installed.'
      ].filter(Boolean),
      tips: [
        'Fix the first error first; later errors are often caused by the first one.',
        'Click Verify / Compile again after each fix.'
      ],
      source: 'Built-in offline hint'
    };
  }

  const primary = hits[0];
  const reply = {
    title: `Compile hint: ${primary.title}`,
    paragraphs: [
      firstErrorLine ? `Compiler message: ${firstErrorLine.slice(0, 240)}` : '',
      primary.body
    ].filter(Boolean),
    tips: primary.tips,
    source: 'Built-in offline hint'
  };

  if (hits.length > 1) {
    reply.tips = [...primary.tips, `Also check: ${hits[1].title}.`];
  }
  return reply;
}

function showCompileHint(errorText) {
  lastCompileError = String(errorText || '').trim();
  showDoubtReplies(compileErrorHint(lastCompileError));
  if (project) {
    try {
      elements.doubtsCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      /* older browsers without smooth scrolling still show the hint */
    }
  }
}

function answerWhyThisPin() {
  const wiring = Array.isArray(project?.wiring) ? project.wiring : [];
  if (wiring.length === 0) {
    showDoubtReplies({
      title: 'No wiring rows found',
      paragraphs: ['wiring.csv has no rows for this project, so there is no pin to explain.'],
      source: 'project file: wiring.csv',
      isError: true
    });
    return;
  }

  const row =
    selectedWireIndex >= 0 && wiring[selectedWireIndex] ? wiring[selectedWireIndex] : wiring[0];
  const paragraphs = [
    `${row.device} (device pin ${row.device_pin}) connects to board pin ${row.board_pin} with a ${row.signal} signal at ${row.voltage}.`,
    `Reason from wiring.csv: ${row.why}`
  ];
  paragraphs.push(
    selectedWireIndex >= 0
      ? 'This is the wire you selected in the offline wiring diagram.'
      : 'Tip: click any wire in the offline wiring diagram above, then ask again to explain that exact pin.'
  );

  showDoubtReplies({
    title: `Why board pin ${row.board_pin} is used`,
    paragraphs,
    source: 'project file: wiring.csv'
  });
}

function answerUploadProblem() {
  const paragraphs = [];
  const tips = [];

  if (!serialSupported) {
    paragraphs.push(
      secureContextProblem
        ? 'This page is not a secure context, so Web Serial is blocked. Open the dashboard at http://localhost (or HTTPS) to connect the Uno.'
        : 'This browser does not offer Web Serial. Use Chrome or Edge on http://localhost to connect and upload to the Uno.'
    );
  }
  if (!activeIno()) {
    paragraphs.push('This project has no .ino sketch in its folder, so there is nothing to upload yet. Ask staff to include the sketch file.');
  }
  if (lastCompileError) {
    const hint = compileErrorHint(lastCompileError);
    paragraphs.push(`The last compile failed (${hint.title}). Fix that first, because Upload only flashes a sketch that compiled cleanly.`);
  }

  paragraphs.push('Upload runs Verify / Compile first, then sends the compiled sketch over USB using the STK500 bootloader. Work through these checks in order:');
  tips.push(
    'Click Verify / Compile first and fix any red compiler output. A plain-English fix hint appears here automatically.',
    'Connect the Arduino Uno with a data-capable USB cable (not a charge-only cable) and click Connect Arduino Uno (USB).',
    'Pick the Uno port in the browser list. It usually shows as Arduino Uno or USB Serial Device (VID 0x2341 or 0x2A03).',
    'Close the Arduino IDE Serial Monitor and any other program using the same COM port.',
    'If no port appears, unplug and replug the Uno, try another USB port, and check the COM port driver in Device Manager on Windows.',
    'If the bootloader does not respond, keep the Uno connected and press its RESET button right before clicking Upload to Uno.',
    'The sketch must fit the Uno application space (32,256 bytes). Remove large arrays or unused code if it is too big.'
  );

  showDoubtReplies({
    title: 'Upload not working? Try these steps',
    paragraphs,
    tips,
    source: 'Built-in offline hint'
  });
}

function answerLastCompileError() {
  if (!lastCompileError) {
    showDoubtReplies({
      title: 'No compile error recorded yet',
      paragraphs: [
        'Click Verify / Compile in the Mini-IDE first. If the compile fails, a plain-English hint is added here automatically.'
      ],
      source: 'Built-in offline hint'
    });
    return;
  }
  showDoubtReplies(compileErrorHint(lastCompileError));
}

function formatDelayMs(ms) {
  const seconds = Math.round((ms / 1000) * 1000) / 1000;
  return `${ms} ms (${seconds} s)`;
}

function answerDelayQuestion() {
  const ino = activeIno();
  if (!ino) {
    showDoubtReplies({
      title: 'No sketch open',
      paragraphs: ['There is no .ino sketch in this project, so there is no delay() value to change.'],
      source: 'Mini-IDE'
    });
    return;
  }

  const code = currentCode();
  const found = [];
  code.split('\n').forEach((line, index) => {
    const match = /\bdelay\s*\(\s*(\d+)\s*\)/.exec(line);
    if (match) found.push({ line: index + 1, text: line.trim().slice(0, 120), ms: Number(match[1]) });
  });

  if (found.length > 0) {
    showDoubtReplies({
      title: 'How to change speed or delay',
      paragraphs: [
        'Change the number inside delay(...) in the Mini-IDE editor. The number is milliseconds: delay(1000) waits 1 second, delay(500) waits half a second, and delay(100) waits 0.1 second. A smaller number makes the sketch run faster; a larger number makes it slower.',
        'After editing, click Verify / Compile to check the sketch, then Upload to Uno.'
      ],
      list: found.slice(0, 6).map((item) => `Line ${item.line}: ${item.text} waits ${formatDelayMs(item.ms)}`),
      source: `sketch file: ${ino.name}`
    });
    return;
  }

  const usesMillis = /\bmillis\s*\(/.test(code);
  showDoubtReplies({
    title: 'How to change speed or delay',
    paragraphs: [
      'No delay(...) call was found in the current sketch.',
      usesMillis
        ? 'This sketch uses millis() for timing. Look for a number compared with millis(), such as (millis() - previous >= 500), and change that interval in milliseconds.'
        : 'Add delay(milliseconds) inside loop() to slow the sketch down, for example delay(500); for half a second. Reduce an existing delay value to speed it up.'
    ],
    source: `sketch file: ${ino.name}`
  });
}

function answerFreeText(query) {
  const lower = query.toLowerCase();
  const wiring = Array.isArray(project?.wiring) ? project.wiring : [];
  const parts = Array.isArray(project?.parts) ? project.parts : [];
  const replies = [];
  const shownRows = new Set();
  const freshRows = (rows) => rows.filter((row) => {
    if (shownRows.has(row)) return false;
    shownRows.add(row);
    return true;
  });

  for (const entry of findProjectDoubtMatches(query)) {
    replies.push({
      title: entry.question || 'From this project\'s doubts file',
      paragraphs: [entry.answer],
      source: `project file: ${entry.source || 'doubts.json / doubts.txt'}`
    });
  }

  const wantsPower = /\b(battery|batteries|power|gnd|ground|5v|3\.3v|3v3|vin|vcc|supply)\b/.test(lower);
  const batteryMentioned = /\b(battery|batteries)\b/.test(lower);
  const partMatches = findPartMatches(query);
  const wiringMatches = findWiringMatches(query);
  const batteryKnown =
    partMatches.some((part) => /battery|batteries/i.test(part)) ||
    wiringMatches.some((row) => /battery|batteries/i.test(`${row.device} ${row.signal} ${row.voltage} ${row.why}`));

  if (batteryMentioned && !batteryKnown) {
    const rows = freshRows(powerWiringRows());
    replies.push({
      title: 'Battery is not in this project\'s files',
      paragraphs: [
        rows.length > 0
          ? 'The words "battery" or "batteries" do not appear in project.yaml or wiring.csv. These are the power and ground connections the project does use:'
          : `The words "battery" or "batteries" do not appear in project.yaml or wiring.csv, and no power or ground rows were found.${
              parts.length > 0 ? ` Parts listed in project.yaml: ${parts.join(', ')}.` : ''
            }`
      ],
      list: rows.map(wireSummary),
      source: 'project files: project.yaml, wiring.csv'
    });
  }

  if (partMatches.length > 0) {
    const partTokens = partMatches
      .flatMap((part) => tokenizeDoubtQuery(part))
      .filter((token) => token.length >= 3 && !WIRING_QUERY_IGNORE.has(token));
    const relatedRows = freshRows(
      wiring.filter((row) => {
        const haystack = `${row.device} ${row.device_pin} ${row.signal} ${row.why}`.toLowerCase();
        return partTokens.some((token) => haystack.includes(token));
      })
    );
    replies.push({
      title: `Part in project.yaml: ${partMatches.join(', ')}`,
      paragraphs: [
        relatedRows.length > 0
          ? 'This part is listed in the parts list, and these wiring.csv rows mention it:'
          : 'This part is listed in the parts list. No wiring.csv row mentions it by name.'
      ],
      list: relatedRows.map(wireSummary),
      source: 'project files: project.yaml, wiring.csv'
    });
  }

  if (wantsPower && !batteryMentioned && wiringMatches.length === 0) {
    const rows = freshRows(powerWiringRows());
    if (rows.length > 0) {
      replies.push({
        title: 'Power and ground wiring from wiring.csv',
        paragraphs: ['These rows from wiring.csv carry power or ground:'],
        list: rows.map(wireSummary),
        source: 'project file: wiring.csv'
      });
    }
  }

  const remainingWiring = freshRows(wiringMatches);
  if (remainingWiring.length > 0) {
    replies.push({
      title: wantsPower ? 'Power and ground wiring from wiring.csv' : 'Wiring from wiring.csv',
      paragraphs: [`Matching rows for "${query.slice(0, 80)}":`],
      list: remainingWiring.map(wireSummary),
      source: 'project file: wiring.csv'
    });
  }

  for (const hint of findBuiltinHints(lower).slice(0, 2)) {
    replies.push({
      title: hint.title,
      paragraphs: [hint.body],
      tips: hint.tips,
      source: 'Built-in offline hint'
    });
  }

  if (replies.length === 0) {
    const pins = [...new Set(
      wiring.flatMap((row) => [String(row.board_pin || ''), String(row.device_pin || '')]).filter(Boolean)
    )];
    const previewParts = parts.length > 0 ? `Parts in project.yaml: ${parts.join(', ')}.` : '';
    const previewPins = pins.length > 0 ? `Pin names in wiring.csv: ${pins.join(', ')}.` : '';
    replies.push({
      title: 'No offline match found',
      paragraphs: [
        `I could not find "${query.slice(0, 100)}" in project.yaml, wiring.csv, a project doubts file, or the built-in hints.`,
        'Try a board pin such as D6 or A0, a part name from the parts list, GND, battery, or a compiler message such as expected \';\'.',
        [previewParts, previewPins].filter(Boolean).join(' ')
      ].filter(Boolean),
      source: 'Offline keyword match'
    });
  }

  showDoubtReplies(replies);
}

function answerDoubt(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) {
    elements.doubtsInput.focus();
    return;
  }

  const lower = query.toLowerCase();
  const queryHints = findBuiltinHints(lower);

  if (/\bthis pin\b/.test(lower)) {
    answerWhyThisPin();
    return;
  }
  if (
    (/\bupload\b/.test(lower) &&
      /\b(not|fail|failed|failing|working|work|error|problem|issue|stuck|cannot)\b/.test(lower)) ||
    /\bcan'?t upload\b|\bcannot upload\b/.test(lower)
  ) {
    answerUploadProblem();
    return;
  }
  if (/\b(delay|speed|faster|slower|slow|fast)\b/.test(lower)) {
    answerDelayQuestion();
    return;
  }
  if (/compile|compiler/.test(lower) && /(fix|error|fail|failed|last|hint|help|problem|issue)/.test(lower)) {
    if (lastCompileError) answerLastCompileError();
    else if (queryHints.length > 0) answerFreeText(query);
    else answerLastCompileError();
    return;
  }

  answerFreeText(query);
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
elements.serialModeMonitor.addEventListener('click', () => setSerialView('monitor'));
elements.serialModePlotter.addEventListener('click', () => setSerialView('plotter'));
elements.plotPause.addEventListener('click', () => setPlotPaused(!plotPaused));
elements.plotClear.addEventListener('click', clearPlot);
elements.serialPanel.addEventListener('toggle', () => {
  if (elements.serialPanel.open && serialView === 'plotter') {
    updatePlotLabels();
    queuePlotDraw();
  }
});
window.addEventListener('resize', () => {
  if (serialView === 'plotter') queuePlotDraw();
});
elements.doubtsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  answerDoubt(elements.doubtsInput.value);
});
elements.doubtsQuick.addEventListener('click', (event) => {
  const button = event.target.closest('[data-doubt]');
  if (!button) return;
  const question = button.dataset.doubt || '';
  elements.doubtsInput.value = question;
  answerDoubt(question);
});
elements.clearSerial.addEventListener('click', () => {
  serialText = '';
  serialLineBuffer = '';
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
    renderControlCard();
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

updatePlotLabels();
setSerialView('monitor');
elements.plotPause.setAttribute('aria-pressed', 'false');
loadProject();
