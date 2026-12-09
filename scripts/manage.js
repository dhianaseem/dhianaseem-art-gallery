#!/usr/bin/env node
// إدارة المستخدمين والمشرفين مباشرة من قاعدة البيانات (سطر الأوامر)
// node scripts/manage.js add-admin <email> <password> [name] [role]
// node scripts/manage.js set-role <email> <role>
// node scripts/manage.js reset-password <email> <newPassword>
// node scripts/manage.js list
// node scripts/manage.js deactivate|activate <email>
const bcrypt = require('bcryptjs');
const { db } = require('../src/db');
const ROLES = ['superadmin', 'admin', 'editor', 'artist', 'user'];
const [cmd, ...a] = process.argv.slice(2);
const die = m => { console.error('✗ ' + m); process.exit(1); };
const find = e => db.prepare('SELECT * FROM users WHERE email=?').get(String(e || '').toLowerCase()) || die('المستخدم غير موجود: ' + e);

switch (cmd) {
  case 'add-admin': {
    const [email, pass, name = 'مدیر', role = 'admin'] = a;
    if (!email || !pass) die('الاستخدام: add-admin <email> <password> [name] [role]');
    if (pass.length < 8) die('كلمة المرور يجب أن تكون 8 أحرف على الأقل');
    if (!ROLES.includes(role)) die('الأدوار المتاحة: ' + ROLES.join(', '));
    const ex = db.prepare('SELECT id FROM users WHERE email=?').get(email.toLowerCase());
    if (ex) {
      db.prepare('UPDATE users SET role=?, password_hash=?, active=1 WHERE id=?').run(role, bcrypt.hashSync(pass, 10), ex.id);
      console.log(`✓ تم تحديث ${email} إلى الدور ${role}`);
    } else {
      db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run(name, email.toLowerCase(), bcrypt.hashSync(pass, 10), role);
      console.log(`✓ تمت إضافة المشرف ${email} (${role})`);
    }
    break;
  }
  case 'set-role': {
    const u = find(a[0]); if (!ROLES.includes(a[1])) die('الأدوار المتاحة: ' + ROLES.join(', '));
    db.prepare('UPDATE users SET role=? WHERE id=?').run(a[1], u.id); console.log(`✓ ${u.email} → ${a[1]}`); break;
  }
  case 'reset-password': {
    const u = find(a[0]); if (!a[1] || a[1].length < 8) die('كلمة مرور 8 أحرف على الأقل');
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(a[1], 10), u.id); console.log('✓ تم تغيير كلمة المرور'); break;
  }
  case 'activate': case 'deactivate': {
    const u = find(a[0]); db.prepare('UPDATE users SET active=? WHERE id=?').run(cmd === 'activate' ? 1 : 0, u.id); console.log('✓ ' + cmd); break;
  }
  case 'list':
    console.table(db.prepare('SELECT id,name,email,role,active,created_at FROM users ORDER BY id').all()); break;
  default:
    console.log(`الأوامر:
  add-admin <email> <password> [name] [role]   إضافة مشرف (role: ${ROLES.join('|')}, الافتراضي admin)
  set-role <email> <role>                       تغيير دور مستخدم
  reset-password <email> <password>             إعادة تعيين كلمة المرور
  activate|deactivate <email>                   تفعيل / تعطيل حساب
  list                                          عرض كل المستخدمين`);
}
