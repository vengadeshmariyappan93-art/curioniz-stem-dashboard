/* Arduino Uno USB flashing over Web Serial (STK500v1 / Optiboot). */

const STK = Object.freeze({
  GET_SYNC: 0x30,
  GET_PARAMETER: 0x41,
  SET_DEVICE: 0x42,
  SET_DEVICE_EXT: 0x45,
  ENTER_PROGMODE: 0x50,
  LEAVE_PROGMODE: 0x51,
  LOAD_ADDRESS: 0x55,
  PROG_PAGE: 0x64,
  READ_PAGE: 0x74,
  CRC_EOP: 0x20,
  INSYNC: 0x14,
  OK: 0x10
});

const UNO_APPLICATION_BYTES = 32_256;
const UNO_PAGE_SIZE = 128;

// ATmega328P STK500 device parameters. Optiboot reads and ignores these bytes,
// but they are the values avrdude uses when talking to an Arduino Uno.
const SET_DEVICE_BYTES = [
  0x86, 0x00, 0x00, 0x01, 0x01, 0x01, 0x01, 0x03, 0xff, 0xff,
  0xff, 0xff, 0x00, 0x80, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00
];
const SET_DEVICE_EXT_BYTES = [0x05, 0x04, 0xd7, 0xa0, 0x00];

const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

function hexByte(value) {
  return `0x${Number(value).toString(16).padStart(2, '0')}`;
}

export class IntelHexError extends Error {}

/**
 * Parse Intel HEX into a flat flash image.
 * Returns { bytes, maxAddress } where maxAddress is the first unused byte.
 */
export function parseIntelHex(text, maxBytes = UNO_APPLICATION_BYTES) {
  const image = new Uint8Array(maxBytes).fill(0xff);
  const source = String(text ?? '');
  const lines = source.split(/\r?\n/);
  let baseAddress = 0;
  let maxAddress = 0;
  let sawData = false;
  let sawEof = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    if (!line) continue;
    if (!line.startsWith(':')) {
      throw new IntelHexError(`Intel HEX line ${lineIndex + 1} does not start with ":".`);
    }
    const hex = line.slice(1);
    if (hex.length < 10 || hex.length % 2 !== 0) {
      throw new IntelHexError(`Intel HEX line ${lineIndex + 1} has an invalid length.`);
    }

    const record = new Uint8Array(hex.length / 2);
    for (let i = 0; i < record.length; i += 1) {
      const value = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      if (!Number.isFinite(value)) {
        throw new IntelHexError(`Intel HEX line ${lineIndex + 1} contains a non-hex character.`);
      }
      record[i] = value;
    }

    const length = record[0];
    const address = (record[1] << 8) | record[2];
    const recordType = record[3];
    if (record.length !== length + 5) {
      throw new IntelHexError(`Intel HEX line ${lineIndex + 1} has a byte-count mismatch.`);
    }

    let sum = 0;
    for (const byte of record) sum = (sum + byte) & 0xff;
    if (sum !== 0) {
      throw new IntelHexError(`Intel HEX line ${lineIndex + 1} has a bad checksum.`);
    }

    if (recordType === 0x00) {
      const absolute = baseAddress + address;
      if (length > 0) {
        if (absolute + length > maxBytes) {
          throw new IntelHexError(
            `Intel HEX writes past the Uno application space (0x${maxBytes.toString(16)}).`
          );
        }
        image.set(record.subarray(4, 4 + length), absolute);
        maxAddress = Math.max(maxAddress, absolute + length);
        sawData = true;
      }
    } else if (recordType === 0x01) {
      sawEof = true;
      break;
    } else if (recordType === 0x02) {
      if (length < 2) throw new IntelHexError('Intel HEX extended-segment record is too short.');
      baseAddress = ((record[4] << 8) | record[5]) * 16;
    } else if (recordType === 0x04) {
      if (length < 2) throw new IntelHexError('Intel HEX extended-linear record is too short.');
      baseAddress = ((record[4] << 8) | record[5]) << 16;
    } else if (recordType === 0x03 || recordType === 0x05) {
      // Start-address records are not needed for a plain flash write.
    } else {
      throw new IntelHexError(`Unsupported Intel HEX record type ${hexByte(recordType)}.`);
    }
  }

  if (!sawEof) throw new IntelHexError('Intel HEX is missing the end-of-file record (type 01).');
  if (!sawData || maxAddress === 0) throw new IntelHexError('Intel HEX contains no program data.');

  return {
    bytes: image.slice(0, maxAddress),
    maxAddress
  };
}

