// Dragon's Wrath Weapon: el nivel se elige en la fila del arma (Mesa) y el bono, el dado extra
// y el aliento 1/día salen solos. Fizban's: Dormida 0 · Despertando +1/1d6 · Despierta +2/2d6 + cono 9 m CD 16 8d6 · Ascendida +3/3d6 + cono 18 m CD 18 12d6.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE, salida } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' });
  const p = await browser.newPage();
  await p.setViewport({ width: 1180, height: 820 });
  const errores = [];
  p.on('pageerror', e => { errores.push(e.message); console.log('ERROR:', e.message); });
  const res = [];
  const chk = (nombre, ok, dato) => { res.push(ok); console.log(ok ? 'OK ' : 'MAL', nombre, dato !== undefined ? JSON.stringify(dato) : ''); };
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa'); localStorage.setItem('dnd_dist_unit', 'm');
    const c = Characters.createNew('Aztram', 'Guerrero'); c.id = 'azw';
    Characters.applyLevelUp(c, 6, 57); c.stats = { for: 20, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    c.choices = { 'fighting-style': 'fs-dueling' };
    c.equipment = { mainHand: { kind: 'weapon', name: "Dragon's Wrath Weapon (Espada Larga)", die: '1d8', statUsed: 'str', type: 'melee', mastery: 'Sap', bonus: '', extraDie: '', extraType: '', bonuses: {} },
      offHand: { kind: 'shield', name: 'Escudo', shield_bonus: 2 } };
    Storage.saveChar(c); Storage.setActiveId('azw'); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  const estado = () => p.evaluate(() => { const c = App.getActiveChar(); const a = Characters.calcArma(c, 'mainHand'); const r = c.resources.find(x => x.id === 'dww-aliento');
    const fila = document.querySelector('[data-id="arma-mainHand"]');
    return { atk: a.ataque, dmg: a.daño, extra: a.extra, aliento: r ? r.note : null, nota20: a.notas.find(n => /^20 natural/.test(n)) || null,
      enAccion: [...document.querySelectorAll('#mesa-combate .mesa-op b')].some(b => /Aliento del arma/.test(b.textContent)), golpe: fila && fila.querySelector('.mesa-golpe').textContent }; });
  const d = await estado();
  chk('dormida: +8 y 1d8+7, sin aliento; nota del 20 natural', d.atk === 8 && d.dmg === '1d8+7' && !d.extra && !d.aliento && /5 de fuego/.test(d.nota20), d);
  // Abrir la fila del arma y elegir Despertando desde los botones
  await p.evaluate(() => Mesa.abrir('arma-mainHand')); await sleep(200);
  const botones = await p.evaluate(() => [...document.querySelectorAll('.mesa-dww-niv button')].map(b => b.textContent));
  chk('la fila del arma muestra los 4 niveles', botones.join() === 'Dormida,Despertando,Despierta,Ascendida', botones);
  await p.evaluate(() => document.querySelectorAll('.mesa-dww-niv button')[1].click()); await sleep(300);
  const s = await estado();
  chk('Despertando: +9, 1d8+8 + 1d6 fire, sin aliento', s.atk === 9 && s.dmg === '1d8+8' && s.extra === '1d6 fire' && !s.aliento, s);
  await p.evaluate(() => App.nivelDragonsWrath('mainHand', 2)); await sleep(300);
  const w = await estado();
  chk('Despierta: +10, 1d8+9 + 2d6; aliento 1/día en Acción (cono 9 m, CD 16, 8d6)', w.atk === 10 && w.dmg === '1d8+9' && w.extra === '2d6 fire' && w.aliento === 'cono 9 m · CD 16 DES · 8d6 fuego' && w.enAccion, w);
  await p.evaluate(() => App.nivelDragonsWrath('mainHand', null, 'lightning')); await sleep(300);
  const l = await estado();
  chk('cambiar a Rayo: dado extra y aliento de rayo', l.extra === '2d6 lightning' && /rayo$/.test(l.aliento) && /5 de rayo/.test(l.nota20), l);
  await p.evaluate(() => App.nivelDragonsWrath('mainHand', 3)); await sleep(300);
  const a = await estado();
  chk('Ascendida: +11, 3d6, cono 18 m CD 18 12d6', a.atk === 11 && a.extra === '3d6 lightning' && a.aliento === 'cono 18 m · CD 18 DES · 12d6 rayo', a);
  await p.screenshot({ path: salida('dragons_wrath.png') });
  await p.evaluate(() => App.nivelDragonsWrath('mainHand', 0)); await sleep(300);
  const z = await estado();
  chk('volver a Dormida quita bono, dado y aliento', z.atk === 8 && !z.extra && !z.aliento, z);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1200);
  const r = await estado();
  chk('al recargar sigue dormida con Rayo', r.atk === 8 && /5 de rayo/.test(r.nota20), r);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
