/**
 * QRBeam Optical Rendering & Color Channel Unmixing (ES module).
 *
 * Pure pixel functions (buildColorQrPixels, unmixColorChannels) are DOM-free
 * so they can be verified directly in Node.js unit tests.
 */

/**
 * Finds the smallest QR version (1..40) that fits every frame specification
 * so multiplexed color QR channels share identical module dimensions and
 * aligned black-and-white finder patterns.
 */
export function findCommonQrVersion(qrcodeFactory, frameSpecs, eccLevel = 'L') {
  for (let ver = 1; ver <= 40; ver++) {
    let fitsAll = true;
    for (let i = 0; i < frameSpecs.length; i++) {
      try {
        const spec = frameSpecs[i];
        const qr = qrcodeFactory(ver, eccLevel);
        qr.addData(spec.data, spec.qrMode || 'Alphanumeric');
        qr.make();
      } catch (_) {
        fitsAll = false;
        break;
      }
    }
    if (fitsAll) return ver;
  }
  throw new Error('Payload frame exceeds maximum QR version capacity.');
}

/**
 * Builds an aligned array of QR matrix objects for a single cell.
 */
export function buildAlignedQrMatrices(qrcodeFactory, frameSpecs, eccLevel = 'L') {
  if (!frameSpecs || frameSpecs.length === 0) return [];
  const version = frameSpecs.length === 1
    ? 0
    : findCommonQrVersion(qrcodeFactory, frameSpecs, eccLevel);

  return frameSpecs.map((spec) => {
    const qr = qrcodeFactory(version, eccLevel);
    qr.addData(spec.data, spec.qrMode || 'Alphanumeric');
    qr.make();
    return qr;
  });
}

/**
 * Builds an RGBA pixel grid for a multiplexed 2ch (R+B) or 3ch (RGB) QR matrix set.
 * Quiet zone modules outside [0..moduleCount-1] stay pure white (hi, hi, hi).
 * Finder patterns are aligned across identical-version QR matrices, staying crisp B&W.
 */
export function buildColorQrPixels(qrMatrices, { mode = 'rgb', antiGlare = true, quietZone = 4 } = {}) {
  const moduleCount = qrMatrices[0].getModuleCount();
  const totalModules = moduleCount + quietZone * 2;
  const lo = antiGlare ? 16 : 0;
  const hi = antiGlare ? 216 : 255;
  const rgba = new Uint8ClampedArray(totalModules * totalModules * 4);

  const m0 = qrMatrices[0];
  const m1 = qrMatrices[1] || m0;
  const m2 = qrMatrices[2] || m1;

  for (let my = 0; my < totalModules; my++) {
    const r = my - quietZone;
    for (let mx = 0; mx < totalModules; mx++) {
      const c = mx - quietZone;
      const inBounds = r >= 0 && r < moduleCount && c >= 0 && c < moduleCount;

      let rv = hi;
      let gv = hi;
      let bv = hi;

      if (inBounds) {
        if (mode === 'rb') {
          const rBit = m0.isDark(r, c) ? 0 : 1;
          const bBit = m1.isDark(r, c) ? 0 : 1;
          rv = rBit ? hi : lo;
          bv = bBit ? hi : lo;
          gv = (rBit && bBit) ? hi : lo;
        } else {
          // 3-channel RGB multiplexing
          const rBit = m0.isDark(r, c) ? 0 : 1;
          const gBit = m1.isDark(r, c) ? 0 : 1;
          const bBit = m2.isDark(r, c) ? 0 : 1;
          rv = rBit ? hi : lo;
          gv = gBit ? hi : lo;
          bv = bBit ? hi : lo;
        }
      }

      const idx = (my * totalModules + mx) * 4;
      rgba[idx] = rv;
      rgba[idx + 1] = gv;
      rgba[idx + 2] = bv;
      rgba[idx + 3] = 255;
    }
  }

  return { width: totalModules, height: totalModules, rgba };
}

function estimatePercentiles(values, length) {
  const sampleCount = Math.min(length, 4096);
  const step = Math.max(1, Math.floor(length / sampleCount));
  const sampled = [];
  for (let i = 0; i < length; i += step) {
    sampled.push(values[i]);
  }
  sampled.sort((a, b) => a - b);
  const p3 = sampled[Math.floor(sampled.length * 0.03)] ?? 0;
  const p97 = sampled[Math.floor(sampled.length * 0.97)] ?? 255;
  return { p3, p97 };
}

