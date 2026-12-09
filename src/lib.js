// أدوات مشتركة: مخزن الجلسات، الرفع، الصلاحيات، CSRF، التنسيق
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const session = require('express-session');
const { db, getSettings } = require('./db');

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- مخزن جلسات في SQLite ----------
class SqliteStore extends session.Store {
  constructor() {
    super();
    this.getS = db.prepare('SELECT sess FROM sessions WHERE sid=? AND expires>?');
    this.setS = db.prepare('INSERT INTO sessions(sid,sess,expires) VALUES(?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expires=excluded.expires');
    this.delS = db.prepare('DELETE FROM sessions WHERE sid=?');
    setInterval(() => db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now()), 3600e3).unref();
  }
  get(sid, cb) {
    try { const r = this.getS.get(sid, Date.now()); cb(null, r ? JSON.parse(r.sess) : null); } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 864e5;
      this.setS.run(sid, JSON.stringify(sess), exp); cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) { try { this.delS.run(sid); cb && cb(null); } catch (e) { cb && cb(e); } }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

// ---------- الرفع ----------
const ALLOWED = {
  image: ['.jpg', '.jpeg', '.png', '.gif', '.webp'],
  doc: ['.pdf', '.doc', '.docx', '.txt', '.ppt', '.pptx', '.xls', '.xlsx'],
  archive: ['.zip', '.rar', '.7z'],
  design: ['.psd', '.ai', '.eps', '.cdr', '.tif', '.tiff', '.ttf', '.otf'],
  media: ['.mp4', '.webm', '.mov', '.mp3', '.wav', '.ogg', '.m4a'],
};
const ALL_EXT = Object.values(ALLOWED).flat();
const IMAGE_EXT = ALLOWED.image;

