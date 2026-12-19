# Curioniz STEM Project Dashboard

An offline classroom web app for browsing STEM projects, viewing wiring diagrams generated
from each project's `wiring.csv`, and editing/compiling/flashing Arduino Uno sketches from a
built-in Mini-IDE with a Serial Monitor, a live Serial Plotter, and an offline Doubts & Hints
box.

There are **no AI models, external chat services, API keys, or npm dependencies**. The server
uses only Node.js built-ins (multipart, YAML, and CSV parsing are implemented locally), and
Doubts & Hints answers with keyword matching against the project files and built-in hints.

## Requirements

- Node.js 18 or newer (tested on Node 24).
- Chrome or Edge on `http://localhost` if you want to use Web Serial (compile, copy, and the
  serial monitor UI still load in other browsers, but USB controls stay disabled).

## Start

```powershell
cd stem-dashboard
npm start
```

Then open <http://localhost:3000>.

The first start copies the example project from `seed/temperature-humidity-logger/` into
`uploads/` and writes the index to `data/projects.json`.

Environment overrides:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Listen port (`0` = random free port) |
| `HOST` | `0.0.0.0` | Bind address |
| `STORAGE_DIR` | app directory | Holds `data/` (project index) and `uploads/` |
| `STAFF_PASSWORD` | unset | When set, uploads and staff deletes require the matching `x-staff-password` header |
| `ARDUINO_DIRECTORIES_USER` | `/root/Arduino` | Arduino user folder; its `libraries` subfolder is passed to `arduino-cli` when present |

The server creates `STORAGE_DIR/data/projects.json` and `STORAGE_DIR/uploads/<projectId>/`
automatically.

## Docker

```powershell
docker build -t curioniz-stem-dashboard .
docker run --rm -p 3000:3000 -v curioniz-data:/data curioniz-stem-dashboard
```

The image installs `arduino-cli`, the `arduino:avr` core, and the standard Curioniz workshop
libraries, so Verify / Compile works without installing anything on the host. The build log
prints `arduino-cli lib list` after the library install, and the server prints one startup
line showing whether the Arduino libraries folder exists and which libraries are installed.
`/data` is declared as a volume; mount it to keep projects across container restarts.

To require a staff password in the container:

```powershell
docker run --rm -p 3000:3000 -v curioniz-data:/data \
  -e STAFF_PASSWORD=choose-a-password curioniz-stem-dashboard
```

Then enter the same password on the Staff Upload page. The same password protects both
uploads and deleting existing projects. When `STAFF_PASSWORD` is unset, both stay open (the
default for local classroom use).

## Pages

- `/` — debounced (300 ms) fuzzy search over project names and `related_topics`, project cards.
- `/upload` — staff folder upload with validation feedback and one-click sample downloads,
  plus **Manage Existing Projects** with Refresh, Open, and a two-step Delete confirmation.
- `/project.html?id=<projectId>` — metadata, interactive wiring diagram, 6-column pin table,
  circuit-simulation status, parts list, file downloads, the Arduino Uno Mini-IDE, a Serial
  Monitor with an offline Serial Plotter tab, and **Doubts & Hints** below the Mini-IDE.

Every displayed pin, voltage, and code value is read from the uploaded project files. Missing
optional fields show "not in project files".

## Project folder format

```text
my-project/
  project.yaml     required
  wiring.csv       required
  sketch.ino       recommended
  diagram.json     optional
  doubts.json      optional
  doubts.txt       optional
```

`project.yaml` requires non-empty `name`, `level`, and `time`. Optional keys: `related_topics`,
`safety_note`, `parts`, `simulation_url` (http/https only).

`wiring.csv` must have exactly these six columns, with a non-empty `why` on every row:

```csv
device,board_pin,device_pin,signal,voltage,why
```