/**
 * Extract plot values from one Serial line: a single number, whitespace-separated
 * numbers, or comma/semicolon-separated values (labels such as "Temp: 24.5" are
 * allowed). Used by the offline Serial Plotter.
 */
export function parsePlotValues(line) {
  const values = [];
  const parts = String(line ?? '').split(/[,;]+/);
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (/^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?)+$/.test(part)) {
      for (const token of part.split(/\s+/)) values.push(Number(token));
      continue;
    }
    const matches = part.match(/-?\d+(?:\.\d+)?/g);
    if (matches && matches.length > 0) {
      values.push(Number(matches[matches.length - 1]));
    }
  }
  return values.filter((value) => Number.isFinite(value));
}

export class SerialLink {
  constructor(port) {
    this.port = port;
    this.reader = null;
    this.writer = null;
    this.buffer = new Uint8Array(0);
    this.waiters = [];
    this.onData = null;
    this.onError = null;
    this.closed = true;
    this.baudRate = null;
    this.reading = false;
  }

  get isOpen() {
    return !this.closed && Boolean(this.reader) && Boolean(this.writer);
  }

  async open(baudRate) {
    if (!this.closed) {
      if (this.baudRate === baudRate) return;
      await this.close();
    }

    await this.port.open({
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      bufferSize: 4096
    });

    this.closed = false;
    this.baudRate = baudRate;
    this.buffer = new Uint8Array(0);
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.reading = true;
    this.readLoop();
  }

  async readLoop() {
    try {
      while (!this.closed) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value && value.byteLength) this.push(value);
      }
    } catch (error) {
      if (!this.closed && typeof this.onError === 'function') {
        this.onError(error);
      }
    }
  }

  push(chunk) {
    if (typeof this.onData === 'function') {
      this.onData(chunk);
      return;
    }

    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    this.drainWaiters();
  }

  drainWaiters() {
    while (this.waiters.length > 0 && this.buffer.length >= this.waiters[0].length) {
      const waiter = this.waiters.shift();
      window.clearTimeout(waiter.timer);
      const output = this.buffer.slice(0, waiter.length);
      this.buffer = this.buffer.slice(waiter.length);
      waiter.resolve(output);
    }
  }

  readExact(length, timeoutMs = 1500) {
    if (this.closed) return Promise.reject(new Error('The serial port is closed.'));

    if (this.buffer.length >= length) {
      const output = this.buffer.slice(0, length);
      this.buffer = this.buffer.slice(length);
      return Promise.resolve(output);
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        length,
        resolve,
        reject,
        timer: window.setTimeout(() => {
          this.waiters = this.waiters.filter((item) => item !== waiter);
          reject(new Error('Timed out waiting for a response from the Arduino.'));
        }, timeoutMs)
      };
      this.waiters.push(waiter);
    });
  }

  flushInput() {
    this.buffer = new Uint8Array(0);
  }

  async write(bytes) {
    if (this.closed || !this.writer) throw new Error('The serial port is not open.');
    await this.writer.write(new Uint8Array(bytes));
  }

  async setDTR(value) {
    if (this.closed) return;
    await this.port.setSignals({ dataTerminalReady: Boolean(value) });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;

    for (const waiter of this.waiters) {
      window.clearTimeout(waiter.timer);
      waiter.reject(new Error('The serial port was closed.'));
    }
    this.waiters = [];
    this.buffer = new Uint8Array(0);

    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        /* already closed */
      }
      try {
        this.reader.releaseLock();
      } catch {
        /* already released */
      }
      this.reader = null;
    }

    if (this.writer) {
      try {
        this.writer.releaseLock();
      } catch {
        /* already released */
      }
      this.writer = null;
    }

    this.reading = false;
    try {
      await this.port.close();
    } catch {
      /* device may already be gone */
    }
    this.baudRate = null;
  }
}

