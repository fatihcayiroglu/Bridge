// electron/static/overlay.js
// P8-05 — renders the voice roster. Names are written with textContent only.
'use strict';

(function () {
  const list = document.getElementById('roster');

  function render(model) {
    const participants = model && Array.isArray(model.participants) ? model.participants : [];
    const rows = participants.map((p) => {
      const row = document.createElement('li');
      row.className = ['row', p.speaking ? 'speaking' : '', p.muted ? 'muted' : '', p.self ? 'self' : '']
        .filter(Boolean).join(' ');
      const dot = document.createElement('span');
      dot.className = 'dot';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = String(p.name);
      row.append(dot, name);
      if (p.muted) {
        const mark = document.createElement('span');
        mark.className = 'mark';
        mark.textContent = '\u{1F507}';
        row.append(mark);
      }
      return row;
    });
    list.replaceChildren(...rows);
  }

  window.overlayView.onModel(render);
})();
