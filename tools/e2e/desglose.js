// Desglose al pasar el mouse (CA, iniciativa, ataque y daño) y Dragon's Wrath Weapon Stirring con +1.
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
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa');
    const c = Characters.createNew('Aztram', 'Guerrero'); c.id = 'azd';
    Characters.applyRaza(c, 'Shadar-Kai'); Characters.applyLevelUp(c, 6, 57);
    c.trasfondo = 'Soldado'; c.stats = { for: 20, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    c.subclase = 'Echo Knight'; c.classes = [{ name: 'Guerrero', level: 6, subclass: 'Echo Knight' }];
    c.choices = { 'fighting-style': 'fs-dueling', 'asi-4': { mode: 'feat', featId: 'feat-sentinel', asiStat: 'for' }, 'asi-6': { mode: 'feat', featId: 'feat-slasher', asiStat: 'for' } };
    // Arma como quedó en su ficha: del catálogo viejo, sin el +1 y con la nota vieja
    c.equipment = { mainHand: { kind: 'weapon', name: "Dragon's Wrath Weapon (Espada Larga)", die: '1d8', statUsed: 'str', type: 'melee', mastery: 'Sap', bonus: '',
      extraDie: '1d6', extraType: 'fire', notes: 'Mágica +1. +1d6 daño de fuego al golpear. A nv3: +2d6 daño y +2 al golpe. (Adaptar según tipo de dragón)', bonuses: {} },
      offHand: { kind: 'shield', name: 'Escudo', shield_bonus: 2 }, armor: { kind: 'armor', name: 'Media Armadura de Placas', base_ca: 15, add_dex: true } };
    Storage.saveChar(c); Storage.setActiveId('azd'); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  const arma = await p.evaluate(() => { const c = App.getActiveChar(); const a = Characters.calcArma(c, 'mainHand');
    return { bonus: c.equipment.mainHand.bonus, notes: c.equipment.mainHand.notes, atk: a.ataque, dmg: a.daño }; });
  chk("Dragon's Wrath Stirring: +1 al ataque y daño (+9, 1d8+8) y nota corregida", arma.bonus === '+1' && arma.atk === 9 && arma.dmg === '1d8+8' && /Stirring/.test(arma.notes), arma);
  const tips = await p.evaluate(() => ({
    ca: document.querySelector('.mc-ca').dataset.calc, ini: document.querySelector('.mc-vit [data-calc]').dataset.calc,
    atk: (document.querySelector('[data-id="arma-mainHand"] .mesa-num') || {}).dataset?.calc, dmg: (document.querySelector('[data-id="arma-mainHand"] .mesa-dmg') || {}).dataset?.calc }));
  chk('CA: armadura 15 · DES +1 · Escudo +2 = 18', tips.ca === 'CA: Media Armadura de Placas 15 · DES +1 · Escudo +2 = 18', tips.ca);
  chk('Iniciativa: DES +1', tips.ini === 'Iniciativa: DES +1 = +1', tips.ini);
  chk('Ataque: FUE +5 · Competencia +3 · Mágica +1 = +9', tips.atk === 'Ataque: FUE +5 · Competencia +3 · Mágica +1 = +9', tips.atk);
  chk('Daño: 1d8 · FUE +5 · Mágica +1 · Dueling +2 · 1d6 fire', tips.dmg === 'Daño: 1d8 · FUE +5 · Mágica +1 · Dueling +2 · 1d6 fire', tips.dmg);
  await p.hover('[data-id="arma-mainHand"] .mesa-dmg'); await sleep(200);
  const after = await p.evaluate(() => getComputedStyle(document.querySelector('[data-id="arma-mainHand"] .mesa-dmg'), '::after').content);
  chk('al pasar el mouse se ve el desglose', /Dueling \+2/.test(after), after);
  await p.screenshot({ path: salida('desglose.png') });
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
