// The night sky behind every page, and the text made of star dust on the home
// page (any element with data-figure). WebGL draws the points; the motion is
// simulated here. Every point is on a spring: the pointer drags it along, a
// press sends out a ring, and it swings back to where it belongs.
//
// The canvas persists across View Transitions, so this starts once per document
// and setPage() tells it what the current page looks like.

const SKY_MAX = 2000;
const REACH = 46;                                  // px around the pointer that get dragged
const SKY = { stiffness: 5.4, damping: 2.7 };      // slow, floaty
const DUST = { stiffness: 26, damping: 6.4 };      // quick to come back
const DUST_MAX = 60000, DUST_MAX_SMALL = 30000;    // the second one for phones
const BUDGET = 5;                                  // ms of simulation per frame before dust is dropped
const GATHER_TIME = 1.3, GATHER_SPREAD = 0.3;       // seconds; the last specks set off this much later

const VERT = `
attribute vec3 live;   // x, y in CSS px; brightness right now
attribute vec4 own;    // phase, seed (both 0-1), size, base light
attribute vec4 home;   // place in the figure (-0.5 to 0.5 along its longer side); kind: 0 sky, 1 dust, 2 loose dust; how far loose dust drifts
uniform vec3 page;     // width, height, device pixels per CSS px
uniform vec2 now;      // time, how awake the figures are
varying float light;
varying float soft;
void main() {
  float t = now.x, phase = own.x * 6.2832, l = own.w * live.z;
  vec2 p = live.xy;
  if (home.z < 0.5) {
    l *= 0.75 + 0.25 * sin(t * (0.4 + own.y * 1.6) + phase);
  } else {
    p += 0.6 * vec2(sin(t * 0.9 + phase), cos(t * 0.8 + phase * 1.7));
    if (home.z > 1.5) {
      // loose dust drifts off the figure, fades, and starts over
      float life = fract(t * (0.05 + 0.07 * own.y) + own.x);
      vec2 away = home.xy / max(length(home.xy), 0.01) + 0.4 * vec2(sin(life * 5.0 + phase), cos(life * 4.0 + phase));
      p += away * life * home.w * (0.15 + 0.4 * own.y);
      l *= 1.5 * sin(life * 3.1416);
    }
    // a band of light passes over the figure every eight seconds
    float band = home.x + home.y * 0.35 - (mod(t, 8.0) * 0.9 - 1.4);
    l *= (1.0 + 1.3 * exp(-band * band * 30.0) + 0.5 * now.y) * (0.88 + 0.12 * sin(t * 2.1 + phase * 5.0));
  }
  gl_Position = vec4(p.x / page.x * 2.0 - 1.0, 1.0 - p.y / page.y * 2.0, 0.0, 1.0);
  // anything smaller than the smallest drawable dot is drawn fainter instead
  float dots = own.z * page.z, faint = min(1.0, dots / 1.7);
  gl_PointSize = max(dots, 1.7) + 1.0;
  soft = clamp((dots - 5.0) / 10.0, 0.0, 1.0);
  light = l * faint * faint;
}`;

const FRAG = `
precision mediump float;
uniform float ink;     // 1 on black, near 0 on white
varying float light;
varying float soft;
uniform float streak;  // 1 when drawing the lines of a warp
void main() {
  float edge = 1.0 - smoothstep(mix(0.35, 0.0, soft), 1.0, length(gl_PointCoord - 0.5) * 2.0);
  float a = min(light, 1.0) * max(edge, streak);
  gl_FragColor = vec4(vec3(ink * a), a);
}`;

/** How long a warp lasts, in seconds. */
const WARP_TIME = 1.6;
const WARP_SPEED = 5.5;                            // how many times e a star's distance grows per second, at full speed

const { min, max, hypot, exp, random, sin, cos, sqrt } = Math;
const clamp01 = (v: number) => min(max(v, 0), 1);

type FigureElement = HTMLElement | SVGSVGElement;

type Figure = {
  key: string;                    // data-figure; the same key on the next page is the same figure
  el: FigureElement;
  gatherAt: number;
  light: number;
  leaving: boolean;               // not on this page any more: bursts and fades
  give: number;                   // small text is pushed around less, or it would scatter under the pointer
  x: number; y: number;           // its middle on the page
  offX: number; offY: number;     // from the middle of the element's box to the middle of its text
  size: number;                   // its longer side
  lean: number;                   // wide figures turn less, or their ends would swing too far
  turns: boolean;                 // a logo faces forward; only big text turns towards the pointer
  own: CanvasRenderingContext2D | null; // see ownCanvas
  ownX: number; ownY: number;     // the figure's middle on that canvas
  tint: number;                   // 0 white, 1 in colour: the link is hovered or focused
  burst: number;                  // when it was last pressed
  // the turn of this frame
  cx: number; sx: number; cy: number; sy: number;
};

