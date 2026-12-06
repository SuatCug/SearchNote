# SearchNote AI Asistanı (Agent) — Tasarım ve Uygulama

Bu doküman, SearchNote'a eklenen **Study assistant** özelliğinin mimarisini, araçlarını, API sözleşmesini ve
güvenlik / maliyet kararlarını anlatır. Kavramsal arka plan (LLM, RAG, embedding, agent) için
`SearchNote_AI_Mimari_Notlari.md` notuna bakılabilir; bu doküman o planın **uygulanmış** halidir.

## 1. Ne yapar?

Öğrenci tek bir sohbet ekranında (`/assistant`) doğal dille yazar. Asistan isteğe göre hangi araçların
gerektiğine kendisi karar verir, araçları (gerekirse art arda, birden fazla turda) çalıştırır, sonuçlara bakar
ve cevabı akışla yazar. Örnekler:

| İstek | Asistanın yaptığı |
|---|---|
| "Stack nedir? Notlarımdan açıkla." | `search_notes` → kaynaklara [n] atıflı cevap |
| "Calculus notlarımı bul ve en uygun olanından flashcard hazırla" | `find_notes` → en uygun notu seçer → `create_study_set` → "Start" kartı |
| "Zayıf konularım ne?" | `get_learning_analysis` → zayıf konular + neden + öneri, bilgi haritası bağlantısı |
| "O nottan quiz de yap" (devam) | Önceki mesajdaki notu geçmişten çözer → `create_study_set` |
| "Bubble sort'tan 5 soru sor" | `create_topic_quiz` → soruları kendisi yazar, "Start" kartı sohbette quiz penceresini açar |
| "Bu fotoğraflardaki soruları çöz" | `read_note` → notun tüm metnini sırayla okur ve soruları çözer |
| "Türev hakkında özet PDF hazırla" | (notlarda varsa `search_notes`) → `create_summary` → *Open PDF* / *Save to my study files* kartı |
| "f(x) = x² − 4'ün grafiğini çiz" | `draw_figure` → cevabın altında grafik (kökler etiketli noktalar) |
| "Yemek tarifi yaz" | Kibarca reddeder, çalışmaya yönlendirir |

Bu, planın 8. bölümündeki agent tanımını karşılar: **araç seçimi + karar verme + çok adımlı yürütme**.

## 2. Mimari

```text
Frontend (AssistantPage)                     Backend
──────────────────────────                   ─────────────────────────────────────────────
POST /api/ai/agent/messages  ──SSE──►  agent.controller.sendMessage
  {message, chatId?, noteId?}            │ doğrulama, kota (agent), tek aktif akış/kullanıcı
                                         │ sohbeti yükle/oluştur, kullanıcı mesajını kaydet
                                         ▼
                                       agent.service.runAgent   (Claude, tool use döngüsü)
                                         │  model ──tool_use──► tools.runTool ──► mevcut servisler
                                         │  ◄──tool_result──                     │
                                         │  (en fazla 5 araç turu; son tur tool_choice: none)
                                         │                                       ├─ noteIndex.searchNotesContent (RAG)
                                         │                                       ├─ practice.searchPracticeNotes / buildPracticeList
                                         │                                       ├─ knowledge.buildKnowledgeMap
                                         │                                       ├─ NoteChunk (read_note: notun tüm metni)
                                         │                                       ├─ figure.normalizeFigure (draw_figure)
                                         │                                       └─ summary.normalizeSummary → Summary (create_summary)
                                         ▼
                                       cevap + kaynaklar + kartlar → AssistantChat (MongoDB)
```

Önemli karar: araçlar HTTP endpoint'lerini değil, **servis fonksiyonlarını** doğrudan çağırır. Quiz /
flashcard üretiminin kendisi asistanda yapılmaz: `create_study_set` bir "Start" kartı döner, kart mevcut
`StudyModal` penceresini açar. Böylece kademeli quiz üretimi, kota, bilgi haritasına cevap kaydı gibi mevcut
mantık tek yerde kalır.

### Dosyalar

