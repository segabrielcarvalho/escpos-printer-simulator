# ESC/POS Printer Simulator

**A network thermal receipt printer that lives in a Docker container.** Point your POS, kitchen or
ordering system at port `9100` and watch every receipt appear, live, in your browser, with fonts, sizes,
barcodes, QR codes, images, cuts and cash-drawer kicks. It answers status queries like a real printer does,
and you can make it fail on purpose.

[Português (Brasil)](README.pt-BR.md)

![Receipts arriving live in the web viewer](docs/demo.gif)

## Why

Testing software that prints is painful: you need a physical printer, paper, somebody looking at it,
and you still can't reproduce "the printer ran out of paper in the middle of a rush" on demand.
This simulator gives you:

- **A real network endpoint.** Raw TCP / JetDirect on port 9100, like Epson, Bematech, Elgin, Daruma,
  Xprinter, Rongta and most other ESC/POS printers. Your code doesn't know it's not a printer.
- **Receipts you can see and assert on.** A web page renders each job as paper at the right width, and an
  HTTP API gives you the decoded text for automated (E2E) tests.
- **Printer status that matches reality.** `DLE EOT` and `GS r` get the same bytes a real printer sends
  for "online", "cover open", "paper out", "paper low" and "cutter error".
- **Failures on demand.** Refuse connections, hang, reset after N bytes, close without reading,
  read slowly. Test your timeouts and retries before your customers do.
- **Discovery like a real device (optional).** Give each virtual printer its own IP and MAC on your LAN,
  announced over mDNS/DNS-SD and SNMP.

| Receipt view | Kitchen ticket, dark mode | Phone |
|---|---|---|
| ![Receipt](docs/screenshot.png) | ![Kitchen ticket](docs/screenshot-dark.png) | ![Mobile](docs/screenshot-mobile.png) |

The decoded command log for every job:

![Command log](docs/screenshot-commands.png)

## Quick start

Build the image once (from a clone of this repository):

```sh
docker build -t escpos-printer-simulator .
```

Run it with one command:

```sh
docker run --rm -p 9100:9100 -p 8080:8080 -v escpos-data:/data escpos-printer-simulator
```

Open <http://localhost:8080> and print something:

```sh
printf '\033@\033a\001\035!\021Hello!\n\035!\000It works.\n\n\n\035V\001' | nc -N localhost 9100
```

(Use `nc -q 1` instead of `nc -N` with traditional netcat.)

### With Docker Compose

[`docker-compose.yml`](docker-compose.yml) runs two printers, an 80 mm receipt printer on 9100 and a
58 mm kitchen printer on 9101:

```sh
docker compose up -d
```

### Without Docker

Node.js 24 or newer runs the TypeScript sources directly. There are no runtime dependencies:

```sh
npm start                       # printer on 9100, web UI on 8080, jobs in ./data
PRINTERS="a:9100,b:9101" npm start
```

## Examples

[`examples/`](examples) prints a demo receipt with Portuguese accents, sizes, bold, underline,
inverse text, an EAN-13 barcode, a QR code, a raster logo, a cut and a drawer kick:

```sh
node examples/print-demo.mjs localhost 9100 48      # Node.js, no dependencies
python3 examples/print_demo.py localhost 9100 48    # Python 3 standard library (also reads DLE EOT first)
sh examples/print-demo.sh localhost 9100            # printf + nc
```

## Configuration

Everything is configured with environment variables.

