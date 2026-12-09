// قاعدة البيانات: SQLite عبر better-sqlite3
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'site.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user'
    CHECK (role IN ('superadmin','admin','editor','artist','user')),
  bio TEXT DEFAULT '',
  avatar_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_login TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT DEFAULT '',
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  folder TEXT NOT NULL DEFAULT 'عمومی',
  downloads INTEGER NOT NULL DEFAULT 0,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- التصنيفات: موضوع / تقنية / فرع فني / حقبة
CREATE TABLE IF NOT EXISTS terms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK (type IN ('topic','technique','branch','period')),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  UNIQUE(type, slug)
);

CREATE TABLE IF NOT EXISTS artworks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  artist_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  artist_name TEXT DEFAULT '',
  image_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  download_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  year TEXT DEFAULT '',
  dimensions TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','pending','draft','rejected')),
  featured INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS artwork_terms (
  artwork_id INTEGER NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
  term_id INTEGER NOT NULL REFERENCES terms(id) ON DELETE CASCADE,
  PRIMARY KEY (artwork_id, term_id)
);

CREATE TABLE IF NOT EXISTS likes (
  artwork_id INTEGER NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
  voter TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (artwork_id, voter)
);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artwork_id INTEGER NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  summary TEXT DEFAULT '',
  body TEXT DEFAULT '',
  image_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  published INTEGER NOT NULL DEFAULT 1,
  views INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  teacher TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  body TEXT DEFAULT '',
  level TEXT DEFAULT 'مقدماتی',
  duration TEXT DEFAULT '',
  price TEXT DEFAULT 'رایگان',
  image_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  attachment_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT DEFAULT '',
  subject TEXT DEFAULT '',
  body TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artworks_status ON artworks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_terms_type ON terms(type, sort);
`);

// ---------- أدوات مساعدة ----------
function slugify(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[ً-ْٰ]/g, '') // التشكيل
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

function uniqueSlug(table, text, excludeId = null) {
  const base = slugify(text);
  let slug = base;
  let i = 1;
  const stmt = db.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id IS NOT ?`);
  while (stmt.get(slug, excludeId)) slug = `${base}-${i++}`;
  return slug;
}

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, value);
}

function log(userId, action, details = '') {
  db.prepare('INSERT INTO activity_log(user_id, action, details) VALUES (?,?,?)').run(userId || null, action, details);
}

// ---------- بيانات أولية ----------
function seed() {
  const defaults = {
    site_name: 'نگارخانه هنر آیینی',
    site_tagline: 'پایگاه آثار هنرمندان متعهد',
    about: 'این پایگاه فضایی است برای معرفی و نمایش آثار هنری با مضامین دینی و آیینی. اهداف ما: ایجاد آرشیو آثار هنری قدیم و معاصر، معرفی هنرمندان متعهد به جامعه هنری، و آموزش هنر از طریق مدرسه آنلاین.',
    contact_phone: '',
    contact_email: '',
    contact_address: '',
    footer_text: 'تمامی حقوق محفوظ است.',
    upload_max_mb: '200',
    allow_registration: '1',
    comments_moderation: '1',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  const termCount = db.prepare('SELECT COUNT(*) c FROM terms').get().c;
  if (!termCount) {
    const t = {
      topic: ['قرآنی', 'نبوی', 'اهل بیت (ع)', 'عاشورایی', 'مهدویت', 'شهادت', 'دفاع مقدس', 'انقلاب اسلامی', 'فلسطین و مقاومت', 'رضوی'],
      technique: ['دیجیتال', 'تایپوگرافی', 'موشن گرافیک', 'رنگ و روغن', 'آبرنگ', 'قلم و مرکب', 'کاشی', 'کلاژ', 'سه‌بعدی (3D)', 'عکاسی', 'معرق', 'سفال'],
      branch: ['خوشنویسی', 'نقاشی', 'گرافیک و پوستر', 'تصویرسازی', 'عکاسی', 'مجسمه‌سازی', 'نگارگری', 'صنایع دستی', 'معماری'],
      period: ['معاصر', 'قاجار', 'صفوی', 'تیموری', 'ایلخانی', 'سلجوقی'],
    };
    const insT = db.prepare('INSERT INTO terms(type,name,slug,sort) VALUES (?,?,?,?)');
    for (const [type, names] of Object.entries(t)) names.forEach((n, i) => insT.run(type, n, slugify(n), i));
  }

  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (!userCount) {
    const email = process.env.ADMIN_EMAIL || 'admin@example.com';
    const pass = process.env.ADMIN_PASSWORD || 'admin12345';
    db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,'superadmin')")
      .run('مدیر کل', email, bcrypt.hashSync(pass, 10));
    console.log(`\n[setup] تم إنشاء المدير العام: ${email} / ${pass}  ← غيّر كلمة المرور فوراً\n`);
  }

  if (!db.prepare('SELECT COUNT(*) c FROM news').get().c) {
    db.prepare('INSERT INTO news(title,slug,summary,body) VALUES (?,?,?,?)').run(
      'راه‌اندازی پایگاه', 'راه-اندازی-پایگاه',
      'نسخه جدید پایگاه با امکانات گالری، مدرسه و شبکه هنرمندان راه‌اندازی شد.',
      'نسخه جدید پایگاه راه‌اندازی شد. هنرمندان می‌توانند پس از ثبت‌نام آثار خود را ارسال کنند تا پس از بررسی در گالری منتشر شود.');
  }
  if (!db.prepare('SELECT COUNT(*) c FROM courses').get().c) {
    const c = db.prepare('INSERT INTO courses(title,slug,teacher,summary,level,duration) VALUES (?,?,?,?,?,?)');
    c.run('طراحی پوستر', 'طراحی-پوستر', '', 'اصول ترکیب‌بندی، رنگ و تایپوگرافی در طراحی پوستر.', 'مقدماتی', '۸ جلسه');
    c.run('تصویرسازی: طراحی شخصیت و صحنه', 'تصویرسازی', '', 'طراحی کاراکتر و فضا برای تصویرسازی و کمیک.', 'متوسط', '۱۰ جلسه');
    c.run('آموزش کورل دراو', 'کورل-دراو', '', 'کار با نرم‌افزار CorelDRAW از پایه.', 'مقدماتی', '۶ جلسه');
  }
}
seed();

module.exports = { db, slugify, uniqueSlug, getSettings, setSetting, log, DATA_DIR };
