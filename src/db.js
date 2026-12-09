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

// ---------- الترجمة: أعمدة إضافية لكل لغة ----------
const ML_FIELDS = {
  artworks: ['title', 'description'],
  terms: ['name', 'description'],
  news: ['title', 'summary', 'body'],
  courses: ['title', 'summary', 'body', 'level', 'duration', 'price'],
};
const ML_SETTINGS = ['site_name', 'site_tagline', 'about', 'footer_text', 'contact_address'];
const OTHER_LANGS = ['ar', 'en'];
function migrate() {
  for (const [table, fields] of Object.entries(ML_FIELDS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const f of fields) for (const l of OTHER_LANGS) {
      if (!have.has(`${f}_${l}`)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${f}_${l} TEXT NOT NULL DEFAULT ''`);
    }
  }
}
migrate();

// ---------- بيانات أولية ----------
// [فارسی, العربية, English]
const SEED_TERMS = {
  topic: [['قرآنی', 'قرآني', 'Quranic'], ['نبوی', 'نبوي', 'Prophetic'], ['اهل بیت (ع)', 'أهل البيت (ع)', 'Ahl al-Bayt'], ['عاشورایی', 'عاشورائي', 'Ashura'],
    ['مهدویت', 'المهدوية', 'Mahdism'], ['شهادت', 'الشهادة', 'Martyrdom'], ['دفاع مقدس', 'الدفاع المقدس', 'Sacred Defense'], ['انقلاب اسلامی', 'الثورة الإسلامية', 'Islamic Revolution'],
    ['فلسطین و مقاومت', 'فلسطين والمقاومة', 'Palestine & Resistance'], ['رضوی', 'رضوي', 'Razavi']],
  technique: [['دیجیتال', 'رقمي', 'Digital'], ['تایپوگرافی', 'تايبوغرافي', 'Typography'], ['موشن گرافیک', 'موشن غرافيك', 'Motion graphics'], ['رنگ و روغن', 'زيتي', 'Oil paint'],
    ['آبرنگ', 'ألوان مائية', 'Watercolor'], ['قلم و مرکب', 'قلم وحبر', 'Pen & ink'], ['کاشی', 'كاشي', 'Tile'], ['کلاژ', 'كولاج', 'Collage'], ['سه‌بعدی (3D)', 'ثلاثي الأبعاد (3D)', '3D'],
    ['عکاسی', 'تصوير فوتوغرافي', 'Photography'], ['معرق', 'تطعيم', 'Marquetry'], ['سفال', 'فخار', 'Pottery']],
  branch: [['خوشنویسی', 'الخط', 'Calligraphy'], ['نقاشی', 'الرسم', 'Painting'], ['گرافیک و پوستر', 'الغرافيك والملصقات', 'Graphic & poster'], ['تصویرسازی', 'الرسم التوضيحي', 'Illustration'],
    ['عکاسی', 'التصوير', 'Photography'], ['مجسمه‌سازی', 'النحت', 'Sculpture'], ['نگارگری', 'المنمنمات', 'Miniature'], ['صنایع دستی', 'الحرف اليدوية', 'Handicrafts'], ['معماری', 'العمارة', 'Architecture']],
  period: [['معاصر', 'معاصر', 'Contemporary'], ['قاجار', 'القاجاري', 'Qajar'], ['صفوی', 'الصفوي', 'Safavid'], ['تیموری', 'التيموري', 'Timurid'], ['ایلخانی', 'الإيلخاني', 'Ilkhanid'], ['سلجوقی', 'السلجوقي', 'Seljuk']],
};

function seed() {
  const defaults = {
    site_name: 'نگارخانه هنر آیینی', site_name_ar: 'معرض الفن الشعائري', site_name_en: 'Gallery of Devotional Art',
    site_tagline: 'پایگاه آثار هنرمندان متعهد', site_tagline_ar: 'منصة أعمال الفنانين الملتزمين', site_tagline_en: 'A home for the works of committed artists',
    about: 'این پایگاه فضایی است برای معرفی و نمایش آثار هنری با مضامین دینی و آیینی. اهداف ما: ایجاد آرشیو آثار هنری قدیم و معاصر، معرفی هنرمندان متعهد به جامعه هنری، و آموزش هنر از طریق مدرسه آنلاین.',
    about_ar: 'هذه المنصة فضاء للتعريف بالأعمال الفنية ذات المضامين الدينية والشعائرية وعرضها. أهدافنا: إنشاء أرشيف للأعمال الفنية القديمة والمعاصرة، وتعريف المجتمع الفني بالفنانين الملتزمين، وتعليم الفن عبر المدرسة الإلكترونية.',
    about_en: 'This platform showcases artworks with religious and devotional themes. Our goals: building an archive of historic and contemporary art, introducing committed artists to the art community, and teaching art through our online school.',
    contact_phone: '', contact_email: '', contact_address: '', contact_address_ar: '', contact_address_en: '',
    footer_text: 'تمامی حقوق محفوظ است.', footer_text_ar: 'جميع الحقوق محفوظة.', footer_text_en: 'All rights reserved.',
    upload_max_mb: '200', allow_registration: '1', comments_moderation: '1', default_lang: 'fa',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  if (!db.prepare('SELECT COUNT(*) c FROM terms').get().c) {
    const insT = db.prepare('INSERT INTO terms(type,name,name_ar,name_en,slug,sort) VALUES (?,?,?,?,?,?)');
    for (const [type, rows] of Object.entries(SEED_TERMS)) rows.forEach(([fa, ar, en], i) => insT.run(type, fa, ar, en, slugify(fa), i));
  } else {
    // ترجمة التصنيفات الافتراضية في قواعد البيانات القديمة
    const up = db.prepare("UPDATE terms SET name_ar=CASE WHEN name_ar='' THEN ? ELSE name_ar END, name_en=CASE WHEN name_en='' THEN ? ELSE name_en END WHERE type=? AND name=?");
    for (const [type, rows] of Object.entries(SEED_TERMS)) for (const [fa, ar, en] of rows) up.run(ar, en, type, fa);
  }

  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (!userCount) {
    const email = process.env.ADMIN_EMAIL || 'admin@example.com';
    const pass = process.env.ADMIN_PASSWORD || 'admin12345';
    db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,'superadmin')")
      .run('مدیر کل', email, bcrypt.hashSync(pass, 10));
    console.log(`\n[setup] Super admin created: ${email} / ${pass}  <- change this password now\n`);
  }

  if (!db.prepare('SELECT COUNT(*) c FROM news').get().c) {
    db.prepare('INSERT INTO news(title,title_ar,title_en,slug,summary,summary_ar,summary_en,body,body_ar,body_en) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'راه‌اندازی پایگاه', 'إطلاق المنصة', 'Platform launch', 'launch',
      'نسخه جدید پایگاه با امکانات گالری، مدرسه و شبکه هنرمندان راه‌اندازی شد.', 'أُطلقت النسخة الجديدة من المنصة مع المعرض والمدرسة وشبكة الفنانين.', 'The new platform has launched with a gallery, a school and an artist network.',
      'هنرمندان می‌توانند پس از ثبت‌نام آثار خود را ارسال کنند تا پس از بررسی در گالری منتشر شود.', 'يمكن للفنانين بعد التسجيل إرسال أعمالهم لتُنشر في المعرض بعد المراجعة.', 'After signing up, artists can submit their works to be published in the gallery after review.');
  }
  if (!db.prepare('SELECT COUNT(*) c FROM courses').get().c) {
    const c = db.prepare(`INSERT INTO courses(slug,title,title_ar,title_en,summary,summary_ar,summary_en,level,level_ar,level_en,duration,duration_ar,duration_en,price,price_ar,price_en)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const free = ['رایگان', 'مجاني', 'Free'];
    c.run('poster-design', 'طراحی پوستر', 'تصميم الملصقات', 'Poster design',
      'اصول ترکیب‌بندی، رنگ و تایپوگرافی در طراحی پوستر.', 'أسس التكوين واللون والتايبوغرافي في تصميم الملصقات.', 'Composition, colour and typography for poster design.',
      'مقدماتی', 'مبتدئ', 'Beginner', '۸ جلسه', '8 جلسات', '8 sessions', ...free);
    c.run('illustration', 'تصویرسازی: طراحی شخصیت و صحنه', 'الرسم التوضيحي: تصميم الشخصيات والمشاهد', 'Illustration: character & scene design',
      'طراحی کاراکتر و فضا برای تصویرسازی و کمیک.', 'تصميم الشخصيات والأجواء للرسم التوضيحي والقصص المصورة.', 'Designing characters and settings for illustration and comics.',
      'متوسط', 'متوسط', 'Intermediate', '۱۰ جلسه', '10 جلسات', '10 sessions', ...free);
    c.run('coreldraw', 'آموزش کورل دراو', 'تعليم كورل درو', 'CorelDRAW essentials',
      'کار با نرم‌افزار CorelDRAW از پایه.', 'العمل على برنامج CorelDRAW من الصفر.', 'Learn CorelDRAW from scratch.',
      'مقدماتی', 'مبتدئ', 'Beginner', '۶ جلسه', '6 جلسات', '6 sessions', ...free);
  }
}
seed();

module.exports = { db, slugify, uniqueSlug, getSettings, setSetting, log, DATA_DIR, ML_FIELDS, ML_SETTINGS };
