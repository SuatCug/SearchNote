// AI asistanının çizdiği matematik şekilleri (fonksiyon grafiği / geometri).
// Model resim üretmez: draw_figure aracıyla bir "tarif" (JSON) verir; backend normalizeFigure ile doğrular ve
// eksik aralıkları hesaplar, web ve mobil layoutFigure ile aynı tarifi SVG çizim parçalarına çevirir.
// BU DOSYA ÜÇ YERDE AYNEN DURUR: proje4/backend/services/agent/figure.ts, proje4/frontend/src/lib/figure.ts,
// proje5/mobil-app/src/lib/figure.ts. Birinde değişiklik yaparsanız diğer ikisine de kopyalayın.
// Dışa bağımlılığı yoktur; ifadeler eval ile değil, aşağıdaki küçük ayrıştırıcıyla hesaplanır (güvenli).

export type Pt = [number, number];

export type FigureShape =
  | { type: 'point'; at: Pt; label?: string }
  | { type: 'segment'; from: Pt; to: Pt; label?: string; dashed?: boolean }
  | { type: 'line'; through: [Pt, Pt]; label?: string; dashed?: boolean }
  | { type: 'vector'; from: Pt; to: Pt; label?: string }
  | { type: 'polygon'; points: Pt[]; label?: string }
  | { type: 'circle'; center: Pt; radius: number; label?: string }
  | { type: 'angle'; at: Pt; from: Pt; to: Pt; label?: string; right?: boolean }
  | { type: 'text'; at: Pt; text: string };

export interface FigureFunction {
  expr: string;
  label?: string;
}

// Normalize edilmiş tarif: x / y aralıkları her zaman doludur.
export interface FigureSpec {
  kind: 'graph' | 'geometry';
  title?: string;
  x: [number, number];
  y: [number, number];
  axes: boolean;
  grid: boolean;
  functions: FigureFunction[];
  shapes: FigureShape[];
}

export class FigureError extends Error {}

// ---------- İfade ayrıştırıcı ----------
// Desteklenen: + - * / ^, parantez, örtük çarpma (2x, 3(x+1), (x+1)(x-1)), x değişkeni, pi / π / e,
// sin cos tan asin acos atan sinh cosh tanh sqrt cbrt abs ln log (10 tabanı) log2 exp floor ceil round sign min max.

type Fn = (x: number) => number;

const FUNCS1: Record<string, (v: number) => number> = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
  ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2, exp: Math.exp,
  floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign,
  cot: (v) => 1 / Math.tan(v), sec: (v) => 1 / Math.cos(v), csc: (v) => 1 / Math.sin(v),
};
const FUNCS2: Record<string, (a: number, b: number) => number> = { min: Math.min, max: Math.max };
const CONSTS: Record<string, number> = { pi: Math.PI, 'π': Math.PI, e: Math.E };

type Token = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

const tokenize = (src: string): Token[] => {
  const s = src.replace(/\*\*/g, '^').replace(/[×·]/g, '*').replace(/[−–]/g, '-').replace(/÷/g, '/');
  const tokens: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ') { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (num) { tokens.push({ t: 'num', v: Number(num[1]) }); i += num[1].length; continue; }
    const id = /^([a-zA-Zπ][a-zA-Z0-9]*)/.exec(s.slice(i));
    if (id) { tokens.push({ t: 'id', v: id[1].toLowerCase() }); i += id[1].length; continue; }
    if ('+-*/^(),'.includes(c)) { tokens.push({ t: 'op', v: c }); i++; continue; }
    throw new FigureError(`Unexpected character "${c}" in "${src}".`);
  }
  return tokens;
};

