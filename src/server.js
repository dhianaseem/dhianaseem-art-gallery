const path = require('path');
const fs = require('fs');
const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const { db, getSettings } = require('./db');
const L = require('./lib');
const I = require('./i18n');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

// سر الجلسات: يُحفظ في ملف عند أول تشغيل إن لم يُحدَّد في البيئة
const secretFile = path.join(require('./db').DATA_DIR, '.session-secret');
if (!process.env.SESSION_SECRET && !fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));
const SECRET = process.env.SESSION_SECRET || fs.readFileSync(secretFile, 'utf8');

app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '7d' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(session({
  store: new L.SqliteStore(),
  secret: SECRET,
  name: 'sid',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 30 * 864e5 },
}));

// اختيار اللغة: ?lang=  ثم الكوكي  ثم لغة الموقع الافتراضية
function cookieLang(req) {
  const m = /(?:^|;\s*)lang=(fa|ar|en)\b/.exec(req.get('cookie') || '');
  return m && m[1];
}
app.get('/lang/:code', (req, res) => {
  const code = I.CODES.includes(req.params.code) ? req.params.code : 'fa';
  res.cookie('lang', code, { maxAge: 365 * 864e5, sameSite: 'lax', httpOnly: false });
  L.back(req, res);
});
app.use((req, res, next) => {
  const site = getSettings();
  let lang = I.CODES.includes(req.query.lang) ? req.query.lang : cookieLang(req);
  if (!I.CODES.includes(lang)) lang = I.CODES.includes(site.default_lang) ? site.default_lang : 'fa';
  if (req.query.lang && I.CODES.includes(req.query.lang)) res.cookie('lang', lang, { maxAge: 365 * 864e5, sameSite: 'lax' });
  req.lang = lang;
  req.t = I.makeT(lang);
  req.L = I.makeL(lang, site.default_lang || 'fa');
  // إعدادات الموقع المترجمة: S('site_name')
  req.S = key => req.L(site, key);
  res.locals.site = site;
  res.locals.lang = lang;
  res.locals.dir = I.LANGS[lang].dir;
  res.locals.LANGS = I.LANGS;
  res.locals.t = req.t;
  res.locals.L = req.L;
  res.locals.S = req.S;
  Object.assign(res.locals, I.formatters(lang));
  next();
});

// تحميل المستخدم والمتغيرات العامة للقوالب
app.use((req, res, next) => {
  req.user = null;
  if (req.session.uid) {
    const u = db.prepare('SELECT id,name,email,role,active,avatar_file_id FROM users WHERE id=?').get(req.session.uid);
    if (u && u.active) req.user = u; else delete req.session.uid;
  }
  res.locals.user = req.user;
  res.locals.csrf = L.csrfToken(req);
  res.locals.path = req.path;
  res.locals.query = req.query;
  res.locals.flash = req.session.flash || [];
  req.session.flash = [];
  Object.assign(res.locals, {
    fileUrl: L.fileUrl, ROLES: L.ROLES, level: L.level, roleLabel: r => req.t('role_' + r),
    isAdmin: L.level(req.user) >= L.ROLES.editor.level, title: '',
  });
  next();
});
// فحص CSRF لكل الطلبات غير متعددة الأجزاء (المتعددة تُفحص بعد multer)
app.use((req, res, next) => (req.is('multipart/form-data') ? next() : L.csrfCheck(req, res, next)));

// تقديم الملفات: /f/:id للعرض، /download/:id للتنزيل مع عدّاد
function sendStored(req, res, asDownload) {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).render('error', { title: req.t('not_found'), message: req.t('file_not_found') });
  const p = path.join(L.UPLOAD_DIR, f.stored_name);
  if (!p.startsWith(L.UPLOAD_DIR) || !fs.existsSync(p)) return res.status(404).render('error', { title: req.t('not_found'), message: req.t('file_not_found') });
  if (asDownload) {
    db.prepare('UPDATE files SET downloads=downloads+1 WHERE id=?').run(f.id);
    return res.download(p, f.original_name);
  }
  // الصور فقط تُعرض داخل المتصفح؛ ما عداها يُنزَّل
  if (!L.isImage(f) && !/^(video|audio)\//.test(f.mime) && f.mime !== 'application/pdf') return res.download(p, f.original_name);
  res.set('Cache-Control', 'public, max-age=604800');
  res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
  res.sendFile(p);
}
app.get('/f/:id', (req, res) => sendStored(req, res, false));
app.get('/download/:id', (req, res) => sendStored(req, res, true));

app.use('/', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));
app.use('/', require('./routes/public'));

app.use((req, res) => res.status(404).render('error', { title: req.t('not_found'), message: req.t('not_found_msg') }));
app.use((err, req, res, next) => {
  console.error(err);
  const t = req.t || (k => k);
  res.status(500).render('error', { title: t('server_error'), message: t('server_error_msg') });
});

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
