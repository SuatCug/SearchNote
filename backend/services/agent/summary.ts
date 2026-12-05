import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { FigureError, layoutFigure, normalizeFigure, type FigurePrim, type FigureSpec } from './figure.ts';

// AI asistanının konu özeti (create_summary aracı): modelden gelen girdinin doğrulanması ve PDF'e dönüştürülmesi.
// PDF pdfkit ile sunucuda üretilir (web ve mobil sadece indirir); Türkçe harfler için DejaVu yazı tipi gömülür.
// Bölüm şekilleri figure.ts'deki layoutFigure ile aynı parçalara çevrilip çizilir (uygulamadaki çizimle aynı).

export interface SummarySection {
  heading: string;
  paragraphs?: string[];
  bullets?: string[];
  figure?: FigureSpec;
}

export interface SummarySource {
  noteId: string;
  title: string;
  pages: number[];
}

export interface SummaryContent {
  title: string;
  sections: SummarySection[];
  fromNotes: boolean;
  sources?: SummarySource[];
}

export class SummaryInputError extends Error {}

const MIN_SECTIONS = 2;
const MAX_SECTIONS = 8;
const MAX_BULLETS = 10;
const MAX_FIGURES = 2;
const MAX_TOTAL_CHARS = 12000;

// Metin temizliği: [n] atıfları toplanır ve metinden çıkarılır; markdown kalın / başlık işaretleri silinir.
const CITE = /[ \t]*\[(\d{1,2})\]/g;
const clean = (text: string, cited: Set<number>) => {
  for (const m of text.matchAll(CITE)) cited.add(Number(m[1]));
  return text
    .replace(CITE, '')
    .replace(/\*\*|__/g, '')
    .replace(/^#+\s*/gm, '')
    .trim();
};

const str = (v: unknown, what: string, max: number) => {
  if (typeof v !== 'string' || !v.trim()) throw new SummaryInputError(`${what} is required.`);
  const t = v.trim();
  if (t.length > max) throw new SummaryInputError(`${what} must be at most ${max} characters.`);
  return t;
};

// Modelden gelen girdi: { title, sections: [{ heading, text?, bullets?, figure? }] }.
// Dönen cited: metinde atıf yapılan kaynak numaraları (notlardan yazıldıysa).
export const normalizeSummary = (input: Record<string, unknown>) => {
  const cited = new Set<number>();
  const title = clean(str(input.title, 'title', 120), cited);
  const raw = input.sections;
  if (!Array.isArray(raw) || raw.length < MIN_SECTIONS || raw.length > MAX_SECTIONS) {
    throw new SummaryInputError(`sections must have ${MIN_SECTIONS}-${MAX_SECTIONS} sections.`);
  }
  let figures = 0;
  let total = 0;
  const sections: SummarySection[] = raw.map((s, i) => {
    const w = `sections[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new SummaryInputError(`${w} must be an object.`);
    const sec = s as Record<string, unknown>;
    const heading = clean(str(sec.heading, `${w}.heading`, 100), cited);
    const paragraphs =
      typeof sec.text === 'string' && sec.text.trim()
        ? clean(str(sec.text, `${w}.text`, 2000), cited)
            .split(/\n\s*\n/)
            .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
            .filter(Boolean)
        : [];
    let bullets: string[] = [];
    if (sec.bullets !== undefined && sec.bullets !== null) {
      if (!Array.isArray(sec.bullets) || sec.bullets.length > MAX_BULLETS) throw new SummaryInputError(`${w}.bullets must be a list of at most ${MAX_BULLETS}.`);
      bullets = sec.bullets.map((b, j) => clean(str(b, `${w}.bullets[${j}]`, 300), cited).replace(/^[-•*]\s*/, ''));
    }
    let figure: FigureSpec | undefined;
    if (sec.figure !== undefined && sec.figure !== null) {
      if (++figures > MAX_FIGURES) throw new SummaryInputError(`At most ${MAX_FIGURES} figures per summary.`);
      try {
        figure = normalizeFigure(sec.figure);
      } catch (error) {
        if (error instanceof FigureError) throw new SummaryInputError(`${w}.figure: ${error.message}`);
        throw error;
      }
    }
    if (!paragraphs.length && !bullets.length && !figure) throw new SummaryInputError(`${w} needs text, bullets or a figure.`);
    total += heading.length + paragraphs.join('').length + bullets.join('').length;
    return { heading, ...(paragraphs.length && { paragraphs }), ...(bullets.length && { bullets }), ...(figure && { figure }) };
  });
  if (total > MAX_TOTAL_CHARS) throw new SummaryInputError(`The summary is too long (${total} characters, at most ${MAX_TOTAL_CHARS}). Make it shorter.`);
  return { title, sections, cited };
};

// ---------- PDF ----------

const FONT_DIR = fileURLToPath(new URL('../../node_modules/dejavu-fonts-ttf/ttf/', import.meta.url));
const NAVY_900 = '#1e3050';
const NAVY_700 = '#2d436f';
const TEXT = '#1f2937';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';

// "rgba(r, g, b, a)" → pdfkit renk + saydamlık (pdfkit rgba okumaz).
const paint = (color: string): [string | [number, number, number], number] => {
  const m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(color);
  return m ? [[Number(m[1]), Number(m[2]), Number(m[3])], Number(m[4])] : [color, 1];
};

const drawPrim = (doc: PDFKit.PDFDocument, p: FigurePrim) => {
  if (p.k === 'text') {
    doc.font(p.bold ? 'Bold' : 'Regular').fontSize(p.size);
    const w = doc.widthOfString(p.text);
    const x = p.anchor === 'middle' ? p.x - w / 2 : p.anchor === 'end' ? p.x - w : p.x;
    // SVG'de y yazının taban çizgisi, pdfkit'te üst kenarı.
    doc.fillColor(p.color).fillOpacity(1).text(p.text, x, p.y - p.size * 0.82, { lineBreak: false });
    return;
  }
  doc.lineWidth(p.width).strokeColor(p.color).strokeOpacity(1);
  if ('dashed' in p && p.dashed) doc.dash(6, { space: 4 });
  if (p.k === 'line') doc.moveTo(p.x1, p.y1).lineTo(p.x2, p.y2);
  else if (p.k === 'path') doc.path(p.d);
  else if (p.k === 'circle') doc.circle(p.cx, p.cy, p.r);
  else doc.ellipse(p.cx, p.cy, p.rx, p.ry);
  const fill = 'fill' in p ? p.fill : undefined;
  if (fill) {
    const [color, opacity] = paint(fill);
    doc.fillColor(color).fillOpacity(opacity).fillAndStroke();
  } else doc.stroke();
  doc.undash();
};

// Geometri şekilleri dar tutulur (eşit ölçekte uzun şekiller sayfayı kaplamasın).
const figureLayout = (spec: FigureSpec, contentWidth: number) => layoutFigure(spec, Math.min(contentWidth, spec.kind === 'geometry' ? 300 : 380));

const drawFigure = (doc: PDFKit.PDFDocument, spec: FigureSpec, left: number, contentWidth: number, bottom: number) => {
  const layout = figureLayout(spec, contentWidth);
  const titleH = spec.title ? 16 : 0;
  if (doc.y + layout.height + titleH + 8 > bottom) doc.addPage();
  const x0 = left + (contentWidth - layout.width) / 2;
  let y0 = doc.y + 4;
  if (spec.title) {
    doc.font('Bold').fontSize(10).fillColor(TEXT).fillOpacity(1).text(spec.title, left, y0, { width: contentWidth, align: 'center' });
    y0 += titleH;
  }
  doc.save();
  doc.translate(x0, y0);
  for (const p of layout.prims) if (p.k !== 'text' && !p.clip) drawPrim(doc, p);
  doc.save();
  doc.rect(0, 0, layout.width, layout.height).clip();
  for (const p of layout.prims) if ('clip' in p && p.clip) drawPrim(doc, p);
  doc.restore();
  for (const p of layout.prims) if (p.k === 'text') drawPrim(doc, p);
  doc.restore();
  doc.x = left;
  doc.y = y0 + layout.height + 12;
};

export const renderSummaryPdf = (summary: SummaryContent & { createdAt?: Date }): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const margin = 56;
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: margin, bottom: 64, left: margin, right: margin },
      bufferPages: true,
      info: { Title: summary.title, Author: 'SearchNote study assistant' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.registerFont('Regular', `${FONT_DIR}DejaVuSans.ttf`);
    doc.registerFont('Bold', `${FONT_DIR}DejaVuSans-Bold.ttf`);
    doc.registerFont('Italic', `${FONT_DIR}DejaVuSans-Oblique.ttf`);

    const left = margin;
    const width = doc.page.width - margin * 2;
    const bottom = doc.page.height - 64;
    const ensure = (h: number) => {
      if (doc.y + h > bottom) doc.addPage();
    };

    // Başlık
    doc.font('Bold').fontSize(9).fillColor(MUTED).text('SEARCHNOTE · STUDY SUMMARY', left, margin, { characterSpacing: 0.6 });
    doc.moveDown(0.4);
    doc.font('Bold').fontSize(20).fillColor(NAVY_900).text(summary.title, { width });
    doc.moveDown(0.3);
    const date = (summary.createdAt ?? new Date()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    doc
      .font('Regular')
      .fontSize(9)
      .fillColor(MUTED)
      .text(`${date} · ${summary.fromNotes ? 'Based on your notes' : 'Written by the AI from general knowledge, not from your notes'}`, { width });
    doc.moveDown(0.6);
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(1).strokeColor(RULE).stroke();
    doc.moveDown(0.8);

    for (const section of summary.sections) {
      // Başlık ilk içeriğiyle aynı sayfada kalsın (yalnız şekilden oluşan bölümde şeklin yüksekliği kadar yer).
      const onlyFigure = section.figure && !section.paragraphs?.length && !section.bullets?.length;
      ensure(onlyFigure ? figureLayout(section.figure!, width).height + 60 : 60);
      doc.font('Bold').fontSize(13).fillColor(NAVY_700).text(section.heading, left, doc.y, { width });
      doc.moveDown(0.35);
      for (const p of section.paragraphs ?? []) {
        ensure(30);
        doc.font('Regular').fontSize(10.5).fillColor(TEXT).text(p, left, doc.y, { width, lineGap: 2.5 });
        doc.moveDown(0.5);
      }
      for (const b of section.bullets ?? []) {
        ensure(28);
        const y = doc.y;
        doc.font('Bold').fontSize(10.5).fillColor(NAVY_700).text('•', left + 2, y, { lineBreak: false });
        doc.font('Regular').fontSize(10.5).fillColor(TEXT).text(b, left + 16, y, { width: width - 16, lineGap: 2.5 });
        doc.moveDown(0.25);
      }
      if (section.figure) drawFigure(doc, section.figure, left, width, bottom);
      doc.moveDown(0.7);
    }

    if (summary.fromNotes && summary.sources?.length) {
      ensure(50);
      doc.font('Bold').fontSize(11).fillColor(NAVY_700).text('Sources', left, doc.y, { width });
      doc.moveDown(0.3);
      for (const s of summary.sources) {
        ensure(20);
        const pages = s.pages.length ? ` — ${s.pages.length > 1 ? 'pages' : 'page'} ${s.pages.join(', ')}` : '';
        doc.font('Regular').fontSize(9.5).fillColor(TEXT).text(`• ${s.title}${pages}`, left, doc.y, { width });
      }
    }

    // Alt bilgi: her sayfada sayfa numarası ve kaynak notu (alt boşluğa yazarken yeni sayfa açılmasın diye
    // alt kenar geçici olarak sıfırlanır).
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const old = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footer = summary.fromNotes ? 'Summary written by the AI from your notes.' : 'Summary written by the AI. Check important facts.';
      doc.font('Regular').fontSize(8).fillColor(MUTED);
      doc.text(footer, left, doc.page.height - 40, { width: width - 60, lineBreak: false });
      doc.text(`${i + 1} / ${range.count}`, left + width - 60, doc.page.height - 40, { width: 60, align: 'right', lineBreak: false });
      doc.page.margins.bottom = old;
    }
    doc.end();
  });