function normalizeChannelToGrayscaleRgba(channelBuf, width, height, x0, y0, x1, y1) {
  // Sample central 80% ROI for robust contrast stretching
  const roi = [];
  const roiArea = Math.max(1, (x1 - x0) * (y1 - y0));
  const stride = Math.max(1, Math.floor(Math.sqrt(roiArea / 4096)));
  for (let y = y0; y < y1; y += stride) {
    const rowOff = y * width;
    for (let x = x0; x < x1; x += stride) {
      roi.push(channelBuf[rowOff + x]);
    }
  }
  const { p3, p97 } = roi.length > 0 ? estimatePercentiles(roi, roi.length) : { p3: 0, p97: 255 };
  const span = p97 - p3;

  const out = new Uint8ClampedArray(width * height * 4);
  const safeSpan = span >= 12 ? span : 255;
  const baseLo = span >= 12 ? p3 : 0;

  for (let i = 0; i < width * height; i++) {
    let norm = (channelBuf[i] - baseLo) / safeSpan;
    if (norm < 0) norm = 0;
    else if (norm > 1) norm = 1;

    // Gentle S-curve blend (35%) to snap modules crisp without crushing gradients
    const s = norm < 0.5 ? 2 * norm * norm : 1 - 2 * (1 - norm) * (1 - norm);
    const g = Math.round((norm * 0.65 + s * 0.35) * 255);
    const o = i * 4;
    out[o] = g;
    out[o + 1] = g;
    out[o + 2] = g;
    out[o + 3] = 255;
  }

  return out;
}

/**
 * Unmixes an RGBA frame into independent grayscale RGBA buffers for QR decoding.
 * Pure function (no DOM/Canvas references).
 */
export function unmixColorChannels(rgba, width, height, { mode = 'rgb', crosstalk = 0.18 } = {}) {
  const count = width * height;
  const k = Math.max(0, Math.min(0.45, Number(crosstalk) || 0));

  const x0 = Math.floor(width * 0.1);
  const y0 = Math.floor(height * 0.1);
  const x1 = Math.max(x0 + 1, Math.floor(width * 0.9));
  const y1 = Math.max(y0 + 1, Math.floor(height * 0.9));

  if (mode === 'rb') {
    const rBuf = new Float32Array(count);
    const bBuf = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      const r = rgba[o];
      const b = rgba[o + 2];
      rBuf[i] = r - k * b;
      bBuf[i] = b - k * r;
    }
    return [
      { channel: 'R', rgba: normalizeChannelToGrayscaleRgba(rBuf, width, height, x0, y0, x1, y1) },
      { channel: 'B', rgba: normalizeChannelToGrayscaleRgba(bBuf, width, height, x0, y0, x1, y1) },
    ];
  }

  // Default: 3-channel RGB
  const rBuf = new Float32Array(count);
  const gBuf = new Float32Array(count);
  const bBuf = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    rBuf[i] = r - k * g;
    gBuf[i] = g - k * (0.5 * r + 0.5 * b);
    bBuf[i] = b - k * g;
  }

  return [
    { channel: 'R', rgba: normalizeChannelToGrayscaleRgba(rBuf, width, height, x0, y0, x1, y1) },
    { channel: 'G', rgba: normalizeChannelToGrayscaleRgba(gBuf, width, height, x0, y0, x1, y1) },
    { channel: 'B', rgba: normalizeChannelToGrayscaleRgba(bBuf, width, height, x0, y0, x1, y1) },
  ];
}

/**
 * Renders 1 (1x1), 2 (1x2), or 4 (2x2) QR cells onto a target <canvas>.
 * Each cell holds 1 QR (mono), 2 QRs (rb), or 3 QRs (rgb).
 */
