# Curioniz STEM Project Dashboard

An offline classroom web app for browsing STEM projects, viewing wiring diagrams generated
from each project's `wiring.csv`, and editing/compiling/flashing Arduino Uno sketches from a
built-in Mini-IDE with a Serial Monitor, a live Serial Plotter, and an offline Doubts & Hints
box. Students can install it as a desktop PWA, and staff can open/close the workshop, set a
temporary student passcode, add an auto-expire timer, or lock every student browser at once.
Students can also drive an ESP32 BLE car from the browser on `/control` using Web Bluetooth.

There are **no AI models, external chat services, API keys, or npm dependencies**. The server
uses only Node.js built-ins (multipart, YAML, and CSV parsing are implemented locally), and
Doubts & Hints answers with keyword matching against the project files and built-in hints.

## Requirements

- Node.js 18 or newer (tested on Node 24).
- Chrome or Edge on `http://localhost` if you want to use Web Serial (compile, copy, and the
  serial monitor UI still load in other browsers, but USB controls stay disabled).
- Chrome or Edge on Android or desktop (HTTPS or `localhost`) for **Car Control** Web Bluetooth.
  iPhones/iPads, Safari, and Firefox show a friendly unsupported-browser notice instead.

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
| `STORAGE_DIR` | app directory | Holds `data/` (project index and workshop state) and `uploads/` |
| `STAFF_PASSWORD` | unset | When set, uploads, deletes, and Workshop Access Control require a staff sign-in (password field, lock page, or `x-staff-password` header) |
| `SESSION_SECRET` | derived | Optional HMAC secret for signed staff/student session cookies (see Notes) |
| `ARDUINO_DIRECTORIES_USER` | `/root/Arduino` | Arduino user folder; its `libraries` subfolder is passed to `arduino-cli` when present |

The server creates `STORAGE_DIR/data/projects.json`, `STORAGE_DIR/data/workshop.json` (default
open workshop), and `STORAGE_DIR/uploads/<projectId>/` automatically.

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

Then enter the same password in the Staff password row on the Staff Upload page (or under
**Staff sign in** on the lock page) and choose **Sign in**. That signed staff session protects
uploads, deletes, and the Workshop Access Control card. When `STAFF_PASSWORD` is unset, the
dashboard and staff tools stay wide open with zero friction (the default for local classroom use).

## Pages

- `/` — debounced (300 ms) fuzzy search over project names and `related_topics`, project cards.
- `/upload` — staff folder upload with validation feedback and one-click sample downloads,
  **Workshop Access Control** (open/close, temporary passcode, auto-expire, Lock All), and
  **Manage Existing Projects** with Refresh, Open, and a two-step Delete confirmation.
- `/project.html?id=<projectId>` — metadata, interactive wiring diagram, 6-column pin table,
  circuit-simulation status, parts list, file downloads, the Arduino Uno Mini-IDE, a Serial
  Monitor with an offline Serial Plotter tab, and **Doubts & Hints** below the Mini-IDE.
- `/control` — **Car Control** panel that connects to an ESP32 BLE car over the Nordic UART
  Service (NUS) using Web Bluetooth, with hold-to-drive D-pad, STOP, speed, LED/horn controls,
  and a live TX/RX log. The optional `?project=<id>` query shows a link back to that project.
- Projects with `control: ble-car` in `project.yaml` show a **Control This Car (Web Bluetooth)**
  card below the Mini-IDE that links to `/control?project=<id>`.
- When the workshop is locked, `/` and `/project.html` show the clean Curioniz lock page
  instead (“Workshop session closed — see you at the next Curioniz lab!”). `/control` is a
  static, lock-independent hardware page.

Every displayed pin, voltage, and code value is read from the uploaded project files. Missing
optional fields show "not in project files".

## Workshop Access Lock

Staff can control student access from the **Workshop Access Control** card on `/upload`, or from
the subtle **Staff sign in** toggle on the lock page; no external service is involved.

- **Open / Closed** — one click closes the dashboard for students or opens it again.
- **Temporary student passcode** — optional. When set, new student browsers must enter it once
  before opening the dashboard. Leave it blank for open access while the workshop is open.
- **Auto-expire** — optional 1, 2, 4, or 8 hour timer (or No limit). When it runs out, students
  are locked out until staff reopen the workshop.
- **Lock All Students Now** — rotates the workshop session immediately, so every existing
  student browser must unlock again (or enter the passcode when one is set).
- The card shows live Open/Closed status and the remaining time, and is always staff-protected
  when `STAFF_PASSWORD` is set.

How access is enforced:

- With `STAFF_PASSWORD` unset the dashboard stays open; no sign-in is needed for anything.
- With `STAFF_PASSWORD` set, staff sign in with it on `/upload` or from the lock page. A
  successful sign-in sets an HttpOnly, `SameSite=Lax` signed staff cookie that always bypasses
  the lock and auto-expire timer. `x-staff-password` also works for scripts and upload APIs.
- Student browsers receive an HttpOnly, `SameSite=Lax` signed cookie tied to the current
  `sessionId` in `data/workshop.json`. It is only valid while the workshop is open and any
  auto-expire timer has not finished.
- Closing the workshop, Lock All, or reopening from closed/expired rotates `sessionId`, which
  immediately invalidates every existing student cookie.
- Protected pages and APIs: `/`, `/index.html`, `/project.html`, `/api/projects*`,
  `/api/samples/*`, and `/api/compile`. Locked API calls return HTTP 403 JSON with `code` set to
  `WORKSHOP_CLOSED`, `WORKSHOP_EXPIRED`, or `WORKSHOP_PASSCODE_REQUIRED`.