export const compileExpression = (src: string): Fn => {
  const tokens = tokenize(src);
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new FigureError(`Expected "${v}" in "${src}".`);
    pos++;
  };

  const expr = (): Fn => {
    if (++depth > 40) throw new FigureError(`"${src}" is nested too deeply.`);
    let left = term();
    while (isOp('+') || isOp('-')) {
      const op = tokens[pos++].v;
      const l = left, r = term();
      left = op === '+' ? (x) => l(x) + r(x) : (x) => l(x) - r(x);
    }
    depth--;
    return left;
  };
  // Örtük çarpma: sayı / isim / "(" ile başlayan bir sonraki çarpan.
  const startsFactor = () => {
    const t = peek();
    return !!t && (t.t === 'num' || t.t === 'id' || (t.t === 'op' && t.v === '('));
  };
  const term = (): Fn => {
    let left = unary();
    for (;;) {
      if (isOp('*') || isOp('/')) {
        const op = tokens[pos++].v;
        const l = left, r = unary();
        left = op === '*' ? (x) => l(x) * r(x) : (x) => l(x) / r(x);
      } else if (startsFactor()) {
        const l = left, r = power();
        left = (x) => l(x) * r(x);
      } else return left;
    }
  };
  const unary = (): Fn => {
    if (isOp('-')) { pos++; const f = unary(); return (x) => -f(x); }
    if (isOp('+')) { pos++; return unary(); }
    return power();
  };
  const power = (): Fn => {
    const base = atom();
    if (isOp('^')) {
      pos++;
      const exp = unary();
      return (x) => {
        const b = base(x), e = exp(x);
        // Negatif sayının tek paydalı kesirli kuvveti (ör. x^(1/3)) gerçek kök olarak hesaplanır.
        if (b < 0 && !Number.isInteger(e)) {
          const inv = 1 / e;
          if (Math.abs(inv - Math.round(inv)) < 1e-9 && Math.round(inv) % 2 !== 0) return -Math.pow(-b, e);
        }
        return Math.pow(b, e);
      };
    }
    return base;
  };
  const atom = (): Fn => {
    const t = tokens[pos++];
    if (!t) throw new FigureError(`"${src}" ends too early.`);
    if (t.t === 'num') { const v = t.v; return () => v; }
    if (t.t === 'op') {
      if (t.v === '(') { const f = expr(); expect(')'); return f; }
      throw new FigureError(`Unexpected "${t.v}" in "${src}".`);
    }
    const name = t.v;
    if (name === 'x') return (x) => x;
    if (name in CONSTS) { const v = CONSTS[name]; return () => v; }
    if (name in FUNCS1 || name in FUNCS2) {
      if (!isOp('(')) throw new FigureError(`Write ${name}(...) with parentheses in "${src}".`);
      pos++;
      const a = expr();
      if (name in FUNCS2) {
        expect(',');
        const b = expr();
        expect(')');
        const f = FUNCS2[name];
        return (x) => f(a(x), b(x));
      }
      expect(')');
      const f = FUNCS1[name];
      return (x) => f(a(x));
    }
    throw new FigureError(`Unknown name "${name}" in "${src}". Use x as the variable and explicit * between names (e.g. x*sin(x)).`);
  };

  if (!tokens.length) throw new FigureError('Empty expression.');
  const fn = expr();
  if (pos < tokens.length) throw new FigureError(`Unexpected "${String(tokens[pos].v)}" in "${src}".`);
  return fn;
};

// ---------- Doğrulama (backend) ----------
// Modelden gelen girdiye güvenilmez: tipler, sayılar ve uzunluklar kontrol edilir; hata mesajı modele döner ki düzeltsin.

