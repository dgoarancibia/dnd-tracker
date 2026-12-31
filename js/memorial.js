/* memorial.js — Personajes caídos. Lo usan el inicio (index.html) y la ficha.
   Un personaje que muere no se borra: gana `caido: { fecha, como, historia }`,
   sale de la lista de activos y queda en "En memoria" con su historia, sus
   sesiones y sus notas. Se puede devolver a la vida. */
const Memorial = (() => {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const enFicha = () => (typeof App !== 'undefined' && App.getActiveChar ? App.getActiveChar() : null);
  // Con la ficha abierta manda el personaje en memoria: si no, su próximo guardado pisaría el cambio.
  const pj = id => { const c = enFicha(); return c && c.id === id ? c : Storage.getChar(id); };
  const esCaido = c => !!(c && c.caido);
  const dia = f => { const d = new Date(/^\d{4}-\d\d-\d\d$/.test(f || '') ? f + 'T12:00:00' : f); return isNaN(d) ? '' : d.toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' }); };
  const hoy = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  function _guardar(c) {
    Storage.saveChar(c);
    if (typeof renderGrid === 'function') renderGrid();
    marca();
  }

  /* ── Historia: notas por sesión, más las Hojas del cuaderno ── */
  function _textoNodo(n) {
    if (!n) return '';
    if (n.type === 'text') return n.text || '';
    if (n.type === 'hardBreak') return '\n';
    if (n.attrs && n.attrs.label && !n.content) return n.attrs.label;
    const t = (n.content || []).map(_textoNodo).join('');
    return /^(paragraph|heading|listItem|taskItem|blockquote)$/.test(n.type) ? t.replace(/\n+$/, '') + '\n' : t;
  }
  function historia(c) {
    const notas = (c.diary || []).filter(n => n && String(n.text || '').trim());
    const sesiones = [...(c.sessions || [])].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    const usadas = new Set(), caps = [];
    const orden = l => l.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    sesiones.forEach(s => {
      const l = notas.filter(n => n.sessionId === s.id);
      if (!l.length) return;
      l.forEach(n => usadas.add(n));
      caps.push({ titulo: s.label || `Sesión ${caps.length + 1}`, fecha: dia(s.startedAt), notas: orden(l).map(n => n.text) });
    });
    const sueltas = notas.filter(n => !usadas.has(n));
    if (sueltas.length) caps.push({ titulo: 'Otras notas', fecha: '', notas: orden(sueltas).map(n => n.text) });
    (c.pages || []).forEach(p => {
      const t = _textoNodo(p.doc).replace(/\n{3,}/g, '\n\n').trim();
      if (!t) return;
      const [titulo, ...resto] = t.split('\n');
      caps.push({ titulo, fecha: dia(p.createdAt || p.updatedAt), notas: [resto.join('\n').trim()].filter(Boolean) });
    });
    return caps;
  }
  const _clase = c => (c.classes && c.classes.length ? c.classes.map(x => `${x.name} ${x.level}`).join(' / ') : `${c.clase} ${c.nivel}`);
  const _sub = c => [c.raza, c.subclase, c.trasfondo].filter(Boolean).join(' · ');

  /* ── Ventana ── */
  function _ventana(html) {
    let el = document.getElementById('memorialVentana');
    if (!el) {
      el = document.createElement('div');
      el.id = 'memorialVentana';
      el.addEventListener('click', e => { if (e.target === el) cerrar(); });
      document.body.appendChild(el);
    }
    el.innerHTML = `<div class="mem-caja" role="dialog" aria-modal="true"><button class="mem-x" onclick="Memorial.cerrar()" aria-label="Cerrar">✕</button>${html}</div>`;
    el.classList.add('show');
  }
  function cerrar() { const el = document.getElementById('memorialVentana'); if (el) { el.classList.remove('show'); el.innerHTML = ''; } }

  function _formulario(c, nuevo) {
    const k = c.caido || {};
    _ventana(`<h2 class="mem-tit">${nuevo ? 'Despedir a' : 'Editar la despedida de'} ${esc(c.name)}</h2>
      ${nuevo ? '<p class="mem-nota">Pasa a "En memoria" y sale de tus personajes activos. No se borra nada: su ficha y sus notas quedan guardadas, y puedes devolverlo a la vida.</p>' : ''}
      <label class="mem-lbl">Fecha en que cayó<input type="date" id="memFecha" value="${esc(k.fecha || hoy())}"></label>
      <label class="mem-lbl">Cómo murió<textarea id="memComo" rows="2" placeholder="Opcional">${esc(k.como || '')}</textarea></label>
      <label class="mem-lbl">Su historia<textarea id="memHistoria" rows="6" placeholder="Quién fue, qué logró, por qué lo recordará el grupo. Opcional: puedes escribirla después.">${esc(k.historia || '')}</textarea></label>
      <div class="mem-btns"><button class="mem-btn" onclick="${nuevo ? 'Memorial.cerrar()' : `Memorial.abrir('${esc(c.id)}')`}">Cancelar</button>
        <button class="mem-btn p" onclick="Memorial.guardar('${esc(c.id)}')">${nuevo ? 'Pasar a En memoria' : 'Guardar'}</button></div>`);
  }
  function despedir(id) { const c = pj(id); if (c) esCaido(c) ? abrir(id) : _formulario(c, true); }
  function editar(id) { const c = pj(id); if (c) _formulario(c, false); }
  function guardar(id) {
    const c = pj(id);
    if (!c) return;
    const v = x => document.getElementById(x).value.trim();
    c.caido = { ...(c.caido || {}), fecha: v('memFecha') || hoy(), como: v('memComo'), historia: v('memHistoria') };
    _guardar(c);
    abrir(id);
  }
  function revivir(id) {
    const c = pj(id);
    if (!c || !confirm(`¿Devolver a ${c.name} a la vida? Vuelve a tus personajes activos; se borra el texto de su despedida.`)) return;
    delete c.caido;
    c.deathSaves = { successes: 0, failures: 0 };
    if (c.hp && c.hp.current <= 0) c.hp.current = 1;
    _guardar(c);
    cerrar();
    if (enFicha()) location.reload();
  }

  function abrir(id) {
    const c = pj(id);
    if (!c || !c.caido) return;
    const k = c.caido, caps = historia(c);
    const src = c.avatar || localStorage.getItem('dnd_avatar_' + c.id) || '';
    const feats = (c.features || []).filter(f => /^Feat/.test(f.source || '')).map(f => f.name);
    const datos = [['Nivel', c.nivel], ['PG máximos', c.hp && c.hp.max], ['Sesiones con notas', caps.filter(x => x.fecha).length - (c.pages || []).filter(p => _textoNodo(p.doc).trim()).length], ['Notas', (c.diary || []).length]];
    _ventana(`<div class="mem-cab">${src ? `<img class="mem-img" src="${esc(src)}" alt="">` : `<div class="mem-img">${esc((c.name || '?')[0])}</div>`}
        <div><h2 class="mem-tit">† ${esc(c.name)}</h2><div class="mem-sub">${esc(_clase(c))} · ${esc(_sub(c))}</div>
        <div class="mem-sub">Cayó el ${esc(dia(k.fecha))}</div></div></div>
      ${k.como ? `<p class="mem-como">${esc(k.como)}</p>` : ''}
      <div class="mem-datos">${datos.filter(d => d[1] != null).map(([l, v]) => `<div><b>${esc(v)}</b><span>${l}</span></div>`).join('')}</div>
      ${feats.length ? `<p class="mem-sub">Feats: ${esc(feats.join(', '))}</p>` : ''}
      <h3 class="mem-h3">Su historia</h3>
      ${k.historia ? `<p class="mem-texto">${esc(k.historia)}</p>` : `<p class="mem-nota">Aún sin escribir. <button class="mem-link" onclick="Memorial.editar('${esc(c.id)}')">Escribirla</button></p>`}
      <h3 class="mem-h3">Sus crónicas</h3>
      ${caps.length ? caps.map(x => `<details class="mem-cap"><summary>${esc(x.titulo)}${x.fecha ? ` <span>${esc(x.fecha)}</span>` : ''}</summary>${x.notas.map(n => `<p class="mem-texto">${esc(n)}</p>`).join('')}</details>`).join('') : '<p class="mem-nota">No dejó notas en el cuaderno.</p>'}
      <div class="mem-btns"><button class="mem-btn" onclick="Memorial.revivir('${esc(c.id)}')">Devolver a la vida</button>
        <button class="mem-btn" onclick="Memorial.editar('${esc(c.id)}')">Editar</button>
        <button class="mem-btn" onclick="Memorial.descargar('${esc(c.id)}')">Descargar historia</button>
        ${enFicha() ? '' : `<button class="mem-btn p" onclick="playChar('${esc(c.id)}')">Ver su ficha</button>`}</div>`);
  }

  function texto(c) {
    const k = c.caido || {};
    return [`${c.name}`, `${_clase(c)} · ${_sub(c)}`, k.fecha ? `Cayó el ${dia(k.fecha)}` : '', k.como || '', '', k.historia ? `SU HISTORIA\n\n${k.historia}\n` : '',
      ...historia(c).map(x => `${x.titulo.toUpperCase()}${x.fecha ? ' · ' + x.fecha : ''}\n\n${x.notas.join('\n\n')}\n`)].filter((x, i) => x || i === 4).join('\n');
  }
  function descargar(id) {
    const c = pj(id);
    if (!c) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([texto(c)], { type: 'text/plain;charset=utf-8' }));
    a.download = `historia-${String(c.name).toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /* ── Inicio: sección bajo los activos ── */
  function seccion(chars) {
    const l = chars.filter(esCaido);
    if (!l.length) return '';
    return `<div class="mem-seccion"><h2 class="mem-sec-tit">En memoria</h2><div class="mem-lista">${l.map(c => {
      const src = c.avatar || localStorage.getItem('dnd_avatar_' + c.id) || '';
      return `<button class="mem-card" onclick="Memorial.abrir('${esc(c.id)}')">${src ? `<img class="mem-img" src="${esc(src)}" alt="">` : `<span class="mem-img">${esc((c.name || '?')[0])}</span>`}
        <span class="mem-card-tx"><b>† ${esc(c.name)}</b><span>${esc(_clase(c))} · ${esc(dia(c.caido.fecha))}</span>${c.caido.como ? `<em>${esc(c.caido.como)}</em>` : ''}</span></button>`;
    }).join('')}</div></div>`;
  }

  /* ── Ficha: aviso fijo mientras se mira la de un caído ── */
  function marca() {
    const c = enFicha();
    let el = document.getElementById('memorialMarca');
    if (!esCaido(c)) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('button'); el.id = 'memorialMarca'; el.onclick = () => abrir(enFicha().id); document.body.appendChild(el); }
    el.textContent = '† En memoria · ver su historia';
  }

  return { esCaido, despedir, editar, guardar, revivir, abrir, cerrar, descargar, texto, historia, seccion, marca };
})();
