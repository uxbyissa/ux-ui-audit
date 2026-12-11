/**
 * paint-contrast.mjs - contrast measured from what the browser paints.
 *
 * probe-core.js reads a text's background from its ancestors. A positioned
 * photo, a veil, an <img> or a ::before that is not an ancestor is invisible
 * to that walk, so it sends those pairs here instead of inventing a colour
 * (window.__uxProbePaint, filled when the caller opts in). This module needs a
 * Playwright page, because a page cannot read its own rendered pixels: a
 * DOM-to-canvas library reads the DOM again and is blind in the same way.
 *
 * Method, per pair, at the viewport the audit ran at:
 *
 *  1. Scroll the text to the middle of the screen. Captures are per viewport,
 *     not full-page: a full-page capture resizes the viewport (vh layouts
 *     move) and paints fixed and sticky layers once, at the top. Fixed and
 *     sticky layers are left exactly as they paint at that scroll position.
 *  2. Two PNG captures of the text's box plus a margin, nothing else touched
 *     between them: the letters' fill forced to magenta, then transparent.
 *     Only -webkit-text-fill-color changes - not `color`, which would also
 *     move borders, underlines, shadows and currentColor icons.
 *  3. Restore.
 *
 * The difference between the two captures is the glyph mask, with a large
 * signal whatever the text's real colour is - a mask taken from the real text
 * would vanish exactly for the low-contrast pairs this exists to measure.
 * Capture 2 is the background. Coverage of each pixel is solved from the
 * blend a = b + coverage * (magenta - b); a pixel at least half covered is a
 * letter pixel (antialiasing is thresholded, not modelled).
 *
 * The mask is only valid if nothing changed between the captures but the
 * letters. Outside the text's box (plus a few px for glyph overhang) the two
 * captures must be identical; inside it, every channel must lie between the
 * background and magenta. Anything else means something moved (a video, a
 * carousel, an image arriving late) and the pair is unverifiable.
 *
 * Chromium may antialias text per colour channel (subpixel), so coverage is
 * solved per channel and averaged over the channels where magenta and the
 * background are far enough apart.
 *
 * Each letter pixel is compared with the probe's text colour against its own
 * background pixel, at the pair's WCAG threshold (3:1 large, 4.5:1 otherwise):
 *
 *   failure       at least 25% of letter pixels below the threshold
 *   pass          at least 99% at or above it
 *   unverifiable  otherwise, with the range
 *
 * Erring toward unverifiable is deliberate: a false failure in a report sent
 * to a prospect costs more than a withheld one.
 *
 * Settled versus animating. After scrolling, the pass waits until the text's
 * box, its effective opacity (its own times every ancestor's) and its colour
 * stop changing. A text still fading, or still changing colour, is not
 * measured. One that has settled is measured at the colour it settled to -
 * not the one probe-core read earlier, which a transition can have replaced.
 *
 * Below full opacity the text colour alone is not what the reader sees, and
 * compositing it at that opacity over the background capture is wrong when
 * the opacity sits on an ancestor that also holds the background: that
 * capture is already faded. So a third, unaltered capture is taken. The mask
 * is read relative to the most-covered pixel (what full coverage looks like
 * through that opacity) and narrowed to the letter pixels at least 90% as
 * covered; there, the unaltered capture is the text as painted, and it is
 * compared with the background capture. The opacity is recorded with the
 * result.
 *
 * Known limits, not handled. Text painted with -webkit-background-clip: text
 * carries a background image of its own, so probe-core already marks it
 * uncertain and never hands it over; were it handed over, it has no fill to
 * recolour and would find no letter pixels. A heavy text-shadow is left in
 * place and counts as background.
 */

const MAGENTA = [255, 0, 255];