const MAX_FUNCTIONS = 4;
const MAX_SHAPES = 40;
const MAX_ABS = 1e6;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Sayı ya da sabit ifade ("2*pi", "sqrt(3)/2"): trigonometri ve kök değerleri modelin elle yuvarlaması gerekmez.
const num = (v: unknown, what: string) => {
  let n = v;
  if (typeof v === 'string' && v.trim() && v.length <= 40) {
    try {
      const f = compileExpression(v);
      n = f(0) === f(1) ? f(0) : NaN; // x içeren ifade sayı değildir
    } catch { n = NaN; }
  }
  if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > MAX_ABS) throw new FigureError(`${what} must be a finite number.`);
  return n;
};
const pt = (v: unknown, what: string): Pt => {
  if (!Array.isArray(v) || v.length !== 2) throw new FigureError(`${what} must be [x, y].`);
  return [num(v[0], what), num(v[1], what)];
};
const text = (v: unknown, what: string, max = 40) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new FigureError(`${what} must be a string.`);
  const t = v.trim();
  if (t.length > max) throw new FigureError(`${what} must be at most ${max} characters.`);
  return t || undefined;
};
const range = (v: unknown, what: string): [number, number] | undefined => {
  if (v === undefined || v === null) return undefined;
  const [a, b] = pt(v, what);
  if (!(b - a > 1e-9)) throw new FigureError(`${what} must be [min, max] with min < max.`);
  return [a, b];
};

const shapeOf = (raw: unknown, i: number): FigureShape => {
  if (!isObj(raw)) throw new FigureError(`shapes[${i}] must be an object.`);
  const w = `shapes[${i}]`;
  const label = text(raw.label, `${w}.label`);
  const dashed = raw.dashed === true || undefined;
  switch (raw.type) {
    case 'point':
      return { type: 'point', at: pt(raw.at, `${w}.at`), label };
    case 'segment':
      return { type: 'segment', from: pt(raw.from, `${w}.from`), to: pt(raw.to, `${w}.to`), label, dashed };
    case 'vector':
      return { type: 'vector', from: pt(raw.from, `${w}.from`), to: pt(raw.to, `${w}.to`), label };
    case 'line': {
      if (!Array.isArray(raw.through) || raw.through.length !== 2) throw new FigureError(`${w}.through must be two points.`);
      const a = pt(raw.through[0], `${w}.through`), b = pt(raw.through[1], `${w}.through`);
      if (a[0] === b[0] && a[1] === b[1]) throw new FigureError(`${w}.through needs two different points.`);
      return { type: 'line', through: [a, b], label, dashed };
    }
    case 'polygon': {
      if (!Array.isArray(raw.points) || raw.points.length < 3 || raw.points.length > 12) throw new FigureError(`${w}.points must have 3-12 points.`);
      return { type: 'polygon', points: raw.points.map((p, j) => pt(p, `${w}.points[${j}]`)), label };
    }
    case 'circle': {
      const radius = num(raw.radius, `${w}.radius`);
      if (radius <= 0) throw new FigureError(`${w}.radius must be positive.`);
      return { type: 'circle', center: pt(raw.center, `${w}.center`), radius, label };
    }
    case 'angle':
      return { type: 'angle', at: pt(raw.at, `${w}.at`), from: pt(raw.from, `${w}.from`), to: pt(raw.to, `${w}.to`), label, right: raw.right === true || undefined };
    case 'text': {
      const t = text(raw.text, `${w}.text`, 60);
      if (!t) throw new FigureError(`${w}.text is required.`);
      return { type: 'text', at: pt(raw.at, `${w}.at`), text: t };
    }
    default:
      throw new FigureError(`${w}.type must be one of point, segment, line, vector, polygon, circle, angle, text.`);
  }
};

// Şeklin kapladığı noktalar (aralık hesabı için). Sonsuz doğru aralığa katılmaz.
const shapePoints = (s: FigureShape): Pt[] => {
  switch (s.type) {
    case 'point': case 'text': return [s.at];
    case 'segment': case 'vector': return [s.from, s.to];
    case 'line': return [];
    case 'polygon': return s.points;
    case 'circle': return [[s.center[0] - s.radius, s.center[1] - s.radius], [s.center[0] + s.radius, s.center[1] + s.radius]];
    case 'angle': return [s.at];
  }
};

const pad = ([a, b]: [number, number], ratio: number): [number, number] => {
  const p = (b - a) * ratio;
  return [a - p, b + p];
};

const SAMPLES = 400;

