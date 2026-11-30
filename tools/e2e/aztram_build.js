// Aztram real (backup 2026-11-30): cambió Defense → Dueling, PM → Sentinel (nv4) y Sentinel → Slasher (nv6).
// Al cargar: se quita el +1 de Defense que quedó como bono manual (CA 19 → 18), FUE 20 intacta,
// Dueling suma +2 al daño con la lanza a una mano. Un Defense nuevo suma solo.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' });
  const p = await browser.newPage();
  const errores = [];
  p.on('pageerror', e => { errores.push(e.message); console.log('ERROR:', e.message); });
  const res = [];
  const chk = (nombre, ok, dato) => { res.push(ok); console.log(ok ? 'OK ' : 'MAL', nombre, dato !== undefined ? JSON.stringify(dato) : ''); };
  await p.setViewport({ width: 1180, height: 820 });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  // Datos mínimos copiados del backup (sin lo personal)
  await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'clasica');
    const c = Characters.createNew('Aztram', 'Guerrero'); c.id = 'char-1779140594549-8vpnc';
    Characters.applyRaza(c, 'Shadar-Kai'); Characters.applyLevelUp(c, 6, 57);
    c.stats = { for: 20, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    c.subclase = 'Echo Knight'; c.classes = [{ name: 'Guerrero', level: 6, subclass: 'Echo Knight' }];
    c.choices = { 'subclase-3': '__imported__', 'fighting-style': 'fs-dueling',
      'asi-4': { mode: 'feat', featId: 'feat-sentinel', asiStat: 'for' }, 'asi-6': { mode: 'feat', featId: 'feat-slasher', asiStat: 'for' } };
    c.bonuses = { ...(c.bonuses || {}), ca: 1 };
    c.equipment = { mainHand: { kind: 'weapon', name: "Dragon's Wrath Weapon (Polearm)", die: '1d6+FuE', mastery: 'Sap', statUsed: 'str', type: 'melee', bonuses: {} },
      offHand: { kind: 'shield', name: 'Escudo', shield_bonus: 2 }, armor: { kind: 'armor', name: 'Media Armadura de Placas', base_ca: 15, add_dex: true } };
    Storage.saveChar(c); Storage.setActiveId(c.id); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  const a = await p.evaluate(() => { const c = App.getActiveChar(); const w = Characters.calcArma(c, 'mainHand');
    return { ca: Characters.calcCA(c), bonoCA: c.bonuses.ca, for: c.stats.for, atk: w.ataque, dmg: w.daño, feats: c.features.filter(f => /^Feat/.test(f.source || '')).map(f => f.name).sort() }; });
  chk('Aztram: CA 18 (sin el +1 pegado de Defense), FUE 20, Sentinel y Slasher', a.ca === 18 && a.bonoCA === 0 && a.for === 20 && a.feats.join() === 'Sentinel,Slasher', a);
  chk('lanza a una mano con escudo: +8 al ataque, 1d6+7 (FUE 5 + Dueling 2)', a.atk === 8 && a.dmg === '1d6+7', a);
  await p.reload({ waitUntil: 'networkidle2' }); await sleep(1200);
  const b = await p.evaluate(() => { const c = App.getActiveChar(); return { ca: Characters.calcCA(c), bonoCA: c.bonuses.ca }; });
  chk('al recargar no vuelve a restar', b.ca === 18 && b.bonoCA === 0, b);
  // Volver a Defense: suma solo con armadura
  await p.evaluate(() => { const c = App.getActiveChar(); c.choices['fighting-style'] = 'fs-defense'; });
  const d = await p.evaluate(() => { const c = App.getActiveChar(); const sinArm = JSON.parse(JSON.stringify(c)); sinArm.equipment.armor = null;
    return { conArmadura: Characters.calcCA(c), sinArmadura: Characters.calcCA(sinArm) }; });
  chk('Defense automático: 19 con armadura; sin armadura no suma (10 + 1 DES + 2 escudo = 13)', d.conArmadura === 19 && d.sinArmadura === 13, d);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