/** What to paint to get a figure's shape, and the part of the page it covers. */
type Shape = {
  left: number; top: number; right: number; bottom: number;
  fontSize: number;               // for icons: the text size that would call for the same dust
  paint: (ctx: CanvasRenderingContext2D) => void;
};

function textShape(el: HTMLElement, ctx: CanvasRenderingContext2D): Shape | null {
  const style = getComputedStyle(el);
  const fontSize = parseFloat(style.fontSize);
  if (!(fontSize >= 8)) return null;
  const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  ctx.font = font;
  const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = ctx.measureText('W');

  // One rect per character, so kerning, letter spacing and wrapping come for free.
  const chars: { char: string; left: number; baseline: number; right: number }[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    [...node.data].forEach((char, i) => {
      if (!char.trim()) return;
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (r.width) chars.push({ char, left: r.left, right: r.right, baseline: r.top + (r.height - ascent - descent) / 2 + ascent });
    });
  }
  if (!chars.length) return null;
  return {
    fontSize,
    left: min(...chars.map(c => c.left)), right: max(...chars.map(c => c.right)),
    top: min(...chars.map(c => c.baseline)) - ascent, bottom: max(...chars.map(c => c.baseline)) + descent,
    paint(ctx) {
      ctx.font = font;
      for (const c of chars) ctx.fillText(c.char, c.left, c.baseline);
    },
  };
}

/** Outlined icons: only the strokes of their paths. */
function iconShape(svg: SVGSVGElement): Shape | null {
  const box = svg.getBoundingClientRect();
  if (!box.width) return null; // hidden at this screen size
  const spill = box.height * 0.2; // a turned icon can reach past its own box
  return {
    fontSize: box.height / 2, // thin lines: dust like small text
    left: box.left - spill, right: box.right + spill,
    top: box.top - spill, bottom: box.bottom + spill,
    paint(ctx) {
      ctx.lineCap = ctx.lineJoin = 'round';
      for (const path of svg.querySelectorAll('path')) {
        const m = path.getCTM(); // from the path's own units to px in the svg's box
        if (!m) continue;
        ctx.save();
        ctx.translate(box.left, box.top);
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
        ctx.lineWidth = parseFloat(getComputedStyle(path).strokeWidth);
        ctx.stroke(new Path2D(path.getAttribute('d')!));
        ctx.restore();
      }
    },
  };
}

/** Pixels of a figure, as painted by the browser: inside the shape, and along its outline. */
function readFigure(el: FigureElement) {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const shape = ctx && (el instanceof SVGSVGElement ? iconShape(el) : textShape(el, ctx));
  if (!shape) return null;

  const pad = 4, scale = 2; // two samples per px keeps small text sharp
  const left = shape.left - pad, top = shape.top - pad, { fontSize } = shape;
  const w = Math.ceil((shape.right + pad - left) * scale), h = Math.ceil((shape.bottom + pad - top) * scale);
  ctx.canvas.width = w;
  ctx.canvas.height = h;
  ctx.scale(scale, scale);
  ctx.translate(-left, -top);
  shape.paint(ctx);
  const { data } = ctx.getImageData(0, 0, w, h);
  const filled = (i: number) => data[i * 4 + 3] > 127;

  const inside: number[] = [], edge: number[] = [];
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      if (!filled(i)) continue;
      inside.push(i);
      x0 = min(x0, x); x1 = max(x1, x);
      y0 = min(y0, y); y1 = max(y1, y);
      if (!(filled(i - 2) && filled(i + 2) && filled(i - 2 * w) && filled(i + 2 * w))) edge.push(i);
    }
  }
  if (!inside.length) return null;

  const midX = (x0 + x1 + 1) / 2, midY = (y0 + y1 + 1) / 2;
  const width = (x1 - x0) / scale, height = (y1 - y0) / scale;
  return {
    inside, edge, fontSize, width, height,
    // where the middle of the ink is on the page
    x: left + midX / scale,
    y: top + midY / scale,
    /** A random spot in one of those pixels, in px from the middle. */
    spot: (i: number) => [((i % w) + random() - midX) / scale, (Math.floor(i / w) + random() - midY) / scale],
  };
}

const LOGO_GIVE = 7; // px
const ROOM = 32; // px around a logo for its dust to move in

/**
 * A logo sits in a menu that scrolls, and the sky does not: drawn on the sky it
 * trails behind every flick. On a canvas inside its link the browser moves both.
 */
function ownCanvas(el: FigureElement) {
  const link = el.closest('a');
  if (!link) return null;
  let own = link.querySelector('canvas');
  if (!own) {
    own = document.createElement('canvas');
    own.setAttribute('aria-hidden', 'true');
    // inline, so it can't come loose while a page swap replaces the stylesheets
    link.style.position = 'relative';
    own.style.position = 'absolute';
    own.style.pointerEvents = 'none';
    link.append(own);
  }
  return own.getContext('2d');
}

