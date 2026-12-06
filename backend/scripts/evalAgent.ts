// AI asistanı değerlendirmesi (evaluation): scripts/agent-eval-cases.json'daki istekleri asistana gerçek modelle
// sorar ve her cevabı kurallarla puanlar (LLM hakemi yok): doğru araç(lar) seçildi mi, istenmeyen araç çağrıldı mı,
// doğru kart çıktı mı, içerik cevabında [n] atfı var mı, öğrencinin dilinde mi, sohbete quiz sorusu yazılmış mı,
// öğrenciden dosya / PDF istenmiş mi. Sohbet kaydedilmez, kota düşmez; sadece model çağrıları ücretlidir
// (Haiku ile 20 vaka ≈ birkaç sent). Prompt, araç açıklaması ya da model değişikliğinden önce ve sonra çalıştırın.
//
// Kullanım: npm run eval:agent                     (hepsi)
//           npm run eval:agent -- quiz analysis     (id'si bu kelimeleri içeren vakalar)
// Ortam: EVAL_USER_EMAIL (varsayılan demo1@demo.notehub.dev) — vakalar bu kullanıcının görebildiği notlara göre yazıldı.
import '../config/env.ts';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import connectDB from '../config/db.ts';
import { AssistantMemory, User } from '../models/index.ts';
import { isMock } from '../services/ai.service.ts';
import { runAgent, type HistoryMessage } from '../services/agent/agent.service.ts';

interface EvalCase {
  id: string;
  message: string;
  history?: HistoryMessage[];
  tools?: string[];
  anyOf?: string[];
  forbid?: string[];
  noTools?: boolean;
  card?: 'study' | 'knowledge' | 'figure' | 'quiz' | 'summary' | 'none';
  studyKind?: 'quiz' | 'note-quiz' | 'flashcards';
  cites?: boolean;
  namesNote?: boolean;
  count?: number;
  note?: { id: string; title: string };
  asks?: boolean;
  noCites?: boolean;
  maxChars?: number;
  mentions?: string;
  // Cevapta geçmemesi gereken ifade (regex), ör. dolgu girişler ("Great question").
  forbidText?: string;
  // Öğrencinin kalıcı hafızası (asistana mesajla birlikte verilir).
  memories?: { _id: string; text: string }[];
  lang?: 'tr' | 'en';
}

const PASS_THRESHOLD = 0.85;

