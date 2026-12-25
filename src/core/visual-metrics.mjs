/**
 * Pure zero-dependency PNG Decoder & Principled Cross-Engine Visual Parity Metrics
 * (`src/core/visual-metrics.mjs`).
 *
 * Provides:
 *   1. `decodePngToRgba(buf)`: fast pure-Node 8-bit PNG decoder (Gray/RGB/GrayA/RGBA).
 *   2. `isAntialiasedPixel(...)`: Vysniauskas (2009) 3x3 anti-aliasing edge detector
 *      (filters ONLY genuine 1px subpixel AA edges, never solid color/layout diffs).
 *   3. `computeBlockLuminanceSsimPct(...)`: Wang et al. (2004) 8x8 block luminance SSIM.
 *   4. `computeCrossEngineVisualMetrics(...)`: ROI-scoped AA + SSIM + local 64x64 tile
 *      solid-diff regression guard (catches 12px layout shifts, missing cards/buttons,
 *      and wrong button colors even when global pixel diff is small).
 */

import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SSIM_C1 = 6.5025; // (0.01 * 255)^2
const SSIM_C2 = 58.5225; // (0.03 * 255)^2
const MAX_YIQ_DELTA = 35215; // Kotsarenko & Ramos (2010) maximum YIQ squared delta

/**
 * Kotsarenko & Ramos (2010) perceptual YIQ squared color difference between
 * two RGBA pixels (the standard color metric paired with Vysniauskas 2009 AA
 * detection in pixelmatch). Naturally tolerates macOS Display-P3 vs sRGB gamut
 * shifts (e.g. #1664FF [22,100,255] vs [48,98,246] -> delta ~126 < 352) while
 * strictly flagging genuine color regressions (e.g. blue vs red -> delta ~12552).
 */
function yiqColorDelta(rgbaA, rgbaB, idx) {
  let r1 = rgbaA[idx];
  let g1 = rgbaA[idx + 1];
  let b1 = rgbaA[idx + 2];
  const a1 = rgbaA[idx + 3];
  let r2 = rgbaB[idx];
  let g2 = rgbaB[idx + 1];
  let b2 = rgbaB[idx + 2];
  const a2 = rgbaB[idx + 3];
  if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) return 0;
  if (a1 < 255) {
    const k = a1 / 255;
    r1 = 255 + (r1 - 255) * k;
    g1 = 255 + (g1 - 255) * k;
    b1 = 255 + (b1 - 255) * k;
  }
  if (a2 < 255) {
    const k = a2 / 255;
    r2 = 255 + (r2 - 255) * k;
    g2 = 255 + (g2 - 255) * k;
    b2 = 255 + (b2 - 255) * k;
  }
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
  const i = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
  const q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
  return 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngToRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  // Pure-Node fast decoder supports standard 8-bit non-interlaced Gray/RGB/GrayA/RGBA PNGs
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
    return null;
  }
  const channelsByColorType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = channelsByColorType[colorType];
  if (!bpp) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[rowIn + x];
      const left = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const up = y > 0 ? recon[rowOut - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? recon[rowOut - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      recon[rowOut + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    const src = p * bpp;
    const dst = p * 4;
    if (colorType === 6) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = recon[src + 3];
    } else if (colorType === 2) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src];
      rgba[dst + 2] = recon[src];
      rgba[dst + 3] = recon[src + 1];
    } else {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src];
      rgba[dst + 2] = recon[src];
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function luminanceAt(rgba, idx) {
  return 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
}

function hasManySiblings(rgba, x1, y1, width, height) {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, width - 1);
  const y2 = Math.min(y1 + 1, height - 1);
  const p = (y1 * width + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;

  for (let x = x0; x <= x2; x += 1) {
    for (let y = y0; y <= y2; y += 1) {
      if (x === x1 && y === y1) continue;
      const q = (y * width + x) * 4;
      if (
        rgba[p] === rgba[q] &&
        rgba[p + 1] === rgba[q + 1] &&
        rgba[p + 2] === rgba[q + 2] &&
        rgba[p + 3] === rgba[q + 3]
      ) {
        zeroes += 1;
        if (zeroes > 2) return true;
      }
    }
  }
  return false;
}

/**
 * Vysniauskas (2009) 3x3 anti-aliasing edge detector.
 * Returns true ONLY if (x1, y1) lies on a 1px intensity slope between a darker
 * and brighter neighbor where at least one extremum borders a solid sibling region
 * in both images (prevents filtering out solid color/block regressions).
 */
