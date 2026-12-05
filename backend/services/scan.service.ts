import PDFDocument from 'pdfkit';

// Telefonla çekilen sayfa fotoğraflarını (JPG / PNG) sırayla tek bir PDF'e çevirir: her fotoğraf bir A4 sayfası,
// yatay fotoğraf yatay sayfa. Sonra not / çalışma dosyası normal bir PDF gibi kaydedilir ve okunur.
// JPEG'deki EXIF yön bilgisi pdfkit tarafından uygulanır (yan çekilen fotoğraf düz görünür).

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 18;

export const imagesToPdf = (images: Buffer[], title: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, info: { Title: title, Creator: 'SearchNote' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      for (const buffer of images) {
        // openImage pdfkit'te var ama tiplerinde yok.
        const image = (doc as unknown as { openImage: (b: Buffer) => { width: number; height: number; orientation?: number } }).openImage(buffer);
        // EXIF ile 90° döndürülmüş fotoğrafta genişlik ve yükseklik yer değiştirir (pdfkit de öyle çizer).
        const [w, h] = (image.orientation ?? 1) > 4 ? [image.height, image.width] : [image.width, image.height];
        const size: [number, number] = w > h ? [A4[1], A4[0]] : A4;
        doc.addPage({ size, margin: 0 });
        doc.image(image as unknown as Buffer, MARGIN, MARGIN, { fit: [size[0] - MARGIN * 2, size[1] - MARGIN * 2], align: 'center', valign: 'center' });
      }
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
