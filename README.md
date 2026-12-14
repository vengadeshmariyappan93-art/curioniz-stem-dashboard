# Curioniz STEM Project Dashboard

An offline classroom web app for browsing STEM projects, viewing wiring diagrams generated
from each project's `wiring.csv`, and editing/compiling/flashing Arduino Uno sketches from a
built-in Mini-IDE.

There are **no AI models, chat widgets, API keys, or npm dependencies**. The server uses only
Node.js built-ins (multipart, YAML, and CSV parsing are implemented locally).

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
| `STAFF_PASSWORD` | unset | When set, uploads require the matching `x-staff-password` header |

The server creates `STORAGE_DIR/data/projects.json` and `STORAGE_DIR/uploads/<projectId>/`
automatically.

## Docker

```powershell
docker build -t curioniz-stem-dashboard .
docker run --rm -p 3000:3000 -v curioniz-data:/data curioniz-stem-dashboard
```

The image installs `arduino-cli` plus the `arduino:avr` core, so Verify / Compile works
without installing anything on the host. `/data` is declared as a volume; mount it to keep
projects across container restarts.

To require a staff password in the container:

```powershell
docker run --rm -p 3000:3000 -v curioniz-data:/data \
  -e STAFF_PASSWORD=choose-a-password curioniz-stem-dashboard
```

Then enter the same password on the Staff Upload page. When `STAFF_PASSWORD` is unset,
uploads remain open (the default for local classroom use).

## Pages

- `/` — debounced (300 ms) fuzzy search over project names and `related_topics`, project cards.
- `/upload` — staff folder upload with validation feedback and one-click sample downloads.
- `/project.html?id=<projectId>` — metadata, interactive wiring diagram, 6-column pin table,
  circuit-simulation status, parts list, file downloads, and the Arduino Uno Mini-IDE with a
  Serial Monitor.

Every displayed pin, voltage, and code value is read from the uploaded project files. Missing
optional fields show "not in project files".

## Project folder format

```text
my-project/
  project.yaml     required
  wiring.csv       required
  sketch.ino       recommended
  diagram.json     optional
```

`project.yaml` requires non-empty `name`, `level`, and `time`. Optional keys: `related_topics`,
`safety_note`, `parts`, `simulation_url` (http/https only).

`wiring.csv` must have exactly these six columns, with a non-empty `why` on every row:

```csv
device,board_pin,device_pin,signal,voltage,why
```

Upload limits: 1 MB per file, 10 MB total. Allowed extensions: `.yaml .yml .csv .ino .cpp .h
.c .py .md .txt .json`. Unsafe paths (`..`, absolute paths, drive letters, paths that escape the
project folder) are rejected.

## Arduino compilation

`Verify / Compile` sends the edited sketch to `POST /api/compile`, which runs:

```text
arduino-cli compile --fqbn arduino:avr:uno --output-dir <temp>/out <temp>/sketch
```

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

## Tests

```powershell
npm run verify
```

The suite starts the real server on a random port with temporary data/upload folders and
checks static pages, the seeded project, sample downloads, compile success/failure behavior,
upload validation (extensions, missing metadata, wiring columns, empty `why`, traversal,
absolute/drive paths, size limits, multipart ordering), and a full valid upload.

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
