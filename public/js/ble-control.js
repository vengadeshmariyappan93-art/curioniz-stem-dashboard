/*
 * Curioniz Car Control — zero-dependency Web Bluetooth panel.
 *
 * Uses the standard Nordic UART Service (NUS):
 *   Service: 6e400001-b5a3-f393-e0a9-e50e24dcca9e
 *   TX:      6e400002-b5a3-f393-e0a9-e50e24dcca9e (write to ESP32)
 *   RX:      6e400003-b5a3-f393-e0a9-e50e24dcca9e (notify from ESP32)
 *
 * All commands are single ASCII strings:
 *   F / B / L / R / S, V1 / V2 / V3, H1 / H0, K
 */

const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX_CHARACTERISTIC = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX_CHARACTERISTIC = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

const COMMAND_LABELS = {
  F: 'Forward',
  B: 'Backward',
  L: 'Left',
  R: 'Right',
  S: 'Stop',
  V1: 'Slow',
  V2: 'Medium',
  V3: 'Fast',
  H1: 'LED on',
  H0: 'LED off',
  K: 'Horn'
};

const MAX_LOG_LINES = 80;
const DEFAULT_HINT =
  "Choose Connect Car, then pick your ESP32 car from the browser's Bluetooth list.";
const UNSUPPORTED_HINT =
  'Web Bluetooth is not available in this browser. Open this page in Chrome or Edge on Android or desktop.';

const elements = {
  page: document.getElementById('ble-control-page'),
  projectContext: document.getElementById('ble-project-context'),
  projectContextName: document.getElementById('ble-project-context-name'),
  projectContextBack: document.getElementById('ble-project-context-back'),
  unsupported: document.getElementById('ble-unsupported'),
  statusPill: document.getElementById('ble-status-pill'),
  connectButton: document.getElementById('ble-connect'),
  connectHint: document.getElementById('ble-connect-hint'),
  dpadButtons: Array.from(document.querySelectorAll('#ble-dpad .ble-pad')),
  stopButton: document.getElementById('ble-stop'),
  speedButtons: Array.from(document.querySelectorAll('.ble-speed-btn')),
  ledButton: document.getElementById('ble-led-toggle'),
  ledLabel: document.getElementById('ble-led-label'),
  hornButton: document.getElementById('ble-horn'),
  log: document.getElementById('ble-log'),
  logEmpty: document.getElementById('ble-log-empty'),
  logCount: document.getElementById('ble-log-count')
};

const controlButtons = [
  ...elements.dpadButtons,
  elements.stopButton,
  ...elements.speedButtons,
  elements.ledButton,
  elements.hornButton
].filter(Boolean);

let bluetoothAvailable = supportsWebBluetooth();
let connectionState = 'disconnected'; // disconnected | connecting | connected
let device = null;
let txCharacteristic = null;
let rxCharacteristic = null;
let writeQueue = Promise.resolve();
let activePad = null;
let activePointerId = null;
let ledOn = false;
let selectedSpeed = null;

function supportsWebBluetooth() {
  return Boolean(
    typeof navigator !== 'undefined' &&
      'bluetooth' in navigator &&
      navigator.bluetooth &&
      typeof navigator.bluetooth.requestDevice === 'function'
  );
}

function deviceLabel(target = device) {
  const name = target && typeof target.name === 'string' ? target.name.trim() : '';
  return name || 'ESP32 car';
}

function describeError(error) {
  if (!error) return 'Unknown Bluetooth error.';
  if (typeof error === 'string') return error;
  if (error.message) return error.message;
  if (error.name) return error.name;
  return 'Unknown Bluetooth error.';
}