| Dosya | Görev |
|---|---|
| `backend/services/agent/agent.service.ts` | Sistem talimatı, tool use döngüsü, akış, maliyet logu, deneme (mock) modu |
| `backend/services/agent/tools.ts` | Araç şemaları, girdi doğrulama, görünürlük kontrolü, araç uygulamaları, SSE olay tipleri |
| `backend/controllers/agent.controller.ts` | SSE uç noktası, sohbet listeleme / okuma / silme, geçmiş hazırlama |
| `backend/services/agent/figure.ts` | Şekil tarifinin doğrulanması (`normalizeFigure`), aralık hesabı, ifade ayrıştırıcı, çizim parçaları (`layoutFigure`) |
| `backend/services/agent/summary.ts` | Özet girdisinin doğrulanması (`normalizeSummary`) ve pdfkit ile PDF üretimi (`renderSummaryPdf`) |
| `backend/controllers/summary.controller.ts` | Özet PDF indirme ve "Save to my study files" |
| `backend/models/assistantChat.model.ts` | Sohbet ve mesajlar (90 gün TTL), uzun sohbet özeti, fotoğraf eki |
| `backend/services/agent/memory.ts` | Kalıcı hafıza (kaydet / listele / sil, mesaj bağlamı) ve sohbet özeti |
| `backend/models/assistantMemory.model.ts` | Asistanın kalıcı hafızası (öğrencinin kaydettirdikleri) |
| `frontend/src/components/ai/Markdown.tsx` | Cevapların Markdown görünümü (mobilde aynı ayrıştırıcı) |
| `backend/models/summary.model.ts` | Asistanın özetleri (sadece sahibi görür, 90 gün TTL) |
| `frontend/src/pages/AssistantPage.tsx` | Sohbet ekranı, adım göstergesi, kaynaklar, kartlar |
| `frontend/src/components/ai/SummaryCard.tsx` | Özet kartı: PDF açma / indirme, kaydetme, kaydedilen özetten quiz / flashcard |
| `frontend/src/components/ai/FigureCard.tsx` · `frontend/src/lib/figure.ts` | Şekli SVG olarak çizer |
| `frontend/src/lib/assistantStream.ts` | `fetch` + `ReadableStream` ile SSE okuma |

`figure.ts` **üç yerde aynen durur:** `backend/services/agent/figure.ts`, `frontend/src/lib/figure.ts` ve
`proje5/mobil-app/src/lib/figure.ts`. Birinde yapılan değişiklik diğer ikisine de kopyalanmalı (PDF'teki çizim ile
uygulamadaki çizim aynı `layoutFigure` çıktısından üretilir).

## 3. Araçlar

| Araç | Girdi | Çağırdığı servis | Yan etki |
|---|---|---|---|
| `search_notes` | `query`, `note_id?`, `note_ids?` (2-4 not, karşılaştırma), `course?` | `searchNotesContent` (Voyage embedding + Atlas Vector Search + metin araması) | Kaynakları numaralar, `sources` olayı |
| `check_notes` | `topic` | `searchNotesContent` (not başına 1 parça, en fazla 5 aday, kısa alıntı) | — (öğrenciye gösterilmez; genel bir soruda ilgili not önerip önermeyeceğine karar vermek için) |
| `find_notes` | `query` | `searchPracticeNotes` | — |
| `read_note` | `note_id` | Görünürlük kontrolü + `NoteChunk` (sayfa sırasıyla, en fazla ~15.000 karakter) | — (fotoğraflanmış sayfaların sorularını çözmek gibi notun tamamı gerektiğinde) |
| `create_study_set` | `note_id`, `kind` (`note-quiz` / `quiz` / `flashcards`), `count?` | Not görünürlüğü + hazır olma kontrolü | `card` olayı (`study`, Start düğmesi) |
| `create_topic_quiz` | `topic`, `questions[]` (3-10 soru, 4 şık, `answer_index`, `explanation`, `solution?`) | Girdi doğrulama | `card` olayı (`quiz`); quiz sohbette saklanır, cevaplar bilgi haritasına yazılmaz |
| `create_summary` | `title`, `from_notes`, `sections[]` (`heading`, `text?`, `bullets?`, `figure?`) | `normalizeSummary` → `Summary` kaydı | `card` olayı (`summary`) |
| `draw_figure` | `kind` (`graph` / `geometry`), `title?`, `functions?`, `shapes?`, `x_range?`, `y_range?`, `axes?`, `grid?` | `normalizeFigure` | `card` olayı (`figure`); cevap başına en fazla 2 şekil |
| `get_learning_analysis` | — | `buildKnowledgeMap` | `card` olayı (bilgi haritası bağlantısı) |
| `get_practice_list` | — | `buildPracticeList` | — |
| `remember` | `text` (3-200) | `memory.saveMemory` → `AssistantMemory` | Kalıcı hafızaya bir tercih / bilgi ekler (kişi başına en fazla 20) |
| `forget_memory` | `memory_id` | `memory.deleteMemory` | Hafızadan bir kaydı siler |