export const normalizeFigure = (input: unknown): FigureSpec => {
  if (!isObj(input)) throw new FigureError('The figure must be an object.');
  const kind = input.kind === 'geometry' ? 'geometry' : input.kind === 'graph' ? 'graph' : null;
  if (!kind) throw new FigureError('kind must be "graph" or "geometry".');
  const title = text(input.title, 'title', 80);

  const rawFns = input.functions ?? [];
  if (!Array.isArray(rawFns) || rawFns.length > MAX_FUNCTIONS) throw new FigureError(`functions must be a list of at most ${MAX_FUNCTIONS}.`);
  const functions: FigureFunction[] = rawFns.map((f, i) => {
    const raw = typeof f === 'string' ? { expr: f } : f;
    if (!isObj(raw)) throw new FigureError(`functions[${i}] must be an object.`);
    const expr = text(raw.expr, `functions[${i}].expr`, 120);
    if (!expr) throw new FigureError(`functions[${i}].expr is required.`);
    compileExpression(expr); // sözdizimi hatası burada modele döner
    return { expr, label: text(raw.label, `functions[${i}].label`) };
  });

  const rawShapes = input.shapes ?? [];
  if (!Array.isArray(rawShapes) || rawShapes.length > MAX_SHAPES) throw new FigureError(`shapes must be a list of at most ${MAX_SHAPES}.`);
  const shapes = rawShapes.map(shapeOf);
  if (!functions.length && !shapes.length) throw new FigureError('The figure is empty: add functions or shapes.');

  const pts = shapes.flatMap(shapePoints);
  let x = range(input.x_range, 'x_range');
  if (!x) {
    if (functions.length && kind === 'graph') {
      // İşaretli noktalar ortada kalır (ör. kökler / tepe noktası); nokta yoksa [-5, 5].
      const xs = pts.map((p) => p[0]);
      if (xs.length) {
        const lo = Math.min(...xs), hi = Math.max(...xs);
        const half = Math.max(3, hi - lo);
        x = [(lo + hi) / 2 - half, (lo + hi) / 2 + half];
      } else x = [-5, 5];
    } else if (pts.length) {
      x = pad([Math.min(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[0]))], 0.12);
    } else x = [-10, 10];
    if (!(x[1] - x[0] > 1e-9)) x = [x[0] - 1, x[1] + 1];
  }

  let y = range(input.y_range, 'y_range');
  if (!y) {
    const ys = pts.map((p) => p[1]);
    // Fonksiyon değerleri örneklenir; asimptot sıçramaları (tan, 1/x) aralığı bozmasın diye uçlar kırpılır.
    const values: number[] = [];
    for (const f of functions) {
      const fn = compileExpression(f.expr);
      for (let i = 0; i <= SAMPLES; i++) {
        const v = fn(x[0] + ((x[1] - x[0]) * i) / SAMPLES);
        if (Number.isFinite(v)) values.push(v);
      }
    }
    if (values.length) {
      values.sort((a, b) => a - b);
      const q = (p: number) => values[Math.min(values.length - 1, Math.max(0, Math.round(p * (values.length - 1))))];
      ys.push(q(0.03), q(0.97));
    }
    if (ys.length) {
      let lo = Math.min(...ys), hi = Math.max(...ys);
      if (kind === 'graph') { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
      if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
      y = pad([lo, hi], kind === 'graph' ? 0.1 : 0.12);
    } else y = [-10, 10];
  }

  return {
    kind,
    ...(title && { title }),
    x,
    y,
    axes: typeof input.axes === 'boolean' ? input.axes : kind === 'graph',
    grid: typeof input.grid === 'boolean' ? input.grid : kind === 'graph',
    functions,
    shapes,
  };
};

// ---------- Yerleşim (web + mobil) ----------
// Tarifi piksel koordinatlı çizim parçalarına çevirir; web <svg>, mobil react-native-svg ile aynı parçaları çizer.