function timestamp() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function appendLog(kind, text) {
  if (!elements.log) return;

  if (elements.logEmpty) elements.logEmpty.hidden = true;

  const line = document.createElement('div');
  line.className = `ble-log-line is-${kind}`;

  const time = document.createElement('span');
  time.className = 'ble-log-time';
  time.textContent = timestamp();

  const direction = document.createElement('span');
  direction.className = 'ble-log-dir';
  direction.textContent =
    kind === 'tx' ? 'TX' : kind === 'rx' ? 'RX' : kind === 'error' ? 'ERR' : 'SYS';

  const message = document.createElement('span');
  message.className = 'ble-log-text';
  message.textContent = text;

  line.append(time, direction, message);
  elements.log.appendChild(line);

  while (elements.log.querySelectorAll('.ble-log-line').length > MAX_LOG_LINES) {
    const oldest = elements.log.querySelector('.ble-log-line');
    if (!oldest) break;
    oldest.remove();
  }

  if (elements.logCount) {
    const shown = elements.log.querySelectorAll('.ble-log-line').length;
    elements.logCount.textContent = `${shown} ${shown === 1 ? 'entry' : 'entries'}`;
  }

  elements.log.scrollTop = elements.log.scrollHeight;
}

function setHint(message = DEFAULT_HINT, tone = '') {
  if (!elements.connectHint) return;
  elements.connectHint.textContent = message;
  elements.connectHint.className = `ble-connect-hint${tone ? ` is-${tone}` : ''}`;
}

function syncModeButtons() {
  if (elements.ledButton) {
    elements.ledButton.setAttribute('aria-pressed', String(ledOn));
    elements.ledButton.classList.toggle('is-active', ledOn);
  }
  if (elements.ledLabel) {
    elements.ledLabel.textContent = ledOn ? 'LED On' : 'LED Off';
  }

  for (const button of elements.speedButtons) {
    const selected = button.dataset.command === selectedSpeed;
    button.setAttribute('aria-pressed', String(selected));
    button.classList.toggle('is-selected', selected);
  }
}

function syncUi() {
  const connected = connectionState === 'connected';
  const connecting = connectionState === 'connecting';

  if (elements.page) {
    elements.page.dataset.connection = connectionState;
  }

  if (elements.connectButton) {
    elements.connectButton.disabled = !bluetoothAvailable || connecting;
    elements.connectButton.textContent = connecting
      ? 'Connecting...'
      : connected
        ? 'Disconnect'
        : 'Connect Car';
    elements.connectButton.setAttribute('aria-busy', String(connecting));
    elements.connectButton.classList.toggle('btn-primary', !connected);
    elements.connectButton.classList.toggle('btn-danger', connected);
  }

  for (const button of controlButtons) {
    button.disabled = !connected;
  }

  syncModeButtons();
}

function setStatus(state, name = '') {
  connectionState = state;
  if (elements.statusPill) {
    elements.statusPill.dataset.state = state;
    if (state === 'connected') {
      elements.statusPill.textContent = `Connected to ${name || deviceLabel()}`;
    } else if (state === 'connecting') {
      elements.statusPill.textContent = 'Connecting';
    } else {
      elements.statusPill.textContent = 'Disconnected';
    }
  }
  syncUi();
}

