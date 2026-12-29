// Subir de nivel suma dado + CON + especie por los tres caminos (asistente, popup ✎ Editar y ✎ del
// inicio), los PG al crear un Enano, y War Caster (feat previo de Lursey) sigue a la vista.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: process.platform === 'linux' ? ['--no-sandbox'] : [] });
  const p = await browser.newPage();
  const errores = [], res = [];
  p.on('pageerror', e => { if (!/firebase\.js|cloud\.js/.test(e.message)) { errores.push(e.message); console.log('ERROR:', e.message); } });
  p.on('dialog', d => d.accept());
  const chk = (n, ok, d) => { res.push(!!ok); console.log(ok ? 'OK ' : 'MAL', n, d !== undefined ? JSON.stringify(d) : ''); };
  await p.setViewport({ width: 1180, height: 820 });
  const ir = async u => { await p.goto(URL_BASE + u, { waitUntil: 'load' }); await sleep(1800); };
  // Lursey nv7 con 59 PG
  const preparar = async () => { await ir('/index.html'); await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); sessionStorage.setItem('dnd_playing', '1'); localStorage.setItem('dnd_vista', 'actual');
    const c = Characters.buildLursey(); Characters.applyLevelUp(c, 7, 9); Storage.saveCharRaw(c); Storage.setActiveId(c.id); }); };
  const est = () => p.evaluate(() => { const c = App.getActiveChar(); return { nv: c.nivel, cl: c.classes[0], hp: c.hp.max, act: c.hp.current, dg: c.hitDice, sab: c.stats.sab, s4: c.spellSlots[4].max }; });
  const bien = e => e.nv === 8 && e.cl.level === 8 && e.cl.subclass === 'Dominio de la Paz' && e.hp === 67 && e.act === 67 && e.dg.max === 8 && e.dg.current === 8 && e.s4 === 2;
  const asi = () => p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); return !!o && o.style.display !== 'none' && window._currentChoice.id; });

  await preparar(); await ir('/app.html');
  await p.evaluate(() => App.openLevelUp());
  const previa = await p.evaluate(() => document.getElementById('luHPHelp').innerText + document.getElementById('luPreview').innerText);
  chk('asistente: 5 + 2 (CON) + 1 (especie) = 8 y CD 16 (con el amuleto)', /= 8 PG/.test(previa) && /CD Conjuros: 16/.test(previa), previa);
  await p.evaluate(() => App.applyLevelUp()); await sleep(300);
  let e = await est(); chk('asistente: 59 → 67 PG', bien(e), e);
  await p.evaluate(() => { App._setASIMode('feat'); document.querySelector('#asiPick-feat-conjuration-adept .feat-asi-btn[data-stat="sab"]').click(); App._saveChoice(); }); await sleep(200);
  for (const v of ['al elegir', 'tras recargar']) {
    if (v !== 'al elegir') await ir('/app.html');
    const f = await p.evaluate(() => { App.switchTab('combate'); const comb = [...document.querySelectorAll('.feat-card .feat-name')].map(x => x.textContent);
      App.switchTab('habilidades'); return { comb: comb.filter(x => /War Caster|Conjuration/.test(x)), hab: [...document.querySelectorAll('.feats-nombre')].map(x => x.textContent) }; });
    chk(`feats a la vista en Combate y Habilidades (${v})`, [f.comb, f.hab].every(l => ['War Caster', 'Conjuration Adept'].every(n => l.some(x => x.includes(n)))), f);
  }

  await preparar(); await ir('/app.html');
  await p.evaluate(() => { App.openEditStats(); document.getElementById('es-nivel').value = 8; App.saveEditStats(); }); await sleep(300);
  e = await est(); chk('popup Editar: mismo resultado que el asistente', bien(e), e);
  chk('popup Editar: pide la Mejora de nivel 8', await asi() === 'asi-8');

  await preparar(); await ir('/app.html');
  await p.evaluate(() => { App.openEditStats(); document.getElementById('es-nivel').value = 8; document.getElementById('es-hp-max').value = 70; App.saveEditStats(); });
  e = await est(); chk('popup Editar: si escribes el HP, manda tu número', e.nv === 8 && e.hp === 70, e);

  await preparar(); await ir('/index.html');
  await p.evaluate(() => { openEditModal('lursey-brumaclara'); document.getElementById('cmNivel').value = 8; saveCreateModal(); });
  await ir('/app.html');
  e = await est(); chk('✎ del inicio: PG, espacios y subclase', bien(e), e);

  await ir('/index.html');
  const nuevo = await p.evaluate(() => {
    openCreateModal(); _selectedClase = 'Clérigo'; _selectedRaza = 'Enano'; _selectedTrasfondo = '';
    document.getElementById('cmName').value = 'Prueba'; document.getElementById('cmNivel').value = 3;
    _wizStatsMethod = 'array'; _wizArrayAssign = { for: 10, des: 10, con: 13, int: 10, sab: 15, car: 10 };
    ['cmBonus2', 'cmBonus1'].forEach((id, i) => { document.getElementById(id)?.remove(); const s = document.createElement('input'); s.id = id; s.value = i ? 'con' : 'sab'; document.body.appendChild(s); });
    saveCreateModal(); const c = Storage.getActiveChar(); return { hp: c.hp.max, con: c.stats.con };
  });
  // 8 + 5×2 + CON 14 (2×3) + Enano 3
  chk('crear Enano Clérigo nv3 con +1 CON del Origen: 27 PG', nuevo.hp === 27 && nuevo.con === 14, nuevo);

  // Copia de Lursey con otro id: antes perdía War Caster al abrirla
  await p.evaluate(() => { const c = Characters.buildLursey(); c.id = 'char-copia'; Storage.saveCharRaw(c); Storage.setActiveId(c.id); });
  await ir('/app.html');
  chk('una copia de Lursey conserva War Caster', await p.evaluate(() => App.getActiveChar().features.some(f => f.name === 'War Caster')));
  chk('sin errores de JS', !errores.length);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})().catch(e => { console.log('FALLA', e); process.exit(1); });
