// الدخول والتسجيل وحساب المستخدم وإرسال الأعمال من الفنانين
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { db, uniqueSlug, getSettings, log } = require('../db');
const L = require('../lib');
const { col } = require('../i18n');

// حماية بسيطة من محاولات التخمين
const attempts = new Map();
function tooMany(key) {
  const a = attempts.get(key) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60e3) { a.n = 0; a.t = Date.now(); }
  return a.n >= 10;
}
function fail(key) { const a = attempts.get(key) || { n: 0, t: Date.now() }; a.n++; attempts.set(key, a); }

const safeNext = n => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : null);

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/account');
  res.render('login', { title: req.t('login'), next: req.query.next || '' });
});

router.post('/login', (req, res) => {
  const email = L.str(req.body.email, 200).toLowerCase();
  const key = req.ip + '|' + email;
  if (tooMany(key)) { L.flash(req, 'error', req.t('too_many')); return res.redirect('/login'); }
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    fail(key); L.flash(req, 'error', req.t('bad_login')); return res.redirect('/login');
  }
  if (!u.active) { L.flash(req, 'error', req.t('account_disabled')); return res.redirect('/login'); }
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.uid = u.id;
    db.prepare("UPDATE users SET last_login=datetime('now') WHERE id=?").run(u.id);
    log(u.id, 'login');
    const dest = safeNext(req.body.next) || (L.level(u) >= L.ROLES.editor.level ? '/admin' : '/account');
    res.redirect(dest);
  });
});

router.get('/register', (req, res) => {
  if (getSettings().allow_registration !== '1') return res.render('error', { title: req.t('register'), message: req.t('registration_disabled') });
  res.render('register', { title: req.t('register'), form: {} });
});

router.post('/register', (req, res) => {
  if (getSettings().allow_registration !== '1') return res.redirect('/');
  const name = L.str(req.body.name, 100), email = L.str(req.body.email, 200).toLowerCase();
  const pass = String(req.body.password || ''), asArtist = req.body.artist === '1';
  const errors = [];
  if (name.length < 2) errors.push(req.t('name_required'));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push(req.t('email_invalid'));
  if (pass.length < 8) errors.push(req.t('pass_min'));
  if (pass !== req.body.password2) errors.push(req.t('pass_mismatch'));
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) errors.push(req.t('email_taken'));
  if (errors.length) { errors.forEach(e => L.flash(req, 'error', e)); return res.render('register', { title: req.t('register'), form: { name, email }, flash: req.session.flash.splice(0) }); }
  const r = db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)')
    .run(name, email, bcrypt.hashSync(pass, 10), asArtist ? 'artist' : 'user');
  log(r.lastInsertRowid, 'register', email);
  req.session.regenerate(() => { req.session.uid = r.lastInsertRowid; L.flash(req, 'success', req.t('registered')); res.redirect('/account'); });
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

// ---------- حساب المستخدم ----------
router.get('/account', L.requireLogin, (req, res) => {
  const me = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  const works = db.prepare('SELECT * FROM artworks WHERE created_by=? ORDER BY id DESC').all(req.user.id);
  const terms = db.prepare('SELECT * FROM terms ORDER BY type, sort, name').all();
  res.render('account', { title: req.t('account'), me, works, terms });
});

router.post('/account/profile', L.requireLogin, L.upload([{ name: 'avatar', maxCount: 1 }], true), L.csrfCheck, (req, res) => {
  const name = L.str(req.body.name, 100) || req.user.name;
  const bio = L.str(req.body.bio, 2000);
  const av = req.files?.avatar?.[0];
  if (av) {
    const old = db.prepare('SELECT avatar_file_id FROM users WHERE id=?').get(req.user.id).avatar_file_id;
    const id = L.saveFile(av, req.user.id, 'Avatars');
    db.prepare('UPDATE users SET avatar_file_id=? WHERE id=?').run(id, req.user.id);
    if (old) L.deleteFile(old);
  }
  db.prepare('UPDATE users SET name=?, bio=? WHERE id=?').run(name, bio, req.user.id);
  L.flash(req, 'success', req.t('profile_updated'));
  res.redirect('/account');
});

router.post('/account/password', L.requireLogin, (req, res) => {
  const u = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) L.flash(req, 'error', req.t('wrong_current'));
  else if (String(req.body.password || '').length < 8) L.flash(req, 'error', req.t('pass_min'));
  else if (req.body.password !== req.body.password2) L.flash(req, 'error', req.t('pass_mismatch'));
  else {
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(req.body.password, 10), req.user.id);
    log(req.user.id, 'change_password'); L.flash(req, 'success', req.t('password_changed'));
  }
  res.redirect('/account');
});

// إرسال عمل فني من الفنان → حالة "بانتظار المراجعة"
router.post('/account/submit', L.requireLogin,
  L.upload([{ name: 'image', maxCount: 1 }, { name: 'download', maxCount: 1 }]), L.csrfCheck, (req, res) => {
    if (L.level(req.user) < L.ROLES.artist.level) { L.flash(req, 'error', req.t('only_artists')); return res.redirect('/account'); }
    const title = L.str(req.body.title, 200);
    const img = req.files?.image?.[0];
    if (!title || !img || !L.IMAGE_EXT.includes(require('path').extname(img.originalname).toLowerCase())) {
      L.flash(req, 'error', req.t('title_image_required')); return res.redirect('/account');
    }
    const tx = db.transaction(() => {
      const imgId = L.saveFile(img, req.user.id, 'Artworks');
      const dlId = L.saveFile(req.files?.download?.[0], req.user.id, 'Downloads');
      // يُحفظ العنوان والوصف في عمود لغة الواجهة الحالية
      const tc = col('title', req.lang), dc = col('description', req.lang);
      const r = db.prepare(`INSERT INTO artworks(${tc === 'title' ? 'title' : `title, ${tc}`}, ${dc},slug,artist_id,artist_name,image_file_id,download_file_id,year,dimensions,tags,status,created_by)
        VALUES (${tc === 'title' ? '?' : "'', ?"},?,?,?,?,?,?,?,?,?, 'pending', ?)`).run(title, L.str(req.body.description), uniqueSlug('artworks', title),
        req.user.id, req.user.name, imgId, dlId, L.str(req.body.year, 20), L.str(req.body.dimensions, 50), L.str(req.body.tags, 300), req.user.id);
      const ins = db.prepare('INSERT OR IGNORE INTO artwork_terms(artwork_id, term_id) VALUES (?,?)');
      for (const t of [].concat(req.body.terms || [])) if (L.int(t)) ins.run(r.lastInsertRowid, L.int(t));
      log(req.user.id, 'submit_artwork', title);
    });
    tx();
    L.flash(req, 'success', req.t('submitted'));
    res.redirect('/account');
  });

module.exports = router;