function makeUpload(onlyImages = false) {
  const maxMb = parseInt(getSettings().upload_max_mb || '200', 10);
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const d = new Date();
        const sub = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}`;
        fs.mkdirSync(path.join(UPLOAD_DIR, sub), { recursive: true });
        cb(null, path.join(UPLOAD_DIR, sub));
      },
      filename: (req, file, cb) => {
        cb(null, crypto.randomBytes(12).toString('hex') + path.extname(file.originalname).toLowerCase());
      },
    }),
    limits: { fileSize: maxMb * 1024 * 1024, files: 20 },
    fileFilter: (req, file, cb) => {
      // multer يقرأ الاسم كـ latin1؛ نعيده إلى UTF-8 لدعم الأسماء الفارسية/العربية
      file.originalname = Buffer.from(file.originalname, 'latin1').toString('utf8');
      const ext = path.extname(file.originalname).toLowerCase();
      const list = onlyImages ? IMAGE_EXT : ALL_EXT;
      if (!list.includes(ext)) return cb(new Error(`نوع الملف غير مسموح: ${ext || 'بدون امتداد'}`));
      cb(null, true);
    },
  });
}

// تشغيل multer كـ middleware مع تحويل الأخطاء إلى رسالة flash
function upload(fields, onlyImages = false) {
  return (req, res, next) => {
    makeUpload(onlyImages).fields(fields)(req, res, err => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? 'حجم الملف أكبر من الحد المسموح' : err.message;
        flash(req, 'error', msg);
        return back(req, res);
      }
      next();
    });
  };
}

// حفظ ملف مرفوع في جدول files وإرجاع رقمه
function saveFile(file, userId, folder = 'عمومی', title = '') {
  if (!file) return null;
  const rel = path.relative(UPLOAD_DIR, file.path).split(path.sep).join('/');
  const r = db.prepare('INSERT INTO files(title,original_name,stored_name,mime,size,folder,uploaded_by) VALUES (?,?,?,?,?,?,?)')
    .run(title || file.originalname, file.originalname, rel, file.mimetype, file.size, folder || 'عمومی', userId || null);
  return r.lastInsertRowid;
}

function deleteFile(id) {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  if (!f) return false;
  const p = path.join(UPLOAD_DIR, f.stored_name);
  if (p.startsWith(UPLOAD_DIR)) fs.rm(p, { force: true }, () => {});
  db.prepare('DELETE FROM files WHERE id=?').run(id);
  return true;
}

function fileUrl(id) { return id ? `/f/${id}` : null; }
function isImage(f) { return f && IMAGE_EXT.includes(path.extname(f.original_name || f.stored_name).toLowerCase()); }

// ---------- الصلاحيات ----------
const ROLES = {
  superadmin: { label: 'مدیر کل', level: 100 },
  admin: { label: 'مدیر', level: 80 },
  editor: { label: 'ویراستار محتوا', level: 50 },
  artist: { label: 'هنرمند', level: 20 },
  user: { label: 'کاربر', level: 10 },
};
const level = u => (u && ROLES[u.role] ? ROLES[u.role].level : 0);

function requireLogin(req, res, next) {
  if (!req.user) { flash(req, 'error', 'ابتدا وارد حساب کاربری شوید'); return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl)); }
  next();
}
function requireRole(minRole) {
  return (req, res, next) => {
    if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    if (level(req.user) < ROLES[minRole].level) return res.status(403).render('error', { title: 'دسترسی غیرمجاز', message: 'شما مجوز دسترسی به این بخش را ندارید.' });
    next();
  };
}

// ---------- CSRF ----------
function csrfToken(req) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  return req.session.csrf;
}
function csrfCheck(req, res, next) {
  if (req.method !== 'POST') return next();
  const t = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!t || !req.session.csrf || t.length !== req.session.csrf.length ||
      !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(req.session.csrf))) {
    // حذف الملفات المرفوعة في طلب مرفوض
    for (const arr of Object.values(req.files || {})) for (const f of [].concat(arr)) fs.rm(f.path, { force: true }, () => {});
    return res.status(403).render('error', { title: 'خطای امنیتی', message: 'نشست شما منقضی شده است. صفحه را دوباره بارگذاری کنید.' });
  }
  next();
}

// ---------- رسائل flash ----------
function back(req, res, fallback = '/') {
  const ref = req.get('Referer');
  try { if (ref && new URL(ref).host === req.get('host')) return res.redirect(ref); } catch {}
  res.redirect(fallback);
}
function flash(req, type, msg) { (req.session.flash ||= []).push({ type, msg }); }

// ---------- التنسيق ----------
const faDate = s => {
  if (!s) return '';
  try { return new Intl.DateTimeFormat('fa-IR', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(s.replace(' ', 'T') + 'Z')); }
  catch { return s; }
};
const faNum = n => Number(n || 0).toLocaleString('fa-IR');
function fmtSize(b) {
  if (b < 1024) return faNum(b) + ' بایت';
  if (b < 1048576) return faNum((b / 1024).toFixed(1)) + ' کیلوبایت';
  if (b < 1073741824) return faNum((b / 1048576).toFixed(1)) + ' مگابایت';
  return faNum((b / 1073741824).toFixed(2)) + ' گیگابایت';
}
function paginate(total, page, perPage) {
  const pages = Math.max(1, Math.ceil(total / perPage));
  const p = Math.min(Math.max(1, parseInt(page, 10) || 1), pages);
  return { page: p, pages, total, offset: (p - 1) * perPage, perPage };
}
const str = (v, max = 5000) => String(v ?? '').trim().slice(0, max);
const int = v => (v === undefined || v === '' || v === null ? null : parseInt(v, 10) || null);

module.exports = {
  SqliteStore, UPLOAD_DIR, ALLOWED, ALL_EXT, IMAGE_EXT, upload, saveFile, deleteFile, fileUrl, isImage,
  ROLES, level, requireLogin, requireRole, csrfToken, csrfCheck, flash, back, faDate, faNum, fmtSize, paginate, str, int,
};
