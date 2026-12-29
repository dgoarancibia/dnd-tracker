// Conjuration Adept (Arcana Unleashed): conjuros siempre preparados según espacios y bono a la concentración.
// Caso real: Lursey (Clérigo) lo elige en el nivel 8; sus rasgos y conjuros se rehacen en cada carga.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE, salida } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' });
  const p = await browser.newPage();
  const errores = [];
  p.on('pageerror', e => { errores.push(e.message); console.log('ERROR:', e.message); });
  p.on('dialog', d => d.accept());
  const res = [];
  const chk = (nombre, ok, dato) => { res.push(ok); console.log(ok ? 'OK ' : 'MAL', nombre, dato !== undefined ? JSON.stringify(dato) : ''); };
  await p.setViewport({ width: 1180, height: 820 });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });

  // Cálculo puro
  const r = await p.evaluate(() => {
    const out = {}, F = v => ({ mode: 'feat', featId: 'feat-conjuration-adept', asiStat: v });
    const del = c => (c.spells || []).filter(s => s.porFeat).map(s => s.name).sort().join();
    const w = Characters.createNew('Mago', 'Mago'); w.stats = { for: 8, des: 14, con: 14, int: 17, sab: 10, car: 10 };
    Characters.applyLevelUp(w, 4, 20); Characters.applyChoice(w, 'asi-4', F('int'));
    out.nv4 = del(w); out.int = w.stats.int;
    const conc = n => { const s = Characters.salvacionConcentracion(w, { name: n }); return [s.total, s.partes.length]; };
    out.conj = conc('Web'); out.noConj = conc('Haste');
    Characters.applyLevelUp(w, 5, 26); out.nv5 = del(w);
    // Druida: ya tiene Entangle y Conjure Animals; se marcan, no se duplican, y al cambiar de feat vuelven
    const d = Characters.createNew('Druida', 'Druida'); d.stats = { for: 8, des: 14, con: 14, int: 10, sab: 18, car: 10 };
    Characters.applyLevelUp(d, 5, 30);
    d.spells = [...(d.spells || []).filter(s => !/^(Entangle|Conjure Animals)$/.test(s.name)), ...Characters.CLASE_SPELLS.Druida.filter(s => /^(Entangle|Conjure Animals)$/.test(s.name)).map(s => ({ ...s }))];
    Characters.applyChoice(d, 'asi-4', F('sab'));
    out.dr = del(d); out.dup = d.spells.filter(s => s.name === 'Entangle').length;
    d.features = d.features.filter(f => !/conjuration-adept/.test(f.id)); delete d.choices['asi-4'];
    Characters.applyChoice(d, 'asi-4', { mode: 'feat', featId: 'feat-war-caster', asiStat: 'sab' });
    const e = d.spells.find(s => s.name === 'Entangle');
    out.vuelta = { feat: del(d), entangle: !!e && !e.domain && !e.alwaysLabel, misty: d.spells.some(s => s.name === 'Misty Step') };
    return out;
  });
  chk('Mago nv4 (espacios de nivel 2): Entangle y Misty Step, INT 18', r.nv4 === 'Entangle,Misty Step' && r.int === 18, r);
  chk('al subir a nv5 se suma Conjure Animals', r.nv5 === 'Conjure Animals,Entangle,Misty Step', r.nv5);
  chk('concentración: Web (Conjuración) +2 +4 = +6; Haste solo +2', r.conj[0] === 6 && r.noConj[0] === 2, r);
  chk('Druida: marca los que ya tenía sin duplicar', r.dr === 'Conjure Animals,Entangle,Misty Step' && r.dup === 1, r);
  chk('al cambiar de feat: Entangle vuelve a normal y Misty Step se va', r.vuelta.feat === '' && r.vuelta.entangle && !r.vuelta.misty, r.vuelta);

  // Lursey en la app, eligiéndolo en la ventana de subida de nivel
  await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa');
    const c = Characters.buildLursey(); Characters.applyLevelUp(c, 8, 66);
    Storage.saveChar(c); Storage.setActiveId(c.id); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  await p.evaluate(() => App.reopenChoice('asi-8')); await sleep(300);
  const opc = await p.evaluate(() => { App._setASIMode('feat'); const o = document.querySelector('[value="feat-conjuration-adept"]').closest('label'); o.scrollIntoView({ block: 'center' }); return o.innerText; });
  chk('sale en el selector con su libro y requisito', /Arcana Unleashed/.test(opc) && /Req: Nivel 4\+/.test(opc), opc);
  await p.evaluate(() => document.querySelector('#asiPick-feat-conjuration-adept .feat-asi-btn[data-stat="sab"]').click());
  await sleep(200); await p.screenshot({ path: salida('conj_adept_selector.png') });
  await p.evaluate(() => App._saveChoice()); await sleep(400);
  const est = () => p.evaluate(() => { const c = App.getActiveChar(); return { sab: c.stats.sab, feat: c.features.filter(f => f.name === 'Conjuration Adept').length,
    full: /Conjuración persistente/.test((c.features.find(f => f.name === 'Conjuration Adept') || {}).fullDesc || ''), sp: c.spells.filter(s => s.porFeat && s.domain).map(s => s.name).sort().join() }; });
  const bien = e => e.sab === 20 && e.feat === 1 && e.full && e.sp === 'Conjure Animals,Dimension Door,Entangle,Misty Step';
  const a = await est(); chk('Lursey nv8: SAB 20, rasgo y 4 conjuros', bien(a), a);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1500);
  const b = await est(); chk('sigue igual tras recargar', bien(b), b);

  await p.evaluate(() => { const c = App.getActiveChar(); App.setConc(c.spells.find(s => /^Spirit Guardians/.test(s.name)).id); if (window.Mesa) Mesa.render(); }); await sleep(300);
  const m = await p.evaluate(() => { const e = document.querySelector('.mesa-conc-sv'); return e && { t: e.textContent, calc: e.dataset.calc }; });
  chk('Mesa: salvación de concentración +7 con ventaja y su desglose', m && /\+7 con ventaja/.test(m.t) && /Conjuration Adept \+5/.test(m.calc), m);
  await p.screenshot({ path: salida('conj_adept_mesa.png') });
  await p.evaluate(() => App.changeHP ? App.changeHP(-5) : App.adjustHP(-5)); await sleep(200);
  const al = await p.evaluate(() => document.getElementById('concAlertDC').textContent);
  chk('aviso al recibir daño: CD 10 y +7', /DC 10 · tira \+7 .*Conjuration Adept \+5.* con ventaja/.test(al), al);
  await p.screenshot({ path: salida('conj_adept_aviso.png') });
  // Subida real de Lursey 7 → 8 por la ventana: dado 5 + CON 2 + Enano 1, sin volver a pedir los trucos de Magic Initiate
  // (desde el inicio: con la ficha abierta, al recargar se guardaría encima la Lursey anterior)
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await p.evaluate(() => { const c = Characters.buildLursey(); Characters.applyLevelUp(c, 7, 6); Storage.saveChar(c); Storage.setActiveId(c.id); });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  await p.evaluate(() => { App.openLevelUp(); const i = document.getElementById('luHPGained'); i.value = 5; i.dispatchEvent(new Event('input', { bubbles: true })); App.applyLevelUp(); }); await sleep(400);
  await p.evaluate(() => { App._setASIMode('feat'); document.querySelector('#asiPick-feat-conjuration-adept .feat-asi-btn[data-stat="sab"]').click(); App._saveChoice(); }); await sleep(400);
  const sube = await p.evaluate(() => { const c = App.getActiveChar(), o = document.getElementById('choiceModalOverlay'); return { max: c.hp.max, act: c.hp.current, pide: o.style.display !== 'none' ? o.innerText.slice(0, 40) : null, wc: c.features.some(f => f.name === 'War Caster') }; });
  chk('Lursey 7 → 8 con dado 5: +8 PG (56 → 64), conserva War Caster y no pide trucos', sube.max === 64 && sube.act === 64 && !sube.pide && sube.wc, sube);
  const hist = () => p.evaluate(() => { App.switchTab('habilidades'); return { filas: [...document.querySelectorAll('.choice-history-row')].map(x => x.innerText.replace(/\s+/g, ' ')), wc: App.getActiveChar().features.filter(f => f.name === 'War Caster').length, sab: App.getActiveChar().stats.sab }; });
  const h = await hist();
  chk('Elecciones de nivel: War Caster en nivel 4 y Conjuration Adept en nivel 8, sin repetir el rasgo', h.filas.some(t => /Nv4.*War Caster/.test(t)) && h.filas.some(t => /Nv8.*Conjuration Adept/.test(t)) && h.wc === 1 && h.sab === 20, h);
  await p.evaluate(() => { App.reopenChoice('asi-4'); App._setASIMode('feat'); document.querySelector('#asiPick-feat-resilient .feat-asi-btn[data-stat="con"]').click(); App._saveChoice(); }); await sleep(300);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1500);
  const h2 = await hist();
  chk('si cambia War Caster por otro feat, no vuelve al recargar', h2.wc === 0 && h2.sab === 19 && h2.filas.some(t => /Nv4.*Resilient/.test(t)), h2);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