export function isAntialiasedPixel(imgA, x1, y1, width, height, imgB) {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, width - 1);
  const y2 = Math.min(y1 + 1, height - 1);
  const p = (y1 * width + x1) * 4;
  const centerY = luminanceAt(imgA, p);
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  let min = 0;
  let max = 0;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;

  for (let x = x0; x <= x2; x += 1) {
    for (let y = y0; y <= y2; y += 1) {
      if (x === x1 && y === y1) continue;
      const delta = luminanceAt(imgA, (y * width + x) * 4) - centerY;
      if (Math.abs(delta) < 1e-6) {
        zeroes += 1;
        if (zeroes > 2) return false;
      } else if (delta < min) {
        min = delta;
        minX = x;
        minY = y;
      } else if (delta > max) {
        max = delta;
        maxX = x;
        maxY = y;
      }
    }
  }

  if (min === 0 || max === 0) return false;

  return (
    (hasManySiblings(imgA, minX, minY, width, height) && hasManySiblings(imgB, minX, minY, width, height)) ||
    (hasManySiblings(imgA, maxX, maxY, width, height) && hasManySiblings(imgB, maxX, maxY, width, height))
  );
}

/**
 * Wang et al. (2004) 8x8 block luminance SSIM over ROI [ignoreTopPx .. height - 1].
 */
export function computeBlockLuminanceSsimPct(rgbaA, rgbaB, width, height, ignoreTopPx = 0) {
  const startY = Math.max(0, Math.min(height - 1, Math.round(ignoreTopPx) || 0));
  let ssimSum = 0;
  let blocks = 0;

  for (let by = startY; by < height; by += 8) {
    const bh = Math.min(8, height - by);
    if (bh < 4) continue;
    for (let bx = 0; bx < width; bx += 8) {
      const bw = Math.min(8, width - bx);
      if (bw < 4) continue;
      const n = bw * bh;
      let sumA = 0;
      let sumB = 0;
      for (let y = by; y < by + bh; y += 1) {
        for (let x = bx; x < bx + bw; x += 1) {
          const i = (y * width + x) * 4;
          sumA += luminanceAt(rgbaA, i);
          sumB += luminanceAt(rgbaB, i);
        }
      }
      const mA = sumA / n;
      const mB = sumB / n;
      let vA = 0;
      let vB = 0;
      let cov = 0;
      for (let y = by; y < by + bh; y += 1) {
        for (let x = bx; x < bx + bw; x += 1) {
          const i = (y * width + x) * 4;
          const dA = luminanceAt(rgbaA, i) - mA;
          const dB = luminanceAt(rgbaB, i) - mB;
          vA += dA * dA;
          vB += dB * dB;
          cov += dA * dB;
        }
      }
      vA /= n;
      vB /= n;
      cov /= n;
      const denom = (mA * mA + mB * mB + SSIM_C1) * (vA + vB + SSIM_C2);
      const ssim = denom > 0 ? ((2 * mA * mB + SSIM_C1) * (2 * cov + SSIM_C2)) / denom : 1;
      ssimSum += Math.max(0, Math.min(1, ssim));
      blocks += 1;
    }
  }
  return blocks > 0 ? Math.round((ssimSum / blocks) * 1000) / 10 : null;
}

/**
 * Resolves the hardware/OS status-bar height in physical PNG pixels to skip in
 * cross-engine ROI comparison (`round(statusBarHeight * effectivePngScale)`),
 * using real metadata recorded in `results.json`. Never skips NavBar or page content.
 */
export function resolveCrossEngineIgnoreTopPx(leftRow, rightRow, pngWidth, pngHeight) {
  if (!pngWidth || !pngHeight) return 0;
  const rows = [rightRow, leftRow];
  let statusBarHeight = null;
  let cssWidth = null;
  let reportedDpr = null;

  for (const row of rows) {
    for (const shot of row?.screenshots || []) {
      if (statusBarHeight === null && typeof shot?.statusBarHeight === 'number' && shot.statusBarHeight > 0) {
        statusBarHeight = shot.statusBarHeight;
      }
      if (cssWidth === null && shot?.viewport?.width > 0) {
        cssWidth = shot.viewport.width;
      }
      if (reportedDpr === null && typeof shot?.deviceScaleFactor === 'number' && shot.deviceScaleFactor > 0) {
        reportedDpr = shot.deviceScaleFactor;
      }
    }
  }
  if (!statusBarHeight || statusBarHeight <= 0) return 0;
  const effectiveScale = cssWidth && cssWidth > 0 ? pngWidth / cssWidth : reportedDpr || 2;
  const rawPx = Math.round(statusBarHeight * effectiveScale);
  // Safety cap: hardware status bar never exceeds 15% of viewport height (prevents skipping NavBar/content)
  return Math.max(0, Math.min(Math.floor(pngHeight * 0.15), rawPx));
}

