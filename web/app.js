// ESC/POS Printer Simulator - web UI. Plain JavaScript, no build step, no dependencies.
'use strict';

(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c);
    return node;
  };

  const MODES = [
    ['online', 'Online', 'Accepts and prints jobs normally.'],
    ['offline', 'Offline', 'Port closed: connections are refused (ECONNREFUSED).'],
    ['hang', 'Hang', 'Accepts the connection but never reads or answers: clients hit their timeouts.'],
    ['reset', 'Reset', 'Reads N bytes, then resets the connection (TCP RST). The partial job is kept.'],
    ['close', 'Close', 'Accepts and immediately closes the connection without reading.'],
    ['slow', 'Slow', 'Reads at a limited rate, applying TCP back-pressure to the client.'],
  ];
  const CONDITIONS = [
    ['paperOut', 'No paper'],
    ['paperNearEnd', 'Paper low'],
    ['coverOpen', 'Cover open'],
    ['cutterError', 'Cutter error'],
    ['drawerOpen', 'Drawer open'],
  ];

  const state = {
    printers: new Map(),
    jobs: [],
    selected: null,
    filter: 'all',
    query: '',
    tab: 'receipt',
    zoom: Number(safeGet('zoom')) || 1,
    doc: null,
    commands: null,
  };

  function safeGet(key) {
    try { return localStorage.getItem(`escpos-sim:${key}`); } catch { return null; }
  }
  function safeSet(key, value) {
    try { localStorage.setItem(`escpos-sim:${key}`, value); } catch { /* ignore */ }
  }

  async function api(path, options = {}) {
    const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
    const type = res.headers.get('content-type') || '';
    const body = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((body && body.error) || res.statusText);
    return body;
  }

  // ------------------------------------------------------------------ printers

  function printerHealth(p) {
    const s = p.state;
    if (s.mode === 'offline') return ['bad', 'Offline'];
    if (s.mode === 'hang') return ['bad', 'Hanging'];
    if (s.mode === 'reset') return ['bad', `Reset @${s.resetAfterBytes} B`];
    if (s.mode === 'close') return ['bad', 'Drops connections'];
    if (s.paperOut) return ['bad', 'No paper'];
    if (s.coverOpen) return ['bad', 'Cover open'];
    if (s.cutterError) return ['bad', 'Cutter error'];
    if (s.mode === 'slow') return ['warn', `Slow ${s.bytesPerSecond} B/s`];
    if (s.paperNearEnd) return ['warn', 'Paper low'];
    return ['ok', 'Online'];
  }

  function renderPrinter(p) {
    let card = $(`.printer[data-id="${CSS.escape(p.id)}"]`);
    if (!card) {
      card = $('#printer-template').content.firstElementChild.cloneNode(true);
      card.dataset.id = p.id;
      const modes = $('.modes', card);
      for (const [mode, label, hint] of MODES) {
        modes.append(el('button', { type: 'button', 'data-mode': mode, title: hint, onclick: () => setState(p.id, { mode }) }, label));
      }
      const conds = $('.conditions', card);
      for (const [key, label] of CONDITIONS) {
        conds.append(el('button', {
          type: 'button', 'data-cond': key,
          onclick: (e) => setState(p.id, { [key]: e.currentTarget.getAttribute('aria-pressed') !== 'true' }),
        }, label));
      }
      const reset = $('.reset-bytes', card);
      reset.addEventListener('change', () => setState(p.id, { resetAfterBytes: Number(reset.value) }));
      const slow = $('.slow-bps', card);
      slow.addEventListener('change', () => setState(p.id, { bytesPerSecond: Number(slow.value) }));
      const details = $('details', card);
      details.open = safeGet(`open:${p.id}`) === '1';
      details.addEventListener('toggle', () => safeSet(`open:${p.id}`, details.open ? '1' : '0'));
      $('#printers').append(card);
    }
    const [level, label] = printerHealth(p);
    card.classList.toggle('warn', level === 'warn');
    card.classList.toggle('bad', level === 'bad');
    $('.name', card).textContent = p.name;
    $('.addr', card).textContent = `tcp/${p.port} · ${p.paperWidthMm} mm · ${p.columns} col · ${p.codePage.toUpperCase()}`;
    $('.state', card).textContent = label;
    const st = p.stats;
    $('.printer-stats', card).textContent =
      `${st.jobs} jobs · ${st.connections} connections · ${st.statusResponses} status replies` +
      (st.activeConnections ? ` · ${st.activeConnections} open now` : '');
    for (const b of $$('.modes button', card)) b.setAttribute('aria-pressed', String(b.dataset.mode === p.state.mode));
    for (const b of $$('.conditions button', card)) b.setAttribute('aria-pressed', String(Boolean(p.state[b.dataset.cond])));
    const reset = $('.reset-bytes', card);
    const slow = $('.slow-bps', card);
    if (document.activeElement !== reset) reset.value = p.state.resetAfterBytes;
    if (document.activeElement !== slow) slow.value = p.state.bytesPerSecond;
    $('.reset-param', card).classList.toggle('visible', p.state.mode === 'reset');
    $('.slow-param', card).classList.toggle('visible', p.state.mode === 'slow');
    $('.mode-hint', card).textContent = (MODES.find((m) => m[0] === p.state.mode) || [])[2] || '';
    const sb = p.statusBytes;
    const sbBox = $('.status-bytes', card);
    sbBox.replaceChildren(
      ...[['DLE EOT 1', sb.dleEot1], ['DLE EOT 2', sb.dleEot2], ['DLE EOT 3', sb.dleEot3], ['DLE EOT 4', sb.dleEot4], ['GS r 1', sb.gsR1], ['GS r 2', sb.gsR2]]
        .map(([k, v]) => el('span', { title: k }, `${k}: `, el('b', { text: v }))),
    );
  }

  async function setState(id, patch) {
    try {
      const info = await api(`/api/printers/${encodeURIComponent(id)}/state`, { method: 'PUT', body: JSON.stringify(patch) });
      onPrinter(info);
    } catch (err) {
      alert(`Could not change printer state: ${err.message}`);
    }
  }

  function onPrinter(p) {
    const known = state.printers.has(p.id);
    state.printers.set(p.id, p);
    renderPrinter(p);
    if (!known) renderFilter();
  }

  function renderFilter() {
    const box = $('#printer-filter');
    const items = [['all', 'All'], ...Array.from(state.printers.values(), (p) => [p.id, p.name])];
    if (state.printers.size < 2) {
      box.replaceChildren();
      return;
    }
    box.replaceChildren(...items.map(([id, name]) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(state.filter === id),
      onclick: () => { state.filter = id; renderFilter(); loadJobs(); },
    }, name)));
  }

  // ------------------------------------------------------------------ jobs list

  const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const fmtDate = (iso) => new Date(iso).toLocaleString();
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

  function jobFlags(j) {
    const flags = [];
    if (j.endReason === 'simulated-reset' || j.endReason === 'client-reset') flags.push(['RESET', '']);
    if (j.endReason === 'size-limit') flags.push(['TRUNCATED', '']);
    if (!j.printed) flags.push(['NOT PRINTED', '']);
    if (j.stats.unsupported) flags.push([`${j.stats.unsupported} unsupported`, 'info']);
    if (j.stats.cuts) flags.push([`✂ ${j.stats.cuts}`, 'info']);
    if (j.stats.drawerKicks) flags.push(['drawer', 'info']);
    if (j.source === 'http') flags.push(['HTTP', 'info']);
    return flags;
  }

  function jobItem(j, fresh = false) {
    const printer = state.printers.get(j.printerId);
    return el('li', {
      class: `job-item${j.id === state.selected ? ' active' : ''}${fresh ? ' fresh' : ''}`,
      'data-id': j.id,
      tabindex: 0,
      onclick: () => select(j.id),
      onkeydown: (e) => { if (e.key === 'Enter') select(j.id); },
    },
    el('div', { class: 'job-line1' },
      el('span', { class: 'time', text: fmtTime(j.receivedAt), title: fmtDate(j.receivedAt) }),
      state.printers.size > 1 ? el('span', { class: 'tag', text: printer ? printer.name : j.printerId }) : null,
      el('span', { class: 'flags' }, jobFlags(j).map(([t, c]) => el('span', { class: `flag ${c}`, text: t }))),
      el('span', { class: 'size', text: fmtBytes(j.bytes) })),
    el('div', { class: 'job-preview', text: j.preview || '(no printable text)' }));
  }

  function renderJobs() {
    const list = $('#jobs');
    list.replaceChildren(...state.jobs.map((j) => jobItem(j)));
    $('#jobs-empty').hidden = state.jobs.length > 0;
    $('#job-count').textContent = state.jobs.length ? `(${state.jobs.length})` : '';
  }

  async function loadJobs() {
    const params = new URLSearchParams({ limit: '500' });
    if (state.filter !== 'all') params.set('printer', state.filter);
    if (state.query) params.set('q', state.query);
    state.jobs = await api(`/api/jobs?${params}`);
    renderJobs();
    if (state.selected && !state.jobs.some((j) => j.id === state.selected)) {
      // keep showing the selected job even if it is filtered out
    }
    if (!state.selected && state.jobs[0]) select(state.jobs[0].id);
  }

  function matchesFilter(j) {
    if (state.filter !== 'all' && j.printerId !== state.filter) return false;
    return true;
  }

  // ------------------------------------------------------------------ job detail

  async function select(id) {
    state.selected = id;
    for (const li of $$('.job-item')) li.classList.toggle('active', li.dataset.id === id);
    let job;
    try {
      job = await api(`/api/jobs/${encodeURIComponent(id)}`);
    } catch (err) {
      if (state.selected === id) showEmpty();
      return;
    }
    if (state.selected !== id) return;
    state.doc = job.document;
    state.commands = null;
    $('#viewer-empty').hidden = true;
    $('#job').hidden = false;
    const printer = state.printers.get(job.printerId);
    $('#job-title').textContent = `${printer ? printer.name : job.printerId} · ${fmtTime(job.receivedAt)}`;
    $('#job-meta').textContent = [
      fmtDate(job.receivedAt),
      `${fmtBytes(job.bytes)} from ${job.remoteAddress}`,
      `${job.durationMs} ms`,
      `ended: ${job.endReason}`,
      `${job.stats.commands} commands`,
      job.responseBytes ? `${job.responseBytes} status bytes sent` : null,
      `id ${job.id}`,
    ].filter(Boolean).join(' · ');
    $('#download').href = `/api/jobs/${encodeURIComponent(id)}/raw`;
    $('#download').setAttribute('download', `job-${id}.bin`);
    const alerts = [];
    const c = job.conditions;
    const why = [c.paperOut && 'no paper', c.coverOpen && 'cover open', c.cutterError && 'cutter error'].filter(Boolean);
    if (why.length) alerts.push(['bad', `The printer reported ${why.join(', ')} while receiving this job - a real printer would not have printed it.`]);
    if (job.endReason === 'simulated-reset') alerts.push(['bad', `Connection reset by the simulator after ${job.bytes} bytes (reset mode). Only a partial job was received.`]);
    if (job.endReason === 'client-reset') alerts.push(['bad', 'The client reset the connection (TCP RST) before closing normally.']);
    if (job.endReason === 'size-limit') alerts.push(['bad', 'Job reached MAX_JOB_BYTES and was truncated.']);
    if (job.stats.unsupported) alerts.push(['warn', `${job.stats.unsupported} command(s) were not supported or incomplete - see the Commands tab.`]);
    $('#job-alerts').replaceChildren(...alerts.map(([k, t]) => el('div', { class: `alert ${k}`, text: t })));
    $('#text').textContent = job.text || '(empty)';
    $('#hex').textContent = '';
    $('#commands').replaceChildren();
    renderReceipt();
    if (state.tab === 'commands') loadCommands();
    if (state.tab === 'hex') loadHex();
  }

  function showEmpty() {
    state.selected = null;
    state.doc = null;
    $('#viewer-empty').hidden = false;
    $('#job').hidden = true;
  }

  async function loadCommands() {
    if (!state.selected) return;
    const id = state.selected;
    if (!state.commands) {
      const res = await api(`/api/jobs/${encodeURIComponent(id)}/commands`);
      if (state.selected !== id) return;
      state.commands = res;
    }
    const only = $('#only-unsupported').checked;
    const rows = state.commands.commands
      .filter((c) => !only || c.kind === 'unsupported' || c.kind === 'incomplete')
      .slice(0, 5000)
      .map((c) => el('tr', { class: `k-${c.kind}` },
        el('td', { text: `0x${c.offset.toString(16).padStart(4, '0')}` }),
        el('td', { text: c.name }),
        el('td', { text: c.description }),
        el('td', { text: c.hex })));
    if (state.commands.truncated) rows.push(el('tr', {}, el('td', { colspan: 4, text: 'Command log truncated.' })));
    $('#commands').replaceChildren(...rows);
  }

  async function loadHex() {
    if (!state.selected || $('#hex').textContent) return;
    const id = state.selected;
    const text = await api(`/api/jobs/${encodeURIComponent(id)}/hex`);
    if (state.selected === id) $('#hex').textContent = text;
  }

  function setTab(tab) {
    state.tab = tab;
    for (const b of $$('.tabs [role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    for (const body of $$('.tab-body')) body.hidden = body.dataset.body !== tab;
    $('#zoom').hidden = tab !== 'receipt';
    if (tab === 'commands') loadCommands();
    if (tab === 'hex') loadHex();
  }

  // ------------------------------------------------------------------ receipt rendering

  const INK = '#161616';
  const RED = '#c62828';
  const FONT = '"DejaVu Sans Mono", "Liberation Mono", Menlo, Consolas, ui-monospace, monospace';
  const BASE = { A: { w: 12, h: 24, px: 20 }, B: { w: 9, h: 17, px: 14.5 } };

  function lineWidth(b) {
    let w = 0;
    for (const s of b.segments) w = Math.max(w, s.x + [...s.text].length * s.cellWidth);
    return w;
  }

  function offsetX(align, marginLeft, areaWidth, width) {
    if (align === 'center') return marginLeft + Math.max(0, (areaWidth - width) / 2);
    if (align === 'right') return marginLeft + Math.max(0, areaWidth - width);
    return marginLeft;
  }

  function hriHeight(font) { return BASE[font].h + 4; }

  function blockHeight(b) {
    switch (b.type) {
      case 'line': return b.advance;
      case 'feed': return b.dots;
      case 'barcode': {
        let h = b.error ? 60 : b.height;
        if (b.hriPosition === 'above' || b.hriPosition === 'both') h += hriHeight(b.hriFont);
        if (b.hriPosition === 'below' || b.hriPosition === 'both') h += hriHeight(b.hriFont);
        return h;
      }
      case 'qr': return b.rows.length ? b.rows.length * b.moduleSize : 60;
      case 'image': return b.height * b.scaleY;
      case 'placeholder': return 72;
      default: return 0;
    }
  }

  function drawChar(ctx, ch, x, y, seg) {
    const st = seg.style;
    const base = BASE[st.font] || BASE.A;
    const cellW = seg.cellWidth;
    const cellH = seg.cellHeight;
    ctx.save();
    if (st.invert) {
      ctx.fillStyle = st.red ? RED : INK;
      ctx.fillRect(x, y, cellW, cellH);
    }
    const color = st.invert ? '#fffdf7' : st.red ? RED : INK;
    ctx.fillStyle = color;
    ctx.translate(x + cellW / 2, y + cellH / 2);
    if (st.upsideDown) ctx.rotate(Math.PI);
    if (st.rotate90) ctx.rotate(Math.PI / 2);
    const sx = cellW / base.w / (st.rotate90 ? 1 : 1);
    const sy = cellH / base.h;
    ctx.scale(st.rotate90 ? sy : sx, st.rotate90 ? sx : sy);
    ctx.font = `${st.bold ? 700 : 500} ${base.px}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const m = ctx.measureText(ch);
    const squeeze = m.width > base.w ? base.w / m.width : 1;
    if (squeeze < 1) ctx.scale(squeeze, 1);
    ctx.fillText(ch, 0, 1);
    if (st.bold) ctx.fillText(ch, 0.45, 1); // double-strike look
    ctx.restore();
    if (st.underline) {
      ctx.fillStyle = color === '#fffdf7' ? INK : color;
      ctx.fillRect(x, y + cellH - st.underline, cellW, st.underline);
    }
  }

  function drawLine(ctx, b, y) {
    const width = lineWidth(b);
    const ox = offsetX(b.align, b.marginLeft, b.areaWidth, width);
    for (const seg of b.segments) {
      const chars = [...seg.text];
      const top = y + (b.contentHeight - seg.cellHeight);
      for (let i = 0; i < chars.length; i++) drawChar(ctx, chars[i], ox + seg.x + i * seg.cellWidth, top, seg);
    }
  }

  function drawHri(ctx, text, font, centerX, y) {
    const base = BASE[font] || BASE.A;
    const chars = [...text];
    const start = centerX - (chars.length * base.w) / 2;
    const seg = { style: { font, bold: false, underline: 0, invert: false, upsideDown: false, rotate90: false, red: false }, cellWidth: base.w, cellHeight: base.h };
    chars.forEach((ch, i) => drawChar(ctx, ch, start + i * base.w, y, seg));
  }

  function drawBox(ctx, x, y, w, h, title, detail) {
    ctx.save();
    ctx.strokeStyle = '#9a9a9a';
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.fillStyle = '#555';
    ctx.font = `600 18px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(title, x + w / 2, y + 12, w - 16);
    if (detail) {
      ctx.font = `14px ${FONT}`;
      ctx.fillText(detail, x + w / 2, y + 38, w - 16);
    }
    ctx.restore();
  }

  /**
   * Draws a grid of modules snapped to whole device pixels so bars and QR
   * modules stay crisp (and scannable from the screen) at any zoom.
   */
  function drawModules(ctx, x, y, width, height, cols, isDark, rows) {
    const t = ctx.getTransform();
    const unit = t.a; // device px per dot
    const mw = Math.max(1, Math.round((width / cols) * unit));
    const mh = rows > 1 ? mw : Math.max(1, Math.round(height * unit));
    const x0 = Math.round(t.e + x * unit + (width * unit - mw * cols) / 2);
    const y0 = Math.round(t.f + y * unit);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = INK;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) if (isDark(c, r)) ctx.fillRect(x0 + c * mw, y0 + r * mh, mw, mh);
    }
    ctx.restore();
  }

  function drawBarcode(ctx, b, y) {
    const width = b.modules.length * b.moduleWidth;
    if (b.error || !b.modules) {
      const w = Math.min(b.areaWidth, 360);
      drawBox(ctx, offsetX(b.align, b.marginLeft, b.areaWidth, w), y, w, 60, `${b.symbology}: not printable`, b.error || '');
      return;
    }
    const ox = offsetX(b.align, b.marginLeft, b.areaWidth, width);
    let top = y;
    const above = b.hriPosition === 'above' || b.hriPosition === 'both';
    const below = b.hriPosition === 'below' || b.hriPosition === 'both';
    if (above) {
      drawHri(ctx, b.hri, b.hriFont, ox + width / 2, top);
      top += hriHeight(b.hriFont);
    }
    drawModules(ctx, ox, top, width, b.height, b.modules.length, (i) => b.modules[i] === '1', 1);
    top += b.height;
    if (below) drawHri(ctx, b.hri, b.hriFont, ox + width / 2, top + 4);
  }

  function drawQr(ctx, b, y) {
    if (!b.rows.length) {
      const w = Math.min(b.areaWidth, 360);
      drawBox(ctx, offsetX(b.align, b.marginLeft, b.areaWidth, w), y, w, 60, 'QR Code: not printable', b.error || '');
      return;
    }
    const size = b.rows.length * b.moduleSize;
    const ox = offsetX(b.align, b.marginLeft, b.areaWidth, size);
    const n = b.rows.length;
    drawModules(ctx, ox, y, size, size, n, (c, r) => b.rows[r][c] === '1', n);
  }

  function drawImage(ctx, b, y) {
    const bytes = Uint8Array.from(atob(b.bitmap), (c) => c.charCodeAt(0));
    const rowBytes = Math.ceil(b.width / 8);
    const off = document.createElement('canvas');
    off.width = b.width;
    off.height = b.height;
    const octx = off.getContext('2d');
    const img = octx.createImageData(b.width, b.height);
    for (let yy = 0; yy < b.height; yy++) {
      for (let xx = 0; xx < b.width; xx++) {
        if (bytes[yy * rowBytes + (xx >> 3)] & (0x80 >> (xx & 7))) {
          const i = (yy * b.width + xx) * 4;
          img.data[i] = 22; img.data[i + 1] = 22; img.data[i + 2] = 22; img.data[i + 3] = 255;
        }
      }
    }
    octx.putImageData(img, 0, 0);
    const w = b.width * b.scaleX;
    const h = b.height * b.scaleY;
    const ox = offsetX(b.align, b.marginLeft, b.areaWidth, Math.min(w, b.areaWidth));
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, ox, y, w, h);
    ctx.restore();
  }

  function drawPlaceholder(ctx, b, y, areaWidth) {
    const w = Math.min(areaWidth, 380);
    drawBox(ctx, offsetX(b.align, 0, areaWidth, w), y + 4, w, 64, `[${b.label}]`, (b.detail || '').slice(0, 60));
  }

  function renderReceipt() {
    const doc = state.doc;
    const wrap = $('#paper-wrap');
    wrap.replaceChildren();
    if (!doc) return;
    const zoom = state.zoom;
    const paperDots = doc.paperWidthMm * 8;
    // CSS px per printer dot; shrink to fit narrow screens.
    const available = Math.max(160, (wrap.clientWidth || 600) - 24);
    const scale = Math.min(0.62 * zoom, available / paperDots);
    const pad = Math.max(0, (paperDots - doc.dotsWidth) / 2);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const TOP = 16;

    let sheet = null;
    let group = [];
    let sheetCount = 0;
    const newSheet = () => {
      sheet = el('div', { class: `sheet${sheetCount > 0 ? ' torn-top' : ''}` });
      sheet.style.width = `${paperDots * scale}px`;
      wrap.append(sheet);
      sheetCount++;
    };
    const flushGroup = (bottomPad = 0) => {
      if (!sheet) newSheet();
      const blocks = group;
      group = [];
      let height = TOP + bottomPad;
      for (const b of blocks) height += blockHeight(b);
      if (blocks.length === 0 && bottomPad === 0) return;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(paperDots * scale * dpr);
      canvas.height = Math.max(1, Math.round(height * scale * dpr));
      canvas.style.width = `${paperDots * scale}px`;
      canvas.style.height = `${height * scale}px`;
      const ctx = canvas.getContext('2d');
      ctx.scale(scale * dpr, scale * dpr);
      ctx.translate(pad, 0);
      let y = TOP;
      for (const b of blocks) {
        const h = blockHeight(b);
        if (b.type === 'line') drawLine(ctx, b, y);
        else if (b.type === 'barcode') drawBarcode(ctx, b, y);
        else if (b.type === 'qr') drawQr(ctx, b, y);
        else if (b.type === 'image') drawImage(ctx, b, y);
        else if (b.type === 'placeholder') drawPlaceholder(ctx, b, y, doc.dotsWidth);
        y += h;
      }
      sheet.append(canvas);
    };

    for (const b of doc.blocks) {
      if (b.type === 'cut') {
        group.push({ type: 'feed', dots: b.feedDots });
        flushGroup(24);
        wrap.append(el('div', { class: 'marker cut', style: `width:${paperDots * scale + 60}px` },
          el('span', { class: 'chip', text: b.partial ? '✂ partial cut' : '✂ full cut' })));
        sheet = null;
        continue;
      }
      if (b.type === 'drawer' || b.type === 'beep') {
        const label = b.type === 'drawer'
          ? `Cash drawer kick · pin ${b.pin} · ${b.onMs} ms pulse`
          : `Beep × ${b.times}`;
        const marker = el('div', { class: `inline-marker marker ${b.type}` }, el('span', { class: 'chip', text: label }));
        if (sheet) {
          flushGroup();
          sheet.append(marker);
        } else if (group.length) {
          flushGroup();
          sheet.append(marker);
        } else {
          wrap.append(marker); // after a cut: outside the paper
        }
        continue;
      }
      group.push(b);
    }
    if (group.length || sheetCount === 0) flushGroup(40); // no empty sheet after a final cut
    if (!doc.blocks.length) {
      wrap.replaceChildren(el('p', { class: 'muted', text: 'Nothing printable in this job (only status requests or settings).' }));
    }
  }

  // ------------------------------------------------------------------ live updates

  function connect() {
    const live = $('#live');
    const es = new EventSource('/api/events');
    es.addEventListener('hello', (e) => {
      live.className = 'live on';
      $('span', live).textContent = 'live';
      const v = JSON.parse(e.data).version;
      $('#version').textContent = `v${v}`;
    });
    es.addEventListener('printer', (e) => onPrinter(JSON.parse(e.data)));
    es.addEventListener('job', (e) => {
      const j = JSON.parse(e.data);
      if (!matchesFilter(j)) return;
      if (state.query) { loadJobs(); return; }
      state.jobs.unshift(j);
      const list = $('#jobs');
      list.prepend(jobItem(j, true));
      $('#jobs-empty').hidden = true;
      $('#job-count').textContent = `(${state.jobs.length})`;
      if ($('#follow').checked || !state.selected) select(j.id);
    });
    es.addEventListener('job-deleted', (e) => {
      const { id } = JSON.parse(e.data);
      state.jobs = state.jobs.filter((j) => j.id !== id);
      $(`.job-item[data-id="${CSS.escape(id)}"]`)?.remove();
      $('#job-count').textContent = state.jobs.length ? `(${state.jobs.length})` : '';
      $('#jobs-empty').hidden = state.jobs.length > 0;
      if (state.selected === id) showEmpty();
    });
    es.addEventListener('jobs-cleared', () => {
      loadJobs();
      if (state.selected && !state.jobs.some((j) => j.id === state.selected)) showEmpty();
    });
    es.onerror = () => {
      live.className = 'live off';
      $('span', live).textContent = 'reconnecting';
    };
    es.onopen = () => {
      live.className = 'live on';
      $('span', live).textContent = 'live';
      refreshAll();
    };
  }

  async function refreshAll() {
    const printers = await api('/api/printers');
    for (const p of printers) onPrinter(p);
    renderFilter();
    await loadJobs();
  }

  // ------------------------------------------------------------------ wiring

  let searchTimer = null;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value.trim();
      loadJobs();
    }, 200);
  });
  $('#clear').addEventListener('click', async () => {
    const scope = state.filter === 'all' ? 'all printers' : `printer "${state.printers.get(state.filter)?.name || state.filter}"`;
    if (!confirm(`Delete all jobs of ${scope}?`)) return;
    const q = state.filter === 'all' ? '' : `?printer=${encodeURIComponent(state.filter)}`;
    await api(`/api/jobs${q}`, { method: 'DELETE' });
    showEmpty();
    loadJobs();
  });
  $('#delete').addEventListener('click', async () => {
    if (!state.selected) return;
    await api(`/api/jobs/${encodeURIComponent(state.selected)}`, { method: 'DELETE' });
  });
  for (const b of $$('.tabs [role="tab"]')) b.addEventListener('click', () => setTab(b.dataset.tab));
  $('#only-unsupported').addEventListener('change', loadCommands);
  for (const b of $$('#zoom button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.zoom) === state.zoom));
    b.addEventListener('click', () => {
      state.zoom = Number(b.dataset.zoom);
      safeSet('zoom', String(state.zoom));
      for (const x of $$('#zoom button')) x.setAttribute('aria-pressed', String(x === b));
      renderReceipt();
    });
  }
  const follow = $('#follow');
  follow.checked = safeGet('follow') !== '0';
  follow.addEventListener('change', () => safeSet('follow', follow.checked ? '1' : '0'));

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.tab === 'receipt') renderReceipt(); }, 150);
  });

  refreshAll().catch((err) => console.error(err));
  connect();
})();