export type FigurePrim =
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; width: number; dashed?: boolean; clip?: boolean }
  | { k: 'path'; d: string; color: string; width: number; fill?: string; dashed?: boolean; clip?: boolean }
  | { k: 'circle'; cx: number; cy: number; r: number; color: string; width: number; fill?: string; clip?: boolean }
  | { k: 'ellipse'; cx: number; cy: number; rx: number; ry: number; color: string; width: number; fill?: string; clip?: boolean }
  | { k: 'text'; x: number; y: number; text: string; color: string; size: number; anchor: 'start' | 'middle' | 'end'; bold?: boolean };

export interface FigureLayout {
  width: number;
  height: number;
  prims: FigurePrim[];
}

export const FIGURE_COLORS = ['#365188', '#e11d48', '#059669', '#d97706'];
const INK = '#2d436f';
const GRID = '#e5e7eb';
const AXIS = '#6b7280';
const LABEL = '#374151';
const FILL = 'rgba(54, 81, 136, 0.08)';

const niceStep = (span: number, target: number) => {
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
};
const fmt = (v: number) => {
  const r = Math.round(v * 1e6) / 1e6;
  return String(Math.abs(r) < 1e-9 ? 0 : r).replace('-', '−');
};
const textWidth = (s: string, size: number) => s.length * size * 0.58;
const n1 = (v: number) => Math.round(v * 10) / 10;

