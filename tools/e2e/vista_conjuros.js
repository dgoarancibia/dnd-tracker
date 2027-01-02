/* Configuración → Conjuros en Combate (Automática, Columnas, Lista, Tablero), contador de ataques y
   aviso de un espacio por turno (PHB 2024), con un lanzador, un medio lanzador y un combatiente. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
const PJ = {
  Mago: { nv: 10, st: { for: 8, des: 14, con: 14, int: 18, sab: 12, car: 10 }, cj: ['Fire Bolt', 'Ray of Frost', 'Mage Hand', 'Prestidigitation', 'Minor Illusion', 'Magic Missile', 'Shield', 'Mage Armor', 'Detect Magic', 'Misty Step', 'Web', 'Fireball', 'Counterspell', 'Hypnotic Pattern', 'Fly', 'Polymorph', 'Banishment', 'Dimension Door', 'Cone of Cold', 'Hold Monster'] },
  'Paladín': { nv: 5, st: { for: 18, des: 10, con: 14, int: 8, sab: 10, car: 16 }, cj: ['Bless', 'Cure Wounds', 'Shield of Faith', 'Divine Favor', 'Aid', 'Misty Step'] },
  Guerrero: { nv: 11, st: { for: 20, des: 14, con: 16, int: 8, sab: 12, car: 10 }, cj: [] },
};
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), p = await b.newPage(), errs = [];
  p.on('pageerror', e => { if (!/dynamically imported/.test(e.message)) errs.push(e.message); });
  await p.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 });
  const foto = async n => { if (!process.env.FOTO) return; await p.evaluate(() => document.querySelectorAll('#combatStartToast,.combat-banner,.toast,[id*=oast]').forEach(x => { x.style.display = 'none'; })); await p.screenshot({ path: `${process.env.FOTO}_${n}.png` }); };
  const foto2 = async n => { await foto(n); await p.setViewport({ width: 390, height: 1500, deviceScaleFactor: 1 }); await sleep(250); await foto(n + '_cel'); const d = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1); await p.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 }); await sleep(200); return d; };
  const crear = async clase => {
    const { nv, st, cj } = PJ[clase];
    await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' }); await sleep(500);
    await p.evaluate((clase, nv, st) => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa'); sessionStorage.setItem('dnd_playing', '1'); openCreateModal();
      document.getElementById('cmName').value = clase + ' de prueba'; document.getElementById('cmNivel').value = nv; _selectedClase = clase; _wizStatsMethod = 'manual'; _buildStatsGrid(st); saveCreateModal(); }, clase, nv, st);
    await sleep(300); await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1400);
    for (let i = 0; i < 40; i++) { if (!await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); if (!o || o.style.display === 'none') return false; App._skipChoice(); return true; })) break; await sleep(30); }
    return p.evaluate((clase, cj) => { const c = App.getActiveChar(), cat = Characters.CLASE_SPELLS[clase] || [], li = s => s.name.replace(/\s*[†◆●○]/g, '').trim();
      if (cj.length) { c.spells = cj.map(n => cat.find(s => li(s) === n)).filter(Boolean).map(s => ({ ...s })); c.preparedToday = c.spells.filter(s => s.level).map(s => s.id); }
      if (clase !== 'Mago') c.equipment.mainHand = { id: 'e1', name: 'Longsword', kind: 'weapon', damage: '1d8', damageType: 'cortante', properties: [], bonuses: {}, buffs: [] };
      App.reloadChar(c); App.switchTab('combate'); return cj.filter(n => !c.spells.some(s => li(s) === n)); }, clase, cj);
  };
  const ver = () => p.evaluate(() => { const c = App.getActiveChar(), m = document.getElementById('mesa-combate'), t = m.innerText, li = s => s.name.replace(/\s*[†◆●○]/g, '').trim();
    return { vista: Mesa.vistaConjuros(c), tablero: !!m.querySelector('.mesa-tablero'), cortos: m.querySelectorAll('.mesa-cj.corto').length, atq: (m.querySelector('.mesa-sec-atq') || {}).innerText || '', util: [...m.querySelectorAll('.mesa-plegar')].map(x => x.innerText).join(),
      faltan: c.spells.filter(s => Characters.conjuroListo(c, s) && !t.includes(li(s))).map(li), arma: /Longsword/.test(t), alto: [...m.querySelectorAll('.mesa-acciones,.mesa-tablero')].reduce((a, x) => a + x.offsetHeight, 0) }; });
  const combate = async () => { await p.evaluate(() => Mesa.combate(true)); await sleep(300); };
  const elige = async v => { await p.evaluate(() => Config.abrir()); await sleep(80); await p.evaluate(v => document.querySelector(`.cf-op[onclick*="'${v}'"]`).click(), v); await sleep(150); const on = await p.evaluate(() => document.querySelector('.cf-op.on b').innerText); await p.click('.cf-listo'); await sleep(150); return on; };

  // ── Mago ──
  let f = await crear('Mago'); await sleep(400); let v = await ver();
  chk('Mago: automática = tablero, con todos los conjuros', !f.length && v.tablero && !v.faltan.length, [f, v]);
  await p.evaluate(() => Config.abrir()); await sleep(150); let d = await foto2('config'); chk('Configuración cabe en celular', !d, d); await p.keyboard.press('Escape');
  await combate(); v = await ver(); chk('Mago en combate: nada se esconde ni sobran columnas', v.tablero && !v.faltan.length && !await p.evaluate(() => /Nada que usar/.test(document.getElementById('mesa-combate').innerText)), v);
  await p.evaluate(() => Mesa.abrir('sp-' + App.getActiveChar().spells.find(s => s.name.startsWith('Fireball')).id)); await sleep(150); d = await foto2('mago_tablero');
  chk('Tablero cabe en celular y abre el detalle', !d && await p.evaluate(() => document.querySelectorAll('.mesa-tb-d .mesa-acc .mesa-btn').length >= 3), d);
  const btn = re => p.evaluate(re => { const x = [...document.querySelectorAll('.mesa-tb-d .mesa-btn')].find(x => new RegExp(re).test(x.innerText)); if (x) x.click(); return !!x; }, re);
  const esp = () => p.evaluate(() => { const c = App.getActiveChar(), no = n => { const x = [...document.querySelectorAll('.mesa-fi')].find(x => x.innerText.includes(n)); return x ? x.title : null; }; return { s: [1, 2, 3].map(i => c.spellSlots[i].current), t: c.turn.espacio || null, misty: no('Misty Step'), linea: (document.querySelector('.mesa-tb-av') || {}).innerText || '', bolt: no('Fire Bolt'), shield: no('Shield'), orb: no('Magic Missile') }; });
  const aviso = () => p.evaluate(() => { const x = [...document.querySelectorAll('button')].filter(x => x.offsetParent && /^lanzar (igual|y romper)/i.test(x.innerText.trim())).pop(); let y = x; for (let i = 0; y && i < 6 && y.innerText.length < 60; i++) y = y.parentElement; return y ? y.innerText.replace(/\s+/g, ' ') : ''; });
  const resp = re => p.evaluate(re => { const x = [...document.querySelectorAll('button')].filter(x => x.offsetParent && new RegExp(re, 'i').test(x.innerText)).pop(); if (x) x.click(); return !!x; }, re);
  await btn('nivel 3'); await sleep(250); let e = await esp();
  chk('tras Fireball: Misty Step atenuado por el espacio; truco y Shield no', e.t && /Ya gastaste un espacio/.test(e.misty) && !/espacio/.test(e.bolt) && !/espacio/.test(e.shield) && e.s[2] === 2 && /con Fireball/.test(e.linea), e);
  const lanza = (n, lv) => p.evaluate((n, lv) => App.castSpell(App.getActiveChar().spells.find(s => s.name.startsWith(n)).id, lv), n, lv);
  await lanza('Misty Step', 2); await sleep(200); let a = await aviso(); e = await esp(); chk('Misty Step pregunta y no gasta', /Un espacio por turno/i.test(a) && /Fireball/.test(a) && e.s[1] === 3, [a, e.s]);
  await resp('Cancelar'); await sleep(150); await lanza('Shield', 1); await sleep(200); a = await aviso(); chk('Shield: avisa que en turno ajeno sí', /turno de otra criatura/.test(a), a);
  await resp('Lanzar igual'); await sleep(250); e = await esp(); chk('«Lanzar igual» lanza', e.s[0] === 3, e.s);
  await p.evaluate(() => Mesa.turno('action')); await sleep(200); e = await esp(); chk('devolver la Acción quita el aviso', !e.t && !/espacio/.test(e.misty), e);
  await lanza('Misty Step', 2); await sleep(200); e = await esp(); chk('Misty Step primero: anota la adicional y atenúa los de Acción', e.t && e.t.campo === 'bonus' && /Ya gastaste/.test(e.orb), e);
  await lanza('Fire Bolt', 0); await sleep(200); a = await aviso(); chk('truco después de un conjuro: sin aviso', !a, a);
  await p.evaluate(() => App.nuevoTurno()); await sleep(200); e = await esp(); chk('turno nuevo: sin aviso', !e.t && !/Ya/.test(e.misty + e.orb), e);
  const altos = { tablero: (await ver()).alto };
  const n1 = await elige('lista'); await sleep(150); v = await ver(); altos.lista = v.alto; chk('Lista: una línea, utilidad plegada', n1.startsWith('Lista') && !v.tablero && v.cortos > 8 && /Utilidad/.test(v.util), v); await foto2('mago_lista');
  const fil = await p.evaluate(async () => { const x = [...document.querySelectorAll('.mesa-nvs .mesa-chip')].find(x => x.innerText === 'Nv 1'); x.click(); await new Promise(r => setTimeout(r, 200)); const r = [...document.querySelector('.mesa-col').querySelectorAll('.mesa-cj')].map(x => x.innerText.split('\n')[0]); Mesa.nivel(null); return r; });
  chk('filtro por nivel: incluye Mage Armor', fil.includes('Mage Armor') && fil.includes('Magic Missile') && !fil.includes('Fireball'), fil);
  await elige('columnas'); v = await ver(); altos.columnas = v.alto; chk('Columnas: con Utilidad plegada en combate', !v.tablero && !v.cortos && /Utilidad \(\d/.test(v.util), v);
  await p.reload({ waitUntil: 'load' }); await sleep(1500); v = await ver(); chk('la elección queda guardada', v.vista === 'columnas', v.vista);
  await elige('auto'); v = await ver(); chk('Automática vuelve al tablero', v.vista === 'tablero' && await p.evaluate(() => !('vistaConjuros' in App.getActiveChar())), v.vista); console.log('altos', JSON.stringify(altos));
  // ── Paladín y Guerrero ──
  for (const [cl, n] of [['Paladín', 2], ['Guerrero', 3]]) {
    f = await crear(cl); await sleep(400); v = await ver(); chk(`${cl}: columnas, arma y ataques por turno`, !f.length && v.vista === 'columnas' && v.arma && v.atq.toLowerCase().includes(`${n} por turno`), [f, v]);
    await combate(); await p.evaluate(() => { App.attackWithWeapon('mainHand'); }); await sleep(250); await p.evaluate(() => App.closeActionRefModal && App.closeActionRefModal()); await p.evaluate(() => { if (!(App.getActiveChar().turn.attacksUsed)) App.usarAtaque(1); }); await sleep(250);
    v = await ver(); chk(`${cl}: quedan ${n - 1} de ${n} ataques`, v.atq.includes(`${n - 1} de ${n}`), v.atq); await foto2(cl === 'Guerrero' ? 'guerrero' : 'paladin');
    if (cl === 'Paladín') { await elige('lista'); await foto2('paladin_lista'); await elige('tablero'); v = await ver(); chk('Paladín con tablero: el arma sigue arriba', v.tablero && v.arma && /de 2/.test(v.atq), v); await foto2('paladin_tablero'); }
  }
  chk('sin errores de página', !errs.length, errs);
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})().catch(e => { console.log('MAL', e.stack); process.exit(1); });