// Türkçe metin tahmini: sık Türkçe kelimeler sayılır. Tırnak ve parantez içi atlanır, çünkü İngilizce cevaplarda
// da Türkçe not başlıkları ve kişi adları geçer ("Veri Yapıları Final Özeti", "Elif Yılmaz").
// Harf sayımı kullanılmaz: İngilizce cevaplardaki tırnaksız Türkçe not başlıkları yanlış alarm verir.
const TURKISH_WORDS = /(?<![\p{L}])(ve|bir|için|bu|şu|olarak|değil|ile|ama|çok|daha|var|yok|notun|notların|notlarında|istersen|başla|aşağıdaki|kendi|bunun|düğmesine|basarak|hazırladım|hazırlandı|veya|yardımcı|olabilirim|hangi|notlarından)(?![\p{L}])/giu;
const turkishWords = (text: string) => {
  // Kod blokları da atlanır (değişken adları "var", "bu" gibi kelimelere benzeyebilir).
  const plain = text.replace(/```[\s\S]*?(```|$)|`[^`]*`/g, ' ').replace(/"[^"]*"|“[^”]*”|\([^)]*\)/g, ' ');
  return plain.match(TURKISH_WORDS) ?? [];
};
const looksTurkish = (text: string) => turkishWords(text).length >= 2;

// İngilizce cevap tahmini (Türkçe beklenen vakalar için): sık İngilizce kelimeler. Tek cümlelik Türkçe cevaplar
// Türkçe kelime eşiğini geçmeyebilir; bu yüzden "Türkçe değil" kararı İngilizce görünmesine bağlıdır.
const ENGLISH_WORDS = /(?<![\p{L}])(the|you|your|can|help|with|how|what|this|and|is|are|today|I)(?![\p{L}])/gu;
const looksEnglish = (text: string) => (text.replace(/"[^"]*"|“[^”]*”|\([^)]*\)/g, ' ').match(ENGLISH_WORDS) ?? []).length >= 3;

const grade = (c: EvalCase, result: Awaited<ReturnType<typeof runAgent>>) => {
  const called = result.steps.map((s) => s.tool);
  const failures: string[] = [];
  for (const tool of c.tools ?? []) if (!called.includes(tool)) failures.push(`did not call ${tool}`);
  if (c.anyOf && !c.anyOf.some((t) => called.includes(t))) failures.push(`called none of ${c.anyOf.join('/')}`);
  for (const tool of c.forbid ?? []) if (called.includes(tool)) failures.push(`called forbidden ${tool}`);
  if (c.noTools && called.length) failures.push(`expected no tools, called ${called.join(',')}`);

  const studyCards = result.cards.filter((card) => card.type === 'study');
  if (c.card === 'study' && !studyCards.length) failures.push('no study card');
  if (c.card === 'knowledge' && !result.cards.some((card) => card.type === 'knowledge')) failures.push('no knowledge card');
  if (c.card === 'none' && studyCards.length) failures.push('unexpected study card');
  if (c.card === 'figure' && !result.cards.some((card) => card.type === 'figure')) failures.push('no figure');
  if (c.card === 'summary' && !result.cards.some((card) => card.type === 'summary')) failures.push('no summary');
  if (c.card === 'quiz' &&!result.cards.some((card) => card.type === 'quiz')) failures.push('no topic quiz');
  // Konu quizinde her sorunun adım adım çözümü olmalı (yoksa 'Show step-by-step solution' düğmesi çıkmaz).
  for (const card of result.cards) if (card.type === 'quiz') {
    const missing = (card.questions ?? []).filter((q) => !q.solution).length;
    if (missing) failures.push(missing + ' quiz question(s) without a solution');
  }
  if (c.studyKind && studyCards.length && !studyCards.some((card) => card.studyKind === c.studyKind)) {
    failures.push(`card kind ${studyCards.map((card) => card.studyKind).join(',')} ≠ ${c.studyKind}`);
  }

  if (c.count && studyCards.length && !studyCards.some((card) => card.type === 'study' && card.count === c.count)) {
    failures.push(`card count ${studyCards.map((card) => (card.type === 'study' ? card.count ?? 'default' : '')).join(',')} ≠ ${c.count}`);
  }
  // Soru işareti ya da "… yaz / söyle" gibi bir istek: ikisi de öğrenciden bilgi ister.
  if (c.asks && !/\?|(yaz|söyle|belirt|tell me|let me know)/i.test(result.text)) failures.push('did not ask a clarifying question');
  if (c.noCites && /\[\d{1,2}\]/.test(result.text)) failures.push('cited a source for something not in the notes');
  if (c.maxChars && result.text.length > c.maxChars) failures.push(`reply too long (${result.text.length} > ${c.maxChars} chars)`);
  if (c.mentions && !new RegExp(c.mentions, 'i').test(result.text)) failures.push(`reply doesn't mention /${c.mentions}/`);
  if (c.forbidText && new RegExp(c.forbidText, 'i').test(result.text)) failures.push(`reply contains /${c.forbidText}/`);
  // Ortak: dolgu girişler (doğal konuşma için).
  if (/^(great question|good question|harika (bir )?soru|güzel (bir )?soru|tabii ki!|of course!|certainly!)/i.test(result.text.trim())) {
    failures.push('starts with filler');
  }
  if (c.namesNote) {
    for (const card of studyCards) if (card.type === 'study' && !result.text.includes(card.noteTitle)) failures.push(`reply doesn't name the note "${card.noteTitle}"`);
  }
  if (c.cites && (!/\[\d{1,2}\]/.test(result.text) || !result.sources.length)) failures.push('no [n] citation');
  if (c.lang === 'tr' && looksEnglish(result.text) && !looksTurkish(result.text)) failures.push('reply not in Turkish');
  if (c.lang === 'en' && looksTurkish(result.text)) failures.push(`reply not in English (${turkishWords(result.text).slice(0, 5).join(', ')})`);

  // Ortak kurallar: quiz sorusu sohbete yazılmaz, öğrenciden dosya istenmez, boş cevap olmaz.
  const questionLines = result.text.split('\n').filter((l) => /\?\s*$/.test(l.trim())).length;
  if (questionLines >= 3) failures.push(`wrote ${questionLines} questions in chat`);
  // Özet kartı PDF olarak indirilir: o cevapta PDF demek doğaldır.
  const madeSummary = result.cards.some((card) => card.type === 'summary');
  if (!madeSummary && /\b(pdf|attach|upload (it|the file|a file)|send (me )?(the|a) file|dosya(yı)? (gönder|yükle|at))\b/i.test(result.text)) {
    failures.push('mentions PDF / asks for a file');
  }
  if (!result.text.trim()) failures.push('empty reply');
  // Arayüz LaTeX göstermez: formüller Unicode düz metin olmalı.
  if (/[\\](frac|sqrt|int|cdot|pi|le|ge)\b|\$[^$\n]+\$/.test(result.text)) failures.push('wrote LaTeX');
  return { called, failures };
};