export function startStars(canvas: HTMLCanvasElement) {
  const maybeGl = canvas.getContext('webgl', { antialias: false, depth: false, powerPreference: 'low-power' });
  if (!maybeGl) return null;
  const gl = maybeGl;
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  let uniforms: Record<'page' | 'now' | 'ink' | 'streak', WebGLUniformLocation | null>;
  const attributes: Record<string, number> = {};
  let liveBuffer: WebGLBuffer | null, fixedBuffer: WebGLBuffer | null, streakBuffer: WebGLBuffer | null;

  // Points [0, SKY_MAX) are the sky, the rest is dust.
  let total = SKY_MAX;                          // how many are alive
  let fixed = new Float32Array(SKY_MAX * 8);   // own (4) + home (4), see VERT
  let live = new Float32Array(SKY_MAX * 3);
  let spring = new Float32Array(SKY_MAX * 4);  // offset x, y; velocity x, y
  let start = new Float32Array(SKY_MAX * 3);   // sky: x, y (0-1), depth; dust: scatter x, y, depth in px
  let owner = new Uint8Array(SKY_MAX);         // which figure a speck of dust belongs to

  let W = 1, H = 1, dpr = 1, skyCount = 0;
  let figures: Figure[] = [];
  let cost = 0;
  let warpAt = -1, regather = false;           // -1: not warping
  let travelling = false;                      // the next page is still loading
  let arrive = () => {};
  let warping = 0;                             // 0 to 1, how close to full speed
  const streaks = new Float32Array(SKY_MAX * 6);
  const born = new Float32Array(SKY_MAX).fill(-9); // when a star last (re)appeared
  let quiet: { x0: number; y0: number; x1: number; y1: number; light: number }[] = [];
  let time = 10, last = 0, raf = 0, checked = 0;
  let wake = 0, wakeTo = 0;
  const pointer = { x: 0, y: 0, toX: 0, toY: 0, on: false, weight: 0, acrossX: 0, acrossY: 0 };
  let rings: { x: number; y: number; at: number }[] = [];

  for (let i = 0; i < SKY_MAX; i++) {
    const near = random() ** 2.2; // few near stars, many far ones
    fixed.set([random(), random(), 0.9 + 1.9 * near, 0.26 + 0.8 * random() ** 1.5, 0, 0, 0, 0], i * 8);
    start.set([random(), random(), 0.15 + 0.85 * near], i * 3);
  }

  function setupGl(): boolean {
    const program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, 'live'); // the one array that streaks use too
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('[stars]', gl.getProgramInfoLog(program));
      return false;
    }
    gl.useProgram(program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    uniforms = {
      page: gl.getUniformLocation(program, 'page'),
      now: gl.getUniformLocation(program, 'now'),
      ink: gl.getUniformLocation(program, 'ink'),
      streak: gl.getUniformLocation(program, 'streak'),
    };
    const attribute = (name: string, size: number, stride: number, offset: number) => {
      const at = gl.getAttribLocation(program, name);
      attributes[name] = at;
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, stride * 4, offset * 4);
    };
    streakBuffer = gl.createBuffer();
    fixedBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, fixedBuffer);
    attribute('own', 4, 8, 0);
    attribute('home', 4, 8, 4);
    liveBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, liveBuffer);
    attribute('live', 3, 3, 0);
    upload();
    return true;
  }

  function upload() {
    gl.bindBuffer(gl.ARRAY_BUFFER, fixedBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, fixed, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, liveBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, live, gl.DYNAMIC_DRAW);
  }

  const findFigures = () => [...document.querySelectorAll<FigureElement>('[data-figure]')];

  /** Turns every figure on this page into dust. */
  function buildDust() {
    const known = new Map(figures.filter(f => !f.leaving).map(f => [f.key, f]));
    const texts = findFigures().flatMap(el => {
      const text = readFigure(el);
      return text ? [{ el, text }] : [];
    });
    // px² of glyph * 0.6, plus a denser line of dust along every outline
    const phone = W < 700;
    const wanted = texts.map(({ el, text }) => {
      // small letters need more to read as solid; an icon should stay a fine line
      const dense = el instanceof SVGSVGElement ? 1.2 : min(max(60 / text.fontSize, 1), 3) * (phone ? 0.82 : 1);
      return [text.inside.length * 0.15 * dense, text.edge.length * 0.5 * dense];
    });
    const share = min(1, (phone ? DUST_MAX_SMALL : DUST_MAX) / wanted.flat().reduce((a, b) => a + b, 1));
    const counts = wanted.map(([a, b]) => [Math.round(a * share), Math.round(b * share)]);
    const n = counts.flat().reduce((a, b) => a + b, 0);

    const grow = (a: Float32Array, per: number) => {
      const b = new Float32Array((SKY_MAX + n) * per);
      b.set(a.subarray(0, SKY_MAX * per));
      return b;
    };
    fixed = grow(fixed, 8);
    live = grow(live, 3);
    spring = grow(spring, 4);
    start = grow(start, 3);
    owner = new Uint8Array(SKY_MAX + n);
    total = SKY_MAX + n;

    // Dust goes in shuffled, so dropping the tail (see BUDGET) thins it evenly.
    const slots = Uint32Array.from({ length: n }, (_, k) => SKY_MAX + k);
    for (let k = n - 1; k > 0; k--) {
      const j = Math.floor(random() * (k + 1));
      [slots[k], slots[j]] = [slots[j], slots[k]];
    }
    let next = 0;
    figures = texts.map(({ el, text }, f) => {
      const grain = (dpr < 1.5 ? 1.4 : 0.95) * (el instanceof SVGSVGElement ? 0.75 : 1);
      const box = el.getBoundingClientRect();
      const size = max(text.width, text.height);
      for (const [pixels, count, bright] of [[text.inside, counts[f][0], 0.46], [text.edge, counts[f][1], 1.05]] as const) {
        for (let k = 0; k < count; k++) {
          const i = slots[next++];
          const [x, y] = text.spot(pixels[Math.floor(random() * pixels.length)]);
          const z = random() * 2 - 1;
          let speck = grain * (0.72 + 1.1 * random() ** 3), shine = 0.5 + 0.95 * random() ** 1.6;
          if (phone) {
            // held close: pinpoints of the same few device pixels on any screen, and now and then a real star
            const star = random() ** 6;
            speck = (1.55 / dpr) * (0.8 + 1.6 * star);
            shine = 0.6 + 0.8 * random() ** 1.6 + 1.2 * star;
          }
          fixed.set([random(), random(), speck, bright * shine * (0.74 + 0.26 * z),
            x / size, y / size, random() < 0.06 ? 2 : 1, text.fontSize * 0.6], i * 8);
          const angle = random() * Math.PI * 2, far = (0.25 + 0.85 * random() ** 0.6) * hypot(W, H) * 0.55;
          start.set([cos(angle) * far, sin(angle) * far * 0.8, z * 0.07 * text.fontSize], i * 3);
          owner[i] = f;
        }
      }
      const key = el.dataset.figure!, before = known.get(key);
      return {
        key, el, size, own: ownCanvas(el), ownX: 0, ownY: 0, tint: before?.tint ?? 0, burst: before?.burst ?? -9, leaving: false, turns: text.fontSize >= 48,
        gatherAt: before?.gatherAt ?? time, light: before?.light ?? 1,
        give: min(1, text.fontSize / 90),
        x: text.x, y: text.y,
        offX: text.x - box.left - box.width / 2, offY: text.y - box.top - box.height / 2,
        lean: min(1, (1.3 * text.height) / text.width), cx: 1, sx: 0, cy: 1, sy: 0,
      };
    });
    // the real text stays in the page for screen readers and as the fallback
    for (const { el } of figures) el.classList.add('is-dust');
    built = signature();
    upload();
  }

  /** Changes whenever the text would be laid out differently. */
  const signature = () => [W, dpr, ...findFigures()
    .flatMap(el => [el.clientWidth, el.clientHeight, getComputedStyle(el).fontSize])].join();
  let built = '';

  /** Where the figures and the text are; cheap enough to run on scroll. */
  function measure() {
    for (const f of figures) {
      if (!f.el.isConnected) continue; // between two pages, or leaving
      const r = f.el.getBoundingClientRect();
      f.x = r.left + r.width / 2 + f.offX;
      f.y = r.top + r.height / 2 + f.offY;
      if (f.own) {
        // on whole pixels of the page, or the browser would blur it
        const { style, parentElement } = f.own.canvas, link = parentElement!.getBoundingClientRect();
        const side = Math.ceil(f.size) + 2 * ROOM, x = f.x + scrollX, y = f.y + scrollY;
        const left = Math.round(x - side / 2), top = Math.round(y - side / 2);
        f.ownX = x - left;
        f.ownY = y - top;
        style.left = `${left - link.left - scrollX}px`;
        style.top = `${top - link.top - scrollY}px`;
        style.width = style.height = `${side}px`;
      }
    }
    quiet = [...document.querySelectorAll<HTMLElement>('[data-quiet]')].map(el => {
      const r = el.getBoundingClientRect();
      return { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom, light: Number(el.dataset.quiet) };
    });
    if (still.matches) frame(performance.now());
  }

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    W = w;
    H = h;
    dpr = min(devicePixelRatio || 1, 3, sqrt(9e6 / (W * H)));
    const bufferW = Math.round(W * dpr), bufferH = Math.round(H * dpr);
    if (canvas.width !== bufferW || canvas.height !== bufferH) { // setting it clears the picture
      canvas.width = bufferW;
      canvas.height = bufferH;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
    skyCount = min(SKY_MAX, Math.round(140 + (W * H) / (W < 700 ? 1500 : 2600)));
    // Mobile browsers resize whenever the URL bar slides away; new dust is only
    // needed when the text itself changed.
    const settled = figures.length && figures.every(f => f.el.isConnected && !f.leaving);
    if (settled && signature() !== built) buildDust();
    measure();
  }

  const over = (f: Figure) => max(Math.abs(pointer.toX - f.x), Math.abs(pointer.toY - f.y)) < f.size / 2 + 4;

  function simulate(dt: number) {
    // The pointer, slightly smoothed, and the stretch it covered this frame.
    const fromX = pointer.x, fromY = pointer.y;
    const follow = 1 - exp(-30 * dt), lean = 1 - exp(-2.6 * dt);
    if (pointer.on) {
      pointer.x += (pointer.toX - fromX) * follow;
      pointer.y += (pointer.toY - fromY) * follow;
    }
    pointer.weight += ((pointer.on ? 1 : 0) - pointer.weight) * (1 - exp(-6 * dt));
    pointer.acrossX += ((pointer.on ? (pointer.toX / W) * 2 - 1 : 0) - pointer.acrossX) * lean;
    pointer.acrossY += ((pointer.on ? (pointer.toY / H) * 2 - 1 : 0) - pointer.acrossY) * lean;
    wake += (wakeTo - wake) * (1 - exp(-5 * dt));
    for (const f of figures) f.light += ((f.leaving || regather ? 0 : 1) - f.light) * (1 - exp(-(f.leaving || regather ? 7 : 3) * dt));
    for (const f of figures) {
      if (!f.own) continue;
      // by position: :hover drops out for a moment whenever the page is swapped
      f.tint += ((pointer.on && over(f) || f.el.closest('a')?.matches(':focus-visible') ? 1 : 0) - f.tint) * (1 - exp(-8 * dt));
    }

    const mx = pointer.x - fromX, my = pointer.y - fromY, moved = hypot(mx, my);
    const dirX = moved ? mx / moved : 0, dirY = moved ? my / moved : 0;
    const kick = moved > 0.2 ? min(moved, 80) * 8 : 0;

    rings = rings.filter(r => time - r.at < 2.6);
    const waves = rings.map(r => {
      const age = time - r.at, front = 640 * (1 - exp(-1.9 * age));
      return { x: r.x, y: r.y, front, before: 640 * (1 - exp(-1.9 * max(age - dt, 0))), glow: 1.6 * exp(-2 * age) };
    });

    if (warpAt >= 0) {
      // cruise at full speed until the next page is there
      if (travelling && time - warpAt > WARP_TIME / 2) warpAt = time - WARP_TIME / 2;
      const phase = (time - warpAt) / WARP_TIME;
      warping = phase < 1 ? sin(phase * Math.PI) ** 2 : 0;
      if (regather && phase > 0.6) {
        // the figures come together again while the stars slow down
        regather = false;
        for (const f of figures) f.gatherAt = time;
        document.documentElement.classList.remove('warping');
        arrive();
      }
      if (phase >= 1) warpAt = -1;
    }

    // Figures sway by themselves and turn towards the pointer.
    for (const f of figures) {
      if (!f.turns) continue;
      const turnX = (0.16 * sin(0.55 * time) + 0.15 * pointer.acrossX) * f.lean;
      const turnY = 0.09 * cos(0.43 * time) - 0.1 * pointer.acrossY;
      f.cx = cos(turnX); f.sx = sin(turnX);
      f.cy = cos(turnY); f.sy = sin(turnY);
    }
    const scroll = scrollY * 0.12;

    for (let i = 0; i < total; i++) {
      if (i === skyCount && !warping) i = SKY_MAX; // the rest of the sky only comes out for a warp
      if (i >= total) break;
      const a = i * 3, b = i * 4, f = i * 8;
      const dust = i >= SKY_MAX;
      let x: number, y: number, light = 1, give = 1;

      if (dust) {
        const fig = figures[owner[i]], gathered = time - fig.gatherAt;
        give = fig.give;
        const hx = fixed[f + 4] * fig.size, hy = fixed[f + 5] * fig.size, hz = start[a + 2];
        const x1 = hx * fig.cx + hz * fig.sx, z1 = hz * fig.cx - hx * fig.sx;
        const y1 = hy * fig.cy - z1 * fig.sy, z2 = z1 * fig.cy + hy * fig.sy;
        const far = fig.size * 3.4, closer = far / (far - z2);
        x = fig.x + x1 * closer;
        y = fig.y + y1 * closer;
        if (gathered < GATHER_TIME) {
          // in from all over the sky, on a curve, not all at once
          let g = clamp01((gathered - fixed[f + 1] * GATHER_SPREAD) / (GATHER_TIME - GATHER_SPREAD));
          g = 1 - (1 - g * g * (3 - 2 * g)) ** 2.4;
          const c = cos((1 - g) * 1.5), s = sin((1 - g) * 1.5);
          x += (fig.x + start[a] * c - start[a + 1] * s - x) * (1 - g);
          y += (fig.y + start[a] * s + start[a + 1] * c - y) * (1 - g);
          light = (0.7 + 0.3 * g) * clamp01(gathered * 6);
        }
        light *= fig.light;
      } else {
        // the nearer a star, the faster it drifts
        const depth = start[a + 2], w = W + 40, h = H + 40;
        x = (start[a] * w + depth * (-5 * time - 24 * pointer.acrossX)) % w;
        y = (start[a + 1] * h + depth * (1.6 * time - 16 * pointer.acrossY - scroll)) % h;
        x = (x < 0 ? x + w : x) - 20;
        y = (y < 0 ? y + h : y) - 20;

        if (i >= skyCount) light = warping;
        light *= min(1, (time - born[i]) * 5);
        if (warping) {
          // outwards from the middle, the faster the further out and the nearer the star
          const rate = WARP_SPEED * warping * (0.4 + depth), out = exp(rate * dt);
          const rx = x - W / 2, ry = y - H / 2;
          x = W / 2 + rx * out;
          y = H / 2 + ry * out;
          start[a] += (rx * (out - 1)) / w;
          start[a + 1] += (ry * (out - 1)) / h;
          const tail = exp(-rate * 0.07), glow = light * fixed[f + 3] * warping * 1.6;
          streaks.set([x, y, glow, W / 2 + (x - W / 2) * tail, H / 2 + (y - H / 2) * tail, 0], i * 6);
          if (x < -20 || x > W + 20 || y < -20 || y > H + 20) {
            start[a] = random();
            start[a + 1] = random();
            born[i] = time;
          }
        }
      }

      let ox = spring[b], oy = spring[b + 1], vx = spring[b + 2], vy = spring[b + 3];
      give *= 0.55 + 0.9 * fixed[f];

      if (kick) {
        const rx = x + ox - fromX, ry = y + oy - fromY;
        const along = min(max(rx * dirX + ry * dirY, 0), moved);
        const nx = rx - dirX * along, ny = ry - dirY * along;
        const d2 = (nx * nx + ny * ny) / (REACH * REACH);
        if (d2 < 6) {
          const push = kick * give * exp(-d2);
          const side = ((ry * dirX - rx * dirY) / REACH) * 0.7; // spread to both sides of the path
          vx += (dirX - dirY * side) * push;
          vy += (dirY + dirX * side) * push;
        }
      }
      for (const wave of waves) {
        const rx = x - wave.x, ry = y - wave.y, r = max(sqrt(rx * rx + ry * ry), 1);
        if (r >= wave.before && r < wave.front) {
          const push = 420 * give * exp(-r / 260);
          vx += (rx / r) * push;
          vy += (ry / r) * push;
        }
        const ring = (r - wave.front) / 44;
        if (ring * ring < 6) light *= 1 + wave.glow * exp(-ring * ring);
      }

      const { stiffness, damping } = dust ? DUST : SKY;
      vx += (-stiffness * ox - damping * vx) * dt;
      vy += (-stiffness * oy - damping * vy) * dt;
      ox += vx * dt;
      oy += vy * dt;
      spring[b] = ox;
      spring[b + 1] = oy;
      spring[b + 2] = vx;
      spring[b + 3] = vy;

      // a little room, and a little light, around a resting pointer
      const px = x - pointer.x, py = y - pointer.y, d2 = px * px + py * py;
      // A quick flick can throw dust further than a small logo is wide, and it is gone
      // for a moment. So there it gives way less and less, never past LOGO_GIVE.
      const held = dust && !warping && !regather && figures[owner[i]].own ? LOGO_GIVE / (LOGO_GIVE + hypot(ox, oy)) : 1;
      x += ox * held;
      y += oy * held;
      if (d2 < REACH * REACH * 12) {
        const close = pointer.weight * exp(-d2 / (REACH * REACH * 2.4)), d = max(sqrt(d2), 1);
        const room = dust ? figures[owner[i]].give * 11 : 11;
        x += (px / d) * close * room;
        y += (py / d) * close * room;
        light *= 1 + 0.9 * close;
      }
      light *= 1 + min(sqrt(ox * ox + oy * oy) * 0.012, 0.5);

      // stars dim behind text so it stays readable
      if (!dust) {
        for (const q of quiet) {
          const gap = hypot(max(q.x0 - x, x - q.x1, 0), max(q.y0 - y, y - q.y1, 0));
          if (gap < 30) {
            const dim = q.light + (1 - q.light) * warping;
            light *= dim + (1 - dim) * (gap / 30);
          }
        }
      }

      live[a] = x;
      live[a + 1] = y;
      live[a + 2] = light;
    }
  }

  function frame(at: number) {
    cancelAnimationFrame(raf);
    if (still.matches) {
      // one finished picture, no motion
      for (const f of figures) {
        f.gatherAt = time - 100;
        f.light = 1;
      }
      pointer.on = false;
      pointer.weight = pointer.acrossX = pointer.acrossY = 0;
      simulate(0);
    } else {
      raf = requestAnimationFrame(frame);
      // Not every size change comes with a resize event: iOS can open a link from
      // another app in a small window and grow it silently. So look for ourselves.
      if (canvas.clientWidth !== W || canvas.clientHeight !== H || at - checked > 500) {
        checked = at;
        resize();
      }
      const dt = min(max((at - last) / 1000, 0), 0.04);
      last = at;
      time += dt;
      if (figures.some(f => f.leaving && f.light < 0.01)) {
        buildDust(); // drops the faded ones
        measure();   // new figures don't know their place yet
      }
      const before = performance.now();
      simulate(dt);
      // a machine that can't keep up gets less dust instead of a slow page
      cost += (performance.now() - before - cost) * 0.05;
      if (cost > BUDGET && total > SKY_MAX) {
        total = SKY_MAX + Math.floor((total - SKY_MAX) * 0.8);
        cost = 0;
      }
    }
    drawOwn();
    gl.uniform3f(uniforms.page, W, H, dpr);
    gl.uniform2f(uniforms.now, time, wake);
    gl.uniform1f(uniforms.ink, document.documentElement.dataset.theme === 'light' ? 0.12 : 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, live);
    gl.uniform1f(uniforms.streak, 0);
    gl.drawArrays(gl.POINTS, 0, warping ? SKY_MAX : skyCount);
    if (total > SKY_MAX) gl.drawArrays(gl.POINTS, SKY_MAX, total - SKY_MAX);
    if (warping) drawStreaks();
  }

  /** Moves a settled logo from the sky to its own canvas. The same dots as in VERT and FRAG. */
  function drawOwn() {
    figures.forEach((f, n) => {
      if (!f.own) return;
      const { own } = f, side = Math.round((Math.ceil(f.size) + 2 * ROOM) * dpr);
      if (own.canvas.width !== side) own.canvas.width = own.canvas.height = side;
      own.clearRect(0, 0, side, side);
      // flying in or out it needs the whole sky
      if (warping || regather || f.leaving || !f.el.isConnected || time - f.gatherAt < GATHER_TIME) return;
      // The dust may part, the letter as a whole stays put: a flick pushes every
      // speck the same way, so what they have in common is taken out.
      let dx = 0, dy = 0, count = 0;
      for (let i = SKY_MAX; i < total; i++) {
        if (owner[i] !== n) continue;
        dx += live[i * 3] - f.x - fixed[i * 8 + 4] * f.size;
        dy += live[i * 3 + 1] - f.y - fixed[i * 8 + 5] * f.size;
        count++;
      }
      const midX = f.ownX - f.x - dx / max(count, 1), midY = f.ownY - f.y - dy / max(count, 1);
      // Pressed: out in a flash, back within a second. By the clock and not by the
      // springs, because the press also loads a page, and that builds new dust.
      const since = (time - f.burst) / 0.14, blow = since < 9 ? since * exp(1 - since) : 0;
      own.fillStyle = '#fff';
      for (let i = SKY_MAX; i < total; i++) {
        if (owner[i] !== n) continue;
        const a = i * 3, b = i * 8, seed = fixed[b + 1], phase = fixed[b] * 6.2832;
        const hx = fixed[b + 4], hy = fixed[b + 5];
        let x = live[a] + midX + 0.6 * sin(time * 0.9 + phase);
        let y = live[a + 1] + midY + 0.6 * cos(time * 0.8 + phase * 1.7);
        let light = fixed[b + 3] * live[a + 2];
        if (blow) {
          const angle = Math.atan2(hy, hx) + 1.6 * (fixed[b] - 0.5), far = blow * (4 + 24 * seed * seed);
          x += cos(angle) * far;
          y += sin(angle) * far;
        }
        if (fixed[b + 6] > 1.5) {
          const life = (time * (0.05 + 0.07 * seed) + fixed[b]) % 1, r = max(hypot(hx, hy), 0.01);
          const far = life * fixed[b + 7] * (0.15 + 0.4 * seed);
          x += (hx / r + 0.4 * sin(life * 5 + phase)) * far;
          y += (hy / r + 0.4 * cos(life * 4 + phase)) * far;
          light *= 1.5 * sin(life * 3.1416);
        }
        const band = hx + hy * 0.35 - ((time % 8) * 0.9 - 1.4);
        light *= (1 + 1.3 * exp(-band * band * 30) + 0.5 * wake) * (0.88 + 0.12 * sin(time * 2.1 + phase * 5));
        const dots = fixed[b + 2] * dpr, faint = min(1, dots / 1.7);
        own.globalAlpha = clamp01(light * faint * faint);
        own.beginPath();
        own.arc(x * dpr, y * dpr, (max(dots, 1.7) + 1) * 0.35, 0, 6.2832); // as much light as the soft dot
        own.fill();
        live[a + 2] = 0; // not on the sky as well
      }
      if (f.tint > 0.01) {
        // colours only what is already drawn; the same cyan to green as the favicon
        const half = f.size / 2, colour = own.createLinearGradient(
          (f.ownX - half) * dpr, (f.ownY - half) * dpr, (f.ownX + half) * dpr, (f.ownY + half) * dpr);
        colour.addColorStop(0.1, '#8be9fd');
        colour.addColorStop(0.9, '#50fa7b');
        own.globalCompositeOperation = 'source-atop';
        own.globalAlpha = f.tint;
        own.fillStyle = colour;
        own.fillRect(0, 0, side, side);
        own.globalCompositeOperation = 'source-over';
      }
    });
  }

  function drawStreaks() {
    // same program, but every line end only has a place and a light of its own
    gl.bindBuffer(gl.ARRAY_BUFFER, streakBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, streaks, gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.disableVertexAttribArray(attributes.own);
    gl.disableVertexAttribArray(attributes.home);
    gl.vertexAttrib4f(attributes.own, 0, 0, 2, 1);
    gl.vertexAttrib4f(attributes.home, 0, 0, 0, 0);
    gl.uniform1f(uniforms.streak, 1);
    gl.drawArrays(gl.LINES, 0, SKY_MAX * 2);
    gl.enableVertexAttribArray(attributes.own);
    gl.enableVertexAttribArray(attributes.home);
    gl.bindBuffer(gl.ARRAY_BUFFER, liveBuffer);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  }

  /**
   * Light speed: the page fades, the figures fly apart, `travel` changes the
   * page, and everything gathers again. Resolves on arrival.
   */
  function warp(travel: () => Promise<unknown>) {
    warpAt = time;
    regather = travelling = true;
    document.documentElement.classList.add('warping');
    const landed = () => { travelling = false; };
    setTimeout(() => travel().then(landed, landed), 400); // once the old page has faded
    setTimeout(landed, 6000);                             // never get stuck out there
    for (let i = SKY_MAX; i < total; i++) {
      const x = live[i * 3] - W / 2, y = live[i * 3 + 1] - H / 2, r = max(hypot(x, y), 1);
      const speed = 500 + 1400 * random();
      spring[i * 4 + 2] += (x / r) * speed;
      spring[i * 4 + 3] += (y / r) * speed;
    }
    return new Promise<void>(resolve => { arrive = resolve; });
  }

  /** Call after every navigation: finds this page's figures and text. */
  function setPage() {
    wakeTo = 0;
    const here = new Map(findFigures().map(el => [el.dataset.figure!, el]));
    if (still.matches || [...here.keys()].some(key => !figures.some(f => f.key === key && !f.leaving))) {
      buildDust();
    } else {
      for (const f of figures) {
        const el = here.get(f.key);
        if (el) {
          f.el = el;
          f.own = ownCanvas(el);
          el.classList.add('is-dust');
        } else {
          f.leaving = true;
        }
      }
      for (let i = SKY_MAX; i < total; i++) {
        if (!figures[owner[i]].leaving) continue;
        spring[i * 4 + 2] += fixed[i * 8 + 4] * 900 * random();
        spring[i * 4 + 3] += fixed[i * 8 + 5] * 900 * random();
      }
    }
    measure();
  }

  if (!setupGl()) return null;
  resize();

  const move = (x: number, y: number) => {
    pointer.toX = x;
    pointer.toY = y;
    if (!pointer.on) {
      pointer.x = x;
      pointer.y = y;
    }
    pointer.on = true;
  };
  const leave = () => { pointer.on = false; };
  addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') return; // touchmove below keeps firing while the page scrolls
    move(e.clientX, e.clientY);
    wakeTo = e.target instanceof Element && e.target.closest('[data-wake]') ? 1 : 0;
  }, { passive: true });
  addEventListener('pointerdown', e => {
    move(e.clientX, e.clientY);
    for (const f of figures) if (f.own && over(f)) f.burst = time;
    rings = [{ x: e.clientX, y: e.clientY, at: time }, ...rings].slice(0, 3);
  }, { passive: true });
  addEventListener('touchmove', e => move(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  addEventListener('touchend', leave, { passive: true });
  addEventListener('touchcancel', leave, { passive: true });
  document.documentElement.addEventListener('pointerleave', leave);
  addEventListener('scroll', measure, { passive: true });
  addEventListener('resize', resize);
  // A new page brings its own <html> attributes. It has to come in hidden: hiding
  // it after the swap shows it, fades it out, and then in again on arrival.
  document.addEventListener('astro:before-swap', e => {
    if (regather) (e as Event & { newDocument: Document }).newDocument.documentElement.classList.add('warping');
  });
  still.addEventListener('change', () => frame(performance.now()));
  new MutationObserver(() => { if (still.matches) frame(performance.now()); })
    .observe(document.documentElement, { attributeFilter: ['data-theme'] });
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    cancelAnimationFrame(raf);
    for (const { el, own } of figures) {
      el.classList.remove('is-dust');
      own?.clearRect(0, 0, own.canvas.width, own.canvas.height);
    }
    warpAt = -1;
    warping = 0;
    regather = false;
    document.documentElement.classList.remove('warping');
    arrive();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    if (setupGl()) {
      for (const { el } of figures) el.classList.add('is-dust');
      resize();
      frame(performance.now());
    }
  });

  last = performance.now();
  frame(last);
  return { setPage, warp };
}
