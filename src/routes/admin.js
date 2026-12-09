// لوحة الإدارة
const router = require('express').Router();
const path = require('path');
const bcrypt = require('bcryptjs');
const { db, uniqueSlug, slugify, getSettings, setSetting, log, ML_FIELDS, ML_SETTINGS } = require('../db');
const { CODES, col } = require('../i18n');
const L = require('../lib');

const TERM_TYPES = { topic: 'topics', technique: 'techniques', branch: 'branches', period: 'periods' };
const STATUSES = ['published', 'pending', 'draft', 'rejected'];
const editor = L.requireRole('editor');
const admin = L.requireRole('admin');
const up = (fields, img) => [L.upload(fields, img), L.csrfCheck];

router.use(editor);
router.use((req, res, next) => {
  res.locals.counts = {
    pending: db.prepare("SELECT COUNT(*) c FROM artworks WHERE status='pending'").get().c,
    comments: db.prepare('SELECT COUNT(*) c FROM comments WHERE approved=0').get().c,
    messages: db.prepare('SELECT COUNT(*) c FROM messages WHERE is_read=0').get().c,
  };
  res.locals.TERM_TYPES = TERM_TYPES;
  res.locals.STATUSES = STATUSES;
  res.locals.CODES = CODES;
  next();
});

// قيم الحقول المترجمة من النموذج: { title: '...', title_ar: '...', title_en: '...' }
function mlValues(req, table, max = 50000) {
  const out = {};
  for (const f of ML_FIELDS[table]) for (const l of CODES) out[col(f, l)] = L.str(req.body[col(f, l)], max);
  return out;
}
// أول قيمة غير فارغة لحقل في أي لغة (لتوليد المعرّف والتحقق)
const firstOf = (vals, f) => CODES.map(l => vals[col(f, l)]).find(Boolean) || '';

// قائمة الملفات لاختيار ملف موجود في النماذج
const fileOptions = (imagesOnly) => db.prepare('SELECT id, title, original_name, mime, size FROM files ORDER BY id DESC LIMIT 500').all()
  .filter(f => !imagesOnly || L.isImage(f));

// يحدد الملف: مرفوع جديد > ملف موجود مختار > القيمة القديمة
function pickFile(req, field, folder, current) {
  const f = req.files?.[field]?.[0];
  if (f) return L.saveFile(f, req.user.id, folder);
  if (req.body[field + '_remove'] === '1') return null;
  const existing = L.int(req.body[field + '_existing']);
  if (existing && db.prepare('SELECT 1 FROM files WHERE id=?').get(existing)) return existing;
  return current ?? null;
}

// إدراج أو تحديث سجل من كائن أعمدة
function upsert(table, id, data) {
  const keys = Object.keys(data);
  if (id) {
    db.prepare(`UPDATE ${table} SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map(k => data[k]), id);
    return id;
  }
  return db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(k => data[k])).lastInsertRowid;
}

// ---------- لوحة المعلومات ----------
router.get('/', (req, res) => {
  const q = s => db.prepare(s).get().c;
  const stats = {
    artworks: q("SELECT COUNT(*) c FROM artworks WHERE status='published'"),
    pending: res.locals.counts.pending,
    users: q('SELECT COUNT(*) c FROM users'),
    artists: q("SELECT COUNT(*) c FROM users WHERE role='artist'"),
    files: q('SELECT COUNT(*) c FROM files'),
    size: db.prepare('SELECT COALESCE(SUM(size),0) s FROM files').get().s,
    views: db.prepare('SELECT COALESCE(SUM(views),0) c FROM artworks').get().c,
    downloads: db.prepare('SELECT COALESCE(SUM(downloads),0) c FROM files').get().c,
    news: q('SELECT COUNT(*) c FROM news'), courses: q('SELECT COUNT(*) c FROM courses'),
  };
  const recent = db.prepare('SELECT * FROM artworks ORDER BY id DESC LIMIT 8').all();
  const logs = db.prepare('SELECT l.*, u.name FROM activity_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 10').all();
  res.render('admin/dashboard', { title: req.t('dashboard'), stats, recent, logs });
});

// ---------- الأعمال الفنية ----------
router.get('/artworks', (req, res) => {
  const where = [], params = [];
  if (STATUSES.includes(req.query.status)) { where.push('a.status=?'); params.push(req.query.status); }
  if (req.query.q) {
    where.push('(a.title LIKE ? OR a.title_ar LIKE ? OR a.title_en LIKE ? OR a.artist_name LIKE ?)');
    params.push(...Array(4).fill(`%${req.query.q}%`));
  }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM artworks a ${w}`).get(...params).c;
  const pg = L.paginate(total, req.query.page, 30);
  const items = db.prepare(`SELECT a.*, u.name artist_user FROM artworks a LEFT JOIN users u ON u.id=a.artist_id ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`)
    .all(...params, pg.perPage, pg.offset);
  res.render('admin/artworks', { title: req.t('artworks'), items, pg });
});