async function resetIntoBootloader(link) {
  try {
    await link.setDTR(false);
    await sleep(250);
    await link.setDTR(true);
    await sleep(50);
  } catch {
    // Some USB-serial clones do not expose the DTR signal. The Uno may still
    // be in the bootloader if it was just plugged in or reset by hand.
  }
  link.flushInput();
}

async function expectAck(link, timeoutMs = 2500) {
  const response = await link.readExact(2, timeoutMs);
  if (response[0] !== STK.INSYNC) {
    throw new Error(
      `Arduino bootloader is out of sync (expected ${hexByte(STK.INSYNC)}, received ${hexByte(response[0])}).`
    );
  }
  if (response[1] !== STK.OK) {
    throw new Error(
      `Arduino bootloader rejected a command (expected ${hexByte(STK.OK)}, received ${hexByte(response[1])}).`
    );
  }
}

async function sendAckCommand(link, bytes, timeoutMs = 2500) {
  await link.write(bytes);
  await expectAck(link, timeoutMs);
}

async function getParameter(link, parameter) {
  await link.write([STK.GET_PARAMETER, parameter, STK.CRC_EOP]);
  const response = await link.readExact(3, 2500);
  if (response[0] !== STK.INSYNC) {
    throw new Error('Arduino bootloader is out of sync while reading parameters.');
  }
  if (response[2] !== STK.OK) {
    throw new Error('Arduino bootloader rejected the parameter request.');
  }
  return response[1];
}

async function syncBootloader(link, onLog) {
  const attempts = 20;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      link.flushInput();
      await link.write([STK.GET_SYNC, STK.CRC_EOP]);
      const response = await link.readExact(2, 220);
      if (response[0] === STK.INSYNC && response[1] === STK.OK) return;
    } catch {
      /* retry */
    }
    if (attempt === 8) await resetIntoBootloader(link);
    await sleep(80);
  }
  if (typeof onLog === 'function') onLog('No bootloader response after 20 sync attempts.');
  throw new Error(
    'The Arduino Uno bootloader did not respond. Check the USB cable, close the Arduino IDE Serial Monitor, and try again.'
  );
}

async function loadAddress(link, byteAddress) {
  const wordAddress = (byteAddress / 2) | 0;
  await sendAckCommand(link, [
    STK.LOAD_ADDRESS,
    wordAddress & 0xff,
    (wordAddress >> 8) & 0xff,
    STK.CRC_EOP
  ]);
}

async function programPage(link, page, onLog) {
  const attempts = 3;
  let lastMismatch = -1;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await loadAddress(link, page.address);

    const packet = new Uint8Array(5 + page.data.length);
    packet[0] = STK.PROG_PAGE;
    packet[1] = (page.data.length >> 8) & 0xff;
    packet[2] = page.data.length & 0xff;
    packet[3] = 0x46; // 'F' = flash
    packet.set(page.data, 4);
    packet[packet.length - 1] = STK.CRC_EOP;

    await link.write(packet);
    await expectAck(link, 5000);

    const readback = await readPage(link, page.address, page.data.length);
    let mismatch = -1;
    for (let i = 0; i < page.data.length; i += 1) {
      if (readback[i] !== page.data[i]) {
        mismatch = i;
        break;
      }
    }

    if (mismatch === -1) return;
    lastMismatch = page.address + mismatch;
    if (typeof onLog === 'function') {
      onLog(`Verify mismatch at 0x${lastMismatch.toString(16)}; retrying page.`);
    }
  }

  throw new Error(
    `Could not verify the flash write at byte 0x${Math.max(0, lastMismatch).toString(16)}. ` +
      'Try a different USB cable, close other serial programs, or reset the Uno and upload again.'
  );
}