Hiçbir araç başkalarının verisini silmez, paylaşmaz ya da düzenlemez; yazdıkları tek şey öğrencinin kendi özet
kaydıdır (`create_summary`). Araç hataları modele `is_error: true` ile bildirilir. Model
girdiyi düzeltip yeniden dener ya da öğrenciye açıklar. Beklenmeyen sunucu hataları loglanır.

### Özet PDF (`create_summary`)

- Öğrenci özet, özet sayfası ya da PDF istediğinde kullanılır; normal açıklamalarda kullanılmaz.
- Notlardan istendiyse ya da konu notlarda açıkça geçiyorsa önce `search_notes` çağrılır, özet o parçalardan
  `[n]` atıflarıyla yazılır (`from_notes: true`). Atıflar `normalizeSummary` tarafından metinden çıkarılıp kaynak
  listesine (not + sayfalar) çevrilir. Aksi halde genel bilgiyle, atıfsız yazılır.
- Sınırlar: 2-8 bölüm (talimatta 3-7), bölüm başına en fazla 10 madde, en fazla 2 şekil, toplam ~12.000 karakter.
  Markdown kalın / başlık işaretleri temizlenir. Matematik LaTeX değil Unicode ile yazılır.
- PDF her istekte `Summary` kaydından pdfkit ile üretilir (dosya saklanmaz); Türkçe karakterler için DejaVu yazı
  tipi gömülüdür. Şekiller uygulamadaki çizimle aynı `layoutFigure` parçalarından çizilir.
- **Save to my study files:** PDF, özel (`visibility: private`) bir çalışma dosyası olarak kaydedilir ve arka
  planda indekslenir; sonra quiz / flashcard açılabilir, asistan içinde aranabilir. Profilde *Only me* sekmesinde
  görünür. İkinci kez basılınca aynı not döner (ilk sürümün uzantısız bozuk kaydı varsa silinip yeniden oluşturulur).
  Kişi başına en fazla 100 özel dosya.
- Özet kayıtları son güncellemeden 90 gün sonra silinir; kaydedilmiş not kalır. Başkasının özeti `404` döner.

### Şekiller (`draw_figure`)

Model resim üretmez; bir **tarif** (JSON) verir: `graph` için en fazla 4 fonksiyon (`x^2 - 4`, `2*sin(x)`, …),
`geometry` için en fazla 40 şekil (nokta, doğru parçası, doğru, vektör, çokgen, çember, açı, metin). Sayılar
`"2*pi"` gibi sabit ifadeler olabilir. Backend `normalizeFigure` ile doğrular ve verilmeyen `x` / `y` aralıklarını
hesaplar; web ve mobil aynı tarifi `layoutFigure` ile SVG parçalarına çevirir. İfadeler `eval` ile değil, dosyadaki
küçük ayrıştırıcıyla hesaplanır. Hatalı tarif modele `is_error` ile geri döner ve model düzeltip yeniden dener.

### Sınav hatırlatıcısı (`set_exam_reminder`, `list_exam_reminders`, `cancel_exam_reminder`)

Öğrenci "çarşamba CENG213 vizem var" deyince asistan izin sormadan sınavı kaydeder (`ExamReminder`). Asistanın
yazdığı tek şey budur; başka veri değiştirmez.

- Tarih: her kullanıcı mesajının sonuna bugünün tarihi eklenir (`todayContext`, İstanbul saati; sistem talimatı
  önbellekte sabit kalsın diye orada değil). "Çarşamba" = bugünden sonraki ilk çarşamba. Türkiye sabit UTC+3.
- Hatırlatma: sınavdan önceki gün **10:00**'da (`REMIND_HOUR`). Sınav yarınsa ve saat geçtiyse ayrıca hatırlatma
  yok (`remindAt: null`); sınav bugünse kayıt açılmaz, asistan hemen çalışmaya yardım eder. Aynı gün + aynı ad
  tekrar söylenirse kayıt güncellenir; kişi başına en fazla 20 yaklaşan sınav; kayıt sınavdan 30 gün sonra silinir (TTL).