/** Every threshold the method uses, in one place, so a report can state them. */
export const PAINT = Object.freeze({
  /** A pixel at least this much covered by the glyph is a letter pixel. */
  coverage: 0.5,
  /** Below this separation (0-255) on every channel between magenta and the background, coverage cannot be solved. */
  separation: 64,
  /** More than this share of the box too close to magenta: unverifiable. */
  tooCloseShare: 0.05,
  /** Inside the box: a channel further than this (0-255) outside the background-to-magenta range is a change. */
  blendTolerance: 8,
  /** Outside the box: a pixel differing by more than this (0-255) between the captures is a change. */
  sameTolerance: 2,
  /** CSS px a glyph may reach past its element's box. */
  overhang: 4,
  /** Context captured around the text's box, CSS px. */
  margin: 16,
  /** Fewer letter pixels than this: nothing to measure. */
  minGlyph: 12,
  /** A letter pixel this close (per channel) to pure magenta is fully covered with nothing painted above it. */
  fullCover: 8,
  fail: 0.25,
  pass: 0.99,
  /** Longest to wait, once per page, for web fonts before the first capture, ms. */
  fontWait: 10_000,
  /** Longest to wait for the images painting behind one text, ms. */
  imageWait: 5_000,
  /** Longest a single capture may wait (on web fonts, mostly), ms. */
  shotTimeout: 5_000,
  /** Longest to wait after scrolling for the text to stop moving, fading or changing colour, ms. */
  settleMax: 1_500,
  /** Below this settled opacity the letter mask cannot be found reliably. */
  minOpacity: 0.1,
  /** Measured as painted (below full opacity): letter pixels at least this covered show the text alone. */
  solid: 0.9,
  /** Pairs measured per page; the rest stay unverifiable. */
  maxPairs: 60,
  /** Time budget per page, ms. */
  budget: 60_000,
});

export const METHOD = 'per viewport, each text scrolled to the middle of the screen, fixed and sticky layers as they paint there; ' +
  'glyph mask from a magenta capture against a transparent one; failure if >= 25% of letter pixels fall below the WCAG threshold, pass if >= 99% meet it; ' +
  'a text settled below full opacity is measured as painted - its letter pixels at least 90% covered, in an unaltered capture, against the background capture - and its opacity is recorded; ' +
  'a text still fading or changing colour is not measured';

/** In the audited page: scroll pair i into the middle of the screen. */
function scrollTo(i) {
  const p = window.__uxProbePaint[i];
  if (!p || !p.el.isConnected) return false;
  p.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  return true;
}

/**
 * In the audited page, after scrolling: waits until the text stops moving and
 * stops fading - its box and its effective opacity (its own times every
 * ancestor's) unchanged for three frames - or until `max` ms. A section that
 * fades in on scroll by script cannot be fast-forwarded the way a CSS
 * animation is, and captured half-faded it shows pale letters, not its own.
 */
async function settle([i, max]) {
  const el = window.__uxProbePaint[i].el;
  // The text's own fill, as the browser resolves it: -webkit-text-fill-color
  // when a site sets one, otherwise `color`.
  const fill = () => { const cs = getComputedStyle(el); return cs.webkitTextFillColor || cs.color; };
  const read = () => {
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    const r = el.getBoundingClientRect();
    return {
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(','),
      opacity: Math.round(o * 1000) / 1000,
      color: fill(),
    };
  };
  const until = performance.now() + max;
  let last = read(), same = 0;
  // Frames since each property last changed. "Still changing" at the deadline
  // means changed within the last three frames: one equal pair of frames is
  // not a stop - a timer and the frame clock can line up for one frame.
  // Starts at 0: stability has to be seen for three frames, not assumed.
  const since = { box: 0, opacity: 0, color: 0 };
  while (same < 3 && performance.now() < until) {
    await new Promise((ok) => requestAnimationFrame(() => ok(null)));
    const now = read();
    for (const k of Object.keys(since)) since[k] = now[k] !== last[k] ? 0 : since[k] + 1;
    same = Math.min(since.box, since.opacity, since.color);
    last = now;
  }
  const stable = same >= 3;
  const changing = { opacity: since.opacity < 3, color: since.color < 3 };
  // The colour the text has now, parsed the way probe-core parses: painted
  // on a canvas and read back, so any CSS colour syntax works.
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const x = cv.getContext('2d', { willReadFrequently: true });
  x.clearRect(0, 0, 1, 1);
  x.fillStyle = '#010203';
  x.fillStyle = last.color;
  x.fillRect(0, 0, 1, 1);
  const d = x.getImageData(0, 0, 1, 1).data;
  const fg = { r: d[0], g: d[1], b: d[2], a: Math.round((d[3] / 255) * 1000) / 1000 };
  return {
    stable,
    opacity: last.opacity,
    opacityChanging: !stable && changing.opacity,
    colorChanging: !stable && changing.color,
    fg,
  };
}

