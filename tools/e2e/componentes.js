/* Componentes V·S·C de los conjuros, y números de Lursey que siguen a su SAB
   (textos, Divine Spark y Potent Spellcasting en la vista Mesa). */
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log((ok ? 'OK ' : 'MAL'), n, d === undefined ? '' : JSON.stringify(d)); };
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' });
  const p = await browser.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('dialog', d => d.accept());
  await p.setViewport({ width: 1180, height: 820 });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  const cat = await p.evaluate(() => {
    const faltan = new Set(); let n = 0;
    const mira = o => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(mira);
      if (o.name && typeof o.level === 'number' && o.castTime) { n++; if (!Characters.componentes(o)) faltan.add(o.name); return; } Object.values(o).forEach(mira); };
    mira(Characters.CLASE_SPELLS); mira(Characters.buildLursey().spells);
    Object.values(Characters.SUBCLASES_CONFIG).forEach(s => { for (const k of ['spells', 'domainSpells', 'extraSpells']) try { mira(typeof s[k] === 'function' ? s[k](20) : s[k]); } catch (e) {} });
    const t = x => (Characters.componentes({ name: x }) || {}).texto;
    return { n, faltan: [...faltan], rev: t('Revivify'), sm: t('Mislead'), mf: t('Aid ◆'), pe: t('Protection from Evil/Good'), llaves: JSON.stringify(Characters.buildLursey()).match(/\{[^{}"]*(sab|atq|chispa)\}/g) };
  });
  chk('todos los conjuros del catálogo tienen componentes', cat.n > 500 && !cat.faltan.length, { n: cat.n, faltan: cat.faltan });
  chk('material con costo, solo somático y nombres con marca', cat.rev === 'V, S, C (diamante de 300+ GP, se consume)' && cat.sm === 'S' && cat.mf === 'V, S, C' && /agua bendita/.test(cat.pe), cat);
  chk('no quedan llaves sin resolver', !cat.llaves, cat.llaves);

  await p.evaluate(() => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa');
    const c = Characters.buildLursey(); Characters.applyLevelUp(c, 7, 6); c.choices['blessed-strikes'] = 'bs-potent-spellcasting';
    (c.classes || []).forEach(x => { x.level = 7; }); c.nivel = 7; c.preparedToday = c.spells.map(s => s.id);
    Storage.saveChar(c); Storage.setActiveId(c.id); sessionStorage.setItem('dnd_playing', '1'); });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  const num = () => p.evaluate(() => {
    const c = App.getActiveChar(), sp = n => c.spells.find(s => s.id === n), ft = n => c.features.find(f => f.id === n);
    App.switchTab('conjuros');
    const fila = n => { const f = [...document.querySelectorAll('.mesa-cj')].find(x => x.innerText.includes(n)); return f ? f.innerText.replace(/\s+/g, ' ') : ''; };
    return { sab: c.stats.sab, cura: sp('cure-wounds').desc, hw: sp('heal-word').desc, sw: sp('spiritual-weapon').damage, gb: sp('guiding-bolt').desc, spark: ft('cd-spark').desc,
      balm: ft('cd-balm').desc, cd: c.resources.find(r => r.id === 'channel-divinity').desc, atq: Characters.calcAtaqueBonus(c), toll: fila('Toll the Dead'), flame: fila('Sacred Flame'), guia: fila('Guidance'), rev: fila('Revivify') };
  });
  const bien = (x, m) => x.cura.includes(`2d8+${m} `) && x.hw.includes(`2d4+${m} `) && x.sw.includes(`1d8+${m} `) && x.spark.includes(`2d8+${m}:`) && x.balm.includes(`2d6+${m}`)
    && x.cd.includes(`2d8+${m} `) && x.gb.includes(`(+${x.atq})`) && x.toll.includes(`2d8+${m}`) && x.flame.includes(`2d8+${m}`);
  const a = await num(); chk('SAB 19: textos y trucos con +4', a.sab === 19 && bien(a, 4), a);
  chk('Guidance no escala ni suma SAB', /\+1d4(?!\d)/.test(a.guia) && !/2d4|1d4\+/.test(a.guia), a.guia);
  chk('la fila de Mesa muestra los componentes', /V·S/.test(a.toll) && /V·S·C\*/.test(a.rev), [a.toll, a.rev]);
  await p.evaluate(() => { App.openLevelUp(); const i = document.getElementById('luHPGained'); i.value = 5; i.dispatchEvent(new Event('input', { bubbles: true })); App.applyLevelUp(); }); await sleep(400);
  await p.evaluate(() => { App._setASIMode('feat'); document.querySelector('#asiPick-feat-conjuration-adept .feat-asi-btn[data-stat="sab"]').click(); App._saveChoice(); }); await sleep(400);
  const b = await num(); chk('SAB 20 al subir de nivel: todo pasa a +5 sin recargar', b.sab === 20 && bien(b, 5), b);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1500);
  const r = await num(); chk('y sigue en +5 al recargar', r.sab === 20 && bien(r, 5), { cura: r.cura, toll: r.toll });
  await p.evaluate(() => { [...document.querySelectorAll('.mesa-cj')].find(x => x.innerText.includes('Revivify')).click(); }); await sleep(200);
  const det = await p.evaluate(() => (document.querySelector('.mesa-cj.abierto .mesa-meta') || {}).innerText);
  chk('detalle de Mesa con el material', /V, S, C \(diamante de 300\+ GP, se consume\)/.test(det || ''), det);
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '/comp_mesa.png' });
  await p.evaluate(() => App.openSpellDetail('revivify')); await sleep(300);
  const f = await p.evaluate(() => document.getElementById('sdmComp').innerText);
  chk('ficha completa con los componentes', f === 'Componentes: V, S, C (diamante de 300+ GP, se consume)', f);
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '/comp_ficha.png' });
  await p.evaluate(() => { App.closeSpellDetail(); localStorage.setItem('dnd_vista', 'clasica'); }); await p.reload({ waitUntil: 'networkidle2' }); await sleep(1200);
  await p.evaluate(() => App.switchTab('conjuros')); await sleep(300);
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '/comp_clasica.png' });
  chk('sin errores de JS', !errs.length, errs);
  console.log(mal ? `${mal} FALLAS` : 'TODO OK');
  await browser.close(); process.exit(mal ? 1 : 0);
})();
