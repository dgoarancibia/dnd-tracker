/* Arcane Trickster jugado desde nivel 1: sin magia hasta el 3, elige subclase
   y 2 trucos, prepara 3 conjuros, True Strike con INT; y limpieza de los
   Pícaros viejos que traían la lista de Mago entera. */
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
  const foto = n => process.env.FOTO ? p.screenshot({ path: `${process.env.FOTO}/${n}.png` }) : null;
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa');
    const c = Characters.buildDefaultChar('Sombra', 'Pícaro', 1); c.id = 'at';
    c.stats = { for: 8, des: 17, con: 14, int: 16, sab: 12, car: 10 }; c.hp = { max: 10, current: 10, temp: 0 };
    c.equipment = { ...(c.equipment || {}), mainHand: { kind: 'weapon', name: 'Rapier', die: '1d8', statUsed: 'dex', properties: ['Finesse'] } };
    Storage.saveChar(c); Storage.setActiveId('at'); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1300);
  const est = () => p.evaluate(() => { const c = App.getActiveChar(), sp = c.spells || []; return { nv: c.nivel, sub: c.subclase, stat: c.spellcastingStat || null, slots: [1, 2].map(i => (c.spellSlots[i] || {}).max || 0),
    trucos: sp.filter(s => s.level === 0).map(s => s.name), n1: sp.filter(s => s.level > 0).length, nMax: Math.max(0, ...sp.map(s => s.level)), prep: Characters.getPreparedMax(c), hoy: (c.preparedToday || []).length, cd: Characters.calcCD(c), atq: Characters.calcAtaqueBonus(c) }; });
  // Responde las elecciones que vayan apareciendo; devuelve sus títulos
  const elegir = async () => {
    const vistos = [];
    for (let i = 0; i < 10; i++) {
      const t = await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); return o && o.style.display !== 'none' ? document.getElementById('choiceModalTitle').innerText : null; });
      if (!t) break;
      vistos.push(t);
      await p.evaluate(() => {
        const q = s => document.querySelector('#choiceModalBody ' + s), marca = el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); };
        const nombre = n => [...document.querySelectorAll('#choiceModalBody .choice-option')].find(x => x.innerText.trim().startsWith(n));
        const sub = [...document.querySelectorAll('#choiceModalBody input')].find(x => /arcane-trickster/.test(x.value));
        if (sub) { marca(sub); return App._saveChoice(); }
        const truco = nombre('True Strike') || nombre('Minor Illusion');
        if (truco) { marca(truco.querySelector('input')); return App._saveChoice(); }
        const asi = q('[name="asiSingle"][value="int"]');
        if (asi) { marca(asi); return App._saveChoice(); }
        App._skipChoice();
      });
      await sleep(250);
    }
    return vistos;
  };
  await elegir();
  const a = await est(); chk('nv1: sin conjuros, espacios ni CD', !a.trucos.length && !a.n1 && !a.stat && a.slots[0] === 0, a);
  const subir = async () => { await p.evaluate(() => { const n = document.getElementById('levelUpNewsOverlay'); if (n) n.style.display = 'none'; App.openLevelUp(); const i = document.getElementById('luHPGained'); i.value = 5; i.dispatchEvent(new Event('input', { bubbles: true })); App.applyLevelUp(); }); await sleep(400); return elegir(); };
  await subir(); const b = await est(); chk('nv2: sigue sin magia', b.nv === 2 && !b.trucos.length && !b.n1, b);
  const v3 = await subir(); const c3 = await est();
  chk('nv3: tras la subclase pide 2 trucos de Mago', v3.filter(t => /Truco de Mago/i.test(t)).length === 2, v3);
  chk('nv3: INT, 2 espacios, 3 preparados, CD 13, +5; Mage Hand + 2 trucos y solo conjuros de nivel 1', c3.stat === 'int' && c3.slots[0] === 2 && c3.prep === 3 && c3.cd === 13 && c3.atq === 5
    && c3.trucos.slice().sort().join() === 'Mage Hand,Minor Illusion,True Strike' && c3.nMax === 1 && c3.n1 > 20, c3);
  await p.evaluate(() => { const n = document.getElementById('levelUpNewsOverlay'); if (n) n.style.display = 'none'; const id = x => App.getActiveChar().spells.find(s => s.name === x).id;
    ['Shield', 'Find Familiar', 'Silent Image', 'Sleep'].forEach(x => App.toggleSpellPrepared(id(x))); }); await sleep(200);
  chk('prepara 3 y no deja un cuarto', (await est()).hoy === 3);
  const fila = () => p.evaluate(() => { App.switchTab('combate'); const o = [...document.querySelectorAll('.mesa-cj, .mesa-op')].filter(x => /True Strike|Mage Hand|Shield|Rapier/.test(x.innerText)); return o.map(x => x.innerText.replace(/\s+/g, ' ').slice(0, 110)); });
  const f3 = await fila(); chk('Combate: True Strike con el estoque usa INT (+5 · 1d8+3)', f3.some(x => /True Strike/.test(x) && /\+5 · 1d8\+3/.test(x)), f3);
  await foto('at_combate');
  await p.evaluate(() => { [...document.querySelectorAll('.mesa-cj')].find(x => /True Strike/.test(x.innerText)).click(); }); await sleep(200);
  chk('el detalle recuerda el furtivo (2d6)', await p.evaluate(() => /Con Rapier\. Puede llevar Ataque furtivo: \+ 2d6/.test((document.querySelector('.mesa-cj.abierto') || {}).innerText || '')));
  await p.evaluate(() => App.switchTab('conjuros')); await sleep(200); await foto('at_conjuros');
  const v4 = await subir(); const c4 = await est();
  chk('nv4: +2 INT, 3 espacios, 4 preparados, CD 14 y no repite los trucos', c4.slots[0] === 3 && c4.prep === 4 && c4.cd === 14 && !v4.some(t => /Truco/i.test(t)), [v4, c4]);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1300);
  const r = await est(), rv = await elegir(); chk('al recargar queda igual y no vuelve a pedir trucos', JSON.stringify(r) === JSON.stringify(c4) && !rv.some(t => /Truco/i.test(t)), [r, rv]);
  const t11 = await p.evaluate(() => { const c = JSON.parse(JSON.stringify(App.getActiveChar())); c.nivel = 10; c.classes[0].level = 10; return Characters.trucosPendientesAT(c).map(x => x.id); });
  chk('nv10: pide el tercer truco', t11.join() === 'cantripPick-at-3', t11);

  // Pícaro viejo, sin subclase, con toda la lista de Mago y un truco de Magic Initiate
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await p.evaluate(() => { const c = Characters.buildDefaultChar('Viejo', 'Pícaro', 2); c.id = 'viejo'; c.spells = Characters.CLASE_SPELLS['Mago'].map(s => ({ ...s })); c.spells.find(s => s.name === 'Light').mi = true;
    Storage.saveChar(c); Storage.setActiveId('viejo'); sessionStorage.setItem('dnd_playing', '1'); });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1200);
  const v = await est(); chk('Pícaro viejo: se limpia la lista de Mago y conserva lo de Magic Initiate', v.trucos.join() === 'Light' && !v.n1, v);
  chk('sin errores de JS', !errs.length, errs);
  console.log(mal ? `${mal} FALLAS` : 'TODO OK');
  await browser.close(); process.exit(mal ? 1 : 0);
})();
