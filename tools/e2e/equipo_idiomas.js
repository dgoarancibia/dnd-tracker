/* Equipo inicial clasificado (nuevo y ya guardado) y Jerga de Ladrones + idioma extra del Pícaro. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), p = await b.newPage();
  await p.setViewport({ width: 1400, height: 900, deviceScaleFactor: 1 });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
  // Tal como quedó guardado con la versión anterior
  await p.evaluate(() => { localStorage.setItem('dnd_guest', '1'); sessionStorage.setItem('dnd_playing', '1');
    const c = Characters.buildDefaultChar('X', 'Pícaro', 1); c.id = 'eq'; c.eleccionesPorHacer = true; c.stats.des = 16; c.languages = ['Común', 'Élfico', 'Enano'];
    const it = (o, l) => l.map((n, i) => ({ id: `item-${o}-${i}`, name: n, qty: 1, category: 'Other', desc: `Equipo inicial de ${o}`, slot: 'bag' }));
    c.consumables = [...it('clase', ['Cuero', 'Daga (2)', 'Espada corta', 'Arco corto', 'Carcaj (20 flechas)', 'Herramientas de ladrón']),
      ...it('trasfondo', ['Daga (2)', 'Herramientas de ladrón', 'Palanca', 'Bolsa (2)', 'Ropa de viaje']), { id: 'mio', name: 'Daga rara', qty: 1, category: 'Other', desc: 'La encontré' }];
    c.consumables.find(x => x.name === 'Palanca').qty = 2; Storage.saveChar(c); Storage.setActiveId('eq'); });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1500);
  const ver = () => p.evaluate(() => { const c = App.getActiveChar(); return { m: c.consumables.map(x => `${x.name} x${x.qty} ${x.category}`), l: c.languages }; });
  const v = await ver(), esp = ['Cuero x1 Apparel', 'Daga x4 Weapon - simple melee', 'Espada corta x1 Weapon - martial melee', 'Arco corto x1 Weapon - simple ranged', 'Flechas x20 Ammo', 'Carcaj x1 Adventuring gear', 'Herramientas de ladrón x2 Tool', 'Palanca x2 Adventuring gear', 'Bolsa x2 Adventuring gear', 'Ropa de viaje x1 Apparel', 'Daga rara x1 Other'];
  chk('equipo guardado como "Otro" queda clasificado y con cantidades', esp.every(x => v.m.includes(x)) && v.m.length === esp.length, v.m);
  chk('Jerga de Ladrones agregada', v.l.includes('Jerga de Ladrones') && v.l.length === 4, v.l);
  const ids = await p.evaluate(async () => { const o = document.getElementById('choiceModalOverlay'), l = []; for (let i = 0; i < 6 && o.style.display !== 'none'; i++) { const ch = window._currentChoice; if (l.includes(ch.id)) break; l.push(ch.id);
    const ops = [...o.querySelectorAll('input')].filter(x => !x.disabled); (ch.id === 'picaro-idioma' ? ops.filter(x => x.value === 'Gnómico' || x.value === 'Gnomo').slice(0, 1) : ops.slice(0, ch.count || 1)).forEach(x => x.click()); App._saveChoice(); await new Promise(r => setTimeout(r, 80)); } return l; });
  let w = await ver(); chk('pregunta el idioma extra', ids.includes('picaro-idioma') && w.l.length === 5, { ids, l: w.l });
  await p.evaluate(() => { document.getElementById('choiceModalOverlay').style.display = 'none'; });
  const arma = await p.evaluate(() => { const c = App.getActiveChar(); App.switchTab('equipo'); return { filtros: [...document.querySelectorAll('.bag-filter-chip')].map(x => x.innerText) }; });
  chk('filtros por categoría', ['arma simple', 'arma marcial', 'munición', 'herramienta', 'indumentaria'].every(x => arma.filtros.some(f => f.toLowerCase() === x)), arma.filtros);
  if (process.env.FOTO) { await p.evaluate(() => document.querySelector('.bag-filter-chip').scrollIntoView()); await sleep(300); await p.screenshot({ path: process.env.FOTO }); }
  await p.reload({ waitUntil: 'load' }); await sleep(1400); const z = await ver();
  chk('al recargar no cambia', JSON.stringify(z) === JSON.stringify(w), z.m.length);
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})();