| Variable | Default | Description |
|---|---|---|
| `PRINTERS` | *(one printer)* | Several printers: `id:port[:paper-mm[:columns[:code-page]]]` separated by `,`, e.g. `receipt:9100:80:48:cp850,kitchen:9101:58:32:cp860`. A JSON array also works: `[{"id":"bar","name":"Bar","port":9102,"paperWidth":58,"columns":32,"codePage":"cp860","manufacturer":"...","model":"...","serial":"..."}]` |
| `PRINTER_NAME` | `Receipt printer` | Name of the single printer when `PRINTERS` is not set |
| `PRINTER_PORT` | `9100` | TCP port of the first printer (others default to the following ports) |
| `PAPER_WIDTH` | `80` | Paper width in mm. `80` = 576 dots, `58` = 384 dots |
| `COLUMNS` | `48` on 80 mm, `32` on 58 mm | Font A columns. `42` on 80 mm gives a 504-dot line |
| `CODEPAGE` | `cp437` | Code page after power-on / `ESC @`: `cp437`, `cp850`, `cp860`, `cp863`, `cp865`, `cp858`, `cp852`, `cp866`, `cp1252`, `iso8859-15` |
| `PRINTER_MANUFACTURER` / `PRINTER_MODEL` | `ESC/POS Simulator` / `Virtual Thermal Printer` | Identity reported by `GS I`, mDNS TXT records and SNMP |
| `HTTP_PORT` | `8080` | Web UI and API |
| `BIND_HOST` | `0.0.0.0` | Address to listen on |
| `DATA_DIR` | `/data` (image), `./data` | Where jobs are stored |
| `PERSIST` | `true` | `false` keeps jobs in memory only |
| `MAX_JOBS` | `500` | Oldest jobs are deleted beyond this number (`0` = unlimited) |
| `MAX_JOB_AGE_HOURS` | `0` | Delete jobs older than this (`0` = keep) |
| `MAX_JOB_BYTES` | `16777216` | A single job is cut off (and the connection closed) at this size |
| `JOB_IDLE_TIMEOUT_MS` | `0` | For clients that keep the connection open: finish the job after this much silence (`0` = one job per connection) |
| `DRAWER_OPEN_MS` | `3000` | After a drawer pulse, the drawer sensor reports "open" for this long (`0` = never) |
| `LAN_MODE` | `false` | Turns on mDNS and SNMP (see [Own IP on the LAN](#own-ip-on-the-lan)) |
| `MDNS_ENABLED` / `SNMP_ENABLED` | `LAN_MODE` | Turn each discovery service on or off |
| `MDNS_HOSTNAME` | container hostname | Announced as `<name>.local` |
| `ADVERTISE_IP` | first IPv4 of the container | Address announced over mDNS |
| `SNMP_PORT` / `SNMP_COMMUNITY` | `161` / `public` | Read-only SNMP v1/v2c agent |
| `SNMP_SYS_OBJECT_ID` | `1.3.6.1.4.1.8072.3.2.10` | `sysObjectID` value (set it to your printer vendor's OID if your software needs one) |
| `SNMP_SYS_LOCATION` / `SNMP_SYS_CONTACT` | empty | `sysLocation` / `sysContact` |

**One connection is one job.** A job ends when the client closes the connection, as with a real
raw-port printer. Connections that only ask for status (`DLE EOT`, `GS r`...) and print nothing do not
create jobs, so status pollers don't flood the list.

## Supported ESC/POS commands

Every command below has a unit test in [`test/decoder.test.ts`](test/decoder.test.ts).
Anything else is never fatal: it shows up in the job's command log as *unsupported*, with its bytes in hex,
and decoding continues. Commands that carry a length (`GS ( ...`, `ESC ( ...`, `FS ( ...`, `GS 8 L`) are
skipped exactly.

| Command | Bytes | What the simulator does |
|---|---|---|
| Initialize | `ESC @` | Resets styles, alignment, code page, spacing, margins; discards the unprinted line |
| Text, LF, CR, HT | `20..FF`, `0A`, `0D`, `09` | Prints text in the active code page. Lines wrap at the paper width. CR is ignored. Tabs every 8 columns |
| Tab stops | `ESC D n1..nk NUL` | Custom tab positions |
| Absolute / relative position | `ESC $`, `ESC \` | Moves the print position within the line |
| Justification | `ESC a n` | Left, center, right |
| Print mode | `ESC ! n` | Font B, bold, double height, double width, underline |
| Emphasized / double-strike | `ESC E n`, `ESC G n` | Bold |
| Underline | `ESC - n` | 1 or 2 dots |
| Character size | `GS ! n` | Width and height ×1 to ×8 |
| Font | `ESC M n` | Font A (12×24), font B (9×17). Font C is drawn as B |
| Reverse | `GS B n` | White on black |
| Upside-down, rotation, colour | `ESC { n`, `ESC V n`, `ESC r n` | Upside-down and 90° rotation; red (second colour) |
| Character spacing | `ESC SP n` | Right-side spacing |
| Line spacing | `ESC 2`, `ESC 3 n` | Default (30 dots) or n dots |
| Margins | `GS L`, `GS W` | Left margin and print area width |
| Code page | `ESC t n` | 0 PC437, 2 PC850, 3 PC860 (Portuguese), 4 PC863, 5 PC865, 16 WPC1252, 17 PC866, 18 PC852, 19 PC858, 40 ISO-8859-15 |
| Feed | `ESC d n`, `ESC J n`, `LF` | n lines, n dots |
| Cut | `GS V m`, `GS V m n`, `ESC i`, `ESC m` | Full or partial, with or without feed. Shown as a cut line in the receipt |
| Cash drawer | `ESC p m t1 t2`, `DLE DC4 1 m t` | Pin 2 or 5 and pulse time. Shown as a marker. The drawer sensor then reports "open" |
| Buzzer | `ESC B n t`, `ESC ( A` | Shown as a marker |
| Barcodes | `GS k` (both forms), `GS h`, `GS w`, `GS H`, `GS f` | UPC-A, UPC-E, EAN-13, EAN-8, CODE39, ITF, CODABAR, CODE93, CODE128 (with `{A`/`{B`/`{C` code sets), check digits, height, module width, HRI position and font. Invalid data is flagged, just as a printer would refuse to print it |
| QR code | `GS ( k` cn=49: fn 65, 67, 69, 80, 81 | Model, module size, error correction L/M/Q/H, store, print. Rendered as a real, scannable QR code |
| Other 2D codes | `GS ( k` cn=48, 50–54 | PDF417, MaxiCode, DataMatrix, Aztec...: recognised and drawn as a labelled placeholder with the data |
| Raster image | `GS v 0 m` | Normal, double width, double height, quadruple |
| Column image | `ESC * m` | 8-dot and 24-dot, single and double density. Consecutive bands merge into one image |
| Graphics | `GS ( L` / `GS 8 L` fn 112 + fn 50 | Store raster graphics and print (monochrome) |
| Downloaded bit image | `GS *`, `GS /` | Define and print |
| NV images | `FS p` | Placeholder (the image lives in printer memory) |
| Status | `DLE EOT n`, `GS r n`, `GS I n`, `GS a n` | Answered, see below |

### Code pages

Text is decoded with the table selected by `ESC t`. **CP850** and **CP860** cover Portuguese
(`ã õ ç á é í ó ú â ê ô à Ã Õ Ç ...`). The printer's power-on table is `CODEPAGE`.
The tables are generated from Python's codecs by [`scripts/gen-codepages.py`](scripts/gen-codepages.py).

## Printer status responses

Values follow the Epson ESC/POS convention used by most thermal printers.

| Condition (web panel / API) | `DLE EOT 1` | `DLE EOT 2` | `DLE EOT 3` | `DLE EOT 4` | `GS r 1` |
|---|---|---|---|---|---|
| Online | `12` | `12` | `12` | `12` | `00` |
| Cover open | `1A` (offline) | `16` | `12` | `12` | `00` |
| No paper | `1A` (offline) | `32` | `12` | `7E` | `0F` |
| Paper low | `12` | `12` | `12` | `1E` | `03` |
| Cutter error | `1A` (offline) | `52` | `1A` | `12` | `00` |
| Drawer open | `16` | `12` | `12` | `12` | `00` (`GS r 2` = `01`) |

- `DLE EOT` is answered **as soon as it arrives**, even in the middle of a job. Bytes inside image
  data that happen to look like `DLE EOT` are not treated as requests.
- `GS a n` (Automatic Status Back) sends the 4-byte ASB block when enabled and again whenever the
  condition changes.
- `GS I n` returns model/type/version IDs and the manufacturer, model, serial and firmware strings.
- The web panel shows the bytes the printer would answer right now.
- Jobs received while the cover is open, without paper or with a cutter error are kept but marked
  **"not printed"**, because a real printer would not have printed them.

## Fault modes

Pick a mode per printer in the web panel or through the API.

| Mode | What the client experiences |
|---|---|
| `online` | Normal printer |
| `offline` | Port closed: `ECONNREFUSED` |
| `hang` | Connection accepted, nothing is read or answered. Status queries time out and writes block once the TCP buffers fill up |
| `reset` | Reads `resetAfterBytes` bytes, then sends a TCP RST (`ECONNRESET`). The partial job is kept |
| `close` | Connection accepted and closed right away without reading |
| `slow` | Reads `bytesPerSecond` bytes per second, with real TCP back-pressure |

The printer conditions (`coverOpen`, `paperOut`, `paperNearEnd`, `cutterError`, `drawerOpen`) are
independent of the mode and change the status bytes.

> **Docker port publishing on `localhost`.** With `-p 9100:9100`, connections to `localhost` go through
> Docker's userland proxy, which accepts the TCP connection itself. The proxy hides `offline` (you get a
> connection that closes instead of `ECONNREFUSED`) and `reset` (you get a normal close). Connect to the
> container IP, to the host's LAN IP from another machine, or use `--network host` or
> [LAN mode](#own-ip-on-the-lan) to see the exact behaviour. The other modes behave the same either way.

## Web UI

- Jobs from every printer, newest first, updated live (Server-Sent Events). Filter by printer and
  search the printed text.
- Each job is drawn as paper at the right width (58/80 mm), with the fonts, bold, underline, sizes,
  inverse text, alignment, barcodes, QR codes and images. Cuts and drawer kicks are marked.
- Tabs: **Receipt**, **Text** (plain text), **Commands** (every decoded command with offset and bytes,
  unsupported ones highlighted) and **Hex** (hex dump). Download the raw bytes as `.bin`.
- Per printer: status, connection counters, fault mode and conditions, and the current status bytes.
- Works offline: no CDN, no external fonts. Light and dark themes, usable on a phone.

## HTTP API

All responses are JSON unless noted. Job ids sort by time.

| Method and path | Description |
|---|---|
| `GET /api/health` | Health check (used by the Docker `HEALTHCHECK`) |
| `GET /api/printers` | Printers with state, counters and current status bytes |
| `GET /api/printers/{id}` | One printer |
| `PUT /api/printers/{id}/state` | Change mode and conditions. Body (any subset): `{"mode":"online\|offline\|hang\|reset\|close\|slow","resetAfterBytes":64,"bytesPerSecond":256,"paperOut":false,"paperNearEnd":false,"coverOpen":false,"cutterError":false,"drawerOpen":false}` |
| `POST /api/printers/{id}/print` | Print raw ESC/POS bytes sent as the request body (no status replies) |
| `GET /api/jobs?printer=&q=&since=&limit=` | List jobs (newest first). `q` searches the printed text. `since` (epoch ms or ISO date) keeps jobs that finished at or after that time |
| `GET /api/jobs/wait?printer=&since=&timeout=` | **Waits for the next job** (long poll, default 30 s, max 300 s). With `since`, returns at once if a job already arrived after that time. `408` on timeout |
| `GET /api/jobs/latest?printer=` | Most recent job |
| `GET /api/jobs/{id}` | Job metadata, plain text and render model |
| `GET /api/jobs/{id}/text` | Plain text (`text/plain`). Graphics become markers such as `[QR ...]`, `[BARCODE EAN13 ...]`, `[CUT]` |
| `GET /api/jobs/{id}/commands` | Decoded command log |
| `GET /api/jobs/{id}/raw` | Raw bytes (`.bin` download) |
| `GET /api/jobs/{id}/hex` | Hex dump (`text/plain`) |
| `DELETE /api/jobs/{id}` | Delete one job |
| `DELETE /api/jobs?printer=` | Delete all jobs (or all jobs of one printer) |
| `GET /api/events` | Server-Sent Events: `job`, `job-deleted`, `jobs-cleared`, `printer` |

Job metadata includes `bytes`, `endReason` (`closed`, `client-reset`, `simulated-reset`, `idle-timeout`,
`size-limit`), `printed`, the printer conditions at the time, the number of status bytes sent back and
counts of cuts, drawer kicks, barcodes, QR codes, images and unsupported commands.

### Using it in automated tests

```sh
SINCE=$(date +%s%3N)
./run-my-pos-flow.sh                                              # your code prints to :9100
curl -s "localhost:8080/api/jobs/wait?printer=receipt&since=$SINCE&timeout=10000" > job.json
curl -s "localhost:8080/api/jobs/$(jq -r .id job.json)/text" | grep -q "TOTAL R\$ 49,94"

# make the next print fail
curl -s -X PUT localhost:8080/api/printers/receipt/state -d '{"paperOut":true}'
curl -s -X PUT localhost:8080/api/printers/receipt/state -d '{"mode":"reset","resetAfterBytes":100}'
curl -s -X PUT localhost:8080/api/printers/receipt/state -d '{"mode":"online","paperOut":false}'
```

## Own IP on the LAN

For software that discovers printers by itself, each virtual printer can be a device on your network,
with its own IP and MAC. [`docker-compose.lan.yml`](docker-compose.lan.yml) creates two printers on a
**macvlan** network:

```sh
cp lan.env.example lan.env     # set the interface (LAN_PARENT), subnet, gateway, IPs and MACs
docker compose --env-file lan.env -f docker-compose.lan.yml up -d
```

Each printer then answers on `http://<its-ip>/` (web UI), `<its-ip>:9100` (printing),
`<name>.local` (mDNS) and `<its-ip>:161/udp` (SNMP). `LAN_MODE=true` turns on mDNS and SNMP.
Pick addresses outside your DHCP pool.

**Wi-Fi:** most access points drop frames from MAC addresses they don't know, so macvlan usually doesn't
work over Wi-Fi. Use **ipvlan L2** instead. All printers then share the host's MAC:

```sh
docker compose --env-file lan.env -f docker-compose.lan.yml -f docker-compose.lan.ipvlan.yml up -d
```

**The host can't reach its own macvlan containers.** This is how macvlan works in Linux: traffic
between the parent interface and its macvlan children is not switched. Other machines on the LAN are fine.
To reach the printers from the Docker host itself, add a macvlan "shim" interface on the host
(example: interface `eth0`, printers in `192.168.1.240/29`, a free address `192.168.1.239` for the shim):

```sh
sudo ip link add escpos-shim link eth0 type macvlan mode bridge
sudo ip addr add 192.168.1.239/32 dev escpos-shim
sudo ip link set escpos-shim up
sudo ip route add 192.168.1.240/29 dev escpos-shim
# undo: sudo ip link del escpos-shim
```

(These commands don't survive a reboot; use your distribution's network configuration to make them
permanent.)

### What each discovery method sees

| Method | What it finds | Notes |
|---|---|---|
| Port scan (e.g. `nmap -p 9100 192.168.1.0/24`, the "search network printers" button in many POS systems) | Every printer IP with 9100 open | Works in any mode; with LAN mode each printer has its own IP |
| **mDNS / DNS-SD** (`_pdl-datastream._tcp`, Bonjour/Avahi, macOS, Linux, iOS/Android apps) | Instance name, `<host>.local`, IP, port 9100, TXT `ty`, `product`, `usb_MFG`, `usb_MDL`, `note`, `adminurl` | Multicast needs the same L2 network, so it needs LAN mode (not port publishing). Answers normal multicast queries, QU questions and legacy unicast queries. No name-conflict probing: give every printer a unique name |
| **SNMP v1/v2c**, read-only (printer discovery tools, some drivers and monitoring systems) | `sysDescr`, `sysObjectID`, `sysUpTime`, `sysName`, `sysContact`, `sysLocation`, `ifPhysAddress`, `hrDeviceType` (printer), `hrDeviceDescr`, `hrDeviceStatus`, `hrPrinterStatus`, `hrPrinterDetectedErrorState`, `prtGeneralPrinterName`, `prtGeneralSerialNumber`, `prtConsoleDisplayBufferText` | Status objects follow the panel: no paper → `noPaper`, cover open → `doorOpen`, paper low → `lowPaper`, cutter error → `jammed`, and `hrPrinterStatus` becomes `other(1)` while the printer is offline |
| **WSD** (Web Services for Devices, the Windows "Add printer" wizard) | Not supported | Out of scope. Windows can still use the printer as a "Standard TCP/IP port" printer on port 9100 |
| **Windows spooler / drivers** | Not supported | Out of scope. The simulator only speaks raw ESC/POS on the network |

`scripts/lan-test/run.sh` proves all of this on an isolated Docker network: it starts two printers
with fixed IPs and MACs and, from another container, checks the port scan, the mDNS query, the SNMP
objects (before and after "paper out" + "cover open") and `DLE EOT`, then removes everything:

```sh
sh scripts/lan-test/run.sh macvlan
sh scripts/lan-test/run.sh ipvlan
```

Note: `dig -p 5353 @224.0.0.251 ...` usually times out even though the responder answers. Recent `dig`
versions ignore replies that come from the printer's own address. Use `avahi-browse -rt _pdl-datastream._tcp`,
`dns-sd -B _pdl-datastream._tcp` or `nmap --script broadcast-dns-service-discovery` instead.

## Serial printers

There is no serial port inside the container, but a virtual serial port (pty) can be bridged to the
TCP port with `socat`. Software that writes to the pty then prints to the simulator, and status replies
come back through the pty:

```sh
socat pty,link=/tmp/ttyV0,raw,echo=0 tcp:localhost:9100
# your application writes to /tmp/ttyV0
```

The TCP connection lasts as long as `socat` runs, so set `JOB_IDLE_TIMEOUT_MS=1000` to split jobs by
silence.

## How it's built (and why)

- **Node.js 24 + TypeScript, zero runtime dependencies.** Node 24 runs `.ts` files directly (type
  stripping), so there is no build step and no `dist/` to go stale. The TCP server, HTTP server, SSE,
  mDNS and SNMP all use only the standard library (`net`, `http`, `dgram`). A small dependency surface
  keeps the project easy to audit and maintain. TypeScript and `@types/node` are only used for type
  checking in development and CI.
- **Everything is written from scratch:** the incremental ESC/POS decoder, the QR code encoder
  (versions 1–40, all EC levels), the 1D barcode encoders, the code page tables, the mDNS responder and
  the BER/SNMP agent. The QR and EAN/UPC outputs were checked with independent decoders.
- **Image:** `node:24-alpine` (about 170 MB, most of it the Node runtime). The multi-stage `Dockerfile`
  type-checks and runs the whole test suite during the build; the final stage has no `node_modules`,
  runs as the unprivileged `node` user and has a `HEALTHCHECK`. A Go or Rust binary on `scratch` would
  be smaller. Node was chosen so that anyone who writes web or POS software can read and change the
  code, the web UI and the tests in one language.
- **Storage:** each job is `DATA_DIR/jobs/<id>.bin` (raw bytes) plus `<id>.json` (metadata). Receipts are
  re-decoded from the raw bytes when opened, so decoder improvements also apply to old jobs.

```
src/
  escpos/      decoder, code pages, barcode + QR encoders, text rendition, render model
  printer/     TCP server per printer, fault modes, status bytes
  store/       job persistence and retention
  http/        API, SSE, static files
  discovery/   mDNS/DNS-SD responder, SNMP agent
web/           the viewer (plain HTML/CSS/JS, canvas rendering)
test/          unit tests + integration test (real sockets)
examples/      Node, Python and shell clients
```

## Development

```sh
npm install          # dev tools only (TypeScript, @types/node)
npm run dev          # restart on changes
npm run typecheck
npm test             # unit + integration tests (starts the simulator in-process on random ports)

# run the integration test against a running container instead:
SIM_HOST=172.17.0.2 SIM_TCP_PORT=9100 SIM_HTTP_PORT=8080 npm run test:integration
```

## Limitations

- **It simulates the protocol, not the machine.** No firmware, print head, motor, paper sensors or cutter
  mechanics; no timing of real printing. It shows what the printer was told to print, not a photo of
  what a specific model would produce. Glyphs come from your browser's monospace font, not the printer's
  ROM fonts.
- **Code pages:** the tables listed above. `ESC R` (international character sets), user-defined
  characters (`ESC &`), Kanji/multi-byte modes and UTF-8 printing are recognised but not applied.
- **Not implemented:** page mode (`ESC L`, `ESC W`...), macros, NV/downloaded graphics stored in printer
  memory (`FS p` shows a placeholder), PDF417/DataMatrix/Aztec/MaxiCode rendering (placeholders),
  Star Line Mode and other non-ESC/POS languages, the receive-buffer-full behaviour of a real printer.
- **Network:** raw TCP (9100) only. No LPD, IPP, WSD, USB or Bluetooth. The Windows spooler and drivers
  are out of scope. mDNS has no conflict probing and no IPv6. SNMP is read-only v1/v2c (no v3, no traps).
- **No authentication:** the web UI and API are open. Run it on a development machine or a trusted
  network, not on the Internet.

## Contributing

Contributions are welcome: new commands, printer quirks, rendering fixes, translations. See
[CONTRIBUTING.md](CONTRIBUTING.md). Please include a unit test with the exact bytes for every new
command.

## License

[MIT](LICENSE) © 2026 Gabriel Carvalho
