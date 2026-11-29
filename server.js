import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID   = process.env.CHAT_ID;

// اختياري: ضع نطاق موقعك في ALLOW_ORIGIN (مفصول بفواصل لو أكثر من واحد)
const ALLOWED_ORIGINS = (process.env.ALLOW_ORIGIN || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const MAX_BATCH       = 12;              // أقصى عدد صور في الطلب الواحد
const MAX_PHOTO_BYTES = 9 * 1024 * 1024; // حد تلجرام 10MB، نترك هامش
const MIN_GAP_MS      = 3200;            // ≈18 رسالة/دقيقة (حد تلجرام 20)
const MAX_QUEUE       = 80;              // لو امتلأ الطابور نرمي الأقدم
const RATE_PER_MIN    = 60;              // أقصى طلب من نفس IP

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('⚠️  عرّف BOT_TOKEN و CHAT_ID في متغيرات البيئة');
}

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(express.json({
  limit: '16mb',
  type: ['application/json', 'text/plain'] // يتحمل sendBeacon أيضًا
}));

// احجب ملفات المشروع لو تغيّر إعداد المجلد الثابت لاحقًا
const BLOCK = /^\/(server\.js|package(-lock)?\.json|\.env.*|\.git.*|README\.md)$/i;
app.use((req, res, next) =>
  BLOCK.test(req.path) ? res.status(404).type('text/plain').send('Not found') : next()
);

app.get('/healthz', (_, res) => res.type('text/plain').send('ok'));

app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  dotfiles: 'ignore'
}));

/* ================= حد الطلبات ================= */
const hits = new Map();
function isLimited(ip) {
  const now = Date.now();
  let r = hits.get(ip);
  if (!r || now - r.t > 60000) { r = { n: 0, t: now }; hits.set(ip, r); }
  r.n++;
  return r.n > RATE_PER_MIN;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now - v.t > 300000) hits.delete(k);
}, 300000).unref();

/* ================= طابور الإرسال ================= */
const queue = [];
let draining = false;
let lastSend = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function captionFor(t) {
  try {
    if (!Number.isFinite(t)) return '';
    return '⏱ ' + new Date(t).toLocaleString('ar-EG', {
      timeZone: process.env.TZ || 'Asia/Aden'
    });
  } catch { return ''; }
}

function parseDataURL(input) {
  const s = typeof input === 'string' ? input
          : (input && (input.dataURL || input.dataUrl));
  if (typeof s !== 'string') return null;

  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(s.trim());
  if (!m) return null;

  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) return null;
  return { buffer, mime: 'image/' + m[1] };
}

async function sendToTelegram(buffer, mime, caption) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`;

  for (let attempt = 0; attempt < 3; attempt++) {
    const form = new FormData();
    form.append('chat_id', CHAT_ID);
    if (caption) form.append('caption', caption.slice(0, 900));
    form.append('photo', new Blob([buffer], { type: mime }), 'shot.jpg');

    let res, json = { ok: false };
    try {
      res = await fetch(url, { method: 'POST', body: form });
      json = await res.json().catch(() => ({ ok: false }));
    } catch (e) {
      console.error('Telegram network:', e.message);
      await sleep(1500);
      continue;
    }

    if (json.ok) return true;

    if (res.status === 429) {
      const wait = (json?.parameters?.retry_after || 3) * 1000;
      await sleep(Math.min(wait, 15000));
      continue;
    }
    if (res.status >= 500) { await sleep(1500); continue; }

    console.error('Telegram error:', res.status, json?.description);
    return false;
  }
  return false;
}

function enqueue(job) {
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push(job);
  drain();
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      const gap = MIN_GAP_MS - (Date.now() - lastSend);
      if (gap > 0) await sleep(gap);
      await sendToTelegram(job.buffer, job.mime, job.caption);
      lastSend = Date.now();
    }
  } finally {
    draining = false;
  }
}

/* ================= الاستقبال ================= */
app.post('/upload', (req, res) => {
  if (!BOT_TOKEN || !CHAT_ID) return res.status(503).json({ ok: false });

  const origin = req.get('origin');
  if (origin && ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).end();
  }

  if (isLimited(req.ip)) return res.status(429).end();

  const imgs = Array.isArray(req.body?.images) ? req.body.images.slice(0, MAX_BATCH) : [];
  if (!imgs.length) return res.status(400).end();

  let accepted = 0;
  for (const img of imgs) {
    const parsed = parseDataURL(img);
    if (!parsed) continue;
    enqueue({
      buffer: parsed.buffer,
      mime: parsed.mime,
      caption: captionFor(Number(img?.time))
    });
    accepted++;
  }

  if (!accepted) return res.status(400).end();
  res.status(204).end(); // نرد فورًا، الإرسال يكمل في الخلفية
});

/* ================= 404 و أخطاء ================= */
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).end();
  if (err instanceof SyntaxError) return res.status(400).end();
  console.error('Unhandled:', err?.message);
  res.status(500).json({ ok: false });
});

/* ================= التشغيل ================= */
const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, () => console.log('Listening on ' + PORT));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}

process.on('unhandledRejection', e => console.error('unhandledRejection:', e));