function artworkForm(req, res, a) {
  const terms = db.prepare('SELECT * FROM terms ORDER BY type, sort, name').all();
  const selected = a.id ? db.prepare('SELECT term_id FROM artwork_terms WHERE artwork_id=?').all(a.id).map(r => r.term_id) : [];
  const artists = db.prepare("SELECT id,name,role FROM users WHERE active=1 AND role IN ('artist','editor','admin','superadmin') ORDER BY name").all();
  res.render('admin/artwork-form', { title: req.t(a.id ? 'edit_artwork' : 'add_artwork'), a, terms, selected, artists, images: fileOptions(true), files: fileOptions(false) });
}
router.get('/artworks/new', (req, res) => artworkForm(req, res, { status: 'published' }));
router.get('/artworks/:id', (req, res, next) => {
  const a = db.prepare('SELECT * FROM artworks WHERE id=?').get(L.int(req.params.id));
  a ? artworkForm(req, res, a) : next();
});

router.post(['/artworks/new', '/artworks/:id'], ...up([{ name: 'image', maxCount: 1 }, { name: 'download', maxCount: 1 }]), (req, res) => {
  const id = L.int(req.params.id);
  const old = id ? db.prepare('SELECT * FROM artworks WHERE id=?').get(id) : {};
  if (id && !old) return res.redirect('/admin/artworks');
  const ml = mlValues(req, 'artworks');
  const anyTitle = firstOf(ml, 'title');
  if (!anyTitle) { L.flash(req, 'error', req.t('title_required')); return L.back(req, res); }
  const img = req.files?.image?.[0];
  if (img && !L.IMAGE_EXT.includes(path.extname(img.originalname).toLowerCase())) { L.flash(req, 'error', req.t('image_type')); return L.back(req, res); }
  const status = STATUSES.includes(req.body.status) ? req.body.status : 'draft';
  const artistId = L.int(req.body.artist_id);
  const artistName = L.str(req.body.artist_name, 150) || (artistId ? db.prepare('SELECT name FROM users WHERE id=?').get(artistId)?.name : '') || '';
  let newId = id;
  db.transaction(() => {
    const data = {
      ...ml,
      slug: L.str(req.body.slug) ? uniqueSlug('artworks', req.body.slug, id) : (id ? old.slug : uniqueSlug('artworks', anyTitle)),
      artist_id: artistId, artist_name: artistName,
      image_file_id: pickFile(req, 'image', 'Artworks', old.image_file_id),
      download_file_id: pickFile(req, 'download', 'Downloads', old.download_file_id),
      year: L.str(req.body.year, 20), dimensions: L.str(req.body.dimensions, 50), tags: L.str(req.body.tags, 300),
      status, featured: req.body.featured ? 1 : 0, updated_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    };
    if (!id) data.created_by = req.user.id;
    newId = upsert('artworks', id, data);
    db.prepare('DELETE FROM artwork_terms WHERE artwork_id=?').run(newId);
    const ins = db.prepare('INSERT OR IGNORE INTO artwork_terms(artwork_id,term_id) VALUES (?,?)');
    for (const t of [].concat(req.body.terms || [])) if (L.int(t)) ins.run(newId, L.int(t));
    log(req.user.id, id ? 'edit_artwork' : 'add_artwork', anyTitle);
  })();
  L.flash(req, 'success', req.t('saved'));
  res.redirect('/admin/artworks/' + newId);
});