`doubts.json` / `doubts.txt` add project-specific answers to Doubts & Hints. `doubts.json` can
be an array or an object with `doubts`/`items`; each entry has `question` (or `q`), `answer`
(or `a`), and optional `keywords`. `doubts.txt` accepts `Q:` / `A:` pairs, `question | answer`
lines, or blank-line-separated blocks. Answers are matched offline by keywords alongside the
live `wiring.csv` rows and built-in hints for common compile errors, USB/port problems, `tone`,
and `analogRead`.

Upload limits: 1 MB per file, 10 MB total. Allowed extensions: `.yaml .yml .csv .ino .cpp .h
.c .py .md .txt .json`. Unsafe paths (`..`, absolute paths, drive letters, paths that escape the
project folder) are rejected.

## Arduino compilation

`Verify / Compile` sends the edited sketch to `POST /api/compile`, which runs:

```text
arduino-cli compile --fqbn arduino:avr:uno --libraries <ARDUINO_DIRECTORIES_USER>/libraries --output-dir <temp>/out <temp>/sketch
```

`ARDUINO_DIRECTORIES_USER` defaults to `/root/Arduino`. The `--libraries` flag is added only
when that `libraries` folder exists, so pre-installed workshop libraries resolve during
compilation. The child process inherits the server environment (`ARDUINO_DIRECTORIES_DATA`
and `ARDUINO_DIRECTORIES_USER` included).

Install `arduino-cli` and the AVR core for compile-to-HEX support:

```powershell
arduino-cli core install arduino:avr
```

If `arduino-cli` is missing, the endpoint responds with HTTP 400 and a clear install message;
the rest of the dashboard keeps working. Temporary sketch folders are always deleted in a
`finally` block, and compilation is capped at 30 seconds.

## Flashing an Uno

`Upload to Uno` compiles first, then speaks STK500v1/Optiboot over Web Serial at 115200 baud:
DTR reset, sync, set device, load address, 128-byte page write, read-back verify, and leave
program mode. The flash limit is the Uno's 32,256-byte application space so Optiboot is not
overwritten. The Serial Monitor supports 9600 and 115200 baud and releases the port while
flashing, then reopens it.

## Offline Doubts & Hints and Serial Plotter

Doubts & Hints sits in the left column directly below the Mini-IDE. It has quick-tap buttons
("Why this pin?", "Upload not working?", "Fix last compile error", "How to change speed/delay?")
and a free-text box that understands board pins (`D6`, `D11`, `A0`), part names, `battery`,
`GND`, and compiler error phrases. When Verify / Compile fails, the first compiler message and
a plain-English hint are shown in Doubts & Hints automatically. No request leaves the browser.

The Serial Monitor panel has a `Monitor | Plotter` toggle. In Plotter mode, each Serial line
can carry one number (`512`) or comma/space/semicolon-separated values (`24.5, 60, 310`).
Values are drawn on a plain `<canvas>` as smooth, auto-scaled waveforms (purple, amber, blue)
with Pause / Resume and Clear controls and latest-value, min, and max readouts.

## Tests

```powershell
npm run verify
```

The suite starts the real server on a random port with temporary data/upload folders and
checks static pages, the seeded project, sample downloads, Arduino library detection and
`--libraries` arguments, compile success/failure behavior, plot-number parsing, upload
validation (extensions, missing metadata, wiring columns, empty `why`, traversal,
absolute/drive paths, size limits, multipart ordering), doubts file extraction, staff delete
validation, indexing, folder removal and password protection, and a full valid upload.

`node --check` is enough to syntax-check every module:

```powershell
node --check server.js
Get-ChildItem -Recurse -File -Include *.js,*.mjs public,tests | ForEach-Object { node --check $_.FullName }
```

## Notes

- Uploaded files live in `uploads/<projectId>/`; `data/projects.json` is only an index.
- Project pages re-read `project.yaml`, `wiring.csv`, and `.ino` files on every request.
- Web Serial needs a secure context: `http://localhost` or HTTPS. A LAN IP over plain HTTP will
  disable USB controls.
- Actual flashing requires a physical Arduino Uno with Optiboot; it cannot be verified without
  hardware.
