# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-09-18

### Added

- Raw TCP (JetDirect) printer server, one job per connection, several virtual printers per container
  (each with its own port, name, paper width, columns and code page).
- Incremental ESC/POS decoder: text styles (`ESC !`, `ESC E`, `ESC G`, `ESC -`, `GS !`, `ESC M`, `GS B`,
  `ESC {`, `ESC V`, `ESC r`), alignment, tabs and positioning, line spacing, margins, code pages
  (`ESC t`: CP437, CP850, CP860, CP863, CP865, CP858, CP852, CP866, WPC1252, ISO-8859-15), feeds, cuts,
  cash drawer, buzzer, 1D barcodes (`GS k`, 9 symbologies), QR codes (`GS ( k`), raster and column
  images (`GS v 0`, `ESC *`, `GS ( L`, `GS *`/`GS /`). Unknown commands are logged, never fatal.
- Real-time status: `DLE EOT 1-4`, `GS r`, `GS I`, Automatic Status Back (`GS a`), consistent with
  cover open, paper out, paper near end, cutter error and drawer open.
- Fault modes: offline, hang, reset after N bytes, close without reading, slow.
- Web UI: live job list (SSE), realistic receipt rendering, plain text, command log, hex dump, raw
  download, search, printer state and fault panel. Works offline, light and dark themes, responsive.
- HTTP API, including a long-poll endpoint that waits for the next job.
- Persistent job storage with retention limits.
- LAN mode: macvlan and ipvlan L2 compose files, mDNS/DNS-SD (`_pdl-datastream._tcp`) responder and a
  read-only SNMP v1/v2c agent (MIB-II system, Host Resources printer, Printer MIB basics).
- Docker image (multi-stage, tests run during the build, non-root, healthcheck) and compose examples.
- Examples in Node.js, Python and shell (`nc`).
