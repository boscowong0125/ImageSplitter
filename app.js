(function () {
  'use strict';

  const MAX_PARTS_PER_AXIS = 100;
  const MAX_TOTAL_PARTS = 400;
  // Longest side of the downscaled copy used for on-screen previews. Full
  // resolution parts are only rendered when exporting, which keeps memory low
  // on phones (iOS Safari in particular has strict canvas memory limits).
  const PREVIEW_MAX_SIDE = 2048;
  // iOS Safari refuses to create canvases larger than this many pixels.
  const IOS_MAX_CANVAS_PIXELS = 16777216;

  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isTouch = matchMedia('(pointer: coarse)').matches;
  const canShareFiles = (() => {
    try {
      return !!navigator.canShare &&
        navigator.canShare({ files: [new File([new Blob()], 'a.png', { type: 'image/png' })] });
    } catch (_) { return false; }
  })();
  const useShare = canShareFiles && isTouch;
  const isAndroid = /Android/i.test(navigator.userAgent);
  // How "save" works on this device:
  //  'photos'   iOS: share sheet, where "Save N Images" adds them to Photos
  //             (websites can't write to the photo library directly).
  //  'gallery'  Android: individual PNG downloads, which gallery apps show
  //             in their "Download" album.
  //  'download' Desktop: regular downloads.
  const saveMode = isIOS && canShareFiles ? 'photos' : (isAndroid && isTouch ? 'gallery' : 'download');

  const $ = (id) => document.getElementById(id);
  const els = {
    dropzone: $('dropzone'), file: $('file'), workspace: $('workspace'),
    fileName: $('fileName'), fileDims: $('fileDims'), changeBtn: $('changeBtn'),
    cols: $('cols'), rows: $('rows'), colsField: $('colsField'), rowsField: $('rowsField'),
    showLines: $('showLines'), summary: $('summary'), warning: $('warning'),
    sourceImg: $('sourceImg'), guides: $('guides'),
    prefix: $('prefix'), zipBtn: $('zipBtn'), saveAllBtn: $('saveAllBtn'), saveHint: $('saveHint'), shareAllBtn: $('shareAllBtn'), tiles: $('tiles'),
    viewer: $('viewer'), viewerTitle: $('viewerTitle'), viewerImg: $('viewerImg'),
    viewerBody: $('viewerBody'), viewerPrev: $('viewerPrev'), viewerNext: $('viewerNext'),
    viewerShare: $('viewerShare'), viewerDownload: $('viewerDownload'), viewerClose: $('viewerClose'),
    toast: $('toast'), themeToggle: $('themeToggle'),
    source: $('source'), overlays: $('overlays'), addLogoBtn: $('addLogoBtn'), logoHint: $('logoHint'),
    logoEditor: $('logoEditor'), swatches: $('swatches'), logoColor: $('logoColor'),
    logoSize: $('logoSize'), logoSizeVal: $('logoSizeVal'),
    logoOpacity: $('logoOpacity'), logoOpacityVal: $('logoOpacityVal'),
    logoDuplicate: $('logoDuplicate'), logoDelete: $('logoDelete'),
    picker: $('logoPicker'), pickerGrid: $('pickerGrid'), pickerClose: $('pickerClose'),
    combinedBtn: $('combinedBtn'),
  };

  const state = {
    source: null,        // full resolution ImageBitmap or HTMLImageElement
    preview: null,       // downscaled canvas for thumbnails
    previewScale: 1,
    width: 0,
    height: 0,
    sourceUrl: null,
    mode: 'h',           // 'h' = side-by-side columns, 'v' = stacked rows, 'grid'
    cols: 3,
    rows: 3,
    tiles: [],           // { thumb, name, label, x, y, w, h, index, blob }
    generation: 0,
    viewerIndex: -1,
    viewerUrl: null,
    logos: [],           // logo layers drawn on top of the image (see Logos)
    selected: null,      // the logo layer being edited
    logoVersion: 0,      // bumped on every logo change, to invalidate exports
    format: 'png',       // full image export format: 'png' or 'jpg'
    combined: null,      // cached full image export { key, blob }
  };

  /* ---------- Loading ---------- */

  async function decode(file) {
    // Prefer createImageBitmap without color-space conversion so pixels are
    // copied exactly as stored in the file (lossless).
    if ('createImageBitmap' in window) {
      try {
        return await createImageBitmap(file, {
          colorSpaceConversion: 'none',
          premultiplyAlpha: 'none',
          imageOrientation: 'from-image',
        });
      } catch (_) { /* fall back below */ }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function loadFile(file) {
    // Some Android file pickers report an empty MIME type, so only reject
    // files that clearly aren't images and let decoding decide the rest.
    if (!file || (file.type && !file.type.startsWith('image/'))) {
      toast('Please choose an image file.');
      return;
    }
    let bmp;
    try {
      bmp = await decode(file);
    } catch (e) {
      toast('Could not read this image. Your browser may not support this format.');
      return;
    }
    if (state.source && state.source.close) state.source.close();
    if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
    releaseCanvas(state.preview);

    state.source = bmp;
    state.width = bmp.width || bmp.naturalWidth;
    state.height = bmp.height || bmp.naturalHeight;
    state.sourceUrl = URL.createObjectURL(file);
    buildPreview();

    els.sourceImg.src = state.sourceUrl;
    els.fileName.textContent = file.name || 'Pasted image';
    els.fileDims.textContent = `${state.width} × ${state.height} px · ${formatBytes(file.size)}`;
    els.prefix.value = baseName(file.name || 'image');

    els.dropzone.hidden = true;
    els.workspace.hidden = false;
    state.logos.forEach((l) => { clampLayer(l); positionLayer(l); });
    syncEditor();
    render();
  }

  function buildPreview() {
    const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(state.width, state.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(state.width * scale));
    c.height = Math.max(1, Math.round(state.height * scale));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.source, 0, 0, c.width, c.height);
    state.preview = c;
    state.previewScale = scale;
  }

  /* ---------- Splitting ---------- */

  // Boundaries for splitting `length` into `n` parts. When `length` isn't
  // divisible by `n`, the leftover pixels are spread so parts differ by ≤ 1px.
  function edges(length, n) {
    const out = [];
    for (let i = 0; i <= n; i++) out.push(Math.round((i * length) / n));
    return out;
  }

  function currentGrid() {
    let cols = state.mode === 'v' ? 1 : state.cols;
    let rows = state.mode === 'h' ? 1 : state.rows;
    cols = clamp(cols, 1, Math.min(MAX_PARTS_PER_AXIS, state.width));
    rows = clamp(rows, 1, Math.min(MAX_PARTS_PER_AXIS, state.height));
    return { cols, rows };
  }

  function render() {
    if (!state.source) return;
    const gen = ++state.generation;
    const { cols, rows } = currentGrid();
    const total = cols * rows;

    updateGuides(cols, rows);

    const xs = edges(state.width, cols);
    const ys = edges(state.height, rows);
    const widths = xs.slice(1).map((x, i) => x - xs[i]);
    const heights = ys.slice(1).map((y, i) => y - ys[i]);

    // Summary + warnings
    const wSet = [...new Set(widths)];
    const hSet = [...new Set(heights)];
    const sizeText = (set) => set.length === 1 ? `${set[0]}` : `${Math.min(...set)}–${Math.max(...set)}`;
    els.summary.textContent =
      `${total} part${total > 1 ? 's' : ''} · ${cols} × ${rows} · each ${sizeText(wSet)} × ${sizeText(hSet)} px`;

    const notes = [];
    if (wSet.length > 1 || hSet.length > 1) {
      const parts = [];
      if (wSet.length > 1) parts.push(`width ${state.width} isn't divisible by ${cols}`);
      if (hSet.length > 1) parts.push(`height ${state.height} isn't divisible by ${rows}`);
      notes.push(`Note: ${parts.join(' and ')}, so some parts are 1px larger. No pixels are lost.`);
    }
    if (isIOS && Math.max(...widths) * Math.max(...heights) > IOS_MAX_CANVAS_PIXELS) {
      notes.push('Parts larger than about 16 megapixels may not export on iOS. Split into more parts if downloads come out blank.');
    }

    clearTiles();

    if (total > MAX_TOTAL_PARTS) {
      notes.push(`Too many parts (${total}). The maximum is ${MAX_TOTAL_PARTS}.`);
      showWarning(notes);
      setExportEnabled(false);
      return;
    }
    showWarning(notes);
    setExportEnabled(true);

    // Build preview tiles from the downscaled copy.
    const prefix = currentPrefix();
    const pad = String(total).length;
    const s = state.previewScale;
    const tiles = [];
    const frag = document.createDocumentFragment();
    let index = 0;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = index++;
        const x = xs[c], y = ys[r], w = widths[c], h = heights[r];
        const label = rows > 1 && cols > 1 ? `r${r + 1}_c${c + 1}` : String(i + 1).padStart(pad, '0');
        const tile = { name: `${prefix}_${label}.png`, label, x, y, w, h, index: i, blob: null };

        const px = Math.round(x * s), py = Math.round(y * s);
        const pw = Math.max(1, Math.round((x + w) * s) - px);
        const ph = Math.max(1, Math.round((y + h) * s) - py);
        const thumb = document.createElement('canvas');
        thumb.width = pw;
        thumb.height = ph;
        // Keep the true aspect ratio even when the thumbnail is rounded.
        thumb.style.aspectRatio = `${w} / ${h}`;
        const tctx = thumb.getContext('2d');
        tctx.drawImage(state.preview, px, py, pw, ph, 0, 0, pw, ph);
        drawLogos(tctx, s, px / s, py / s);
        thumb.title = `${tile.name} — click to enlarge`;
        thumb.addEventListener('click', () => openViewer(i));
        tile.thumb = thumb;
        tiles.push(tile);

        const el = document.createElement('div');
        el.className = 'tile';
        const meta = document.createElement('div');
        meta.className = 'tile-meta';
        const info = document.createElement('span');
        info.innerHTML = `#${i + 1}<span class="dims"> · ${w}×${h}</span>`;
        const dl = document.createElement('button');
        dl.textContent = 'Save';
        dl.title = saveMode === 'photos' ? 'Save this part to Photos' : 'Download this part';
        dl.addEventListener('click', () => saveParts([tile], dl));
        meta.append(info, dl);
        el.append(thumb, meta);
        frag.append(el);
      }
    }

    els.tiles.style.gridTemplateColumns = widths.map((w) => `minmax(0, ${w}fr)`).join(' ');
    els.tiles.replaceChildren(frag);
    state.tiles = tiles;

    // When sharing is available, pre-encode in the background so the share
    // sheet can open straight from a tap (browsers require a recent gesture).
    if (isTouch) setTimeout(() => preEncode(gen), 600);
  }

  function clearTiles() {
    for (const t of state.tiles) releaseCanvas(t.thumb);
    state.tiles = [];
    els.tiles.replaceChildren();
  }

  function showWarning(notes) {
    els.warning.textContent = notes.join(' ');
    els.warning.hidden = notes.length === 0;
  }

  function setExportEnabled(on) {
    els.zipBtn.disabled = !on;
    els.shareAllBtn.disabled = !on;
    els.saveAllBtn.disabled = !on;
  }

  function updateGuides(cols, rows) {
    const svg = els.guides;
    svg.setAttribute('viewBox', `0 0 ${state.width} ${state.height}`);
    svg.replaceChildren();
    if (!els.showLines.checked) return;
    const ns = 'http://www.w3.org/2000/svg';
    const xs = edges(state.width, cols).slice(1, -1);
    const ys = edges(state.height, rows).slice(1, -1);
    const lines = [
      ...xs.map((x) => [x, 0, x, state.height]),
      ...ys.map((y) => [0, y, state.width, y]),
    ];
    for (const cls of ['shadow', '']) {
      for (const [x1, y1, x2, y2] of lines) {
        const l = document.createElementNS(ns, 'line');
        l.setAttribute('x1', x1); l.setAttribute('y1', y1);
        l.setAttribute('x2', x2); l.setAttribute('y2', y2);
        if (cls) l.setAttribute('class', cls);
        svg.append(l);
      }
    }
  }

  /* ---------- Export ---------- */

  // Render one part at full resolution, encode it as PNG, then free the
  // canvas right away. Results are cached per part.
  async function getBlob(tile) {
    if (tile.blob) return tile.blob;
    const canvas = document.createElement('canvas');
    canvas.width = tile.w;
    canvas.height = tile.h;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('This part is too large for your browser. Try splitting into more parts.');
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(state.source, tile.x, tile.y, tile.w, tile.h, 0, 0, tile.w, tile.h);
      drawLogos(ctx, 1, tile.x, tile.y);
      tile.blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed. The part may be too large for this device.'))), 'image/png'));
      return tile.blob;
    } finally {
      releaseCanvas(canvas);
    }
  }

  async function preEncode(gen) {
    for (const t of state.tiles) {
      if (gen !== state.generation) return;
      try { await getBlob(t); } catch (_) { return; }
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    // Mobile browsers may read the blob late, so keep the URL alive a while.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function downloadTile(tile) {
    try {
      saveBlob(await getBlob(tile), tile.name);
    } catch (e) {
      toast(e.message);
    }
  }

  // Save parts the best way for this device (see saveMode).
  async function saveParts(tiles, btn) {
    if (!tiles.length) return;
    if (saveMode === 'photos') return share(tiles, btn);
    if (tiles.length === 1) return downloadTile(tiles[0]);
    await withBusy(btn, async (progress) => {
      try {
        for (let i = 0; i < tiles.length; i++) {
          progress(`Saving ${i + 1}/${tiles.length}…`);
          saveBlob(await getBlob(tiles[i]), tiles[i].name);
          // Space out downloads so the browser doesn't drop any.
          await new Promise((r) => setTimeout(r, 400));
        }
        if (saveMode === 'gallery') toast(`Saved ${tiles.length} images. Find them in your gallery's Download album.`);
      } catch (e) {
        toast(e.message);
      }
    });
  }

  async function withBusy(btn, fn) {
    const label = btn.textContent;
    btn.disabled = true;
    try {
      return await fn((text) => { btn.textContent = text; });
    } finally {
      btn.textContent = label;
      btn.disabled = false;
    }
  }

  async function encodeAll(progress) {
    const tiles = state.tiles;
    const out = [];
    for (let i = 0; i < tiles.length; i++) {
      progress(`Encoding ${i + 1}/${tiles.length}…`);
      out.push(await getBlob(tiles[i]));
    }
    return out;
  }

  async function downloadZip() {
    if (!state.tiles.length) return;
    const tiles = state.tiles;
    await withBusy(els.zipBtn, async (progress) => {
      try {
        const blobs = await encodeAll(progress);
        progress('Zipping…');
        const files = [];
        for (let i = 0; i < tiles.length; i++) {
          files.push({ name: tiles[i].name, data: new Uint8Array(await blobs[i].arrayBuffer()) });
        }
        saveBlob(createZip(files), `${currentPrefix()}_split.zip`);
      } catch (e) {
        toast('Could not create the ZIP: ' + e.message);
      }
    });
  }

  async function share(tiles, btn) {
    const ready = tiles.every((t) => t.blob);
    const run = async (progress) => {
      const blobs = [];
      for (let i = 0; i < tiles.length; i++) {
        if (!ready) progress(`Preparing ${i + 1}/${tiles.length}…`);
        blobs.push(await getBlob(tiles[i]));
      }
      const files = tiles.map((t, i) => new File([blobs[i]], t.name, { type: 'image/png' }));
      if (!navigator.canShare({ files })) throw new Error('Your device cannot share these files.');
      await navigator.share({ files });
    };
    try {
      await (ready ? run(() => {}) : withBusy(btn, run));
    } catch (e) {
      if (e.name === 'AbortError') return; // user closed the share sheet
      if (e.name === 'NotAllowedError') {
        // Encoding took long enough that the tap no longer counts as recent.
        toast('Ready. Tap Share again.');
        return;
      }
      toast(e.message || 'Sharing failed.');
    }
  }

  /* ---------- Viewer ---------- */

  async function openViewer(i) {
    const tile = state.tiles[i];
    if (!tile) return;
    state.viewerIndex = i;
    els.viewerTitle.textContent = `${tile.name} · ${tile.w} × ${tile.h} (${i + 1}/${state.tiles.length})`;
    els.viewerPrev.disabled = i === 0;
    els.viewerNext.disabled = i === state.tiles.length - 1;
    if (!els.viewer.open) {
      els.viewer.showModal();
      document.documentElement.style.overflow = 'hidden';
    }
    // Show the preview instantly, then swap in the full-resolution part.
    els.viewerImg.src = tile.thumb.toDataURL();
    let blob;
    try {
      blob = await getBlob(tile);
    } catch (e) {
      toast(e.message);
      return;
    }
    if (state.viewerIndex !== i || !els.viewer.open) return;
    if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
    state.viewerUrl = URL.createObjectURL(blob);
    els.viewerImg.src = state.viewerUrl;
  }

  function step(delta) {
    const n = state.viewerIndex + delta;
    if (n >= 0 && n < state.tiles.length) openViewer(n);
  }

  els.viewer.addEventListener('close', () => {
    state.viewerIndex = -1;
    els.viewerImg.removeAttribute('src');
    if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
    state.viewerUrl = null;
    document.documentElement.style.overflow = '';
  });
  els.viewer.addEventListener('click', (e) => { if (e.target === els.viewer) els.viewer.close(); });
  els.viewerClose.addEventListener('click', () => els.viewer.close());
  els.viewerPrev.addEventListener('click', () => step(-1));
  els.viewerNext.addEventListener('click', () => step(1));
  els.viewerDownload.addEventListener('click', () => {
    const t = state.tiles[state.viewerIndex];
    if (t) saveParts([t], els.viewerDownload);
  });
  els.viewerShare.addEventListener('click', () => {
    const t = state.tiles[state.viewerIndex];
    if (t) share([t], els.viewerShare);
  });
  document.addEventListener('keydown', (e) => {
    if (!els.viewer.open) return;
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  });

  // Swipe left/right to move between parts (ignored while pinch-zoomed).
  let touchStart = null;
  els.viewerBody.addEventListener('touchstart', (e) => {
    touchStart = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  els.viewerBody.addEventListener('touchend', (e) => {
    if (!touchStart || e.changedTouches.length !== 1) return;
    if (window.visualViewport && window.visualViewport.scale > 1.01) return;
    const dx = e.changedTouches[0].clientX - touchStart.x;
    const dy = e.changedTouches[0].clientY - touchStart.y;
    touchStart = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  }, { passive: true });

  /* ---------- Controls ---------- */

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll('#modeSeg button').forEach((b) => {
      const on = b.dataset.mode === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on);
    });
    const colsOn = mode !== 'v';
    const rowsOn = mode !== 'h';
    setFieldEnabled(els.colsField, colsOn);
    setFieldEnabled(els.rowsField, rowsOn);
    els.cols.value = colsOn ? state.cols : 1;
    els.rows.value = rowsOn ? state.rows : 1;
    render();
  }

  function setFieldEnabled(field, on) {
    field.classList.toggle('disabled', !on);
    field.querySelectorAll('input, button').forEach((el) => { el.disabled = !on; });
  }

  document.querySelectorAll('#modeSeg button').forEach((b) =>
    b.addEventListener('click', () => setMode(b.dataset.mode)));

  let timer = null;
  const renderSoon = () => { clearTimeout(timer); timer = setTimeout(render, 150); };

  function readNumber(input, key) {
    const v = parseInt(input.value, 10);
    if (Number.isFinite(v) && v >= 1) {
      state[key] = Math.min(v, MAX_PARTS_PER_AXIS);
      renderSoon();
    }
  }
  for (const [input, key] of [[els.cols, 'cols'], [els.rows, 'rows']]) {
    input.addEventListener('input', () => readNumber(input, key));
    input.addEventListener('change', () => { if (!input.disabled) input.value = state[key]; });
    input.addEventListener('focus', () => input.select());
  }
  document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
    const key = b.dataset.for;
    state[key] = clamp(state[key] + Number(b.dataset.step), 1, MAX_PARTS_PER_AXIS);
    els[key].value = state[key];
    renderSoon();
  }));

  els.showLines.addEventListener('change', () => {
    const { cols, rows } = currentGrid();
    updateGuides(cols, rows);
  });
  els.prefix.addEventListener('input', () => {
    const prefix = currentPrefix();
    for (const t of state.tiles) {
      t.name = `${prefix}_${t.label}.png`;
      t.thumb.title = `${t.name} — click to enlarge`;
    }
  });
  els.zipBtn.addEventListener('click', downloadZip);
  els.shareAllBtn.addEventListener('click', () => share(state.tiles, els.shareAllBtn));
  els.saveAllBtn.addEventListener('click', () => saveParts(state.tiles, els.saveAllBtn));

  // On phones, saving to the photo album is the main action and the ZIP
  // becomes secondary (ZIP files don't show up in photo apps).
  if (saveMode !== 'download') {
    const where = saveMode === 'photos' ? 'Photos' : 'Gallery';
    els.saveAllBtn.hidden = false;
    els.saveAllBtn.textContent = `Save all to ${where}`;
    // Phones get a single save button; ZIPs don't show up in photo apps.
    els.zipBtn.hidden = true;
    els.viewerDownload.textContent = `Save to ${where}`;
    els.viewerDownload.classList.add('primary');
    els.saveHint.textContent = saveMode === 'photos'
      ? 'Opens the share sheet. Tap “Save Images” to add them to Photos.'
      : 'Each part is saved as a PNG. Find them in your gallery’s Download album.';
    els.saveHint.hidden = false;
  }
  // A separate Share button is only needed where Save isn't already sharing.
  const showShare = useShare && saveMode !== 'photos';
  els.shareAllBtn.hidden = !showShare || saveMode !== 'download';
  els.viewerShare.hidden = !showShare;

  /* ---------- Upload UI ---------- */

  els.dropzone.addEventListener('click', () => els.file.click());
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.file.click(); }
  });
  els.changeBtn.addEventListener('click', () => els.file.click());
  els.file.addEventListener('change', () => {
    if (els.file.files[0]) loadFile(els.file.files[0]);
    els.file.value = '';
  });

  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => {
    e.preventDefault();
    els.dropzone.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => {
    e.preventDefault();
    if (t === 'dragleave' && e.relatedTarget) return;
    els.dropzone.classList.remove('over');
  }));
  document.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
  document.addEventListener('paste', (e) => {
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'text') return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (item) loadFile(item.getAsFile());
  });

  /* ---------- Logos ---------- */

  // A logo layer's position and size are stored as fractions of the image
  // (nx, ny = top-left corner; nw = width), so they survive image changes and
  // map straight to CSS percentages on screen. The height follows from the
  // logo's aspect ratio. Each layer keeps a canvas with the recolored logo at
  // its native size; the same canvas is shown on screen and used for export.
  const MIN_LOGO_WIDTH = 0.02;
  const MAX_LOGO_WIDTH = 1.5;
  const EDGE_MARGIN = 0.03; // of the shorter image side, for snap positions
  let libraryPromise = null;
  let layerSeq = 0;

  function loadLibrary() {
    if (window.LOGO_LIBRARY) return Promise.resolve(window.LOGO_LIBRARY);
    if (!libraryPromise) {
      libraryPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'logos.js';
        s.onload = () => resolve(window.LOGO_LIBRARY || []);
        s.onerror = () => { libraryPromise = null; reject(new Error('Could not load the logo library.')); };
        document.head.append(s);
      });
    }
    return libraryPromise;
  }

  async function openPicker() {
    els.picker.showModal();
    document.documentElement.style.overflow = 'hidden';
    if (els.pickerGrid.dataset.ready) return;
    let library;
    try {
      library = await loadLibrary();
    } catch (e) {
      els.pickerGrid.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = e.message;
      els.pickerGrid.append(p);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const meta of library) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'logo-option';
      b.title = meta.name;
      const img = document.createElement('img');
      img.src = meta.src;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      const name = document.createElement('span');
      name.textContent = meta.name;
      b.append(img, name);
      b.addEventListener('click', () => {
        els.picker.close();
        addLogo(meta);
      });
      frag.append(b);
    }
    els.pickerGrid.replaceChildren(frag);
    els.pickerGrid.dataset.ready = '1';
  }

  els.addLogoBtn.addEventListener('click', openPicker);
  els.pickerClose.addEventListener('click', () => els.picker.close());
  els.picker.addEventListener('click', (e) => { if (e.target === els.picker) els.picker.close(); });
  els.picker.addEventListener('close', () => { document.documentElement.style.overflow = ''; });

  async function addLogo(meta, from) {
    const img = new Image();
    img.src = meta.src;
    try {
      await img.decode();
    } catch (_) {
      toast('Could not load this logo.');
      return;
    }
    const layer = {
      id: ++layerSeq,
      meta,
      img,
      ar: img.naturalHeight / img.naturalWidth,
      color: from ? from.color : null,
      opacity: from ? from.opacity : 1,
      nx: 0, ny: 0, nw: 0,
      canvas: document.createElement('canvas'),
      el: null,
    };
    if (from) {
      layer.nw = from.nw;
      layer.nx = from.nx + 0.03;
      layer.ny = from.ny + 0.03 * state.width / state.height;
    } else {
      // Default: a third of the image width, but never taller than a third of
      // its height. The first logo goes bottom-right, later ones in the middle.
      layer.nw = Math.min(1 / 3, (state.height / 3) / (layer.ar * state.width));
      snapLayer(layer, state.logos.length ? 'mc' : 'br');
    }
    paintLayer(layer);
    buildLayerEl(layer);
    state.logos.push(layer);
    clampLayer(layer);
    positionLayer(layer);
    select(layer);
    logosChanged();
  }

  function layerNH(l) { return l.nw * l.ar * state.width / state.height; }

  function paintLayer(l) {
    const c = l.canvas;
    c.width = l.img.naturalWidth;
    c.height = l.img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(l.img, 0, 0);
    if (l.color) {
      // Keep the logo's shape (alpha) and replace every pixel's color.
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = l.color;
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.globalCompositeOperation = 'source-over';
    }
    c.style.opacity = l.opacity;
  }

  function buildLayerEl(l) {
    const el = document.createElement('div');
    el.className = 'logo-layer';
    el.tabIndex = -1;
    el.setAttribute('aria-label', `${l.meta.name} logo`);
    el.append(l.canvas);
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const h = document.createElement('div');
      h.className = `handle ${corner}`;
      h.dataset.corner = corner;
      el.append(h);
    }
    el.addEventListener('pointerdown', (e) => startPointer(e, l));
    l.el = el;
    els.overlays.append(el);
  }

  function positionLayer(l) {
    const s = l.el.style;
    s.left = `${l.nx * 100}%`;
    s.top = `${l.ny * 100}%`;
    s.width = `${l.nw * 100}%`;
    const nh = layerNH(l);
    s.height = `${nh * 100}%`;
    // Hide the part of the logo that hangs off the image, since it won't be
    // in the export either. The selection handles stay visible.
    const pct = (v, size) => `${(Math.max(0, v) / size) * 100}%`;
    l.canvas.style.clipPath = `inset(${pct(-l.ny, nh)} ${pct(l.nx + l.nw - 1, l.nw)} ` +
      `${pct(l.ny + nh - 1, nh)} ${pct(-l.nx, l.nw)})`;
  }

  // Keep the logo's center on the image so it can't get lost off-screen.
  function clampLayer(l) {
    l.nw = clamp(l.nw, MIN_LOGO_WIDTH, MAX_LOGO_WIDTH);
    const nh = layerNH(l);
    l.nx = clamp(l.nx, -l.nw / 2, 1 - l.nw / 2);
    l.ny = clamp(l.ny, -nh / 2, 1 - nh / 2);
  }

  function snapLayer(l, pos) {
    const m = EDGE_MARGIN * Math.min(state.width, state.height);
    const mx = m / state.width, my = m / state.height;
    const nh = layerNH(l);
    const col = pos[1], row = pos[0];
    l.nx = col === 'l' ? mx : col === 'r' ? 1 - l.nw - mx : (1 - l.nw) / 2;
    l.ny = row === 't' ? my : row === 'b' ? 1 - nh - my : (1 - nh) / 2;
  }

  /* Dragging and resizing (mouse, pen and touch via pointer events) */

  function startPointer(e, l) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    select(l);
    const rect = els.overlays.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const corner = e.target.dataset.corner;
    const start = { x: e.clientX, y: e.clientY, nx: l.nx, ny: l.ny, nw: l.nw };
    // Image pixels per screen pixel.
    const k = state.width / rect.width;
    let moved = false;

    const onMove = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      moved = true;
      if (!corner) {
        l.nx = start.nx + (ev.clientX - start.x) / rect.width;
        l.ny = start.ny + (ev.clientY - start.y) / rect.height;
      } else {
        // Resize with the aspect ratio locked, keeping the opposite corner
        // in place.
        const sx = corner[1] === 'e' ? 1 : -1;
        const sy = corner[0] === 's' ? 1 : -1;
        const W = state.width, H = state.height;
        const x0 = start.nx * W, y0 = start.ny * H, w0 = start.nw * W, h0 = w0 * l.ar;
        const ax = sx > 0 ? x0 : x0 + w0;
        const ay = sy > 0 ? y0 : y0 + h0;
        const px = (ev.clientX - rect.left) * k;
        const py = (ev.clientY - rect.top) * (H / rect.height);
        let w = Math.max((px - ax) * sx, ((py - ay) * sy) / l.ar);
        w = clamp(w, MIN_LOGO_WIDTH * W, MAX_LOGO_WIDTH * W);
        const h = w * l.ar;
        l.nw = w / W;
        l.nx = (sx > 0 ? ax : ax - w) / W;
        l.ny = (sy > 0 ? ay : ay - h) / H;
      }
      clampLayer(l);
      if (!corner) snapToCenter(l, rect, ev.altKey);
      positionLayer(l);
      syncEditor();
    };
    const onUp = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      l.el.classList.remove('dragging');
      showCenterGuides(false);
      if (moved) logosChanged();
    };
    l.el.classList.add('dragging');
    if (!corner) showCenterGuides(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // Crosshair guides through the middle of the image, shown while dragging a
  // logo. When the logo's center comes within a few screen pixels of the
  // middle it snaps there and the matching guide lights up. Hold Alt to
  // move freely without snapping.
  const SNAP_DISTANCE = isTouch ? 12 : 8; // screen pixels
  const centerGuides = { v: document.createElement('div'), h: document.createElement('div') };
  centerGuides.v.className = 'center-guide v';
  centerGuides.h.className = 'center-guide h';
  els.overlays.append(centerGuides.v, centerGuides.h);

  function showCenterGuides(on) {
    for (const g of Object.values(centerGuides)) {
      g.classList.toggle('visible', on);
      g.classList.remove('snapped');
    }
  }

  function snapToCenter(l, rect, free) {
    const nh = layerNH(l);
    const dx = (l.nx + l.nw / 2 - 0.5) * rect.width;
    const dy = (l.ny + nh / 2 - 0.5) * rect.height;
    const snapX = !free && Math.abs(dx) <= SNAP_DISTANCE;
    const snapY = !free && Math.abs(dy) <= SNAP_DISTANCE;
    if (snapX) l.nx = 0.5 - l.nw / 2;
    if (snapY) l.ny = 0.5 - nh / 2;
    centerGuides.v.classList.toggle('snapped', snapX);
    centerGuides.h.classList.toggle('snapped', snapY);
  }

  // Tapping the image outside a logo deselects it.
  els.source.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.logo-layer')) select(null);
  });

  /* Editing the selected logo */

  function select(l) {
    state.selected = l;
    for (const layer of state.logos) layer.el.classList.toggle('selected', layer === l);
    if (l) l.el.focus({ preventScroll: true });
    syncEditor();
  }

  function syncEditor() {
    const l = state.selected;
    els.logoEditor.hidden = !l;
    els.logoHint.hidden = !!l;
    if (!l) return;
    const pct = Math.round(l.nw * 1000) / 10;
    els.logoSize.value = pct;
    els.logoSizeVal.textContent = `${pct}%`;
    els.logoOpacity.value = Math.round(l.opacity * 100);
    els.logoOpacityVal.textContent = `${Math.round(l.opacity * 100)}%`;
    let matched = false;
    els.swatches.querySelectorAll('[data-color]').forEach((b) => {
      const on = (b.dataset.color || null) === l.color;
      matched = matched || on;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on);
    });
    const custom = els.logoColor.parentElement;
    custom.classList.toggle('active', !matched);
    if (!matched && l.color) {
      els.logoColor.value = l.color;
      custom.style.setProperty('--c', l.color);
    }
  }

  function setColor(color) {
    const l = state.selected;
    if (!l) return;
    l.color = color;
    paintLayer(l);
    syncEditor();
    logosChanged();
  }

  els.swatches.querySelectorAll('[data-color]').forEach((b) =>
    b.addEventListener('click', () => setColor(b.dataset.color || null)));
  els.logoColor.addEventListener('input', () => {
    els.logoColor.parentElement.style.setProperty('--c', els.logoColor.value);
    setColor(els.logoColor.value);
  });

  els.logoSize.addEventListener('input', () => {
    const l = state.selected;
    if (!l) return;
    // Resize around the logo's center.
    const cx = l.nx + l.nw / 2, cy = l.ny + layerNH(l) / 2;
    l.nw = Number(els.logoSize.value) / 100;
    l.nx = cx - l.nw / 2;
    l.ny = cy - layerNH(l) / 2;
    clampLayer(l);
    positionLayer(l);
    els.logoSizeVal.textContent = `${els.logoSize.value}%`;
    logosChanged();
  });

  els.logoOpacity.addEventListener('input', () => {
    const l = state.selected;
    if (!l) return;
    l.opacity = Number(els.logoOpacity.value) / 100;
    l.canvas.style.opacity = l.opacity;
    els.logoOpacityVal.textContent = `${els.logoOpacity.value}%`;
    logosChanged();
  });

  document.querySelectorAll('.align-grid [data-pos]').forEach((b) => b.addEventListener('click', () => {
    const l = state.selected;
    if (!l) return;
    snapLayer(l, b.dataset.pos);
    positionLayer(l);
    logosChanged();
  }));

  function removeLayer(l) {
    state.logos = state.logos.filter((x) => x !== l);
    l.el.remove();
    releaseCanvas(l.canvas);
    if (state.selected === l) select(null);
    logosChanged();
  }

  els.logoDelete.addEventListener('click', () => { if (state.selected) removeLayer(state.selected); });
  els.logoDuplicate.addEventListener('click', () => {
    const l = state.selected;
    if (l) addLogo(l.meta, l);
  });

  // Arrow keys nudge the selected logo (Shift = 10px); Delete removes it.
  document.addEventListener('keydown', (e) => {
    const l = state.selected;
    if (!l || els.viewer.open || els.picker.open) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const d = e.shiftKey ? 10 : 1;
    const moves = { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] };
    if (moves[e.key]) {
      e.preventDefault();
      l.nx += moves[e.key][0] / state.width;
      l.ny += moves[e.key][1] / state.height;
      clampLayer(l);
      positionLayer(l);
      logosChanged();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeLayer(l);
    } else if (e.key === 'Escape') {
      select(null);
    }
  });

  // Logos changed: drop cached exports and rebuild the parts (debounced).
  function logosChanged() {
    state.logoVersion++;
    state.combined = null;
    renderSoon();
  }

  // Draw all logos onto ctx. `scale` maps image pixels to ctx pixels, and
  // (offX, offY) is the image position that ctx's origin corresponds to.
  function drawLogos(ctx, scale, offX, offY) {
    if (!state.logos.length) return;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    for (const l of state.logos) {
      const w = l.nw * state.width;
      const h = w * l.ar;
      const x = l.nx * state.width;
      const y = l.ny * state.height;
      ctx.globalAlpha = l.opacity;
      ctx.drawImage(l.canvas, (x - offX) * scale, (y - offY) * scale, w * scale, h * scale);
    }
    ctx.restore();
  }

  /* ---------- Full image export ---------- */

  function combinedType() { return state.format === 'jpg' ? 'image/jpeg' : 'image/png'; }
  function combinedKey() { return `${combinedType()}|${state.sourceUrl}|${state.logoVersion}`; }

  async function getCombinedBlob() {
    const type = combinedType();
    const key = combinedKey();
    if (state.combined && state.combined.key === key) return state.combined.blob;
    const canvas = document.createElement('canvas');
    canvas.width = state.width;
    canvas.height = state.height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('This image is too large for your browser to export in one piece.');
      if (type === 'image/jpeg') {
        // JPG has no transparency; show transparent areas as white.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      // Copy the photo's pixels 1:1, then draw the logos on top.
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(state.source, 0, 0);
      drawLogos(ctx, 1, 0, 0);
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Encoding failed. The image may be too large for this device.'))),
          type, type === 'image/jpeg' ? 0.95 : undefined));
      state.combined = { key, blob };
      return blob;
    } finally {
      releaseCanvas(canvas);
    }
  }

  function combinedName() {
    return `${currentPrefix()}_logo.${state.format === 'jpg' ? 'jpg' : 'png'}`;
  }

  async function saveCombined() {
    const btn = els.combinedBtn;
    if (!state.source) return;
    if (saveMode === 'photos') {
      // Share needs a recent tap; if encoding takes too long, the blob is
      // cached and the next tap shares instantly.
      const ready = !!state.combined && state.combined.key === combinedKey();
      const run = async () => {
        const blob = await getCombinedBlob();
        const file = new File([blob], combinedName(), { type: blob.type });
        if (!navigator.canShare({ files: [file] })) throw new Error('Your device cannot share this file.');
        await navigator.share({ files: [file] });
      };
      try {
        await (ready ? run() : withBusy(btn, async (progress) => { progress('Preparing…'); await run(); }));
      } catch (e) {
        if (e.name === 'AbortError') return;
        if (e.name === 'NotAllowedError') { toast('Ready. Tap Save again.'); return; }
        toast(e.message || 'Sharing failed.');
      }
      return;
    }
    await withBusy(btn, async (progress) => {
      try {
        progress('Encoding…');
        saveBlob(await getCombinedBlob(), combinedName());
        if (saveMode === 'gallery') toast('Saved. Find it in your gallery’s Download album.');
      } catch (e) {
        toast(e.message);
      }
    });
  }

  function setFormat(format) {
    state.format = format;
    document.querySelectorAll('#formatSeg button').forEach((b) => {
      const on = b.dataset.format === format;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on);
    });
  }
  document.querySelectorAll('#formatSeg button').forEach((b) =>
    b.addEventListener('click', () => setFormat(b.dataset.format)));
  els.combinedBtn.addEventListener('click', saveCombined);
  if (saveMode !== 'download') {
    els.combinedBtn.textContent = `Save to ${saveMode === 'photos' ? 'Photos' : 'Gallery'}`;
  }

  /* ---------- Utils ---------- */

  let toastTimer = null;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    // Show above the modal viewer when it is open.
    if (els.viewer.open) els.viewer.append(els.toast); else document.body.append(els.toast);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3500);
  }

  // Shrinking a canvas to 0×0 frees its memory immediately. iOS Safari
  // otherwise keeps it around and eventually refuses to create new canvases.
  function releaseCanvas(c) {
    if (c) { c.width = 0; c.height = 0; }
  }

  function currentPrefix() { return sanitize(els.prefix.value) || 'image'; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function baseName(n) { return sanitize(n.replace(/\.[^.]+$/, '')) || 'image'; }
  function sanitize(s) { return s.trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80); }
  function formatBytes(b) {
    if (!b) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
  }

  /* ---------- Theme ---------- */

  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const systemDark = matchMedia('(prefers-color-scheme: dark)');

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const next = theme === 'dark' ? 'light' : 'dark';
    els.themeToggle.setAttribute('aria-label', `Switch to ${next} mode`);
    els.themeToggle.title = `Switch to ${next} mode`;
    themeMeta.content = theme === 'dark' ? '#121212' : '#fafafa';
  }

  function savedTheme() {
    try { return localStorage.getItem('theme'); } catch (_) { return null; }
  }

  els.themeToggle.addEventListener('click', () => {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('theme', theme); } catch (_) { /* private mode */ }
    applyTheme(theme);
  });
  // Keep following the system setting until the user picks a theme.
  systemDark.addEventListener('change', (e) => {
    if (!savedTheme()) applyTheme(e.matches ? 'dark' : 'light');
  });
  applyTheme(document.documentElement.dataset.theme || 'light');

  setMode('h');
})();