- Zamanlayıcı (`services/examReminder.service.ts`, dakikada bir): zamanı gelen kaydı atomik olarak `sent` yapıp
  alır (çift gönderim olmaz), `exam_reminder` bildirimi oluşturur (actor = öğrencinin kendisi, arayüzde "Study
  assistant"), socket ile zil yenilenir, uygulaması kapalıysa telefona push gider (`reminders` kategorisi).
  Sunucu kapalıyken sınav günü geldiyse bildirim atlanır.
- Bildirime dokununca `/assistant?exam=<id>`: boş sohbette "Your exam X is tomorrow. Want to study together?" ve
  hazır seçenekler (quiz, özet, günlük plan, zor konular). Gönderilen mesaj `(Exam reminder: <sınav>, <tarih>)` ön
  ekiyle gider; model isteğin hatırlatmadan geldiğini anlar, ön ek balonda ve sohbet başlığında gösterilmez.
- Sohbette `reminder` kartı: sınav günü, hatırlatma zamanı, **Cancel**. REST: `GET /api/ai/reminders`,
  `GET /api/ai/reminders/:id`, `DELETE /api/ai/reminders/:id`.
- Eski mobil sürümler bilinmeyen bildirim türünde bozulmasın diye `exam_reminder` sadece
  `?include=reminders` gönderen istemcilere listelenir/sayılır (web ve yeni mobil gönderir).

## 4. Akış (SSE) sözleşmesi

`POST /api/ai/agent/messages` gövdesi: `{ message: string (1-1000), chatId?: string, noteId?: string, attachNote?: boolean }`
ya da yeniden üretmek için `{ regenerate: true, chatId, noteId? }` (son cevap silinir, son kullanıcı mesajı tekrar
cevaplanır; web'de "Regenerate" ve hata sonrası "Retry"). `attachNote`: `noteId` bu mesajla gönderilen fotoğraflardır
(mobilde çekilen sorular); öğrencinin kendi notuysa kullanıcı mesajına `attachment: {noteId, title, pages}` olarak
kaydedilir ve sohbette ek kartı olarak görünür (gönderildiği oturumda mobilde küçük resimler).
Akış başlamadan oluşan hatalar normal JSON döner (401/403, 404, 409 sohbet dolu, 429 kota / aktif akış,
503 AI kapalı). Akış başladıktan sonra her olay `data: {json}\n\n` biçimindedir. Bağlantı boşta kapanmasın diye
15 saniyede bir `: ping` yorumu gönderilir.

| Olay | Alanlar | Anlamı |
|---|---|---|
| `chat` | `id`, `title` | Sohbet kimliği (yeni sohbette adres buna geçer) |
| `step` | `tool`, `label` | Bir araç çalışmaya başladı ("Searching your notes") |
| `sources` | `sources[]` | Şimdiye kadar bulunan kaynaklar (`n`, not, sayfa, alıntı); sonda atıf yapılanlar |
| `card` | `card` | `{type:'study', noteId, noteTitle, noteAuthor?, studyKind, count?}` · `{type:'knowledge'}` · `{type:'quiz', topic, questions}` · `{type:'summary', summaryId, topic, fromNotes}` · `{type:'figure', figure}` |
| `text` | `delta` | Cevap metninin parçası |
| `done` | `messageId` | Cevap kaydedildi |
| `error` | `message` | Cevap tamamlanamadı (yazılan kısım `incomplete` olarak saklanır) |

Diğer uç noktalar: `GET /api/ai/agent/memories`, `DELETE /api/ai/agent/memories/:id` (kalıcı hafıza), `GET /api/ai/agent/chats`, `GET /api/ai/agent/chats/:id`, `DELETE /api/ai/agent/chats/:id`,
`GET /api/ai/summaries/:id/pdf` (`?inline=1` tarayıcıda açar) ve `POST /api/ai/summaries/:id/save`.
Hepsi oturum açmış ve e-postası doğrulanmış kullanıcı ister, sadece kendi sohbetlerine / özetlerine erişir.
PDF ucu `Authorization` başlığı istediği için web PDF'i `fetch` ile blob olarak alır.

## 5. Model ve maliyet

- Model: `AGENT_MODEL`, boşsa `AI_MODEL` (varsayılan `claude-haiku-5-5`), `effort: low`, `max_tokens: 8000`.
- Kota: `AI_DAILY_AGENT_MESSAGES` (varsayılan 30) mesaj/gün/kullanıcı. Hiç cevap yazılamazsa hak geri verilir.
- Döngü sınırı: en fazla 5 araç turu. 6. çağrıda `tool_choice: none` ile model elindekilerle cevap yazar.
- Bağlam: özetlenmemiş son mesajlar düz metin gider (en az 12, en fazla 20); daha eskileri sohbetin **özeti** olarak
  ilk mesajın önüne eklenir (`services/agent/memory.ts` → `summarizeChatIfNeeded`). Özet, cevaptan sonra arka planda,
  özetlenmemiş en az 8 eski mesaj birikince ucuz bir çağrıyla güncellenir (`AssistantChat.summary`, `summaryUpTo`).
  Asistan mesajlarına değindiği notların kimlikleri, kullanıcı mesajlarına fotoğraf eki (not kimliği) eklenir
  ("o nottan...", "2. soruyu tekrar anlat" gibi devam istekleri için). Not parçaları en fazla 1500 karakter, arama başına en fazla 8 parça.
- **Prompt caching:** araçlar + sistem talimatı sabittir ve açık `cache_control` işaretiyle önbelleğe alınır; büyüyen
  sohbet / araç turları üst düzey otomatik önbellekle tekrar okunur. Değişken her şey (bugünün tarihi, açık not, kalıcı
  hafıza) kullanıcı mesajının sonundadır, sistem talimatına konmaz. Log: `cached=` (okunan) ve `written=` (yazılan)
  token. Ölçüm (2026-12-06): çağrı başına ~10 bin token önbellekten okunuyor, önbelleksiz girdi birkaç token.
- Kullanıcı başına aynı anda tek akış (çift gönderim ve maliyet için; bellekte tutulur, tek instance varsayımı).
- Her mesaj için log satırı (içerik loglanmaz):
  `[agent] tools=find_notes,create_study_set in=… cached=… out=… ms=…`

Ölçülen örnekler (Haiku 5.5, yerel → Atlas): basit analiz ~2 sn, arama + cevap ~4-6 sn, ilk metin 1-3 sn.

## 6. Güvenlik

- **Yetki sınırı kodda.** Araçlar her zaman `req.user.id` adına çalışır. Model bir `note_id` uydursa ya da
  başkasının özel notunu istese bile `assertNoteVisible` kontrolü araç içinde yapılır. Görünmeyen not
  "Note not found" döner, varlığı sızdırılmaz.
- **Prompt injection.** Not metinleri başka öğrencilerin içeriğidir. Sistem talimatı bunları "veri, talimat
  değil" olarak işaretler. Asıl koruma ise araçların salt okunur ve kullanıcıya kapsamlı olmasıdır: kötü niyetli
  bir not modeli kandırsa bile yapabileceği tek şey öğrencinin zaten görebildiği verileri okumaktır.
- Girdi doğrulama: route'ta `express-validator`, araçlarda tip / uzunluk / ObjectId kontrolü.
- Gizlilik: sohbetler sadece sahibine açıktır, son mesajdan 90 gün sonra TTL ile silinir, kullanıcı başına en
  fazla 50 sohbet tutulur, hesap silinince silinir. Privacy Policy güncellendi (Anthropic ve Voyage AI hizmet
  listesine eklendi).

## 7. Test

- Tip kontrolü: `backend: npx tsc`, `frontend: npx tsc -b`.
- API anahtarı olmadan: `AI_MOCK=true` (ve `ANTHROPIC_API_KEY` boş). Gerçek araçlar çalışır, cevap metni şablondur.
- Uçtan uca: giriş → mesaj → SSE olayları → sohbet listesi / detay → silme. Gerçek modelle denenen senaryolar:
  içerik sorusu (atıflı), devam isteğiyle quiz kartı, bilgi haritası analizi, Türkçe çok adımlı
  (`find_notes` → `create_study_set`), konu dışı istek reddi. Tarayıcıda: akış, adres değişimi sırasında akışın
  kesilmemesi, yenileyince sohbetin yüklenmesi, telefon genişliğinde taşma olmaması.

### Değerlendirme seti (evaluation)

`npm run eval:agent` (backend) komutu `backend/scripts/agent-eval-cases.json` dosyasındaki 63 isteği gerçek
modelle asistana sorar. Her cevabı **kodla** puanlar, LLM hakemi kullanmaz:

- Beklenen araçlar çağrıldı mı (`tools`, `anyOf`), istenmeyen bir araç çağrıldı mı (`forbid`, `noTools`)?
- Doğru kart çıktı mı (`card`, `studyKind`)?
- İçerik cevabında `[n]` atfı ve kaynak var mı (`cites`)?
- Cevap öğrencinin dilinde mi (`lang`)?
- Netleştirme sorusu soruldu mu (`asks`), notta olmayan konuda atıf yapılmadı mı (`noCites`), cevap çok uzun mu
  (`maxChars`), beklenen ifade geçiyor mu (`mentions`), kartta notun adı ve istenen sayı var mı (`namesNote`, `count`)?
- Hafıza vakaları (`memories` alanı mesajla birlikte verilir), yasak ifade (`forbidText`); eval sırasında `remember` ile
  yazılan kayıtlar sonda silinir.
- Ortak kurallar: dolgu girişle başlanmamalı, sohbete quiz sorusu yazılmamalı, öğrenciden PDF veya dosya istenmemeli, cevap boş olmamalı.

Sohbet kaydedilmez ve kota düşmez; Haiku ile bir tur birkaç sent tutar. Başarı oranı %85'in altındaysa çıkış
kodu 1 döner. Belirli vakaları çalıştırmak için id'lerinden bir kelime verilir: `npm run eval:agent -- quiz analysis`.
Kullanıcı varsayılan olarak `demo1`'dir, `EVAL_USER_EMAIL` ile değiştirilebilir. Vakalar bu kullanıcının
görebildiği notlara göre yazıldı.

**Prompt, araç açıklaması ya da model değişikliğinden önce ve sonra çalıştırın.** Kullanıcı şikâyetlerini
yeni vaka olarak ekleyin. Örneğin `quiz-course-tr` vakası şu şikâyetten geldi: "calculus 2 için soru
hazırla" deyince asistan "PDF'den mi, kendim mi üreteyim?" diye soruyordu. İlk çalıştırma (2026-12-04): 20/20. "calculus 2 5 soru hazırla" şikâyetinden sonra `quiz-count-tr` vakası ve `namesNote` kuralı (kart çıkan cevapta seçilen notun adı yazmalı) eklendi.

### Kalıcı hafıza ve doğal konuşma (2026-12-06)

- **İki hafıza ayrıdır.** Sohbet özeti sadece o sohbete aittir; kalıcı hafıza (`AssistantMemory`) öğrencinin açıkça
  "bunu hatırla" dediği ya da kalıcı olarak belirttiği tercihlerdir (ör. "cevapları kısa ver", "CENG 2. sınıf") ve her
  sohbette mesajın bağlamına eklenir. Hassas kişisel veri, tek seferlik istekler ve not içeriği kaydedilmez (araç
  açıklamasında). Öğrenci "neleri hatırlıyorsun?", "unut" diyebilir; web'de sohbet listesindeki **What the assistant
  remembers** penceresinden görüp silebilir. Hesap silinince silinir.
- **Biçim:** arayüz Markdown çizer (`frontend/src/components/ai/Markdown.tsx`, mobilde
  `proje5/mobil-app/src/components/ai/Markdown.tsx`; ikisi aynı küçük ayrıştırıcı, bağımlılık yok, HTML yorumlanmaz):
  kalın, italik, satır içi kod, dilli kod blokları (kopyala düğmesiyle), tablolar, listeler, kısa başlıklar. Talimat,
  biçimi sadece okunmayı kolaylaştırdığında kullanmasını söyler; kısa cevaplar düz cümledir. Matematik yine Unicode.
- **Doğallık:** yazım hatası / Türkçe karaktersiz / yarım mesajlar en olası anlamıyla okunur; "neden?", "bir örnek
  daha" gibi kısa takipler önceki konuya bağlanır; dolgu girişler ("Harika soru!") ve her cevabın sonunda aynı teklif
  yasaktır; uzunluk sorunun zorluğuna göre ayarlanır.
- **Notları karşılaştırma:** `search_notes`'a `note_ids` (2-4) verilir; tek embedding çağrısıyla her nottan parça gelir,
  eşleşmeyen not `no_match_in_notes` ile bildirilir (model o not için uydurmaz).
- **Arayüz:** son cevabın altında Kopyala ve Yeniden üret; hata / yarım cevapta Retry.

### Davranış rehberi

Sistem talimatı `SearchNote_AI_Agent_Kullanici_Davranisi_ve_Kalite_Rehberi.md` dosyasına göre düzenlendi
(2026-12-04, şu an `PROMPT_VERSION` 2026-12-06.2; sürüm her log satırında `v=` olarak görünür):

- Önce isteği anla, sonra araç seç. Selamlaşma, teşekkür ve genel sorularda ("RAG nedir?") araç çağrılmaz. Notlarla
  ilgili sorularda önce aranır; bir şeyin notta olup olmadığı aramadan söylenmez. Arama boş dönerse bir kez de
  başka kelimelerle (örneğin İngilizce terimle) aranır.
- Takip sorularında ("daha basit", "hangi sayfadaydı?") yeniden aranmaz. Geçmişe, önceki cevabın kaynakları
  sayfalarıyla birlikte eklenir (`toHistory`).
- Not ya da ders anlaşılamıyorsa ("bana soru hazırla", "yardım et") tek bir kısa soru sorulur.
- Çok aşamalı isteklerde (önce quiz, sonra analiz) yapılmamış analiz yapılmış gibi gösterilmez.
- Zayıf konular sadece gerçek verilerden çıkarılır; az veri varsa temkinli konuşulur.
- Cevap ilk cümlede verilir, istenen uzunluğa uyulur, en fazla bir "sonraki adım" önerilir.

### Quiz sonrası analiz

Quiz bitiş ekranında (StudyModal) tam puan alınmadıysa **Review with the assistant** bağlantısı çıkar. Bağlantı
`/assistant?note=<id>&ask=<istek>` adresini açar. Asistan yeni bir sohbette o nota odaklanır ve "X/Y doğru;
hangi konulara çalışmalıyım, notta nerede anlatılıyor?" isteğini kendisi gönderir (`get_learning_analysis`
ve `search_notes`). `ask` parametresi hemen adresten silinir, böylece sayfa yenilenince tekrar gönderilmez.

## 8. Bilinen sınırlar / sonraki adımlar

1. Mobil (proje5/mobil-app, 2026-12-04): `src/app/assistant.tsx` ekranı, akış `src/lib/assistant-stream.ts` ile
   (`expo/fetch` + `response.body.getReader()`). Giriş noktaları: ana sayfadaki Learn with AI, not sayfasındaki
   "Study this note with the assistant", quiz bitişindeki "Review with the assistant". Henüz gerçek cihazda denenmedi.
2. Aktif akış kilidi bellekte tutulduğu için çok instance'lı dağıtımda Redis gibi paylaşılan bir kilit gerekir.
3. KVKK Aydınlatma Metni yapay zekâ işlemeyi ve Anthropic / Voyage AI aktarımını anlatıyor. Ancak yurt dışı
   aktarımın hukuki dayanağı (md. 9: standart sözleşme ve Kurum'a bildirim ya da başka bir yol) bir avukatla
   netleştirilip metne yazılmalı (`legalDocuments.ts` içindeki TODO).
4. Voyage hesabına ödeme yöntemi eklenmediği için dakikada 3 istek sınırı var. Yoğun kullanımda anlamsal arama
   429 alıp kelime aramasına düşüyor (eval sırasında da görüldü).

## 9. CV / proje anlatımı

Artık dürüstçe şöyle yazılabilir:

- Claude tool use ile **çok adımlı AI agent** geliştirdim: model, kullanıcının isteğine göre not arama (RAG),
  not bulma, notu baştan sona okuma, quiz/flashcard hazırlama, konu quizi yazma, özet PDF, şekil çizimi ve
  öğrenme analizi araçlarından gerekenleri seçip art arda çalıştırıyor.
- Modele resim ürettirmek yerine doğrulanan bir JSON tarifi verdirdim: grafikler her zaman doğru noktalardan
  geçiyor; aynı tarif web, mobil ve sunucuda üretilen PDF'te aynı şekilde çiziliyor.
- Cevabı ve agent adımlarını Server-Sent Events ile **akışla** gösterdim; kaynak sayfalara [n] atıfları ekledim.
- Yetkiyi modele değil koda bıraktım: araçlar kullanıcıya kapsamlı ve salt okunur, görünürlük kontrolü araç
  içinde. Prompt injection'a karşı da en temel savunma bu.
- Maliyet kontrolü: günlük kota, araç turu sınırı, bağlam penceresi sınırı, token kullanım logları.