/** In the audited page, after the scroll settled: where the box is, in CSS px of the viewport. */
function boxOf([i, margin]) {
  const el = window.__uxProbePaint[i].el;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return { skip: 'the text has no size on screen' };
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) {
    return { skip: 'the text is not fully on screen when scrolled to' };
  }
  const x = Math.max(0, Math.floor(r.left - margin));
  const y = Math.max(0, Math.floor(r.top - margin));
  const right = Math.min(innerWidth, Math.ceil(r.right + margin));
  const bottom = Math.min(innerHeight, Math.ceil(r.bottom + margin));
  return {
    box: { x: r.left, y: r.top, width: r.width, height: r.height },
    clip: { x, y, width: right - x, height: bottom - y },
    dpr: window.devicePixelRatio,
  };
}

/**
 * In the audited page: waits for every image that paints inside the clip -
 * <img>, and CSS background images on elements and their ::before/::after -
 * and returns the ones that did not arrive in time. Measuring before a photo
 * has loaded would measure its placeholder and call it the background.
 */
async function imagesUnder([clip, wait]) {
  const urls = new Set();
  const hits = (r) => r.width > 0 && r.height > 0 && r.right > clip.x && r.left < clip.x + clip.width && r.bottom > clip.y && r.top < clip.y + clip.height;
  const fromCss = (v) => { for (const m of String(v).matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) if (!m[1].startsWith('data:')) urls.add(new URL(m[1], document.baseURI).href); };
  const pending = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (!hits(el.getBoundingClientRect())) continue;
    if (el.tagName === 'IMG' && !el.complete) pending.push(el);
    fromCss(getComputedStyle(el).backgroundImage);
    fromCss(getComputedStyle(el, '::before').backgroundImage);
    fromCss(getComputedStyle(el, '::after').backgroundImage);
  }
  const load = (u) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(null); i.onerror = () => ok(null); i.src = u; }).then(() => null);
  const late = new Set([...urls, ...pending.map((i) => i.currentSrc || i.src)]);
  const done = Promise.all([
    ...[...urls].map((u) => load(u).then(() => late.delete(u))),
    ...pending.map((img) => new Promise((ok) => { if (img.complete) return ok(null); img.addEventListener('load', ok, { once: true }); img.addEventListener('error', ok, { once: true }); }).then(() => late.delete(img.currentSrc || img.src))),
  ]);
  await Promise.race([done, new Promise((ok) => setTimeout(ok, wait))]);
  return [...late].map((u) => u.split('/').pop().slice(0, 60));
}

/** In the audited page: set, or with null clear, the fill of pair i's own letters. */
function setFill([i, fill]) {
  const el = window.__uxProbePaint[i].el;
  let style = document.getElementById('__ux-paint-style');
  if (!style) {
    style = document.createElement('style');
    style.id = '__ux-paint-style';
    // Children keep their own fill: they are separate pairs.
    style.textContent = '[data-ux-paint]{-webkit-text-fill-color:var(--ux-paint)!important}[data-ux-paint] *{-webkit-text-fill-color:currentcolor!important}';
    document.head.appendChild(style);
  }
  if (fill === null) {
    el.removeAttribute('data-ux-paint');
    el.style.removeProperty('--ux-paint');
    style.remove();
    return;
  }
  el.setAttribute('data-ux-paint', '');
  el.style.setProperty('--ux-paint', fill);
}

/**
 * In a blank page, never the audited one (its scripts could alter canvas
 * reads): decode both captures and measure. Plain data in, plain data out.
 */