function encodeAscii(command) {
  const bytes = new Uint8Array(command.length);
  for (let index = 0; index < command.length; index += 1) {
    bytes[index] = command.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function writeCharacteristicValue(command) {
  const characteristic = txCharacteristic;
  if (!characteristic) {
    return Promise.reject(new Error('No write characteristic is available.'));
  }

  const payload = encodeAscii(command);
  const properties = characteristic.properties || {};

  if (
    properties.writeWithoutResponse &&
    typeof characteristic.writeValueWithoutResponse === 'function'
  ) {
    return characteristic.writeValueWithoutResponse(payload);
  }
  if (typeof characteristic.writeValue === 'function') {
    return characteristic.writeValue(payload);
  }
  if (typeof characteristic.writeValueWithoutResponse === 'function') {
    return characteristic.writeValueWithoutResponse(payload);
  }
  return Promise.reject(new Error('The write characteristic is not writable.'));
}

function enqueueWrite(command, source = '') {
  if (!txCharacteristic || connectionState !== 'connected') {
    return Promise.resolve(false);
  }

  const label = COMMAND_LABELS[command] ? ` (${COMMAND_LABELS[command]})` : '';
  const suffix = source ? ` · ${source}` : '';
  appendLog('tx', `${command}${label}${suffix}`);

  writeQueue = writeQueue
    .then(() => {
      if (!txCharacteristic || connectionState !== 'connected') return false;
      return writeCharacteristicValue(command).then(() => true);
    })
    .catch((error) => {
      appendLog('error', `Write failed for ${command}: ${describeError(error)}`);
      return false;
    });

  return writeQueue;
}

function sendCommand(command, source = '') {
  if (connectionState !== 'connected' || !txCharacteristic) return false;
  void enqueueWrite(command, source);
  return true;
}

function handleRxNotification(event) {
  const value = event && event.target ? event.target.value : null;
  if (!value) return;

  let bytes;
  if (value instanceof DataView) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else if (value instanceof Uint8Array) {
    bytes = value;
  } else if (value.buffer) {
    bytes = new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength || value.buffer.byteLength);
  } else {
    bytes = new Uint8Array(value);
  }

  let text = '';
  try {
    text = new TextDecoder('utf-8').decode(bytes);
  } catch {
    for (const byte of bytes) text += String.fromCharCode(byte);
  }

  const compact = text
    .replace(/\r?\n/g, ' / ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '.')
    .trim();

  appendLog('rx', compact ? `"${compact}"` : '(empty)');
}

function detachDeviceListeners() {
  if (device) {
    try {
      device.removeEventListener('gattserverdisconnected', handleGattDisconnected);
    } catch {
      /* ignore */
    }
  }
  if (rxCharacteristic) {
    try {
      rxCharacteristic.removeEventListener('characteristicvaluechanged', handleRxNotification);
    } catch {
      /* ignore */
    }
  }
}

function clearActivePad({ sendStop = true } = {}) {
  if (!activePad) return;
  const pad = activePad;
  activePad = null;
  activePointerId = null;
  pad.classList.remove('is-pressed');

  if (sendStop && connectionState === 'connected') {
    sendCommand('S', 'D-Pad release safety');
  }
}

function resetModeState() {
  ledOn = false;
  selectedSpeed = null;
  syncModeButtons();
}

function handleGattDisconnected() {
  const name = deviceLabel();
  clearActivePad({ sendStop: false });
  detachDeviceListeners();
  device = null;
  txCharacteristic = null;
  rxCharacteristic = null;
  writeQueue = Promise.resolve();
  resetModeState();
  setStatus('disconnected');
  setHint('The car disconnected. Choose Connect Car to reconnect.');
  appendLog('sys', `${name} disconnected.`);
}

function describeConnectError(error, stage) {
  const name = error && error.name ? error.name : '';
  if (stage === 'connecting' && name === 'NotFoundError') {
    return 'Could not find the Nordic UART Service (NUS) on that device. Check that the ESP32 car firmware uses the standard NUS UUIDs.';
  }
  if (name === 'SecurityError' || name === 'NotAllowedError') {
    return 'Bluetooth permission was blocked. Allow Bluetooth access in the browser and try again.';
  }
  if (name === 'NetworkError') {
    return 'The Bluetooth connection was interrupted or timed out. Move closer to the car and try again.';
  }
  return `Could not connect to the car: ${describeError(error)}`;
}

async function connectCar() {
  if (!bluetoothAvailable || connectionState !== 'disconnected') return;

  setStatus('connecting');
  setHint('Select your ESP32 car in the Bluetooth chooser...');
  appendLog('sys', 'Requesting Bluetooth device...');

  let stage = 'choosing';
  let selected = null;

  try {
    selected = await navigator.bluetooth.requestDevice({
      filters: [{ services: [NUS_SERVICE] }],
      optionalServices: [NUS_SERVICE]
    });
    if (!selected) throw new Error('No Bluetooth device was selected.');

    stage = 'connecting';
    device = selected;
    device.addEventListener('gattserverdisconnected', handleGattDisconnected);
    appendLog('sys', `Selected ${deviceLabel(device)}.`);

    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(NUS_SERVICE);
    txCharacteristic = await service.getCharacteristic(NUS_TX_CHARACTERISTIC);

    try {
      rxCharacteristic = await service.getCharacteristic(NUS_RX_CHARACTERISTIC);
      rxCharacteristic.addEventListener('characteristicvaluechanged', handleRxNotification);
      if (typeof rxCharacteristic.startNotifications === 'function') {
        await rxCharacteristic.startNotifications();
      }
    } catch (rxError) {
      if (rxCharacteristic) {
        try {
          rxCharacteristic.removeEventListener('characteristicvaluechanged', handleRxNotification);
        } catch {
          /* ignore */
        }
      }
      rxCharacteristic = null;
      appendLog('sys', `RX notifications unavailable: ${describeError(rxError)}`);
    }

    if (!device.gatt || !device.gatt.connected) {
      throw new Error('The car disconnected during setup.');
    }

    writeQueue = Promise.resolve();
    const name = deviceLabel(device);
    setStatus('connected', name);
    setHint(
      `Connected to ${name}. Hold a direction to drive; release to send S automatically.`,
      'success'
    );
    appendLog('sys', `Connected to ${name}. Ready for commands.`);
  } catch (error) {
    const cancelled =
      stage === 'choosing' &&
      error &&
      (error.name === 'NotFoundError' || error.name === 'AbortError');
    const message = cancelled
      ? 'No car selected. Make sure the ESP32 is powered on and nearby, then choose Connect Car again.'
      : describeConnectError(error, stage);

    detachDeviceListeners();
    const failedDevice = device || selected;
    device = null;
    txCharacteristic = null;
    rxCharacteristic = null;
    writeQueue = Promise.resolve();
    resetModeState();

    if (failedDevice && failedDevice.gatt && failedDevice.gatt.connected) {
      try {
        failedDevice.gatt.disconnect();
      } catch {
        /* ignore */
      }
    }

    setStatus('disconnected');
    setHint(message, cancelled ? '' : 'error');
    appendLog(
      cancelled ? 'sys' : 'error',
      cancelled ? 'Connection cancelled: no device selected.' : message
    );
  }
}

async function disconnectCar() {
  if (connectionState !== 'connected') return;

  const name = deviceLabel();
  const previousDevice = device;

  clearActivePad({ sendStop: false });
  appendLog('sys', 'Sending safety stop before disconnecting...');
  await enqueueWrite('S', 'Disconnect safety stop');

  detachDeviceListeners();
  device = null;
  txCharacteristic = null;
  rxCharacteristic = null;
  writeQueue = Promise.resolve();
  resetModeState();

  setStatus('disconnected');
  setHint();
  if (previousDevice && previousDevice.gatt && previousDevice.gatt.connected) {
    try {
      previousDevice.gatt.disconnect();
    } catch {
      /* ignore */
    }
  }
  appendLog('sys', `Disconnected from ${name}.`);
}

function sendPadCommand(pad) {
  const command = pad && pad.dataset ? pad.dataset.command : '';
  if (!command) return false;
  return sendCommand(command, 'D-Pad');
}

function handlePadPointerDown(event) {
  const pad = event.currentTarget;
  if (connectionState !== 'connected') return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;

  event.preventDefault();

  if (activePad && activePad !== pad) {
    clearActivePad({ sendStop: true });
  }

  activePad = pad;
  activePointerId = event.pointerId;
  pad.classList.add('is-pressed');
  try {
    pad.setPointerCapture(event.pointerId);
  } catch {
    /* pointer capture may be unavailable */
  }
  sendPadCommand(pad);
}

function handlePadPointerEnd(event) {
  const pad = event.currentTarget;
  if (activePad !== pad) return;
  if (
    event &&
    event.pointerId !== undefined &&
    activePointerId !== null &&
    event.pointerId !== activePointerId
  ) {
    return;
  }
  clearActivePad({ sendStop: true });
}

function handlePadKeyDown(event) {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  if (event.repeat) return;
  event.preventDefault();

  const pad = event.currentTarget;
  if (activePad === pad) return;
  if (activePad) clearActivePad({ sendStop: true });

  activePad = pad;
  activePointerId = null;
  pad.classList.add('is-pressed');
  sendPadCommand(pad);
}

function handlePadKeyUp(event) {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  const pad = event.currentTarget;
  if (activePad !== pad) return;
  event.preventDefault();
  clearActivePad({ sendStop: true });
}

function wireEvents() {
  if (elements.connectButton) {
    elements.connectButton.addEventListener('click', () => {
      if (!bluetoothAvailable) return;
      if (connectionState === 'connected') {
        void disconnectCar();
      } else if (connectionState === 'disconnected') {
        void connectCar();
      }
    });
  }

  for (const pad of elements.dpadButtons) {
    pad.addEventListener('pointerdown', handlePadPointerDown);
    pad.addEventListener('pointerup', handlePadPointerEnd);
    pad.addEventListener('pointercancel', handlePadPointerEnd);
    pad.addEventListener('lostpointercapture', handlePadPointerEnd);
    pad.addEventListener('keydown', handlePadKeyDown);
    pad.addEventListener('keyup', handlePadKeyUp);
    pad.addEventListener('blur', () => {
      if (activePad === pad) clearActivePad({ sendStop: true });
    });
    pad.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  if (elements.stopButton) {
    elements.stopButton.addEventListener('click', () => {
      sendCommand('S', 'STOP button');
    });
  }

  for (const button of elements.speedButtons) {
    button.addEventListener('click', () => {
      const command = button.dataset.command || '';
      if (!command) return;
      if (!sendCommand(command, 'Speed selector')) return;
      selectedSpeed = command;
      syncModeButtons();
    });
  }

  if (elements.ledButton) {
    elements.ledButton.addEventListener('click', () => {
      const nextState = !ledOn;
      const command = nextState ? 'H1' : 'H0';
      if (!sendCommand(command, 'LED toggle')) return;
      ledOn = nextState;
      syncModeButtons();
    });
  }

  if (elements.hornButton) {
    elements.hornButton.addEventListener('click', () => {
      sendCommand('K', 'Horn button');
    });
  }

  window.addEventListener('blur', () => clearActivePad({ sendStop: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearActivePad({ sendStop: true });
  });
}

function initProjectContext() {
  const slug = new URL(window.location.href).searchParams.get('project');
  if (!slug || !/^[a-z0-9][a-z0-9-]{0,80}$/i.test(slug)) return;
  if (!elements.projectContext) return;

  elements.projectContext.hidden = false;
  if (elements.projectContextName) {
    elements.projectContextName.textContent = slug;
  }
  if (elements.projectContextBack) {
    elements.projectContextBack.href = `/project.html?id=${encodeURIComponent(slug)}`;
  }

  fetch(`/api/projects/${encodeURIComponent(slug)}`, {
    headers: { Accept: 'application/json' }
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      const name = data && data.project && typeof data.project.name === 'string' ? data.project.name.trim() : '';
      if (name && elements.projectContextName) {
        elements.projectContextName.textContent = name;
      }
    })
    .catch(() => {
      /* Project context is optional; keep the fallback slug. */
    });
}

function init() {
  if (!elements.page || !elements.connectButton) return;

  initProjectContext();
  wireEvents();

  if (!bluetoothAvailable) {
    if (elements.unsupported) elements.unsupported.hidden = false;
    setHint(UNSUPPORTED_HINT, 'error');
  } else {
    setHint();
  }

  resetModeState();
  setStatus('disconnected');

  if (!bluetoothAvailable) {
    appendLog('sys', 'Web Bluetooth is not available in this browser.');
  }
}

init();
