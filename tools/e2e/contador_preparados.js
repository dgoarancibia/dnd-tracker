/* Vista Mesa: contador X/Y de conjuros preparados, y Keen Senses → Percepción marcada. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), p = await b.newPage();
  await p.setViewport({ width: 1400, height: 800, deviceScaleFactor: 2 });
  const abrir = async (clase, nv, sub) => {
    await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
    await p.evaluate((clase, nv, sub) => {
      localStorage.clear(); for (const [k, v] of Object.entries({ dnd_guest: '1', dnd_vista: 'mesa', dnd_theme: 'onix', dnd_theme_v1: 'onix' })) localStorage.setItem(k, v);
      sessionStorage.setItem('dnd_playing', '1'); const c = Characters.buildDefaultChar('X', clase, nv); c.id = 'k' + clase.length;
      c.stats = { for: 8, des: 20, con: 14, int: 14, sab: 10, car: 12 }; Characters.applyRaza(c, 'Elfo'); Characters.applySubraza(c, 'Alto Elfo');
      if (sub) Characters.applySubclase(c, sub); c.choices = { ...c.choices, 'especie-stat': 'int' }; c.preparedToday = [];
      Storage.saveChar(c); Storage.setActiveId(c.id);
    }, clase, nv, sub || null);
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1500);
  };
  const ver = () => p.evaluate(() => ({ t: document.querySelector('.mesa-espacios').innerText.replace(/\s+/g, ' '), chip: document.querySelector('.mesa-filtros .mesa-chip').innerText, ayuda: (document.querySelector('.mesa-ayuda-prep') || {}).innerText || '' }));
  await abrir('Pícaro', 8, 'Arcane Trickster');
  const keen = await p.evaluate(async () => { const id = window._currentChoice.id; document.querySelector('#choiceModalOverlay input[value=percepcion]').click(); App._saveChoice(); await new Promise(r => setTimeout(r, 200));
    const c = App.getActiveChar(); document.getElementById('choiceModalOverlay').style.display = 'none'; return { id, p: c.skillProfs.includes('percepcion'), bono: Characters.calcSkill(c, 'percepcion') }; });
  chk('Keen Senses: elegir Percepción la marca (+3)', keen.id === 'especie-sentidos' && keen.p && keen.bono === 3, keen);
  await p.evaluate(() => App.switchTab('conjuros')); await sleep(300);
  let v = await ver(); chk('0/6 y avisa que faltan 6', /0\/6/.test(v.t) && /faltan 6/i.test(v.t) && /0\/6/.test(v.chip) && /faltan 6/.test(v.ayuda), v);
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO });
  const tocar = n => p.evaluate(n => { Mesa.filtrar('filtro', 'todos'); const c = App.getActiveChar(), l = c.spells.filter(s => s.level > 0 && !s.domain && !c.preparedToday.includes(s.id)); l.slice(0, n).forEach(s => App.toggleSpellPrepared(s.id)); }, n);
  await tocar(2); await sleep(200); v = await ver(); chk('al preparar 2: 2/6, faltan 4', /2\/6/.test(v.t) && /faltan 4/i.test(v.t), v);
  await tocar(4); await sleep(200); v = await ver(); chk('completo: 6/6 sin aviso', /6\/6/.test(v.t) && !/falta/i.test(v.t + v.ayuda), v);
  await abrir('Hechicero', 5); await p.evaluate(() => { document.getElementById('choiceModalOverlay').style.display = 'none'; App.switchTab('conjuros'); }); await sleep(300);
  v = await ver(); chk('Hechicero: Conocidos X/Y', /conocidos \d+\/\d+/i.test(v.t), v);
  await abrir('Guerrero', 5); await p.evaluate(() => { document.getElementById('choiceModalOverlay').style.display = 'none'; App.switchTab('conjuros'); }); await sleep(300);
  v = await ver(); chk('Guerrero alto elfo: sin contador', !/\/\d/.test(v.t + v.chip), v);
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})();