async function readPage(link, byteAddress, length) {
  const wordAddress = (byteAddress / 2) | 0;
  await sendAckCommand(link, [
    STK.LOAD_ADDRESS,
    wordAddress & 0xff,
    (wordAddress >> 8) & 0xff,
    STK.CRC_EOP
  ]);

  await link.write([
    STK.READ_PAGE,
    (length >> 8) & 0xff,
    length & 0xff,
    0x46, // 'F' = flash
    STK.CRC_EOP
  ]);

  const sync = await link.readExact(1, 3000);
  if (sync[0] !== STK.INSYNC) {
    throw new Error(`Arduino bootloader is out of sync while verifying (${hexByte(sync[0])}).`);
  }
  const data = await link.readExact(length, 4000);
  const done = await link.readExact(1, 2000);
  if (done[0] !== STK.OK) {
    throw new Error('Arduino bootloader did not finish the verification read.');
  }
  return data;
}

async function leaveProgramMode(link) {
  try {
    await sendAckCommand(link, [STK.LEAVE_PROGMODE, STK.CRC_EOP], 1500);
  } catch {
    // Optiboot starts the sketch via a watchdog reset as soon as it sees the
    // command. A missing final ACK does not mean the upload failed.
  }
}

/**
 * Flash an Intel HEX image to a connected Arduino Uno using STK500v1.
 * The caller owns the SerialLink and must close it afterwards.
 */
export async function flashIntelHex(link, hexText, options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  if (!link || !link.isOpen) throw new Error('Open the Arduino Uno serial port before uploading.');

  const parsed = parseIntelHex(hexText, UNO_APPLICATION_BYTES);
  onLog(`Intel HEX parsed: ${parsed.maxAddress} bytes of application flash.`);

  onLog('Resetting the Uno into the Optiboot bootloader...');
  await resetIntoBootloader(link);
  await syncBootloader(link, onLog);
  onLog('Bootloader synchronized.');

  try {
    const major = await getParameter(link, 0x81);
    const minor = await getParameter(link, 0x82);
    onLog(`Optiboot version ${major}.${minor} reported by the Uno.`);
  } catch {
    // Some older bootloaders do not implement GET_PARAMETER. Flashing still
    // works without the version number.
    link.flushInput();
    onLog('Bootloader did not report a version; continuing.');
  }

  await sendAckCommand(link, [STK.SET_DEVICE, ...SET_DEVICE_BYTES, STK.CRC_EOP]);
  await sendAckCommand(link, [STK.SET_DEVICE_EXT, ...SET_DEVICE_EXT_BYTES, STK.CRC_EOP]);
  await sendAckCommand(link, [STK.ENTER_PROGMODE, STK.CRC_EOP]);
  onLog('Entered programming mode.');

  const totalPages = Math.ceil(parsed.maxAddress / UNO_PAGE_SIZE);
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const address = pageIndex * UNO_PAGE_SIZE;
    const data = new Uint8Array(UNO_PAGE_SIZE).fill(0xff);
    data.set(parsed.bytes.subarray(address, Math.min(address + UNO_PAGE_SIZE, parsed.maxAddress)), 0);

    await programPage(link, { address, data }, onLog);
    onProgress({
      page: pageIndex + 1,
      totalPages,
      bytesWritten: Math.min((pageIndex + 1) * UNO_PAGE_SIZE, parsed.maxAddress),
      totalBytes: parsed.maxAddress
    });

    if (pageIndex === 0 || (pageIndex + 1) % 16 === 0 || pageIndex + 1 === totalPages) {
      onLog(`Wrote and verified page ${pageIndex + 1}/${totalPages}.`);
    }
  }

  await leaveProgramMode(link);
  onLog('Upload complete. The Uno is restarting with the new sketch.');
  return {
    bytesWritten: parsed.maxAddress,
    pages: totalPages
  };
}
