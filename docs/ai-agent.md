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
                                         │                                       └─ knowledge.buildKnowledgeMap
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
| `backend/models/assistantChat.model.ts` | Sohbet ve mesajlar (90 gün TTL) |
| `frontend/src/pages/AssistantPage.tsx` | Sohbet ekranı, adım göstergesi, [n] atıfları, kaynaklar, kartlar |
| `frontend/src/lib/assistantStream.ts` | `fetch` + `ReadableStream` ile SSE okuma |

## 3. Araçlar

| Araç | Girdi | Çağırdığı servis | Yan etki |
|---|---|---|---|
| `search_notes` | `query`, `note_id?`, `course?` | `searchNotesContent` (Voyage embedding + Atlas Vector Search + metin araması) | Kaynakları numaralar, `sources` olayı |
| `find_notes` | `query` | `searchPracticeNotes` | — |
| `create_study_set` | `note_id`, `kind` (`note-quiz` / `quiz` / `flashcards`) | Not görünürlüğü + hazır olma kontrolü | `card` olayı (Start düğmesi) |
| `get_learning_analysis` | — | `buildKnowledgeMap` | `card` olayı (bilgi haritası bağlantısı) |
| `get_practice_list` | — | `buildPracticeList` | — |

Hiçbir araç veri silmez, paylaşmaz ya da düzenlemez. Araç hataları modele `is_error: true` ile bildirilir. Model
girdiyi düzeltip yeniden dener ya da öğrenciye açıklar. Beklenmeyen sunucu hataları loglanır.

## 4. Akış (SSE) sözleşmesi

`POST /api/ai/agent/messages` gövdesi: `{ message: string (1-1000), chatId?: string, noteId?: string }`.
Akış başlamadan oluşan hatalar normal JSON döner (401/403, 404, 409 sohbet dolu, 429 kota / aktif akış,
503 AI kapalı). Akış başladıktan sonra her olay `data: {json}\n\n` biçimindedir. Bağlantı boşta kapanmasın diye
15 saniyede bir `: ping` yorumu gönderilir.

| Olay | Alanlar | Anlamı |
|---|---|---|
| `chat` | `id`, `title` | Sohbet kimliği (yeni sohbette adres buna geçer) |
| `step` | `tool`, `label` | Bir araç çalışmaya başladı ("Searching your notes") |
| `sources` | `sources[]` | Şimdiye kadar bulunan kaynaklar (`n`, not, sayfa, alıntı); sonda atıf yapılanlar |
| `card` | `card` | `{type:'study', noteId, noteTitle, studyKind}` ya da `{type:'knowledge'}` |
| `text` | `delta` | Cevap metninin parçası |
| `done` | `messageId` | Cevap kaydedildi |
| `error` | `message` | Cevap tamamlanamadı (yazılan kısım `incomplete` olarak saklanır) |

Diğer uç noktalar: `GET /api/ai/agent/chats`, `GET /api/ai/agent/chats/:id`, `DELETE /api/ai/agent/chats/:id`.
Hepsi oturum açmış ve e-postası doğrulanmış kullanıcı ister, sadece kendi sohbetlerine erişir.

## 5. Model ve maliyet

- Model: `AGENT_MODEL`, boşsa `AI_MODEL` (varsayılan `claude-haiku-5-5`), `effort: low`, `max_tokens: 8000`.
- Kota: `AI_DAILY_AGENT_MESSAGES` (varsayılan 30) mesaj/gün/kullanıcı. Hiç cevap yazılamazsa hak geri verilir.
- Döngü sınırı: en fazla 5 araç turu. 6. çağrıda `tool_choice: none` ile model elindekilerle cevap yazar.
- Bağlam: son 12 mesaj düz metin olarak gider. Asistan mesajlarına değindiği notların kimlikleri eklenir
  ("o nottan..." gibi devam istekleri için). Not parçaları en fazla 1500 karakter, arama başına en fazla 8 parça.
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

`npm run eval:agent` (backend) komutu `backend/scripts/agent-eval-cases.json` dosyasındaki 41 isteği gerçek
modelle asistana sorar. Her cevabı **kodla** puanlar, LLM hakemi kullanmaz:

- Beklenen araçlar çağrıldı mı (`tools`, `anyOf`), istenmeyen bir araç çağrıldı mı (`forbid`, `noTools`)?
- Doğru kart çıktı mı (`card`, `studyKind`)?
- İçerik cevabında `[n]` atfı ve kaynak var mı (`cites`)?
- Cevap öğrencinin dilinde mi (`lang`)?
- Ortak kurallar: sohbete quiz sorusu yazılmamalı, öğrenciden PDF veya dosya istenmemeli, cevap boş olmamalı.

Sohbet kaydedilmez ve kota düşmez; Haiku ile bir tur birkaç sent tutar. Başarı oranı %85'in altındaysa çıkış
kodu 1 döner. Belirli vakaları çalıştırmak için id'lerinden bir kelime verilir: `npm run eval:agent -- quiz analysis`.
Kullanıcı varsayılan olarak `demo1`'dir, `EVAL_USER_EMAIL` ile değiştirilebilir. Vakalar bu kullanıcının
görebildiği notlara göre yazıldı.

**Prompt, araç açıklaması ya da model değişikliğinden önce ve sonra çalıştırın.** Kullanıcı şikâyetlerini
yeni vaka olarak ekleyin. Örneğin `quiz-course-tr` vakası şu şikâyetten geldi: "calculus 2 için soru
hazırla" deyince asistan "PDF'den mi, kendim mi üreteyim?" diye soruyordu. İlk çalıştırma (2026-12-04): 20/20. "calculus 2 5 soru hazırla" şikâyetinden sonra `quiz-count-tr` vakası ve `namesNote` kuralı (kart çıkan cevapta seçilen notun adı yazmalı) eklendi.

### Davranış rehberi

Sistem talimatı `SearchNote_AI_Agent_Kullanici_Davranisi_ve_Kalite_Rehberi.md` dosyasına göre düzenlendi
(2026-12-04, `PROMPT_VERSION` 2026-12-04.3; sürüm her log satırında `v=` olarak görünür):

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
  not bulma, quiz/flashcard hazırlama ve öğrenme analizi araçlarından gerekenleri seçip art arda çalıştırıyor.
- Cevabı ve agent adımlarını Server-Sent Events ile **akışla** gösterdim; kaynak sayfalara [n] atıfları ekledim.
- Yetkiyi modele değil koda bıraktım: araçlar kullanıcıya kapsamlı ve salt okunur, görünürlük kontrolü araç
  içinde. Prompt injection'a karşı da en temel savunma bu.
- Maliyet kontrolü: günlük kota, araç turu sınırı, bağlam penceresi sınırı, token kullanım logları.
