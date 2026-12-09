(function () {
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const csrf = () => ($('input[name=_csrf]') || {}).value || '';
  const B = document.body.dataset, locale = { fa: 'fa-IR', ar: 'ar-IQ', en: 'en-GB' }[B.lang] || 'fa-IR';

  // اسلايدر الصفحة الرئيسية
  $$('[data-slider]').forEach(sl => {
    const slides = $$('.slide', sl); if (slides.length < 2) return;
    let i = 0; setInterval(() => { slides[i].classList.remove('on'); i = (i + 1) % slides.length; slides[i].classList.add('on'); }, 4500);
  });

  // الإعجاب
  $$('[data-like]').forEach(b => b.addEventListener('click', async () => {
    const r = await fetch(`/gallery/${b.dataset.like}/like`, { method: 'POST', headers: { 'x-csrf-token': csrf(), Accept: 'application/json' } });
    if (!r.ok) return;
    const d = await r.json(); b.classList.toggle('liked', d.liked);
    $('span', b).textContent = Number(d.likes).toLocaleString(locale);
  }));

  // المشاركة
  $$('[data-share]').forEach(b => b.addEventListener('click', async () => {
    if (navigator.share) return navigator.share({ title: document.title, url: location.href }).catch(() => {});
    await navigator.clipboard.writeText(location.href); b.textContent = B.linkCopied;
  }));
  $$('[data-copy]').forEach(b => b.addEventListener('click', async () => {
    await navigator.clipboard.writeText(location.origin + b.dataset.copy); const t = b.textContent; b.textContent = B.copied; setTimeout(() => (b.textContent = t), 1500);
  }));

  // التبويبات
  $$('[data-tabs]').forEach(tabs => $$('button', tabs).forEach(btn => btn.addEventListener('click', () => {
    $$('button', tabs).forEach(x => x.classList.toggle('on', x === btn));
    $$('.tab-pane').forEach(p => p.classList.toggle('on', p.id === 'tab-' + btn.dataset.tab));
  })));

  // تأكيد الحذف
  $$('form[data-confirm]').forEach(f => f.addEventListener('submit', e => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));
  $$('[data-confirm-btn]').forEach(b => b.addEventListener('click', e => { if (!confirm(b.dataset.confirmBtn)) e.preventDefault(); }));

  // منطقة السحب والإفلات مع شريط تقدم
  $$('[data-dropzone]').forEach(form => {
    const area = $('.dz-area', form), input = $('input[type=file]', form), list = $('.dz-list', form);
    const prog = $('.progress', form), bar = $('.progress div', form), label = $('.progress span', form);
    const show = () => { list.textContent = [...input.files].map(f => `${f.name} (${(f.size / 1048576).toFixed(1)}MB)`).join(' ، '); };
    input.addEventListener('change', show);
    ['dragenter', 'dragover'].forEach(ev => area.addEventListener(ev, e => { e.preventDefault(); area.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => area.addEventListener(ev, e => { e.preventDefault(); area.classList.remove('over'); }));
    area.addEventListener('drop', e => { input.files = e.dataTransfer.files; show(); });
    form.addEventListener('submit', e => {
      if (!input.files.length) return;
      e.preventDefault();
      const xhr = new XMLHttpRequest();
      xhr.open('POST', form.action);
      prog.hidden = false;
      xhr.upload.onprogress = ev => { const p = Math.round((ev.loaded / ev.total) * 100); bar.style.width = p + '%'; label.textContent = (p / 100).toLocaleString(locale, { style: 'percent' }); };
      xhr.onload = () => { location.href = xhr.responseURL || location.href; };
      xhr.onerror = () => { label.textContent = B.uploadError; };
      xhr.send(new FormData(form));
    });
  });
})();