- Still reachable while locked: `/api/health`, `/manifest.json`, `/sw.js`, `/icons/*`,
  `/logo-curioniz.jpeg`, `/css/styles.css`, and `/upload` (uploads and deletes still require
  staff authentication when `STAFF_PASSWORD` is set).
- The lock page offers the passcode form when a temporary passcode is set; entering the correct
  passcode gives that browser a fresh student session (reopening a closed or expired workshop
  with a new `sessionId`). Otherwise it shows only the closed message and staff sign-in toggle.

Workshop state lives in `STORAGE_DIR/data/workshop.json`:

```json
{
  "open": true,
  "sessionId": "random hex id",
  "expiresAt": null,
  "passcode": ""
}
```

Endpoints (all local, JSON): `POST /api/staff/signin`, `GET /api/workshop/status`,
`POST|PATCH|PUT /api/workshop/settings`, `POST /api/workshop/lock-all`, and
`POST /api/workshop/unlock`.

## Car Control (Web Bluetooth)

Open **Car Control** from the header navigation (or `/control`) in Chrome or Edge on Android or
desktop. Projects whose `project.yaml` sets `control: ble-car` also show a
**Control This Car (Web Bluetooth)** card right below the Mini-IDE with a direct button to
`/control?project=<id>` and a short 3-step Android Chrome guide. The Car Control page shows the
project name and a link back when opened with `?project=<id>`. The page is fully offline/static
and talks directly to the car — no server API or internet connection is involved. It expects an
ESP32 car firmware that exposes the standard Nordic UART Service:

| Purpose | UUID |
| --- | --- |
| Service | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` |
| TX (write to ESP32) | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` |
| RX (notify from ESP32) | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` |

- **Connect Car** opens the browser's Bluetooth chooser filtered to the NUS service and shows a
  live status pill (Disconnected / Connecting / Connected to `<device name>`).
- **D-pad** sends `F`, `B`, `L`, `R`, or `S` on `pointerdown` and automatically sends `S` on
  release, cancel, or lost pointer capture.
- **STOP** sends `S`; **Speed** sends `V1` (Slow), `V2` (Medium), or `V3` (Fast); **LED** toggles
  `H1`/`H0`; **Horn** sends `K`.
- The read-only **Status log** shows sent TX commands and RX notifications decoded from the ESP32.
- Disconnecting sends a safety `S` first, then closes the GATT connection. Unexpected
  disconnects reset the controls and log the event.
- On browsers without Web Bluetooth (iPhone/iPad Safari, Firefox, some in-app browsers), the panel
  still loads and shows a friendly Chrome/Edge notice instead of failing.

## Install as a desktop app (PWA)

The dashboard, project page, upload page, and Car Control page link a web app manifest
(`/manifest.json`) and register a service worker (`/sw.js`), so Chrome or Edge can install
Curioniz as a standalone desktop app:

- Manifest: name **Curioniz STEM Dashboard**, short name **Curioniz**, `display: "standalone"`,
  `start_url: "/"`, theme color `#7c3aed`, background `#ffffff`.
- Icons: square 192×192 and 512×512 PNGs in `public/icons/` (the 512 icon is also `maskable`).
- The service worker never caches pages, HTML, `/api/*`, the manifest, or itself; those always
  use the network, so the workshop lock and fresh project data cannot go stale. Only static
  CSS, JS, icons, and the logo are cached with network-first and an offline cache fallback.
  The Car Control shell (`/control`) is the single offline-safe exception: it contains no
  lock-sensitive data and is cached so the car page opens without a network connection.
- A subtle **Install App** button in the header stays hidden until the browser fires
  `beforeinstallprompt`; clicking it opens the browser's install prompt. It is hidden when
  already running as an installed app.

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
`safety_note`, `parts`, `simulation_url` (http/https only), and `control` (a short lowercase
identifier such as `ble-car`; `ble-car` shows the Web Bluetooth project control card).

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
validation, indexing, folder removal and password protection, and a full valid upload. It also
checks the PWA manifest, square PNG icons, safe service worker rules, and page PWA tags, the
Car Control static page and assets (NUS UUIDs, D-pad/STOP/speed/LED/horn controls, safety
release, Web Bluetooth fallback, header nav links, and offline caching), project
`control: ble-car` API and project-page card behavior, plus Workshop Access Lock behavior:
closed lock page and 403 JSON APIs, passcode unlock, staff cookie bypass, session rotation
invalidating student cookies, auto-expire lockout, and reachability of
health/manifest/icons/CSS/upload while locked.

`node --check` is enough to syntax-check every module:

```powershell
node --check server.js
Get-ChildItem -Recurse -File -Include *.js,*.mjs public,tests | ForEach-Object { node --check $_.FullName }
```

## Notes

- Uploaded files live in `uploads/<projectId>/`; `data/projects.json` is only an index.
- Project pages re-read `project.yaml`, `wiring.csv`, and `.ino` files on every request.
- Web Serial needs a secure context: `http://localhost` or HTTPS. A LAN IP over plain HTTP will
  disable USB controls. Web Bluetooth on `/control` has the same secure-context requirement.
- Actual flashing requires a physical Arduino Uno with Optiboot, and real BLE car testing
  requires an ESP32 car with NUS firmware; neither can be verified without hardware. The Car
  Control UI and connection flow are verified with mocked Web Bluetooth in browser tests.
- Staff and student session cookies are HttpOnly, `SameSite=Lax`, signed HMAC tokens (`Secure`
  is added when the request is HTTPS). Set `SESSION_SECRET` to choose the HMAC secret; when
  unset, the server derives one from `STAFF_PASSWORD`, or uses a random per-process secret when
  no staff password is set.
