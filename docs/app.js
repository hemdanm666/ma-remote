'use strict';

(function () {
  const modal = document.getElementById('mobileModal');
  const modalTitle = document.getElementById('modalTitle');
  const modalGuide = document.getElementById('modalGuide');
  const serverInput = document.getElementById('serverAddrInput');
  const btnClose = document.getElementById('btnCloseModal');
  const btnOpen = document.getElementById('btnOpenServerUrl');

  const savedUrl = localStorage.getItem('ma_remote_site_server_url') || '';
  if (savedUrl) serverInput.value = savedUrl;

  const guides = {
    android: {
      title: 'تثبيت ma-remote على Android',
      html: '1) افتح رابط السيرفر أدناه في متصفح <strong>Chrome</strong>.<br>2) اضغط <strong>«تثبيت التطبيق / Add to Home Screen»</strong>.<br>3) سيظهر التطبيق على شاشة جوالك بأيقونة <strong>MA</strong> الرسمية ويعمل مباشرة!'
    },
    ios: {
      title: 'تثبيت ma-remote على iPhone / iPad',
      html: '1) افتح رابط السيرفر أدناه في متصفح <strong>Safari</strong>.<br>2) اضغط زر المشاركة (<strong>Share</strong>) بالأسفل.<br>3) اختر <strong>«إضافة إلى الشاشة الرئيسية / Add to Home Screen»</strong> لتثبيته بأيقونة <strong>MA</strong>.'
    },
    web: {
      title: 'فتح ma-remote من المتصفح',
      html: 'أدخل عنوان سيرفر MA Remote الخاص بك (محلياً أو عبر الإنترنت) لفتح واجهة التحكم عن بُعد ونقل الملفات مباشرة.'
    }
  };

  document.querySelectorAll('[data-open-mobile]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-open-mobile');
      const info = guides[kind] || guides.web;
      modalTitle.textContent = info.title;
      modalGuide.innerHTML = info.html;
      modal.classList.remove('hidden');
    });
  });

  btnClose.addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  btnOpen.addEventListener('click', () => {
    let url = serverInput.value.trim();
    if (!url) {
      serverInput.focus();
      return;
    }
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    localStorage.setItem('ma_remote_site_server_url', url);
    window.open(url, '_blank', 'noopener');
  });

  // Automatically point Windows download buttons to latest GitHub Release when available
  fetch('https://api.github.com/repos/hemdanm666/ma-remote/releases/latest')
    .then((r) => (r.ok ? r.json() : null))
    .then((release) => {
      if (!release || !Array.isArray(release.assets)) return;
      const setup = release.assets.find((a) => /Setup.*\.exe$/i.test(a.name));
      const portable = release.assets.find((a) => /Portable.*\.exe$/i.test(a.name));
      if (release.tag_name) {
        const pill = document.getElementById('versionPill');
        if (pill) pill.textContent = `الإصدار الرسمي ${release.tag_name} · متاح الآن مجاناً`;
      }
      if (setup && setup.browser_download_url) {
        const heroBtn = document.getElementById('heroWinBtn');
        const setupLink = document.getElementById('winSetupLink');
        if (heroBtn) heroBtn.href = setup.browser_download_url;
        if (setupLink) setupLink.href = setup.browser_download_url;
      }
      if (portable && portable.browser_download_url) {
        const portLink = document.getElementById('winPortableLink');
        if (portLink) portLink.href = portable.browser_download_url;
      }
    })
    .catch(() => {});
})();
