import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const BOT_TOKEN = process.env.BOT_TOKEN;   // من متغيرات البيئة
const CHAT_ID   = process.env.CHAT_ID;

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('⚠️  عرّف BOT_TOKEN و CHAT_ID في متغيرات البيئة');
}

app.use(express.json({ limit: '20mb' }));          // نستقبل base64 كبير
app.use(express.static(path.join(__dirname, 'public')));

// دالة مساعدة: base64 -> Blob -> FormData -> Telegram
async function sendToTelegram(dataURL, caption = '') {
  // dataURL = "data:image/jpeg;base64,...."
  const [, b64] = dataURL.split(',');
  const buffer  = Buffer.from(b64, 'base64');

  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  form.append('caption', caption);
  form.append('photo', new Blob([buffer], { type: 'image/jpeg' }), 'shot.jpg');

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
    method: 'POST',
    body: form
  });
  const json = await res.json();
  if (!json.ok) console.error('Telegram error:', json);
  return json;
}

// استقبال دفعة صور من الواجهة
app.post('/upload', async (req, res) => {
  try {
    const { images = [] } = req.body;      // مصفوفة {time, dataURL}
    for (const img of images) {
      const cap = `⏱ ${new Date(img.time).toLocaleString('ar-EG')}`;
      await sendToTelegram(img.dataURL, cap);
    }
    res.json({ ok: true, count: images.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// heألthz check بسيط
app.get('/healthz', (_, res) => res.send('ok'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on ${PORT}`));