async function analyse({ a, b, r, alpha, box, clip, dpr, fg, need, P, MAGENTA }) {
  const load = async (b64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0);
    return x.getImageData(0, 0, c.width, c.height);
  };
  const [A, B, R] = await Promise.all([load(a), load(b), r ? load(r) : null]);
  const scale = A.width / clip.width;
  if (Math.abs(scale - dpr) > 0.01 || A.width !== B.width || A.height !== B.height || (R && (R.width !== A.width || R.height !== A.height))) {
    return { verdict: 'unverifiable', reason: `the capture is ${A.width}x${A.height} for a ${clip.width}x${clip.height} box at devicePixelRatio ${dpr}` };
  }
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const fgOver = (r, g, b) => fg.a >= 1 ? [fg.r, fg.g, fg.b] : [fg.r * fg.a + r * (1 - fg.a), fg.g * fg.a + g * (1 - fg.a), fg.b * fg.a + b * (1 - fg.a)];

  // The text's own box in capture pixels, widened by `overhang` for glyphs
  // that reach past it. Outside it the two captures must be identical.
  const bx0 = Math.floor((box.x - clip.x - P.overhang) * dpr), by0 = Math.floor((box.y - clip.y - P.overhang) * dpr);
  const bx1 = Math.ceil((box.x + box.width - clip.x + P.overhang) * dpr), by1 = Math.ceil((box.y + box.height - clip.y + P.overhang) * dpr);
  let changed = 0, tooClose = 0, full = 0, inside = 0, maxCov = 0;
  const ratios = [];
  // Below full opacity (R present) the magenta is drawn through the same
  // opacity, so coverage is collected here and read, after the loop, relative
  // to the most-covered pixel; the letters are then measured as painted, from R.
  const asPainted = !!R;
  const covAt = asPainted ? new Float32Array(A.width * A.height).fill(-1) : null;
  for (let k = 0; k < A.data.length; k += 4) {
    const px = (k / 4) % A.width, py = Math.floor(k / 4 / A.width);
    const a3 = [A.data[k], A.data[k + 1], A.data[k + 2]];
    const b3 = [B.data[k], B.data[k + 1], B.data[k + 2]];
    const moved = Math.max(Math.abs(a3[0] - b3[0]), Math.abs(a3[1] - b3[1]), Math.abs(a3[2] - b3[2]));
    if (px < bx0 || px >= bx1 || py < by0 || py >= by1) {
      if (moved > P.sameTolerance) changed++;
      else if (R && Math.max(Math.abs(R.data[k] - b3[0]), Math.abs(R.data[k + 1] - b3[1]), Math.abs(R.data[k + 2] - b3[2])) > P.sameTolerance) changed++;
      continue;
    }
    inside++;
    // Inside the box. Chromium may antialias text per colour channel
    // (subpixel), so each channel has its own coverage: every channel must sit
    // between the background and magenta, or something other than the
    // letters changed. Coverage is the mean over channels far enough apart.
    let covSum = 0, covN = 0, outOfRange = false;
    for (let j = 0; j < 3; j++) {
      const lo = Math.min(b3[j], MAGENTA[j]) - P.blendTolerance, hi = Math.max(b3[j], MAGENTA[j]) + P.blendTolerance;
      if (a3[j] < lo || a3[j] > hi) outOfRange = true;
      const sep = MAGENTA[j] - b3[j];
      if (Math.abs(sep) >= P.separation) { covSum += Math.min(1, Math.max(0, (a3[j] - b3[j]) / sep)); covN++; }
    }
    if (outOfRange) { changed++; continue; }
    if (!covN) { tooClose++; continue; }
    const cov = covSum / covN;
    if (asPainted) { covAt[k / 4] = cov; continue; }
    if (cov > maxCov) maxCov = cov;
    if (cov < P.coverage) continue;
    if (Math.abs(a3[0] - 255) <= P.fullCover && a3[1] <= P.fullCover && Math.abs(a3[2] - 255) <= P.fullCover) full++;
    const f = fgOver(b3[0], b3[1], b3[2]);
    const l1 = lum(f[0], f[1], f[2]), l2 = lum(b3[0], b3[1], b3[2]);
    ratios.push((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
  }
  if (asPainted) {
    // Relative to the most-covered pixel, because through an opacity the
    // magenta never reaches full strength, and how far short it falls depends
    // on whether the opacity also fades the background - which a capture
    // cannot tell apart. A completely covered pixel shows it either way.
    let ref = 0;
    for (let q = 0; q < covAt.length; q++) if (covAt[q] > ref) ref = covAt[q];
    maxCov = ref;
    // Only where the glyph covers the pixel (almost) completely is the
    // unaltered capture the text alone: there it is the text as painted,
    // opacity and all, and the background capture is what is behind it.
    if (ref > 0) {
      for (let q = 0; q < covAt.length; q++) {
        if (covAt[q] < 0 || covAt[q] / ref < P.solid) continue;
        const k = q * 4;
        const l1 = lum(R.data[k], R.data[k + 1], R.data[k + 2]), l2 = lum(B.data[k], B.data[k + 1], B.data[k + 2]);
        ratios.push((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
      }
    }
  }
  const stats = { glyphPixels: ratios.length, changedPixels: changed, maxCoverage: Math.round(maxCov * 100) / 100, capture: [A.width, A.height] };
  const reached = `at most ${Math.round(maxCov * 100)}% covered`;
  if (changed > 0) return { ...stats, verdict: 'unverifiable', reason: `the page changed between the captures (${changed} pixels), so the letter mask cannot be trusted` };
  if (tooClose / Math.max(1, inside) > P.tooCloseShare) return { ...stats, verdict: 'unverifiable', reason: 'the background is too close to the mask colour to find the letters' };
  if (asPainted && ratios.length < P.minGlyph) return { ...stats, verdict: 'unverifiable', reason: `at opacity ${alpha} too few letter pixels are at least ${Math.round(P.solid * 100)}% as covered as its most-covered one to measure as painted (${ratios.length}): the text is too thin, or something covers it` };
  if (ratios.length < P.minGlyph) return { ...stats, verdict: 'unverifiable', reason: `the letters do not show when recoloured (${reached}): something covers, hides or fades them, or they are too thin to measure` };
  if (!asPainted && full === 0) return { ...stats, verdict: 'unverifiable', reason: `the letters never render in the mask colour (${reached}): something is painted over them, or they are too thin to measure` };
  ratios.sort((x, y) => x - y);
  const below = ratios.filter((r) => r < need).length;
  const share = below / ratios.length;
  const round2 = (v) => Math.round(v * 100) / 100;
  const out = {
    ...stats,
    belowShare: round2(share),
    range: [round2(ratios[0]), round2(ratios[ratios.length - 1])],
    median: round2(ratios[Math.floor(ratios.length / 2)]),
  };
  if (share >= P.fail) return { ...out, verdict: 'failure' };
  if (1 - share >= P.pass) return { ...out, verdict: 'pass' };
  return { ...out, verdict: 'unverifiable', reason: `${Math.round(share * 100)}% of the letter pixels are below ${need}:1 - too many to pass, too few to call a failure` };
}

/**
 * Measures every pair probe-core handed over on this page. Leaves the page
 * scrolled to the top and its letters as they were.
 */
export async function measurePainted(page, opts = {}) {
  const P = { ...PAINT, ...opts };
  const pairs = await page.evaluate(() => (Array.isArray(window.__uxProbePaint)
    ? window.__uxProbePaint.map((p) => ({ fg: p.fg, need: p.need, row: p.row })) : []));
  const results = [];
  if (!pairs.length) return { results, dpr: null };
  const started = Date.now();
  const decoder = await page.context().newPage();
  let dpr = null;
  try {
    await page.evaluate((wait) => Promise.race([document.fonts.ready, new Promise((ok) => setTimeout(ok, wait))]).then(() => null), P.fontWait);
    for (let i = 0; i < pairs.length; i++) {
      const { need, row } = pairs[i];
      if (i >= P.maxPairs || Date.now() - started > P.budget) {
        results.push({ row, verdict: 'unverifiable', reason: `not measured: the per-page limit for painted measurement was reached (${P.maxPairs} texts or ${P.budget / 1000} s)` });
        continue;
      }
      if (!(await page.evaluate(scrollTo, i))) {
        results.push({ row, verdict: 'unverifiable', reason: 'the text left the page before it could be measured' });
        continue;
      }
      const settled = await page.evaluate(settle, [i, P.settleMax]);
      const waited = `${P.settleMax / 1000} s`;
      // Settled versus animating: a text still fading, or still changing
      // colour, is not measured; one that has settled is, at what it settled to.
      if (settled.opacityChanging) {
        results.push({ row, verdict: 'unverifiable', reason: `the text was still fading after ${waited} (opacity ${settled.opacity})` });
        continue;
      }
      if (settled.colorChanging) {
        results.push({ row, verdict: 'unverifiable', reason: `the text was still changing colour after ${waited}` });
        continue;
      }
      if (settled.opacity < P.minOpacity) {
        results.push({ row, verdict: 'unverifiable', reason: `the text is drawn at opacity ${settled.opacity} (its own or an ancestor's): too faint for the letter mask to find it` });
        continue;
      }
      // The colour it has now, not the one probe-core read earlier: a
      // transition between the two would compare the background with a
      // colour that is no longer painted.
      const now = settled.fg;
      const box = await page.evaluate(boxOf, [i, P.margin]);
      if (box.skip) { results.push({ row, verdict: 'unverifiable', reason: box.skip }); continue; }
      dpr = box.dpr;
      const late = await page.evaluate(imagesUnder, [box.clip, P.imageWait]);
      if (late.length) { results.push({ row, verdict: 'unverifiable', reason: `an image painting behind this text had not loaded within ${P.imageWait / 1000} s: ${late.slice(0, 3).join(', ')}` }); continue; }
      const shot = { clip: box.clip, type: 'png', animations: 'disabled', caret: 'hide', scale: 'device', timeout: P.shotTimeout };
      // Below full opacity the text colour alone is not what is painted, so a
      // third, unaltered capture is taken and its letter pixels are measured.
      const asPainted = settled.opacity < 0.999;
      let a, b, r = null, failed = null;
      try {
        await page.evaluate(setFill, [i, 'rgb(255, 0, 255)']);
        a = await page.screenshot(shot);
        await page.evaluate(setFill, [i, 'transparent']);
        b = await page.screenshot(shot);
        await page.evaluate(setFill, [i, null]);
        if (asPainted) r = await page.screenshot(shot);
      } catch (e) {
        // A capture can wait on web fonts that never finish loading. One pair
        // that cannot be captured is recorded as such; the rest go on.
        failed = String(e && e.message || e).split('\n')[0].slice(0, 120);
      } finally {
        await page.evaluate(setFill, [i, null]);
      }
      if (failed) { results.push({ row, verdict: 'unverifiable', reason: `the page could not be captured for this text within ${P.shotTimeout / 1000} s: ${failed}` }); continue; }
      const m = await decoder.evaluate(analyse, {
        a: a.toString('base64'), b: b.toString('base64'), r: r ? r.toString('base64') : null, alpha: settled.opacity,
        box: box.box, clip: box.clip, dpr: box.dpr, fg: now, need, P, MAGENTA,
      });
      results.push({ row, ...m, ...(asPainted ? { opacity: settled.opacity } : {}) });
    }
  } finally {
    await decoder.close();
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
  }
  return { results, dpr };
}

/** "68% of this text's letter pixels are below 4.5:1" - the measured quantity, and no mechanism. */
export function measuredSentence(r) {
  const at = r.opacity !== undefined ? ` (drawn at opacity ${r.opacity}, measured as painted)` : '';
  return `${Math.round(r.belowShare * 100)}% of this text's letter pixels are below ${r.row.required}:1 against what is painted behind them${at}`;
}

/**
 * Folds the measurements into probe-core's contrast block: the pairs handed
 * over leave `unverifiable`, and each returns as a failure, an unverifiable
 * row with its reason, or - passing - only as a count.
 */
export function mergePainted(contrast, painted) {
  contrast.unverifiable = contrast.unverifiable.filter((r) => r.paint === undefined);
  const count = { attempted: painted.results.length, failures: 0, passes: 0, unverifiable: 0 };
  for (const r of painted.results) {
    const { paint: _drop, ...row } = r.row;
    const measured = r.belowShare === undefined ? undefined
      : { letterPixels: r.glyphPixels, belowShare: r.belowShare, range: r.range, median: r.median, ...(r.opacity !== undefined ? { opacity: r.opacity } : {}), sentence: measuredSentence(r) };
    if (r.verdict === 'failure') {
      count.failures++;
      contrast.failures.push({ ...row, background: 'painted, sampled under each letter', ratio: r.median, ratioIs: 'median over letter pixels', measured });
    } else if (r.verdict === 'pass') {
      count.passes++;
    } else {
      count.unverifiable++;
      contrast.unverifiable.push({ ...row, warning: r.reason, ...(measured ? { measured } : {}) });
    }
  }
  contrast.failures.sort((a, b) => a.ratio - b.ratio);
  contrast.painted = { ...count, devicePixelRatio: painted.dpr, method: METHOD };
  return contrast;
}