router.post('/artworks/:id/status', (req, res) => {
  const s = req.body.status;
  if (STATUSES.includes(s)) {
    db.prepare("UPDATE artworks SET status=?, updated_at=datetime('now') WHERE id=?").run(s, L.int(req.params.id));
    log(req.user.id, 'artwork_status', `${req.params.id} → ${s}`);
  }
  L.back(req, res, '/admin/artworks');
});

router.post('/artworks/:id/delete', (req, res) => {
  const a = db.prepare('SELECT * FROM artworks WHERE id=?').get(L.int(req.params.id));
  if (a) {
    db.prepare('DELETE FROM artworks WHERE id=?').run(a.id);
    if (req.body.with_files === '1') {
      for (const f of [a.image_file_id, a.download_file_id]) if (f) try { L.deleteFile(f); } catch {}
    }
    log(req.user.id, 'delete_artwork', req.L(a, 'title'));
    L.flash(req, 'success', req.t('deleted'));
  }
  res.redirect('/admin/artworks');
});

// ---------- التصنيفات ----------
router.get('/terms', (req, res) => {
  const terms = db.prepare('SELECT t.*, (SELECT COUNT(*) FROM artwork_terms x WHERE x.term_id=t.id) cnt FROM terms t ORDER BY type, sort, name').all();
  res.render('admin/terms', { title: req.t('terms'), terms });
});
router.post('/terms', (req, res) => {
  const type = req.body.type, id = L.int(req.body.id);
  const ml = mlValues(req, 'terms', 1000);
  const anyName = firstOf(ml, 'name');
  if (!TERM_TYPES[type] || !anyName) { L.flash(req, 'error', req.t('type_name_required')); return res.redirect('/admin/terms'); }
  let slug = slugify(req.body.slug || anyName), i = 1; const base = slug;
  while (db.prepare('SELECT 1 FROM terms WHERE type=? AND slug=? AND id IS NOT ?').get(type, slug, id)) slug = `${base}-${i++}`;
  upsert('terms', id, { ...ml, type, slug, sort: L.int(req.body.sort) || 0 });
  log(req.user.id, id ? 'edit_term' : 'add_term', anyName);
  L.flash(req, 'success', req.t('saved')); res.redirect('/admin/terms#' + type);
});
router.post('/terms/:id/delete', (req, res) => {
  db.prepare('DELETE FROM terms WHERE id=?').run(L.int(req.params.id));
  log(req.user.id, 'delete_term', req.params.id);
  L.flash(req, 'success', req.t('deleted')); res.redirect('/admin/terms');
});

