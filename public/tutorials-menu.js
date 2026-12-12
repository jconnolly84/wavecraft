// Tutorials drop-down: lists the video guides in tutorials.json; each opens on YouTube in a new tab.
// To add a video, add an entry to tutorials.json (id, title, length). No other change needed.
(() => {
  const panel = document.getElementById('tutorial-videos');
  if (!panel) return;
  const list = panel.querySelector('ul');
  const status = panel.querySelector('[role="status"]');
  const watch = (id, playlist) => 'https://www.youtube.com/watch?v=' + encodeURIComponent(id) + (playlist ? '&list=' + encodeURIComponent(playlist) : '');
  function link(href, text, small) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = href; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = text;
    if (small) { const s = document.createElement('small'); s.textContent = small; a.append(' ', s); }
    a.addEventListener('click', () => { panel.open = false; });
    li.append(a); return li;
  }
  fetch('./tutorials.json', { cache: 'no-cache' }).then(r => r.json()).then(data => {
    (data.videos || []).forEach((v, i) => list.append(link(watch(v.id, data.playlist), (i + 1) + '. ' + v.title, v.length)));
    if (data.guide) {
      const g = link(data.guide, 'The step-by-step guide (with screenshots)');
      g.className = 'tut-all'; list.append(g);
    }
    if (data.playlist) {
      const all = link('https://www.youtube.com/playlist?list=' + encodeURIComponent(data.playlist), data.allLabel || 'All software guides');
      all.className = 'tut-all'; list.append(all);
    }
    status.textContent = '';
  }).catch(() => { status.textContent = 'The tutorial list could not load. Try again when you are online.'; });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.open) { panel.open = false; panel.querySelector('summary').focus(); }
  });
  document.addEventListener('pointerdown', e => { if (panel.open && !panel.contains(e.target)) panel.open = false; });
  window.addEventListener('blur', () => { panel.open = false; }); // clicks inside the editor frame
})();