export const layoutFigure = (spec: FigureSpec, width: number): FigureLayout => {
  const W = Math.max(120, width);
  let [x0, x1] = spec.x;
  let [y0, y1] = spec.y;
  let H: number;
  if (spec.kind === 'geometry') {
    // Geometride ölçek eşit (çember yuvarlak, açılar doğru); kısa kenar genişletilir.
    H = Math.min(Math.max((W * (y1 - y0)) / (x1 - x0), W * 0.5), W * 1.1);
    const scale = Math.max((x1 - x0) / W, (y1 - y0) / H);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    x0 = cx - (scale * W) / 2; x1 = cx + (scale * W) / 2;
    y0 = cy - (scale * H) / 2; y1 = cy + (scale * H) / 2;
  } else {
    H = Math.min(W * 0.72, 380);
  }
  H = Math.round(H);
  const sx = (x: number) => ((x - x0) / (x1 - x0)) * W;
  const sy = (y: number) => H - ((y - y0) / (y1 - y0)) * H;
  const P = (p: Pt): Pt => [sx(p[0]), sy(p[1])];
  const prims: FigurePrim[] = [];
  const size = 11;

  // Izgara ve eksenler
  const xStep = niceStep(x1 - x0, Math.max(3, Math.round(W / 70)));
  const yStep = niceStep(y1 - y0, Math.max(3, Math.round(H / 55)));
  const xTicks: number[] = [];
  for (let v = Math.ceil(x0 / xStep) * xStep; v <= x1 + 1e-9; v += xStep) xTicks.push(v);
  const yTicks: number[] = [];
  for (let v = Math.ceil(y0 / yStep) * yStep; v <= y1 + 1e-9; v += yStep) yTicks.push(v);
  if (spec.grid) {
    for (const v of xTicks) prims.push({ k: 'line', x1: n1(sx(v)), y1: 0, x2: n1(sx(v)), y2: H, color: GRID, width: 1 });
    for (const v of yTicks) prims.push({ k: 'line', x1: 0, y1: n1(sy(v)), x2: W, y2: n1(sy(v)), color: GRID, width: 1 });
  }
  if (spec.axes) {
    const ax = Math.min(Math.max(sx(0), 0.5), W - 0.5);
    const ay = Math.min(Math.max(sy(0), 0.5), H - 0.5);
    prims.push({ k: 'line', x1: 0, y1: n1(ay), x2: W, y2: n1(ay), color: AXIS, width: 1.2 });
    prims.push({ k: 'line', x1: n1(ax), y1: 0, x2: n1(ax), y2: H, color: AXIS, width: 1.2 });
    const below = ay + 4 + size <= H;
    for (const v of xTicks) {
      if (Math.abs(v) < xStep / 2) continue;
      const px = sx(v);
      const label = fmt(v);
      if (px - textWidth(label, size) / 2 < 0 || px + textWidth(label, size) / 2 > W) continue;
      prims.push({ k: 'line', x1: n1(px), y1: n1(ay - 3), x2: n1(px), y2: n1(ay + 3), color: AXIS, width: 1 });
      prims.push({ k: 'text', x: n1(px), y: n1(below ? ay + 4 + size : ay - 6), text: label, color: AXIS, size, anchor: 'middle' });
    }
    for (const v of yTicks) {
      if (Math.abs(v) < yStep / 2) continue;
      const py = sy(v);
      if (py - size < 0 || py + 4 > H) continue;
      const label = fmt(v);
      const left = ax - 6 - textWidth(label, size) >= 0;
      prims.push({ k: 'line', x1: n1(ax - 3), y1: n1(py), x2: n1(ax + 3), y2: n1(py), color: AXIS, width: 1 });
      prims.push({ k: 'text', x: n1(left ? ax - 6 : ax + 6), y: n1(py + 4), text: label, color: AXIS, size, anchor: left ? 'end' : 'start' });
    }
    if (sx(0) > 0 && sx(0) < W && sy(0) > 0 && sy(0) < H && below && ax - 6 - textWidth('0', size) >= 0) {
      prims.push({ k: 'text', x: n1(ax - 5), y: n1(ay + 4 + size), text: '0', color: AXIS, size, anchor: 'end' });
    }
  }

  // Fonksiyonlar: tanımsız ya da sıçrayan (asimptot) yerlerde çizgi kesilir.
  const span = y1 - y0;
  spec.functions.forEach((f, i) => {
    let fn: Fn;
    try { fn = compileExpression(f.expr); } catch { return; }
    const n = Math.max(200, Math.round(W * 1.5));
    let d = '';
    let prev: number | null = null;
    for (let j = 0; j <= n; j++) {
      const x = x0 + ((x1 - x0) * j) / n;
      const v = fn(x);
      const ok = Number.isFinite(v) && v > y0 - 4 * span && v < y1 + 4 * span;
      if (!ok || (prev !== null && Math.abs(v - prev) > 2 * span)) {
        prev = ok ? v : null;
        if (ok) d += `M${n1(sx(x))} ${n1(sy(v))}`;
        continue;
      }
      d += `${prev === null ? 'M' : 'L'}${n1(sx(x))} ${n1(sy(v))}`;
      prev = v;
    }
    if (d) prims.push({ k: 'path', d, color: FIGURE_COLORS[i % FIGURE_COLORS.length], width: 2.2, clip: true });
  });

  // Şekiller
  // Tüm yazılar çerçevenin içinde tutulur (kenara yakın yazının ilk / son harfleri kesilmesin); çerçeveden
  // geniş yazı küçültülür. Genişlik tahminidir: kalın ve Türkçe harfler için pay bırakılır.
  const label = (x: number, y: number, t: string, anchor: 'start' | 'middle' | 'end' = 'start', color = INK, bold = true) => {
    let fs = 12;
    let tw = textWidth(t, fs) * (bold ? 1.1 : 1.04);
    if (tw > W - 8) {
      fs = Math.max(8, (fs * (W - 8)) / tw);
      tw = textWidth(t, fs) * (bold ? 1.1 : 1.04);
    }
    let lx = x;
    if (anchor === 'start') lx = Math.min(Math.max(lx, 4), W - tw - 4);
    else if (anchor === 'middle') lx = Math.min(Math.max(lx, tw / 2 + 4), W - tw / 2 - 4);
    else lx = Math.min(Math.max(lx, tw + 4), W - 4);
    prims.push({ k: 'text', x: n1(lx), y: n1(Math.min(Math.max(y, fs + 2), H - 3)), text: t, color, size: n1(fs), anchor, bold });
  };
  // Bir doğru parçasının ortasına, dik yönde kayık etiket.
  const sideLabel = (a: Pt, b: Pt, t: string) => {
    const [ax, ay] = P(a), [bx, by] = P(b);
    const len = Math.hypot(bx - ax, by - ay) || 1;
    let nx = -(by - ay) / len, ny = (bx - ax) / len;
    if (ny > 0) { nx = -nx; ny = -ny; } // etiket üst tarafa
    label((ax + bx) / 2 + nx * 12, (ay + by) / 2 + ny * 12 + 4, t, 'middle');
  };
  const pointDots: FigurePrim[] = [];
  // Nokta etiketi yönü: geometride şeklin ortasından dışarı (köşe harfleri şeklin içine düşmesin); grafikte
  // sağ üst, x ekseninin altındaki noktalarda sağ alt (eksen sayılarıyla çakışmasın).
  const allPts = spec.shapes.flatMap(shapePoints).map(P);
  const centre: Pt = allPts.length
    ? [allPts.reduce((a, p) => a + p[0], 0) / allPts.length, allPts.reduce((a, p) => a + p[1], 0) / allPts.length]
    : [W / 2, H / 2];
  const pointLabel = (px: number, py: number, t: string) => {
    if (spec.kind === 'geometry') {
      let dx = px - centre[0], dy = py - centre[1];
      const len = Math.hypot(dx, dy);
      if (len < 1) { dx = 0.7; dy = -0.7; } else { dx /= len; dy /= len; }
      const anchor = dx > 0.35 ? 'start' : dx < -0.35 ? 'end' : 'middle';
      label(px + dx * 11, py + dy * 11 + 4 + (dy > 0.35 ? 4 : 0), t, anchor);
    } else if (spec.axes && py > sy(0) + 1) {
      label(px + 6, py + 16, t);
    } else {
      label(px + 6, py - 7, t);
    }
  };

  for (const s of spec.shapes) {
    switch (s.type) {
      case 'segment': {
        const [ax, ay] = P(s.from), [bx, by] = P(s.to);
        prims.push({ k: 'line', x1: n1(ax), y1: n1(ay), x2: n1(bx), y2: n1(by), color: INK, width: 2, dashed: s.dashed, clip: true });
        if (s.label) sideLabel(s.from, s.to, s.label);
        break;
      }
      case 'line': {
        const [a, b] = s.through.map(P);
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const ext = (Math.hypot(W, H) * 2) / len;
        prims.push({
          k: 'line',
          x1: n1(a[0] - (b[0] - a[0]) * ext), y1: n1(a[1] - (b[1] - a[1]) * ext),
          x2: n1(a[0] + (b[0] - a[0]) * ext), y2: n1(a[1] + (b[1] - a[1]) * ext),
          color: INK, width: 1.6, dashed: s.dashed, clip: true,
        });
        if (s.label) sideLabel(s.through[0], s.through[1], s.label);
        break;
      }
      case 'vector': {
        const [ax, ay] = P(s.from), [bx, by] = P(s.to);
        const len = Math.hypot(bx - ax, by - ay) || 1;
        const ux = (bx - ax) / len, uy = (by - ay) / len;
        const head = Math.min(10, len * 0.4);
        const hx = bx - ux * head, hy = by - uy * head;
        prims.push({ k: 'line', x1: n1(ax), y1: n1(ay), x2: n1(hx), y2: n1(hy), color: INK, width: 2, clip: true });
        prims.push({
          k: 'path',
          d: `M${n1(bx)} ${n1(by)}L${n1(hx - uy * head * 0.5)} ${n1(hy + ux * head * 0.5)}L${n1(hx + uy * head * 0.5)} ${n1(hy - ux * head * 0.5)}Z`,
          color: INK, width: 1, fill: INK, clip: true,
        });
        if (s.label) sideLabel(s.from, s.to, s.label);
        break;
      }
      case 'polygon': {
        const d = s.points.map((p, j) => `${j ? 'L' : 'M'}${n1(sx(p[0]))} ${n1(sy(p[1]))}`).join('') + 'Z';
        prims.push({ k: 'path', d, color: INK, width: 2, fill: FILL, clip: true });
        if (s.label) {
          const cx = s.points.reduce((a, p) => a + p[0], 0) / s.points.length;
          const cy = s.points.reduce((a, p) => a + p[1], 0) / s.points.length;
          label(sx(cx), sy(cy) + 4, s.label, 'middle');
        }
        break;
      }
      case 'circle': {
        const rx = (s.radius / (x1 - x0)) * W, ry = (s.radius / (y1 - y0)) * H;
        const [cx, cy] = P(s.center);
        prims.push({ k: 'ellipse', cx: n1(cx), cy: n1(cy), rx: n1(rx), ry: n1(ry), color: INK, width: 2, fill: FILL, clip: true });
        if (s.label) label(cx + rx * 0.72 + 4, cy - ry * 0.72 - 4, s.label);
        break;
      }
      case 'angle': {
        const [ax, ay] = P(s.at), [bx, by] = P(s.from), [cx, cy] = P(s.to);
        const a1 = Math.atan2(by - ay, bx - ax), a2 = Math.atan2(cy - ay, cx - ax);
        let sweep = a2 - a1;
        while (sweep <= -Math.PI) sweep += 2 * Math.PI;
        while (sweep > Math.PI) sweep -= 2 * Math.PI;
        const r = 20;
        const mid = a1 + sweep / 2;
        if (s.right) {
          const u: Pt = [Math.cos(a1) * 12, Math.sin(a1) * 12], v: Pt = [Math.cos(a2) * 12, Math.sin(a2) * 12];
          prims.push({ k: 'path', d: `M${n1(ax + u[0])} ${n1(ay + u[1])}L${n1(ax + u[0] + v[0])} ${n1(ay + u[1] + v[1])}L${n1(ax + v[0])} ${n1(ay + v[1])}`, color: FIGURE_COLORS[1], width: 1.6 });
        } else {
          const p1: Pt = [ax + Math.cos(a1) * r, ay + Math.sin(a1) * r], p2: Pt = [ax + Math.cos(a2) * r, ay + Math.sin(a2) * r];
          prims.push({ k: 'path', d: `M${n1(p1[0])} ${n1(p1[1])}A${r} ${r} 0 0 ${sweep > 0 ? 1 : 0} ${n1(p2[0])} ${n1(p2[1])}`, color: FIGURE_COLORS[1], width: 1.6 });
        }
        // Dar açıda etiket kenarlara değmesin diye açıortay boyunca daha uzağa konur.
        const dist = Math.min(60, Math.max(r + 14, 14 / Math.max(Math.sin(Math.abs(sweep) / 2), 0.01)));
        if (s.label) label(ax + Math.cos(mid) * dist, ay + Math.sin(mid) * dist + 4, s.label, 'middle', FIGURE_COLORS[1]);
        break;
      }
      case 'point': {
        const [px, py] = P(s.at);
        pointDots.push({ k: 'circle', cx: n1(px), cy: n1(py), r: 3.5, color: '#ffffff', width: 1.5, fill: INK, clip: true });
        if (s.label) pointLabel(px, py, s.label);
        break;
      }
      case 'text': {
        const [px, py] = P(s.at);
        label(px, py + 4, s.text, 'middle', LABEL, false);
        break;
      }
    }
  }
  prims.push(...pointDots); // noktalar en üstte

  // Fonksiyon etiketleri: sol üstte renkli açıklama.
  let ly = 16;
  spec.functions.forEach((f, i) => {
    if (!f.label) return;
    const color = FIGURE_COLORS[i % FIGURE_COLORS.length];
    prims.push({ k: 'line', x1: 8, y1: ly - 4, x2: 22, y2: ly - 4, color, width: 2.5 });
    prims.push({ k: 'text', x: 27, y: ly, text: f.label, color, size: 12, anchor: 'start', bold: true });
    ly += 17;
  });

  return { width: W, height: H, prims };
};