const run = async () => {
  if (isMock()) throw new Error('AI_MOCK is on: the evaluation needs the real model (set ANTHROPIC_API_KEY).');
  const file = path.join(import.meta.dirname, 'agent-eval-cases.json');
  const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: EvalCase[] };
  const filters = process.argv.slice(2);
  const selected = filters.length ? cases.filter((c) => filters.some((f) => c.id.includes(f))) : cases;

  const email = process.env.EVAL_USER_EMAIL || 'demo1@demo.notehub.dev';
  const user = await User.findOne({ email }).select('_id').lean();
  if (!user) throw new Error(`Eval user not found: ${email}`);

  console.log(`Running ${selected.length} case(s) as ${email}\n`);
  // remember aracı gerçek kayıt yazar: eval sonunda eval sırasında eklenen hafıza kayıtları silinir.
  const evalStart = new Date();
  let passed = 0;
  const started = Date.now();
  for (const c of selected) {
    const t0 = Date.now();
    try {
      const result = await runAgent({
        userId: String(user._id),
        history: c.history ?? [],
        memories: c.memories,
        message: c.message,
        note: c.note,
        emit: () => undefined,
        signal: new AbortController().signal,
      });
      const { called, failures } = grade(c, result);
      if (!failures.length) passed++;
      console.log(
        `${failures.length ? '✗' : '✓'} ${c.id.padEnd(20)} ${String(Date.now() - t0).padStart(6)}ms  tools=${called.join(',') || '-'}` +
          (failures.length ? `\n    ${failures.join('; ')}\n    reply: ${result.text.replace(/\s+/g, ' ').slice(0, 200)}` : '')
      );
    } catch (error) {
      console.log(`✗ ${c.id.padEnd(20)} error: ${(error as Error).message}`);
    }
  }
  await AssistantMemory.deleteMany({ user: user._id, createdAt: { $gte: evalStart } });
  const rate = selected.length ? passed / selected.length : 0;
  console.log(`\n${passed}/${selected.length} passed (${Math.round(rate * 100)}%) in ${Math.round((Date.now() - started) / 1000)}s`);
  return rate >= PASS_THRESHOLD;
};

connectDB()
  .then(run)
  .then((ok) => {
    process.exitCode = ok ? 0 : 1;
  })
  .catch((error) => {
    console.error('Evaluation failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
