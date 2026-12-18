import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Zero-dependency pixel-level PNG comparator executing inside Playwright Chromium's
 * native Canvas 2D context (works 100% offline across macOS/Windows/Linux with no C++ addons).
 */
export async function comparePngInBrowser(browserPage, baselinePath, currentPath, diffOutPath, options = {}) {
  const channelTolerance = options.channelTolerance ?? 24;
  const maxDiffRatio = options.maxDiffRatio ?? 0.01; // 1% default
  const maskRects = Array.isArray(options.maskRects) ? options.maskRects : [];

  const [baseBuf, curBuf] = await Promise.all([
    fs.readFile(baselinePath),
    fs.readFile(currentPath)
  ]);
  const baseUri = `data:image/png;base64,${baseBuf.toString('base64')}`;
  const curUri = `data:image/png;base64,${curBuf.toString('base64')}`;

  const result = await browserPage.evaluate(async ({ baseUri: bUri, curUri: cUri, tol, masks }) => {
    function loadImg(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = (e) => reject(new Error('Failed to decode PNG in browser'));
        img.src = src;
      });
    }
    const [imgA, imgB] = await Promise.all([loadImg(bUri), loadImg(cUri)]);
    const w = Math.max(imgA.width, imgB.width);
    const h = Math.max(imgA.height, imgB.height);
    const sizeMismatch = imgA.width !== imgB.width || imgA.height !== imgB.height;

    const cA = document.createElement('canvas');
    cA.width = w;
    cA.height = h;
    const ctxA = cA.getContext('2d');
    ctxA.fillStyle = '#ffffff';
    ctxA.fillRect(0, 0, w, h);
    ctxA.drawImage(imgA, 0, 0);

    const cB = document.createElement('canvas');
    cB.width = w;
    cB.height = h;
    const ctxB = cB.getContext('2d');
    ctxB.fillStyle = '#ffffff';
    ctxB.fillRect(0, 0, w, h);
    ctxB.drawImage(imgB, 0, 0);

    const cDiff = document.createElement('canvas');
    cDiff.width = w;
    cDiff.height = h;
    const ctxDiff = cDiff.getContext('2d');

    const dataA = ctxA.getImageData(0, 0, w, h).data;
    const dataB = ctxB.getImageData(0, 0, w, h).data;
    const outImg = ctxDiff.createImageData(w, h);
    const out = outImg.data;

    // Build fast per-pixel mask lookup when mask rectangles are provided
    const normMasks = (masks || [])
      .map((m) => ({
        x1: Math.max(0, Math.floor(Number(m.x) || 0)),
        y1: Math.max(0, Math.floor(Number(m.y) || 0)),
        x2: Math.min(w, Math.ceil((Number(m.x) || 0) + (Number(m.width) || 0))),
        y2: Math.min(h, Math.ceil((Number(m.y) || 0) + (Number(m.height) || 0)))
      }))
      .filter((m) => m.x2 > m.x1 && m.y2 > m.y1);

    let totalPixels = 0;
    let maskedPixels = 0;
    let diffPixels = 0;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let isMasked = false;
        for (let m = 0; m < normMasks.length; m++) {
          const r = normMasks[m];
          if (x >= r.x1 && x < r.x2 && y >= r.y1 && y < r.y2) {
            isMasked = true;
            break;
          }
        }
        if (isMasked) {
          maskedPixels += 1;
          // Render masked zones as neutral amber-tinted band on diff image
          out[i] = 245;
          out[i + 1] = 190;
          out[i + 2] = 75;
          out[i + 3] = 255;
          continue;
        }
        totalPixels += 1;
        const outOfBounds = x >= imgA.width || y >= imgA.height || x >= imgB.width || y >= imgB.height;
        const dr = Math.abs(dataA[i] - dataB[i]);
        const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
        const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
        const da = Math.abs(dataA[i + 3] - dataB[i + 3]);
        if (outOfBounds || dr > tol || dg > tol || db > tol || da > tol) {
          diffPixels += 1;
          // Highlight differing pixels in vivid magenta/red
          out[i] = 255;
          out[i + 1] = 24;
          out[i + 2] = 92;
          out[i + 3] = 255;
        } else {
          // Dim unchanged pixels so diffs pop immediately
          const gray = Math.round(dataB[i] * 0.25 + dataB[i + 1] * 0.25 + dataB[i + 2] * 0.25 + 64);
          out[i] = gray;
          out[i + 1] = gray;
          out[i + 2] = gray;
          out[i + 3] = 255;
        }
      }
    }

    ctxDiff.putImageData(outImg, 0, 0);
    return {
      widthA: imgA.width,
      heightA: imgA.height,
      widthB: imgB.width,
      heightB: imgB.height,
      sizeMismatch,
      totalPixels,
      maskedPixels,
      maskedRegions: normMasks.length,
      diffPixels,
      diffRatio: totalPixels > 0 ? Math.round((diffPixels / totalPixels) * 100000) / 100000 : 0,
      diffDataUrl: cDiff.toDataURL('image/png')
    };
  }, { baseUri, curUri, tol: channelTolerance, masks: maskRects });

  if (diffOutPath && result.diffDataUrl) {
    await fs.mkdir(path.dirname(diffOutPath), { recursive: true });
    const base64 = result.diffDataUrl.replace(/^data:image\/png;base64,/, '');
    await fs.writeFile(diffOutPath, Buffer.from(base64, 'base64'));
  }

  const allowSizeMismatch = Boolean(options.allowSizeMismatch);
  const pass = result.diffRatio <= maxDiffRatio && (allowSizeMismatch || !result.sizeMismatch);
  return {
    pass,
    maxDiffRatio,
    diffRatio: result.diffRatio,
    diffPixels: result.diffPixels,
    totalPixels: result.totalPixels,
    maskedPixels: result.maskedPixels,
    maskedRegions: result.maskedRegions,
    sizeMismatch: result.sizeMismatch,
    dimensions: {
      baseline: `${result.widthA}x${result.heightA}`,
      current: `${result.widthB}x${result.heightB}`
    }
  };
}
