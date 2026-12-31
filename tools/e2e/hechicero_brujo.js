// Hechicero solo (nv1→20) y multiclase con Brujo, según el PHB 2024: rasgos y recursos por nivel,
// elecciones con lista llena, conjuros al límite, y en multiclase competencia, PG, dados de golpe,
// espacios, elecciones de la segunda clase y descanso corto. Con `solo` o `multi` corre solo esa parte.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE, salida } = require('./entorno');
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
  // Crea por el modal de la home, como un usuario. sec = [[clase, nivel]]
  const crear = async (clase, nivel, sec) => {
    await ir('/index.html');
    await p.evaluate((clase, nivel, sec) => {
      localStorage.setItem('dnd_guest', '1'); sessionStorage.setItem('dnd_playing', '1'); localStorage.setItem('dnd_vista', 'actual');
      openCreateModal(); document.getElementById('cmName').value = 'Prueba ' + clase; document.getElementById('cmNivel').value = nivel;
      _selectedClase = clase; _wizStatsMethod = 'manual'; _buildStatsGrid({ for: 8, des: 14, con: 14, int: 10, sab: 12, car: 16 });
      sec.forEach(([n, l]) => { addMulticlaseRow(); const f = document.querySelector('#cmMulticlaseRows .mc-row:last-child');
        f.querySelector('.mc-clase-select').value = n; f.querySelector('.mc-nivel-input').value = l; });
      saveCreateModal();
    }, clase, nivel, sec || []);
    await ir('/app.html');
  };
  // Resuelve todas las elecciones abiertas y devuelve los ids; vacias = selector sin opciones
  const resolver = async () => {
    const ids = [], vacias = [];
    for (let i = 0; i < 70; i++) {
      const id = await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); return !!o && o.style.display !== 'none' && window._currentChoice && window._currentChoice.id; });
      if (!id || ids[ids.length - 1] === id) { if (id) vacias.push(id + ' (no avanza)'); break; }
      ids.push(id);
      const ok = await p.evaluate(() => {
        const ch = window._currentChoice, o = document.getElementById('choiceModalOverlay');
        if (ch.type === 'asi') o.querySelector('[name=asiSingle][value=for]').click(); // FUE: no mueve PG ni CD
        else {
          const ops = [...o.querySelectorAll('input[type=radio],input[type=checkbox]')].filter(x => !x.disabled);
          if (!ops.length) return false;
          ops.slice(0, ch.count || 1).forEach(x => x.click());
        }
        App._saveChoice(); return true;
      });
      if (!ok) { vacias.push(id); await p.evaluate(() => App._skipChoice()); }
      await sleep(60);
    }
    return { ids, vacias };
  };
  const est = () => p.evaluate(() => { const c = App.getActiveChar(); return {
    pb: Characters.calcProfBonus(Characters.nivelTotal(c)), cd: Characters.calcCD(c), car: c.stats.car, hp: c.hp.max, dg: c.hitDice.max, sub: c.classes.map(x => x.subclass),
    esp: Object.entries(c.spellSlots).filter(([, v]) => v.max).map(([k, v]) => k + ':' + v.max).join(' '),
    rec: Object.fromEntries(c.resources.map(r => [r.id, r.max])), ras: c.features.map(f => f.id),
    con: c.spells.filter(s => s.level && !s.domain && !s.mi).length, max: Characters.getPreparedMax(c),
    tru: c.spells.filter(s => !s.level && !s.cantrip_subclass).length, maxT: Characters.getCantripsKnown(c) }; });
  const tiene = (l, ...x) => x.every(y => l.includes(y));

  const parte = process.argv[2];
  let r, e;
  if (parte !== 'multi') {
  // ── Solo ──
  await crear('Hechicero', 1); r = await resolver(); e = await est();
  chk('Hechicero 1: 2 conjuros y 4 trucos, sin subclase ni Metamagia', r.ids.length === 6 && !r.vacias.length && e.con === 2 && e.tru === 4 && !r.ids.some(x => /subclase|metamagic/.test(x)), r);
  chk('Hechicero 1: Innate Sorcery 2 usos, sin puntos', e.rec['innate-sorcery'] === 2 && !e.rec['sorcery-points'] && e.hp === 8, e);
  for (const [nv, espera] of [[2, 'metamagic-3'], [3, 'subclase-1'], [4, 'asi-4'], [5, null]]) {
    await p.evaluate(() => { App.openLevelUp(); App.applyLevelUp(); }); await sleep(250);
    r = await resolver(); await p.evaluate(() => { const o = document.getElementById('levelUpNewsOverlay'); if (o) o.style.display = 'none'; });
    e = await est();
    chk(`sube a ${nv}: ${espera || 'solo conjuros'}, puntos ${nv} y al límite de conjuros`, (!espera || r.ids.includes(espera)) && !r.vacias.length && e.rec['sorcery-points'] === nv && e.con === e.max && e.tru === e.maxT, { ids: r.ids, v: r.vacias, con: e.con, max: e.max, tru: e.tru, maxT: e.maxT });
  }
  const dr = await p.evaluate(() => { const c = App.getActiveChar(); return { ca: Characters.calcCA(c), siempre: c.spells.filter(s => s.domain).map(s => s.name) }; });
  chk('Draconic nv5: 37 PG (32 + 5), CA 10+DES+CAR y 6 conjuros siempre preparados', e.hp === 37 && dr.ca === 15 && dr.siempre.length === 6, { hp: e.hp, ...dr });
  await p.evaluate(() => { App.openLevelUp(); App.applyLevelUp(); }); await sleep(200); await resolver();
  const n6 = await est(); chk('Draconic nv6: +7 PG y Elemental Affinity sin recargar', n6.hp === 44 && n6.ras.includes('db-elemental-affinity') && !n6.ras.includes('db-dragon-wings'), { hp: n6.hp, ras: n6.ras });
  chk('una sola clase: no aparece el selector', await p.evaluate(() => { App.openLevelUp(); const x = getComputedStyle(document.getElementById('luClaseCampo')).display === 'none' && document.getElementById('luNivelLabel').textContent === 'Nuevo Nivel'; App.closeLevelUp(); return x; }));
  chk('nv5: Sorcerous Restoration, 4/3/2 espacios, CD 15', e.rec['sorcerous-restoration'] === 1 && e.esp === '1:4 2:3 3:2' && e.cd === 8 + 3 + Math.floor((e.car - 10) / 2), e);
  await ir('/app.html'); r = await resolver(); e = await est();
  chk('al recargar no vuelve a preguntar y conserva Metamagia y subclase', !r.ids.length && e.ras.filter(x => /^mm-/.test(x)).length === 2 && !!e.sub[0], { r, sub: e.sub });
  // Ficha guardada con la versión 2014: se actualiza sola y no toca los PG
  await p.evaluate(() => { const c = App.getActiveChar(); c.features.push({ id: 'db-dragon-ancestor', name: 'Dragon Ancestor', source: 'Draconic Bloodline · Nv1', type: 'passive' });
    c.features = c.features.filter(f => f.id !== 'innate-sorcery'); c.resources = c.resources.filter(x => x.id !== 'innate-sorcery'); Storage.saveCharRaw(c); });
  await ir('/app.html'); const v = await est();
  chk('ficha 2014: sale Dragon Ancestor, entra Innate Sorcery, PG igual', !v.ras.includes('db-dragon-ancestor') && v.ras.includes('innate-sorcery') && v.rec['innate-sorcery'] === 2 && v.hp === n6.hp, { hp: v.hp });
  await crear('Hechicero', 20); r = await resolver(); e = await est();
  chk('nv20: 22 conjuros, 6 trucos, 6 Metamagias, todo con opciones', !r.vacias.length && e.con === 22 && e.tru === 6 && e.ras.filter(x => /^mm-/.test(x)).length === 6 && tiene(e.ras, 'sorcery-incarnate', 'arcane-apotheosis'), { v: r.vacias, con: e.con, tru: e.tru, esp: e.esp });

  // ── Brujo solo: tabla 2024 ──
  const tabla = await p.evaluate(() => [1, 2, 5, 7, 10, 11, 17].map(n => Object.entries(Characters.calcMulticlassSlots([{ name: 'Brujo', level: n }])).filter(([, v]) => v.max).map(([k, v]) => v.max + '×' + k)[0]).join(' '));
  chk('Brujo: espacios de pacto 2024', tabla === '1×1 2×1 2×3 2×4 2×5 3×5 4×5', tabla);

  }
  if (parte !== 'solo') {
  // ── Hechicero 5 / Brujo 3 ──
  await crear('Hechicero', 5, [['Brujo', 3]]); r = await resolver(); e = await est();
  chk('H5/B3: pide lo de las dos clases', tiene(r.ids, 'metamagic-3', 'subclase-1', 'asi-4', 'subclase-1@Brujo', 'spellPick-3@Brujo') && !r.vacias.length, r);
  chk('H5/B3: competencia +3 (nivel 8), 8 dados de golpe, 58 PG con Draconic', e.pb === 3 && e.dg === 8 && e.hp === 6 + 4 * 4 + 3 * 5 + 2 * 8 + 5, e);
  chk('H5/B3: espacios 4/3/2 de Hechicero + 2 de pacto de nivel 2', e.esp === '1:4 2:5 3:2', e.esp);
  chk('H5/B3: 9+4 conjuros y 5+2 trucos', e.con === 13 && e.max === 13 && e.tru === 7 && e.maxT === 7, { con: e.con, max: e.max, tru: e.tru });
  chk('H5/B3: rasgos, recursos y subclase de ambas', tiene(e.ras, 'innate-sorcery', 'metamagic', 'pact-magic', 'magical-cunning') && e.rec['sorcery-points'] === 5 && e.rec['magical-cunning'] === 1 && e.sub.every(Boolean) && e.sub[0] !== e.sub[1], { sub: e.sub, rec: e.rec });
  const des = await p.evaluate(() => { const c = App.getActiveChar(); [1, 2, 3].forEach(i => { c.spellSlots[i].current = 0; }); c.resources.find(x => x.id === 'sorcery-points').current = 0;
    App.openShortRest(); App.applyShortRest(); return [1, 2, 3].map(i => c.spellSlots[i].current).join('/') + ' pts ' + c.resources.find(x => x.id === 'sorcery-points').current; });
  chk('descanso corto: vuelven solo los 2 de pacto', des === '0/2/0 pts 0', des);
  await ir('/app.html'); r = await resolver(); e = await est();
  chk('H5/B3 al recargar: nada que preguntar, conserva rasgos, trucos y subclases', !r.ids.length && e.tru === 7 && e.con === 13 && tiene(e.ras, 'magical-cunning') && e.sub.every(Boolean), { r, tru: e.tru, sub: e.sub });
  // Subir el Brujo desde el ✎ de la home
  await ir('/index.html');
  const antes = e.hp;
  await p.evaluate(async () => { openEditModal(Storage.getActiveId()); await new Promise(r => setTimeout(r, 100)); document.querySelector('.mc-nivel-input').value = 4; saveCreateModal(); });
  await ir('/app.html'); r = await resolver(); e = await est();
  chk('Brujo 3 → 4: +7 PG, 9 dados, competencia +4 y su Mejora', e.hp === antes + 7 && e.dg === 9 && e.pb === 4 && r.ids.includes('asi-4@Brujo') && tiene(e.sub, null) === false && e.sub.every(Boolean), { antes, hp: e.hp, dg: e.dg, pb: e.pb, ids: r.ids });

  // Selector de clase en "Subir de Nivel": Brujo 4 → 5 y luego Hechicero 5 → 6
  const subir = (clase) => p.evaluate(clase => { App.openLevelUp(); const s = document.getElementById('luClase'); s.value = clase; s.dispatchEvent(new Event('change'));
    const g = x => document.getElementById(x), o = { ops: [...s.options].map(x => x.textContent), nv: g('luNewLevel').value, dado: g('luHPLabel').textContent, prev: g('luPreview').innerText }; App.applyLevelUp(); return o; }, clase);
  const nov = () => p.evaluate(() => { const o = document.getElementById('levelUpNewsOverlay'), t = o.innerText; o.style.display = 'none'; return t; });
  const e0 = await est(), l1 = await subir('Brujo'); await sleep(200); r = await resolver(); e = await est(); let t = await nov();
  const nv = () => p.evaluate(() => { const c = App.getActiveChar(); return c.nivel + ' ' + c.classes.map(x => x.level).join('/'); });
  chk('selector: ofrece las dos y sube Brujo 5 sin mover al Hechicero', l1.ops.join() === 'Hechicero 5,Brujo 4' && l1.nv === '5' && /1d8/.test(l1.dado) && /Nivel total: 9 → 10/.test(l1.prev) && await nv() === '5 5/5', { l1, nv: await nv() });
  chk('Brujo 5: +7 PG, 10 dados, 2 espacios de pacto de nivel 3 y al límite de conjuros', e.hp === e0.hp + 7 && e.dg === 10 && e.esp === '1:4 2:3 3:4' && e.con === e.max && e.tru === e.maxT && r.ids.length && r.ids.every(x => /@Brujo$/.test(x)) && !r.vacias.length, { hp: e.hp, esp: e.esp, con: e.con, max: e.max, r });
  chk('Novedades: título con las dos cifras y nada del Hechicero', /Brujo 5 \(nivel total 10\)/i.test(t) && !/Sorcerous|Draconic/.test(t), t.slice(0, 300));
  const e1 = e, l2 = await subir('Hechicero'); await sleep(200); r = await resolver(); e = await est(); t = await nov();
  chk('Hechicero 6: 1d6, +7 PG con Draconic, 6 puntos y Elemental Affinity en Novedades', /1d6/.test(l2.dado) && e.hp === e1.hp + 7 && e.rec['sorcery-points'] === 6 && await nv() === '6 6/5' && /Elemental Affinity|Afinidad/i.test(t) && !r.vacias.length && r.ids.every(x => !/@Brujo/.test(x)), { l2, hp: e.hp, r, t: t.slice(0, 200) });
  const tope = await p.evaluate(() => { App.openLevelUp(); const s = document.getElementById('luClase'); s.value = 'Brujo'; s.dispatchEvent(new Event('change')); const i = document.getElementById('luNewLevel'), max = i.max; i.value = 15; App.applyLevelUp(); const c = App.getActiveChar(); App.closeLevelUp(); return { max, t: document.getElementById('toast').textContent, lv: c.classes[1].level }; });
  chk('no pasa de nivel total 20', tope.max === '14' && /21: el máximo es 20/.test(tope.t) && tope.lv === 5, tope);
  await ir('/app.html'); r = await resolver(); const e2 = await est();
  chk('al recargar queda igual', !r.ids.length && e2.hp === e.hp && e2.esp === e.esp && e2.con === e.con, { r, hp: e2.hp });
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 }); await p.evaluate(() => { App.openLevelUp(); const s = document.getElementById('luClase'); s.value = 'Brujo'; s.dispatchEvent(new Event('change')); }); await sleep(400);
  await p.screenshot({ path: salida('subir_multiclase.png') }); await p.evaluate(() => App.closeLevelUp());

  // Requisitos: CAR 16, DES 14, SAB 12, FUE 8 (+2 por la Mejora de FUE de la prueba)
  await ir('/index.html');
  const intento = (clase) => p.evaluate(async clase => { openEditModal(Storage.getActiveId()); await new Promise(r => setTimeout(r, 100)); addMulticlaseRow();
    document.querySelector('#cmMulticlaseRows .mc-row:last-child .mc-clase-select').value = clase; document.getElementById('toast').textContent = ''; saveCreateModal();
    const c = Storage.getChar(Storage.getActiveId()), t = document.getElementById('toast').textContent; closeCreateModal(); return { t, cl: c.classes.map(x => x.name).join('/') }; }, clase);
  const mj = await intento('Monje'), pa = await intento('Paladín'), rp = await intento('Brujo');
  chk('requisitos: Monje pide SAB 13, Paladín FUE 13, y no deja repetir clase', /Monje: SAB 13 \(tienes 12\)/.test(mj.t) && /Paladín: FUE 13/.test(pa.t) && /repetida/.test(rp.t) && rp.cl === 'Hechicero/Brujo', { mj, pa, rp });
  const pi = await intento('Pícaro'); chk('requisitos: Pícaro (DES 14) sí entra', pi.cl === 'Hechicero/Brujo/Pícaro', pi);

  // ── Brujo 11 / Hechicero 3 ──
  await crear('Brujo', 11, [['Hechicero', 3]]); r = await resolver(); e = await est();
  chk('B11/H3: Mystic Arcanum, Metamagia y espacios 4/2 + 3 de nivel 5', tiene(r.ids, 'arcano-6', 'metamagic-3@Hechicero', 'subclase-1@Hechicero') && !r.vacias.length && e.esp === '1:4 2:2 5:3' && e.rec['sorcery-points'] === 3 && e.con === e.max && e.max === 17, { ids: r.ids, v: r.vacias, esp: e.esp, con: e.con, max: e.max });
  const pest = await p.evaluate(() => { App.switchTab('conjuros'); const t = document.body.innerText; App.switchTab('habilidades'); return { conj: t.length > 500, meta: document.querySelectorAll('.feat-card').length }; });
  chk('las pestañas Conjuros y Habilidades abren', pest.conj && pest.meta, pest);
  }
  chk('sin errores de JS', !errores.length, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