/**
 * Computes principled cross-engine visual parity metrics on two equal-dimension decoded PNGs:
 *   - ROI skips only hardware status bar (`y < ignoreTopPx`)
 *   - Vysniauskas AA-filtered RGB similarity (`contentAaSimilarityPct`)
 *   - Wang 8x8 block luminance SSIM (`structuralSsimPct`)
 *   - Local 64x64 spatial tile solid-diff guard (`maxTileNonAaDiffPct`) so localized
 *     regressions (wrong button color, missing button/card) cannot hide behind global averages.
 */
export function computeCrossEngineVisualMetrics(decodedA, decodedB, options = {}) {
  if (!decodedA || !decodedB || decodedA.width !== decodedB.width || decodedA.height !== decodedB.height) {
    return null;
  }
  const width = decodedA.width;
  const height = decodedA.height;
  const yiqThreshold = options.yiqThreshold ?? 0.1;
  const maxYiqDelta = MAX_YIQ_DELTA * yiqThreshold * yiqThreshold;
  const ignoreTopPx = Math.max(0, Math.min(height - 1, Math.round(options.ignoreTopPx) || 0));
  const minStructuralSsimPct = options.minStructuralSsimPct ?? 82;
  const minContentAaSimilarityPct = options.minContentAaSimilarityPct ?? 92;
  const maxTileNonAaDiffLimit = options.maxTileNonAaDiffPct ?? 45;
  const tileSize = Math.max(16, Math.round(options.tileSize) || 64);

  const roiHeight = height - ignoreTopPx;
  const tilesX = Math.ceil(width / tileSize);
  const tilesY = Math.ceil(roiHeight / tileSize);
  const tileNonAa = new Uint32Array(tilesX * tilesY);
  const tileTotal = new Uint32Array(tilesX * tilesY);

  let roiTotalPixels = 0;
  let roiRawDiffPixels = 0;
  let aaFilteredPixels = 0;
  let nonAaDiffPixels = 0;

  for (let y = ignoreTopPx; y < height; y += 1) {
    const ty = Math.floor((y - ignoreTopPx) / tileSize);
    for (let x = 0; x < width; x += 1) {
      roiTotalPixels += 1;
      const tIdx = ty * tilesX + Math.floor(x / tileSize);
      tileTotal[tIdx] += 1;

      const i = (y * width + x) * 4;
      if (yiqColorDelta(decodedA.rgba, decodedB.rgba, i) > maxYiqDelta) {
        roiRawDiffPixels += 1;
        if (
          isAntialiasedPixel(decodedA.rgba, x, y, width, height, decodedB.rgba) ||
          isAntialiasedPixel(decodedB.rgba, x, y, width, height, decodedA.rgba)
        ) {
          aaFilteredPixels += 1;
        } else {
          nonAaDiffPixels += 1;
          tileNonAa[tIdx] += 1;
        }
      }
    }
  }

  let maxTileNonAaDiffPct = 0;
  for (let t = 0; t < tileTotal.length; t += 1) {
    // Only score tiles with meaningful area (>= 25% of a full tile) to avoid 1px right-edge sliver noise
    if (tileTotal[t] < tileSize * tileSize * 0.25) continue;
    const pct = (tileNonAa[t] / tileTotal[t]) * 100;
    if (pct > maxTileNonAaDiffPct) maxTileNonAaDiffPct = pct;
  }
  maxTileNonAaDiffPct = Math.round(maxTileNonAaDiffPct * 10) / 10;

  const roiRawSimilarityPct =
    roiTotalPixels > 0 ? Math.round((1 - roiRawDiffPixels / roiTotalPixels) * 1000) / 10 : 100;
  const contentAaSimilarityPct =
    roiTotalPixels > 0 ? Math.round((1 - nonAaDiffPixels / roiTotalPixels) * 1000) / 10 : 100;
  const structuralSsimPct = computeBlockLuminanceSsimPct(
    decodedA.rgba,
    decodedB.rgba,
    width,
    height,
    ignoreTopPx
  );

  const crossEnginePass = Boolean(
    typeof structuralSsimPct === 'number' &&
      structuralSsimPct >= minStructuralSsimPct &&
      contentAaSimilarityPct >= minContentAaSimilarityPct &&
      maxTileNonAaDiffPct <= maxTileNonAaDiffLimit
  );

  return {
    ignoreTopPx,
    roiTotalPixels,
    roiRawDiffPixels,
    roiRawSimilarityPct,
    aaFilteredPixels,
    nonAaDiffPixels,
    contentAaSimilarityPct,
    structuralSsimPct,
    maxTileNonAaDiffPct,
    thresholds: {
      minStructuralSsimPct,
      minContentAaSimilarityPct,
      maxTileNonAaDiffPct: maxTileNonAaDiffLimit
    },
    crossEnginePass
  };
}
