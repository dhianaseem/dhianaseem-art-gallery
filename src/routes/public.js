// الصفحات العامة: الرئيسية، المعرض، العمل الفني، الفنانون، المدرسة، الأخبار، من نحن، اتصل بنا
const router = require('express').Router();
const crypto = require('crypto');
const { db, getSettings } = require('../db');
const L = require('../lib');

const TERM_TYPES = ['topic', 'technique', 'branch', 'period'];

const ART_SELECT = `SELECT a.*, u.name AS artist_user_name FROM artworks a LEFT JOIN users u ON u.id=a.artist_id`;
const termsByType = () => {
  const all = db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM artwork_terms x JOIN artworks a ON a.id=x.artwork_id
    WHERE x.term_id=t.id AND a.status='published') AS cnt FROM terms t ORDER BY sort, name`).all();
  const g = {}; for (const k of TERM_TYPES) g[k] = all.filter(t => t.type === k); return g;
};

router.get('/', (req, res) => {
  const featured = db.prepare(`${ART_SELECT} WHERE a.status='published' AND a.featured=1 ORDER BY a.id DESC LIMIT 6`).all();
  const latest = db.prepare(`${ART_SELECT} WHERE a.status='published' ORDER BY a.id DESC LIMIT 12`).all();
  const popular = db.prepare(`${ART_SELECT} WHERE a.status='published' ORDER BY a.views DESC LIMIT 6`).all();
  const news = db.prepare('SELECT * FROM news WHERE published=1 ORDER BY id DESC LIMIT 4').all();
  const courses = db.prepare('SELECT * FROM courses WHERE published=1 ORDER BY id DESC LIMIT 4').all();
  const artists = db.prepare(`SELECT u.id,u.name,u.avatar_file_id,COUNT(a.id) cnt FROM users u JOIN artworks a ON a.artist_id=u.id AND a.status='published'
    GROUP BY u.id ORDER BY cnt DESC LIMIT 8`).all();
  const stats = {
    works: db.prepare("SELECT COUNT(*) c FROM artworks WHERE status='published'").get().c,
    artists: db.prepare("SELECT COUNT(*) c FROM users WHERE role='artist'").get().c,
    courses: db.prepare('SELECT COUNT(*) c FROM courses WHERE published=1').get().c,
  };
  res.render('home', { featured, latest, popular, news, courses, artists, stats, terms: termsByType(), TERM_TYPES });
});

// المعرض مع الفلاتر والبحث والترتيب
router.get(['/gallery', '/search'], (req, res) => {
  const where = ["a.status='published'"], params = [];
  const active = {};
  for (const type of TERM_TYPES) {
    if (req.query[type]) {
      const t = db.prepare('SELECT * FROM terms WHERE type=? AND slug=?').get(type, String(req.query[type]));
      if (t) { active[type] = t; where.push('EXISTS (SELECT 1 FROM artwork_terms x WHERE x.artwork_id=a.id AND x.term_id=?)'); params.push(t.id); }
    }
  }
  const q = L.str(req.query.q, 100);
  if (q) {
    // البحث بالإملاءين العربي والفارسي (ي/ی، ك/ک) معاً
    const variants = [...new Set([q, q.replace(/ي/g, 'ی').replace(/ك/g, 'ک'), q.replace(/ی/g, 'ي').replace(/ک/g, 'ك')])];
    const cols = ['a.title', 'a.title_ar', 'a.title_en', 'a.description', 'a.description_ar', 'a.description_en', 'a.tags', 'a.artist_name', 'u.name'];
    where.push('(' + variants.flatMap(() => cols.map(c => `${c} LIKE ?`)).join(' OR ') + ')');
    for (const v of variants) params.push(...cols.map(() => `%${v}%`));
  }
  if (L.int(req.query.artist)) { where.push('a.artist_id=?'); params.push(L.int(req.query.artist)); }
  const order = { popular: 'a.views DESC', liked: 'a.likes DESC', old: 'a.id ASC' }[req.query.sort] || 'a.id DESC';
  const w = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) c FROM artworks a LEFT JOIN users u ON u.id=a.artist_id WHERE ${w}`).get(...params).c;
  const pg = L.paginate(total, req.query.page, 24);
  const items = db.prepare(`${ART_SELECT} WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, pg.perPage, pg.offset);
  const heading = q ? req.t('search_results', { q }) : Object.values(active).map(t => req.L(t, 'name')).join(' / ') || req.t('gallery');
  res.render('gallery', { title: heading, heading, items, pg, terms: termsByType(), TERM_TYPES, active, q });
});

router.get('/categories', (req, res) => res.render('categories', { title: req.t('categories'), terms: termsByType(), TERM_TYPES }));

router.get('/gallery/:slug', (req, res, next) => {
  const a = db.prepare(`${ART_SELECT} WHERE a.slug=?`).get(req.params.slug);
  if (!a) return next();
  if (a.status !== 'published' && !(req.user && (L.level(req.user) >= L.ROLES.editor.level || req.user.id === a.created_by))) return next();
  const viewed = (req.session.viewed ||= []);
  if (!viewed.includes(a.id)) { db.prepare('UPDATE artworks SET views=views+1 WHERE id=?').run(a.id); viewed.push(a.id); if (viewed.length > 300) viewed.shift(); a.views++; }
  const terms = db.prepare('SELECT t.* FROM terms t JOIN artwork_terms x ON x.term_id=t.id WHERE x.artwork_id=? ORDER BY t.type, t.sort').all(a.id);
  const dl = a.download_file_id ? db.prepare('SELECT * FROM files WHERE id=?').get(a.download_file_id) : null;
  const img = a.image_file_id ? db.prepare('SELECT * FROM files WHERE id=?').get(a.image_file_id) : null;
  const related = db.prepare(`${ART_SELECT} WHERE a.status='published' AND a.id<>? AND (a.artist_id=? OR EXISTS
    (SELECT 1 FROM artwork_terms x WHERE x.artwork_id=a.id AND x.term_id IN (SELECT term_id FROM artwork_terms WHERE artwork_id=?)))
    ORDER BY RANDOM() LIMIT 8`).all(a.id, a.artist_id ?? -1, a.id);
  const comments = db.prepare('SELECT * FROM comments WHERE artwork_id=? AND approved=1 ORDER BY id DESC').all(a.id);
  const liked = !!db.prepare('SELECT 1 FROM likes WHERE artwork_id=? AND voter=?').get(a.id, voterId(req));
  res.render('artwork', { title: req.L(a, 'title'), a, terms, dl, img, related, comments, liked, TERM_TYPES });
});

function voterId(req) {
  if (req.user) return 'u' + req.user.id;
  if (!req.session.voter) req.session.voter = 'g' + crypto.randomBytes(8).toString('hex');
  return req.session.voter;
}

router.post('/gallery/:id/like', (req, res) => {
  const id = L.int(req.params.id);
  const a = db.prepare("SELECT id FROM artworks WHERE id=? AND status='published'").get(id);
  if (!a) return res.status(404).json({ ok: false });
  const v = voterId(req);
  const had = db.prepare('DELETE FROM likes WHERE artwork_id=? AND voter=?').run(id, v).changes;
  if (!had) db.prepare('INSERT INTO likes(artwork_id,voter) VALUES (?,?)').run(id, v);
  const c = db.prepare('SELECT COUNT(*) c FROM likes WHERE artwork_id=?').get(id).c;
  db.prepare('UPDATE artworks SET likes=? WHERE id=?').run(c, id);
  if (req.accepts(['json', 'html']) === 'json') return res.json({ ok: true, liked: !had, likes: c });
  L.back(req, res);
});

router.post('/gallery/:id/comment', (req, res) => {
  const a = db.prepare("SELECT id, slug FROM artworks WHERE id=? AND status='published'").get(L.int(req.params.id));
  if (!a) return res.redirect('/gallery');
  const name = req.user ? req.user.name : L.str(req.body.name, 80);
  const body = L.str(req.body.body, 2000);
  if (!name || body.length < 2) { L.flash(req, 'error', req.t('comment_required')); return res.redirect('/gallery/' + encodeURIComponent(a.slug)); }
  const approved = getSettings().comments_moderation === '1' && L.level(req.user) < L.ROLES.editor.level ? 0 : 1;
  db.prepare('INSERT INTO comments(artwork_id,user_id,name,body,approved) VALUES (?,?,?,?,?)').run(a.id, req.user?.id || null, name, body, approved);
  L.flash(req, 'success', approved ? req.t('comment_saved') : req.t('comment_pending'));
  res.redirect('/gallery/' + encodeURIComponent(a.slug) + '#comments');
});

// الفنانون
router.get('/artists', (req, res) => {
  const artists = db.prepare(`SELECT u.id,u.name,u.bio,u.avatar_file_id,
    (SELECT COUNT(*) FROM artworks a WHERE a.artist_id=u.id AND a.status='published') cnt
    FROM users u WHERE u.active=1 AND (u.role='artist' OR EXISTS (SELECT 1 FROM artworks a WHERE a.artist_id=u.id AND a.status='published'))
    ORDER BY cnt DESC, u.name`).all();
  res.render('artists', { title: req.t('artists'), artists });
});
router.get('/artists/:id', (req, res, next) => {
  const u = db.prepare('SELECT id,name,bio,avatar_file_id,created_at FROM users WHERE id=? AND active=1').get(L.int(req.params.id));
  if (!u) return next();
  const works = db.prepare(`${ART_SELECT} WHERE a.status='published' AND a.artist_id=? ORDER BY a.id DESC`).all(u.id);
  res.render('artist', { title: u.name, u, works });
});

// المدرسة (الدورات)
router.get('/dars', (req, res) => {
  const courses = db.prepare('SELECT * FROM courses WHERE published=1 ORDER BY id DESC').all();
  res.render('school', { title: req.t('art_school'), courses });
});
router.get('/dars/:slug', (req, res, next) => {
  const c = db.prepare('SELECT * FROM courses WHERE slug=? AND published=1').get(req.params.slug);
  if (!c) return next();
  const att = c.attachment_file_id ? db.prepare('SELECT * FROM files WHERE id=?').get(c.attachment_file_id) : null;
  res.render('course', { title: req.L(c, 'title'), c, att });
});

// الأخبار
router.get('/news', (req, res) => {
  const total = db.prepare('SELECT COUNT(*) c FROM news WHERE published=1').get().c;
  const pg = L.paginate(total, req.query.page, 10);
  const items = db.prepare('SELECT * FROM news WHERE published=1 ORDER BY id DESC LIMIT ? OFFSET ?').all(pg.perPage, pg.offset);
  res.render('news', { title: req.t('news'), items, pg });
});
router.get('/news/:slug', (req, res, next) => {
  const n = db.prepare('SELECT * FROM news WHERE slug=? AND published=1').get(req.params.slug);
  if (!n) return next();
  db.prepare('UPDATE news SET views=views+1 WHERE id=?').run(n.id);
  const others = db.prepare('SELECT id,title,title_ar,title_en,slug,created_at FROM news WHERE published=1 AND id<>? ORDER BY id DESC LIMIT 5').all(n.id);
  res.render('news-item', { title: req.L(n, 'title'), n, others });
});

router.get(['/about', '/About'], (req, res) => res.render('about', { title: req.t('about') }));

router.get('/contact', (req, res) => res.render('contact', { title: req.t('contact_title') }));
router.post('/contact', (req, res) => {
  const name = L.str(req.body.name, 100), body = L.str(req.body.body, 5000);
  if (!name || body.length < 5) { L.flash(req, 'error', req.t('contact_required')); return res.redirect('/contact'); }
  db.prepare('INSERT INTO messages(name,email,subject,body) VALUES (?,?,?,?)').run(name, L.str(req.body.email, 200), L.str(req.body.subject, 200), body);
  L.flash(req, 'success', req.t('message_sent'));
  res.redirect('/contact');
});

module.exports = router;
