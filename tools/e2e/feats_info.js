// Habilidades: bloque Feats con lo que hace cada uno (Mejora, trasfondo, estilo de combate) y su detalle al tocar.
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
  const abrir = async (prep) => {
    await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
    await p.evaluate(prep);
    await p.evaluate(() => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa'); sessionStorage.setItem('dnd_playing', '1'); });
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1200);
    await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); if (o) o.style.display = 'none'; App.switchTab('habilidades'); }); await sleep(400);
  };
  const leer = () => p.evaluate(() => [...document.querySelectorAll('#col-hab-der .feats-item')].map(e => ({ n: e.querySelector('.feats-nombre').textContent, o: e.querySelector('.feats-origen').textContent,
    d: e.querySelector('.feats-desc').textContent, li: [...e.querySelectorAll('li')].map(x => x.textContent), visible: e.querySelector('.feats-desc').offsetHeight > 0 })));

  await abrir(() => {
    const c = Characters.createNew('Aztram', 'Guerrero'); c.id = 'azf'; c.stats = { for: 18, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    Characters.applyTrasfondo(c, 'Soldado'); Characters.applyLevelUp(c, 6, 56);
    Characters.applyChoice(c, 'fighting-style', 'fs-dueling'); Characters.applyChoice(c, 'subclase-3', 'sub-echo-knight');
    Characters.applyChoice(c, 'asi-4', { mode: 'feat', featId: 'feat-sentinel', asiStat: 'for' }); Characters.applyChoice(c, 'asi-6', { mode: 'feat', featId: 'feat-slasher', asiStat: 'for' });
    c.features.find(f => /^bg-feat-/.test(f.id)).desc = 'texto viejo';
    Storage.saveChar(c); Storage.setActiveId('azf');
  });
  const a = await leer();
  const de = (l, n) => l.find(x => x.n.startsWith(n)) || {};
  chk('Aztram: Savage Attacker, Sentinel, Slasher y Dueling, cada uno con su resumen visible', ['Savage Attacker', 'Sentinel', 'Slasher', 'Dueling'].every(n => (de(a, n).d || '').length > 30 && de(a, n).visible) && a.length === 4, a.map(x => [x.n, x.o]));
  chk('el feat de trasfondo guardado toma el texto vigente', /tiras dos veces/.test(de(a, 'Savage Attacker').d || ''), de(a, 'Savage Attacker').d);
  const det = await p.evaluate(() => { const e = [...document.querySelectorAll('.feats-item')].find(x => /Slasher/.test(x.textContent)); e.querySelector('summary').click(); return { open: e.open, alto: e.querySelector('ul').offsetHeight, t: e.querySelector('ul').innerText }; });
  chk('al tocar Slasher se abre el detalle con sus beneficios', det.open && det.alto > 40 && /Desjarretar/.test(det.t) && /Crítico mejorado/.test(det.t), det);
  await p.evaluate(() => document.querySelector('.feats-lista').scrollIntoView({ block: 'start' })); await sleep(200);
  await p.screenshot({ path: salida('feats_info.png') });

  await abrir(() => { const c = Characters.buildLursey(); Storage.saveChar(c); Storage.setActiveId(c.id); });
  const l = await leer();
  chk('Lursey: War Caster y Magic Initiate', !!de(l, 'War Caster').d && !!de(l, 'Magic Initiate').d && l.length === 2, l.map(x => [x.n, x.o, x.li.length]));

  // Ningún feat vigente del catálogo queda sin detalle
  const sin = await p.evaluate(() => Characters.GENERAL_FEATS.filter(f => !f.fullDesc && f.id !== 'feat-custom').map(f => f.name));
  const viejos = ['Mobile', 'Metamagic Adept', 'Artificer Initiate', 'Dungeon Delver', 'Linguist', 'Prodigy'];
  chk('todos los feats 2024 del catálogo tienen detalle (faltan solo los de 2014)', sin.every(n => viejos.includes(n)), sin);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