// ---------- مدير الملفات ----------
router.get('/files', (req, res) => {
  const where = [], params = [];
  if (req.query.folder) { where.push('f.folder=?'); params.push(String(req.query.folder)); }
  if (req.query.q) { where.push('(f.title LIKE ? OR f.original_name LIKE ?)'); params.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  if (req.query.type === 'image') where.push("f.mime LIKE 'image/%'");
  if (req.query.type === 'media') where.push("(f.mime LIKE 'video/%' OR f.mime LIKE 'audio/%')");
  if (req.query.type === 'other') where.push("f.mime NOT LIKE 'image/%' AND f.mime NOT LIKE 'video/%' AND f.mime NOT LIKE 'audio/%'");
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM files f ${w}`).get(...params).c;
  const pg = L.paginate(total, req.query.page, 40);
  const items = db.prepare(`SELECT f.*, u.name uploader FROM files f LEFT JOIN users u ON u.id=f.uploaded_by ${w} ORDER BY f.id DESC LIMIT ? OFFSET ?`).all(...params, pg.perPage, pg.offset);
  const folders = db.prepare('SELECT folder, COUNT(*) c, SUM(size) s FROM files GROUP BY folder ORDER BY folder').all();
  res.render('admin/files', { title: req.t('files'), items, pg, folders, allowed: L.ALLOWED, maxMb: getSettings().upload_max_mb });
});
router.post('/files', ...up([{ name: 'files', maxCount: 20 }]), (req, res) => {
  const list = req.files?.files || [];
  const folder = L.str(req.body.folder, 60) || 'General';
  for (const f of list) L.saveFile(f, req.user.id, folder);
  log(req.user.id, 'upload_files', `${list.length} → ${folder}`);
  L.flash(req, list.length ? 'success' : 'error', list.length ? req.t('n_uploaded', { n: res.locals.num(list.length) }) : req.t('no_file_selected'));
  res.redirect('/admin/files?folder=' + encodeURIComponent(folder));
});
router.post('/files/:id', (req, res) => {
  db.prepare('UPDATE files SET title=?, folder=? WHERE id=?').run(L.str(req.body.title, 200), L.str(req.body.folder, 60) || 'General', L.int(req.params.id));
  L.flash(req, 'success', req.t('file_updated')); L.back(req, res, '/admin/files');
});
router.post('/files/:id/delete', (req, res) => {
  const f = db.prepare('SELECT original_name FROM files WHERE id=?').get(L.int(req.params.id));
  if (f && L.deleteFile(L.int(req.params.id))) { log(req.user.id, 'delete_file', f.original_name); L.flash(req, 'success', req.t('file_deleted')); }
  L.back(req, res, '/admin/files');
});

// ---------- الأخبار ----------
router.get('/news', (req, res) => res.render('admin/news', { title: req.t('news_admin'), items: db.prepare('SELECT * FROM news ORDER BY id DESC').all() }));
router.get('/news/new', (req, res) => res.render('admin/news-form', { title: req.t('new_news'), n: { published: 1 }, images: fileOptions(true) }));
router.get('/news/:id', (req, res, next) => {
  const n = db.prepare('SELECT * FROM news WHERE id=?').get(L.int(req.params.id));
  n ? res.render('admin/news-form', { title: req.t('edit_news'), n, images: fileOptions(true) }) : next();
});
router.post(['/news/new', '/news/:id'], ...up([{ name: 'image', maxCount: 1 }], true), (req, res) => {
  const id = L.int(req.params.id), old = id ? db.prepare('SELECT * FROM news WHERE id=?').get(id) : {};
  if (id && !old) return res.redirect('/admin/news');
  const ml = mlValues(req, 'news');
  const anyTitle = firstOf(ml, 'title');
  if (!anyTitle) { L.flash(req, 'error', req.t('title_required')); return L.back(req, res); }
  const data = { ...ml, image_file_id: pickFile(req, 'image', 'News', old.image_file_id), published: req.body.published ? 1 : 0 };
  if (!id) Object.assign(data, { slug: uniqueSlug('news', anyTitle), author_id: req.user.id });
  const nid = upsert('news', id, data);
  log(req.user.id, id ? 'edit_news' : 'add_news', anyTitle);
  L.flash(req, 'success', req.t('saved')); res.redirect('/admin/news/' + nid);
});
router.post('/news/:id/delete', (req, res) => {
  db.prepare('DELETE FROM news WHERE id=?').run(L.int(req.params.id)); log(req.user.id, 'delete_news', req.params.id);
  L.flash(req, 'success', req.t('deleted')); res.redirect('/admin/news');
});

// ---------- الدورات (المدرسة) ----------
router.get('/courses', (req, res) => res.render('admin/courses', { title: req.t('courses'), items: db.prepare('SELECT * FROM courses ORDER BY id DESC').all() }));
router.get('/courses/new', (req, res) => res.render('admin/course-form', { title: req.t('new_course'), c: { published: 1 }, images: fileOptions(true), files: fileOptions(false) }));
router.get('/courses/:id', (req, res, next) => {
  const c = db.prepare('SELECT * FROM courses WHERE id=?').get(L.int(req.params.id));
  c ? res.render('admin/course-form', { title: req.t('edit_course'), c, images: fileOptions(true), files: fileOptions(false) }) : next();
});
router.post(['/courses/new', '/courses/:id'], ...up([{ name: 'image', maxCount: 1 }, { name: 'attachment', maxCount: 1 }]), (req, res) => {
  const id = L.int(req.params.id), old = id ? db.prepare('SELECT * FROM courses WHERE id=?').get(id) : {};
  if (id && !old) return res.redirect('/admin/courses');
  const ml = mlValues(req, 'courses');
  const anyTitle = firstOf(ml, 'title');
  if (!anyTitle) { L.flash(req, 'error', req.t('title_required')); return L.back(req, res); }
  const data = {
    ...ml, teacher: L.str(req.body.teacher, 150),
    image_file_id: pickFile(req, 'image', 'Courses', old.image_file_id),
    attachment_file_id: pickFile(req, 'attachment', 'Courses', old.attachment_file_id),
    published: req.body.published ? 1 : 0,
  };
  if (!id) data.slug = uniqueSlug('courses', anyTitle);
  const cid = upsert('courses', id, data);
  log(req.user.id, id ? 'edit_course' : 'add_course', anyTitle);
  L.flash(req, 'success', req.t('saved')); res.redirect('/admin/courses/' + cid);
});
router.post('/courses/:id/delete', (req, res) => {
  db.prepare('DELETE FROM courses WHERE id=?').run(L.int(req.params.id)); log(req.user.id, 'delete_course', req.params.id);
  L.flash(req, 'success', req.t('deleted')); res.redirect('/admin/courses');
});

// ---------- التعليقات ----------
router.get('/comments', (req, res) => {
  const items = db.prepare(`SELECT c.*, a.title, a.title_ar, a.title_en, a.slug art_slug FROM comments c JOIN artworks a ON a.id=c.artwork_id
    ORDER BY c.approved, c.id DESC LIMIT 300`).all();
  res.render('admin/comments', { title: req.t('comments'), items });
});
router.post('/comments/:id', (req, res) => {
  const id = L.int(req.params.id);
  if (req.body.action === 'approve') db.prepare('UPDATE comments SET approved=1 WHERE id=?').run(id);
  if (req.body.action === 'delete') db.prepare('DELETE FROM comments WHERE id=?').run(id);
  res.redirect('/admin/comments');
});

// ================== للمدراء فقط ==================
// يمكن للمستخدم إدارة الأدوار الأدنى من دوره فقط؛ المدير العام يدير الجميع
const canManage = (actor, role) => actor.role === 'superadmin' || L.ROLES[role].level < L.level(actor);
const assignableRoles = actor => Object.keys(L.ROLES).filter(r => canManage(actor, r));

router.get('/users', admin, (req, res) => {
  const where = [], params = [];
  if (req.query.role && L.ROLES[req.query.role]) { where.push('role=?'); params.push(req.query.role); }
  if (req.query.q) { where.push('(name LIKE ? OR email LIKE ?)'); params.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM users ${w}`).get(...params).c;
  const pg = L.paginate(total, req.query.page, 50);
  const items = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM artworks a WHERE a.artist_id=u.id) works FROM users u ${w}
    ORDER BY CASE role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 WHEN 'artist' THEN 3 ELSE 4 END, id DESC LIMIT ? OFFSET ?`).all(...params, pg.perPage, pg.offset);
  res.render('admin/users', { title: req.t('users'), items, pg, canManage: r => canManage(req.user, r) });
});
router.get('/users/new', admin, (req, res) => res.render('admin/user-form', { title: req.t('add_user'), u: { role: L.ROLES[req.query.role] ? req.query.role : 'editor', active: 1 }, roles: assignableRoles(req.user) }));
router.get('/users/:id', admin, (req, res, next) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(L.int(req.params.id));
  if (!u) return next();
  if (!canManage(req.user, u.role) && u.id !== req.user.id) return res.status(403).render('error', { title: req.t('forbidden'), message: req.t('cannot_edit_higher') });
  res.render('admin/user-form', { title: req.t('edit_user'), u, roles: assignableRoles(req.user) });
});
router.post(['/users/new', '/users/:id'], admin, (req, res) => {
  const id = L.int(req.params.id);
  const old = id ? db.prepare('SELECT * FROM users WHERE id=?').get(id) : null;
  if (id && !old) return res.redirect('/admin/users');
  const self = old && old.id === req.user.id;
  if (old && !self && !canManage(req.user, old.role)) { L.flash(req, 'error', req.t('cannot_edit_user')); return res.redirect('/admin/users'); }
  const name = L.str(req.body.name, 100), email = L.str(req.body.email, 200).toLowerCase(), pass = String(req.body.password || '');
  const role = self ? old.role : req.body.role; // لا يمكن تغيير دور النفس
  const active = self ? 1 : (req.body.active ? 1 : 0);
  const back = () => res.redirect(id ? '/admin/users/' + id : '/admin/users/new');
  if (!L.ROLES[role] || (!self && !canManage(req.user, role))) { L.flash(req, 'error', req.t('role_not_allowed')); return back(); }
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { L.flash(req, 'error', req.t('name_email_required')); return back(); }
  if (db.prepare('SELECT 1 FROM users WHERE email=? AND id IS NOT ?').get(email, id)) { L.flash(req, 'error', req.t('email_taken')); return back(); }
  if ((!id || pass) && pass.length < 8) { L.flash(req, 'error', req.t('pass_min')); return back(); }
  if (id) {
    db.prepare('UPDATE users SET name=?,email=?,role=?,active=?,bio=? WHERE id=?').run(name, email, role, active, L.str(req.body.bio, 2000), id);
    if (pass) db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(pass, 10), id);
    log(req.user.id, 'edit_user', `${email} (${role})`);
  } else {
    const r = db.prepare('INSERT INTO users(name,email,password_hash,role,active,bio) VALUES (?,?,?,?,?,?)').run(name, email, bcrypt.hashSync(pass, 10), role, active, L.str(req.body.bio, 2000));
    log(req.user.id, 'add_user', `${email} (${role})`);
    L.flash(req, 'success', req.t('user_created', { name, role: req.t('role_' + role) }));
    return res.redirect('/admin/users/' + r.lastInsertRowid);
  }
  L.flash(req, 'success', req.t('saved')); back();
});
router.post('/users/:id/delete', admin, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(L.int(req.params.id));
  if (!u) return res.redirect('/admin/users');
  if (u.id === req.user.id) L.flash(req, 'error', req.t('cannot_delete_self'));
  else if (!canManage(req.user, u.role)) L.flash(req, 'error', req.t('cannot_delete_user'));
  else {
    db.prepare('DELETE FROM users WHERE id=?').run(u.id);
    log(req.user.id, 'delete_user', u.email); L.flash(req, 'success', req.t('deleted'));
  }
  res.redirect('/admin/users');
});

// ---------- الرسائل ----------
router.get('/messages', admin, (req, res) => res.render('admin/messages', { title: req.t('messages'), items: db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 500').all() }));
router.post('/messages/:id', admin, (req, res) => {
  const id = L.int(req.params.id);
  if (req.body.action === 'read') db.prepare('UPDATE messages SET is_read=1 WHERE id=?').run(id);
  if (req.body.action === 'delete') db.prepare('DELETE FROM messages WHERE id=?').run(id);
  res.redirect('/admin/messages');
});

// ---------- الإعدادات ----------
const SETTING_KEYS = [
  ...ML_SETTINGS.flatMap(k => CODES.map(l => col(k, l))),
  'contact_phone', 'contact_email', 'upload_max_mb', 'social_instagram', 'social_telegram', 'social_x', 'social_eitaa',
];
router.get('/settings', admin, (req, res) => res.render('admin/settings', { title: req.t('settings'), s: getSettings(), images: fileOptions(true) }));
router.post('/settings', admin, ...up([{ name: 'logo', maxCount: 1 }], true), (req, res) => {
  for (const k of SETTING_KEYS) if (k in req.body) setSetting(k, L.str(req.body[k], 10000));
  if (CODES.includes(req.body.default_lang)) setSetting('default_lang', req.body.default_lang);
  setSetting('allow_registration', req.body.allow_registration ? '1' : '0');
  setSetting('comments_moderation', req.body.comments_moderation ? '1' : '0');
  const logo = pickFile(req, 'logo', 'Site', L.int(getSettings().logo_file_id));
  setSetting('logo_file_id', logo ? String(logo) : '');
  log(req.user.id, 'settings');
  L.flash(req, 'success', req.t('saved')); res.redirect('/admin/settings');
});

// ---------- سجل النشاطات ----------
router.get('/logs', admin, (req, res) => {
  const total = db.prepare('SELECT COUNT(*) c FROM activity_log').get().c;
  const pg = L.paginate(total, req.query.page, 100);
  const items = db.prepare('SELECT l.*, u.name, u.email FROM activity_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT ? OFFSET ?').all(pg.perPage, pg.offset);
  res.render('admin/logs', { title: req.t('logs'), items, pg });
});

module.exports = router;
