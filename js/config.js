/* ═══════════════════════════════════════════════════════════
   config.js — Pantalla de Configuración (menú ⋯ → Configuración).
   La vista de conjuros se guarda en el personaje (viaja a la nube); la ficha
   y las unidades son de este dispositivo y usan los botones de siempre.
   ═══════════════════════════════════════════════════════════ */
const Config = (() => {
  const t = (n, x) => Array.from({ length: n }, () => x).join('');
  // Dibujos de ejemplo, no datos: muestran la forma de cada vista
  const DIBUJO = {
    columnas: `<div class="cf-d cols"><div>${t(3, '<i class="alta"></i>')}</div><div>${t(2, '<i class="alta"></i>')}</div></div>`,
    lista: `<div class="cf-d cols"><div>${t(6, '<i class="baja"></i>')}</div><div>${t(4, '<i class="baja"></i>')}</div></div>`,
    tablero: `<div class="cf-d filas">${[3, 2, 3].map(n => `<div><s></s>${t(n, '<i></i>')}</div>`).join('')}</div>`,
  };
  const VISTAS = {
    auto: ['Automática', ''],
    columnas: ['Columnas', 'Armas y conjuros juntos en Acción, Adicional y Reacción, con todo el detalle. Para combatientes y quienes lanzan pocos conjuros.'],
    lista: ['Lista', 'Las mismas columnas con una línea por conjuro y filtro por nivel. Para combatir y lanzar por igual.'],
    tablero: ['Tablero por nivel', 'Armas y rasgos arriba; abajo, todos los conjuros por nivel junto a sus espacios. Para quien vive de sus conjuros.'],
  };
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

  function _pinta() {
    const c = App.getActiveChar(), el = document.getElementById('configPantalla');
    if (!c || !el) return;
    const elegida = VISTAS[c.vistaConjuros] ? c.vistaConjuros : 'auto', auto = Mesa.vistaAuto(c);
    const seg = (ops) => `<div class="cf-seg" role="group">${ops.map(([tx, on, fn]) => `<button class="${on ? 'on' : ''}" aria-pressed="${on}" ${on ? '' : `onclick="${fn}"`}>${tx}</button>`).join('')}</div>`;
    const pies = App.getDistUnit() === 'ft';
    el.innerHTML = `<div class="cf-caja">
      <header><h2>Configuración</h2><button class="cf-x" onclick="Config.cerrar()" aria-label="Cerrar">✕</button></header>
      <section><h3>Conjuros en Combate</h3>
        <p>Para <b>${esc(c.name)}</b>. Cada personaje guarda la suya.${Mesa.activo() ? '' : ' Solo se nota en la ficha Mesa.'}</p>
        <div class="cf-ops">${Object.entries(VISTAS).map(([k, [n, d]]) => `<button class="cf-op ${elegida === k ? 'on' : ''}" aria-pressed="${elegida === k}" onclick="Config.vista('${k}')">
          ${DIBUJO[k === 'auto' ? auto : k]}<b>${n}</b><small>${k === 'auto' ? `Elige según la clase. A ${esc(c.clase)} le toca <b>${VISTAS[auto][0]}</b>.` : d}</small></button>`).join('')}</div></section>
      <section><h3>En este dispositivo</h3>
        <div class="cf-fila"><span>Ficha</span>${seg([['Mesa', Mesa.activo(), 'Config.ficha()'], ['Clásica', !Mesa.activo(), 'Config.ficha()']])}</div>
        <div class="cf-fila"><span>Distancias</span>${seg([['Metros', !pies, 'Config.unidad()'], ['Pies', pies, 'Config.unidad()']])}</div></section>
      <footer><button class="cf-listo" onclick="Config.cerrar()">Listo</button></footer></div>`;
  }
  const _tecla = e => { if (e.key === 'Escape') cerrar(); };
  function abrir() {
    let el = document.getElementById('configPantalla');
    if (!el) { el = document.createElement('div'); el.id = 'configPantalla'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Configuración'); document.body.appendChild(el); }
    _pinta();
    document.body.classList.add('config-abierta');
    document.addEventListener('keydown', _tecla);
    el.querySelector('.cf-x').focus();
  }
  function cerrar() { document.body.classList.remove('config-abierta'); document.removeEventListener('keydown', _tecla); }
  function vista(v) { App.setVistaConjuros(v); _pinta(); }
  function ficha() { Mesa.alternar(); _pinta(); }
  function unidad() { App.toggleDistUnit(); _pinta(); }
  return { abrir, cerrar, vista, ficha, unidad };
})();
window.Config = Config;