export function renderTileGridToCanvas(
  canvas,
  qrcodeFactory,
  cellSpecs,
  { layout = '1x1', colorMode = 'mono', antiGlare = true, targetMaxPx = 360, eccLevel = 'L' } = {}
) {
  const cols = layout === '1x2' || layout === '2x2' ? 2 : 1;
  const rows = layout === '2x2' ? 2 : 1;
  const quietZone = 4;

  const bgHex = antiGlare ? '#d8d8d8' : '#ffffff';
  const hiVal = antiGlare ? 216 : 255;
  const loVal = antiGlare ? 16 : 0;

  // Build aligned QR matrices per cell
  const renderedCells = [];
  let maxModules = 21;
  for (let idx = 0; idx < cellSpecs.length && idx < cols * rows; idx++) {
    const specs = cellSpecs[idx];
    if (!specs || specs.length === 0) {
      renderedCells.push(null);
      continue;
    }
    const matrices = buildAlignedQrMatrices(qrcodeFactory, specs, eccLevel);
    const modCount = matrices[0].getModuleCount();
    if (modCount > maxModules) maxModules = modCount;
    renderedCells.push({ matrices, modCount });
  }

  const cellModules = maxModules + quietZone * 2;
  const gutterModules = cols > 1 || rows > 1 ? 3 : 0;
  const hasSwatches = colorMode === 'rb' || colorMode === 'rgb';
  const swatchStripModules = hasSwatches ? 3 : 0;

  const gridModulesW = cols * cellModules + (cols - 1) * gutterModules;
  const gridModulesH = rows * cellModules + (rows - 1) * gutterModules + swatchStripModules;

  const scale = Math.max(
    2,
    Math.min(18, Math.floor(targetMaxPx / Math.max(gridModulesW, gridModulesH)))
  );

  const canvasW = gridModulesW * scale;
  const canvasH = gridModulesH * scale;
  canvas.width = canvasW;
  canvas.height = canvasH;

  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, canvasW, canvasH);

  // Draw each cell centered in its slot
  for (let rIdx = 0; rIdx < rows; rIdx++) {
    for (let cIdx = 0; cIdx < cols; cIdx++) {
      const slot = rIdx * cols + cIdx;
      const cell = renderedCells[slot];
      if (!cell) continue;

      const offsetModules = Math.floor((maxModules - cell.modCount) / 2);
      const cellX = (cIdx * (cellModules + gutterModules)) * scale;
      const cellY = (rIdx * (cellModules + gutterModules)) * scale;

      if (colorMode === 'mono' || cell.matrices.length === 1) {
        const qr = cell.matrices[0];
        ctx.fillStyle = '#000000';
        for (let r = 0; r < cell.modCount; r++) {
          for (let c = 0; c < cell.modCount; c++) {
            if (qr.isDark(r, c)) {
              ctx.fillRect(
                cellX + (quietZone + offsetModules + c) * scale,
                cellY + (quietZone + offsetModules + r) * scale,
                scale,
                scale
              );
            }
          }
        }
      } else {
        const pixelData = buildColorQrPixels(cell.matrices, {
          mode: colorMode,
          antiGlare,
          quietZone,
        });
        const imgCanvas = document.createElement('canvas');
        imgCanvas.width = pixelData.width;
        imgCanvas.height = pixelData.height;
        const imgCtx = imgCanvas.getContext('2d');
        const imgData = new ImageData(pixelData.rgba, pixelData.width, pixelData.height);
        imgCtx.putImageData(imgData, 0, 0);

        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(
          imgCanvas,
          cellX + offsetModules * scale,
          cellY + offsetModules * scale,
          pixelData.width * scale,
          pixelData.height * scale
        );
      }
    }
  }

  // Calibration swatches placed in dedicated strip below all QR quiet zones
  if (hasSwatches) {
    const swatches = colorMode === 'rb'
      ? [
          `rgb(${hiVal},${loVal},${loVal})`,
          `rgb(${loVal},${loVal},${hiVal})`,
          `rgb(${loVal},${loVal},${loVal})`,
          `rgb(${hiVal},${hiVal},${hiVal})`,
        ]
      : [
          `rgb(${hiVal},${loVal},${loVal})`,
          `rgb(${loVal},${hiVal},${loVal})`,
          `rgb(${loVal},${loVal},${hiVal})`,
          `rgb(${loVal},${loVal},${loVal})`,
          `rgb(${hiVal},${hiVal},${hiVal})`,
        ];

    const swSize = Math.max(4, Math.floor(scale * 1.6));
    const swGap = Math.max(3, Math.floor(scale * 1.2));
    const totalSwW = swatches.length * swSize + (swatches.length - 1) * swGap;
    const swX0 = Math.floor((canvasW - totalSwW) / 2);
    const swY0 = (rows * cellModules + (rows - 1) * gutterModules) * scale + Math.floor((swatchStripModules * scale - swSize) / 2);

    swatches.forEach((fill, i) => {
      ctx.fillStyle = fill;
      ctx.fillRect(swX0 + i * (swSize + swGap), swY0, swSize, swSize);
    });
  }

  return { width: canvasW, height: canvasH, cols, rows, cellsRendered: renderedCells.filter(Boolean).length };
}
