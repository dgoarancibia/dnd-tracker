// "Cambiar" una elección de nivel: al cambiar un feat se resta el +1 que dio el anterior.
// Caso Aztram: FUE 18 base, nv4 Polearm Master (+1 FUE), nv6 Sentinel (+1 FUE) = FUE 20.
// Cambia nv4 → Sentinel (+1 FUE) y nv6 → Slasher (+1 DES): debe quedar FUE 19 (18 + 1) y DES 13.
const puppeteer = require('puppeteer-core');
const { CHROME, URL_BASE } = require('./entorno');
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
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await p.evaluate(() => {
    localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'clasica');
    const c = Characters.createNew('Aztram', 'Guerrero'); c.id = 'azc';
    Characters.applyRaza(c, 'Shadar-Kai');
    c.stats = { for: 18, des: 12, con: 15, int: 10, sab: 13, car: 8 };
    Characters.applyLevelUp(c, 6, 56);
    Characters.applyChoice(c, 'fighting-style', 'fs-defense');
    Characters.applyChoice(c, 'subclase-3', 'sub-echo-knight');
    Characters.applyChoice(c, 'asi-4', { mode: 'feat', featId: 'feat-polearm-master', asiStat: 'for' });
    Characters.applyChoice(c, 'asi-6', { mode: 'feat', featId: 'feat-sentinel', asiStat: 'for' });
    Storage.saveChar(c); Storage.setActiveId('azc'); sessionStorage.setItem('dnd_playing', '1');
  });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  await p.evaluate(() => { document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('show')); const o = document.getElementById('choiceModalOverlay'); if (o) o.style.display = 'none'; });
  const est = () => p.evaluate(() => { const c = App.getActiveChar(); return { for: c.stats.for, des: c.stats.des, hp: c.hp.max,
    feats: c.features.filter(f => /^Feat/.test(f.source || '')).map(f => `${f.name}@${f.source.replace('Feat · Nivel ', '')}+${(c.choices['asi-' + f.source.replace('Feat · Nivel ', '')] || {}).asiAplicado || (c.choices['asi-' + f.source.replace('Feat · Nivel ', '')] || {}).asiStat || '-'}`).sort() }; });
  const a = await est();
  chk('antes: FUE 20 con Polearm Master y Sentinel', a.for === 20 && a.feats.join() === 'Polearm Master@4+for,Sentinel@6+for', a);

  const elegir = async (id, feat, stat) => {
    await p.evaluate(id => App.reopenChoice(id), id); await sleep(300);
    await p.evaluate((feat, stat) => { App._setASIMode('feat'); document.querySelector(`#asiPick-${feat} .feat-asi-btn[data-stat="${stat}"]`).click(); }, feat, stat);
    await p.evaluate(() => App._saveChoice()); await sleep(300);
  };
  await elegir('asi-4', 'feat-sentinel', 'for');
  const b = await est();
  chk('nv4 Polearm Master → Sentinel (+1 FUE): sigue FUE 20, sin Polearm', b.for === 20 && b.feats.join() === 'Sentinel@4+for,Sentinel@6+for', b);
  await elegir('asi-6', 'feat-slasher', 'des');
  const c = await est();
  chk('nv6 Sentinel → Slasher (+1 DES): FUE 19, DES 13', c.for === 19 && c.des === 13 && c.feats.join() === 'Sentinel@4+for,Slasher@6+des', c);

  // Abrir "Cambiar" y omitir deja todo como estaba
  await p.evaluate(() => App.reopenChoice('asi-6')); await sleep(300);
  await p.evaluate(() => App._skipChoice()); await sleep(300);
  const d = await est();
  chk('Cambiar y omitir no toca nada', JSON.stringify(d) === JSON.stringify(c), d);

  // Fighting Style: Defense → Dueling
  await p.evaluate(() => App.reopenChoice('fighting-style')); await sleep(300);
  await p.evaluate(() => { const r = document.querySelector('[name="pick1"][value="fs-dueling"]'); r.checked = true; r.dispatchEvent(new Event('change')); App._saveChoice(); }); await sleep(300);
  const fs = await p.evaluate(() => App.getActiveChar().choices['fighting-style']);
  chk('Fighting Style queda en Dueling', fs === 'fs-dueling', fs);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
