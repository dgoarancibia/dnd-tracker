// Feats que la ficha aplica sola (PHB 2024): Alert (+BC iniciativa), Resilient (competencia en la salvación),
// Great Weapon Master (+BC daño con arma Pesada), Crossbow Expert (ataque extra con ballesta de mano suma mod),
// y notas de Slasher / Piercer / Crusher / Savage Attacker / Sharpshooter según el arma.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE } = require('./entorno');
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' });
  const p = await browser.newPage();
  const errores = [];
  p.on('pageerror', e => { errores.push(e.message); console.log('ERROR:', e.message); });
  const res = [];
  const chk = (nombre, ok, dato) => { res.push(ok); console.log(ok ? 'OK ' : 'MAL', nombre, dato !== undefined ? JSON.stringify(dato) : ''); };
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  const r = await p.evaluate(() => {
    const out = {};
    // Aztram: Soldado (Savage Attacker), Slasher, Dueling, espada larga Dragon's Wrath
    const az = Characters.createNew('Aztram', 'Guerrero'); Characters.applyLevelUp(az, 6, 57);
    az.trasfondo = 'Soldado'; az.stats = { for: 20, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    az.choices = { 'fighting-style': 'fs-dueling', 'asi-6': { mode: 'feat', featId: 'feat-slasher', asiStat: 'for' } };
    az.equipment = { mainHand: { kind: 'weapon', name: "Dragon's Wrath Weapon (Espada Larga)", die: '1d8', statUsed: 'str', type: 'melee' }, offHand: { kind: 'shield', name: 'Escudo' } };
    const a = Characters.calcArma(az, 'mainHand');
    out.az = { atk: a.ataque, dmg: a.daño, notas: a.notas, tipo: Characters.tipoDañoArma(az.equipment.mainHand), feats: [...Characters.featsDe(az)] };
    // Con una lanza no aparece Slasher
    az.equipment.mainHand = { kind: 'weapon', name: 'Spear', die: '1d6', type: 'melee' };
    out.azLanza = Characters.calcArma(az, 'mainHand').notas;
    // Alert + Resilient (SAB)
    const g = Characters.createNew('Prueba', 'Guerrero'); Characters.applyLevelUp(g, 5, 40);
    g.choices = g.choices || {}; g.stats = { for: 18, des: 14, con: 14, int: 10, sab: 12, car: 8 };
    const iniAntes = Characters.calcInit(g), salvAntes = Characters.calcSave(g, 'sab');
    g.features.push({ id: 'bg-feat-x', name: 'Alert', source: 'Trasfondo · Criminal' });
    g.choices['asi-4'] = { mode: 'feat', featId: 'feat-resilient', asiStat: 'sab' };
    out.alert = { antes: iniAntes, despues: Characters.calcInit(g) };
    out.resil = { antes: salvAntes, despues: Characters.calcSave(g, 'sab') };
    // GWM con mandoble
    g.choices['asi-4'] = { mode: 'feat', featId: 'feat-great-weapon-master', asiStat: 'for' };
    g.equipment = { mainHand: { kind: 'weapon', name: 'Greatsword', die: '2d6', type: 'melee' } };
    const gw = Characters.calcArma(g, 'mainHand'); out.gwm = { dmg: gw.daño, notas: gw.notas };
    g.equipment.mainHand = { kind: 'weapon', name: 'Longsword', die: '1d8', type: 'melee' };
    out.gwmSinPesada = Characters.calcArma(g, 'mainHand').daño;
    // Crossbow Expert: Explorador con ballesta de mano en la secundaria
    const t = Characters.createNew('Torvald', 'Explorador'); Characters.applyLevelUp(t, 4, 30);
    t.choices = t.choices || {}; t.stats = { for: 10, des: 18, con: 14, int: 10, sab: 14, car: 8 };
    t.equipment = { mainHand: { kind: 'weapon', name: 'Hand Crossbow', die: '1d6', type: 'ranged' }, offHand: { kind: 'weapon', name: 'Hand Crossbow', die: '1d6', type: 'ranged' } };
    out.ceAntes = Characters.calcArma(t, 'offHand').daño;
    t.choices['asi-4'] = { mode: 'feat', featId: 'feat-crossbow-expert', asiStat: 'des' };
    const ce = Characters.calcArma(t, 'offHand'); out.ce = { dmg: ce.daño, notas: ce.notas, main: Characters.calcArma(t, 'mainHand').notas };
    return out;
  });
  chk('Aztram espada larga: +8, 1d8+7, cortante; notas de Slasher y Savage Attacker', r.az.atk === 8 && r.az.dmg === '1d8+7' && r.az.tipo === 'cortante'
    && r.az.notas.some(n => /^Slasher/.test(n)) && r.az.notas.some(n => /^Savage Attacker/.test(n)), r.az);
  chk('con lanza (perforante) no sale Slasher', !r.azLanza.some(n => /Slasher/.test(n)), r.azLanza);
  chk('Alert: iniciativa +2 → +5 (BC 3)', r.alert.antes === 2 && r.alert.despues === 5, r.alert);
  chk('Resilient SAB: salvación +1 → +4', r.resil.antes === 1 && r.resil.despues === 4, r.resil);
  chk('GWM con mandoble: 2d6+7 (FUE 4 + BC 3); sin arma Pesada no suma', r.gwm.dmg === '2d6+7' && r.gwm.notas.some(n => /Great Weapon Master/.test(n)) && r.gwmSinPesada === '1d8+4', r);
  chk('Crossbow Expert: la ballesta de mano secundaria pasa de 1d6 a 1d6+4', r.ceAntes === '1d6' && r.ce.dmg === '1d6+4' && r.ce.notas.some(n => /Crossbow Expert/.test(n)) && r.ce.main.some(n => /ignoras Loading/.test(n)), r);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
