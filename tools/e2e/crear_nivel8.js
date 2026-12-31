/* Pícaro creado directo en nivel 8 (compra de puntos): la ficha pide pericias,
   subclase, dote y mejora, y los números salen bien. También un Guerrero y un Mago. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' });
  const crear = async (clase, nv) => {
    const p = await (await b.createBrowserContext()).newPage();
    await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
    await p.evaluate((clase, nv) => {
      localStorage.setItem('dnd_guest', '1'); sessionStorage.setItem('dnd_playing', '1'); openCreateModal();
      document.getElementById('cmName').value = 'X'; document.getElementById('cmNivel').value = nv;
      _selectedClase = clase; _selectedRaza = 'Elfo'; _selectedSubraza = 'Alto Elfo'; _selectedTrasfondo = 'Criminal'; _wizStatsMethod = 'manual';
      _buildStatsGrid({ for: 8, des: 15, con: 14, int: 13, sab: 10, car: 12 });
      [['cmBonus2', 'des'], ['cmBonus1', 'int']].forEach(([id, v]) => { document.getElementById(id).value = v; });
      if (clase === 'Pícaro') ['acrobacias', 'engano', 'investigacion', 'persuasion'].forEach(x => _wizSelectedSkills.add ? _wizSelectedSkills.add(x) : _wizSelectedSkills.push(x));
      saveCreateModal();
    }, clase, nv);
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1800); return p;
  };
  const elegir = async p => { const ids = [];
    for (let i = 0; i < 20; i++) {
      const id = await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); return o && o.style.display !== 'none' && window._currentChoice ? window._currentChoice.id : null; });
      if (!id || ids.includes(id)) break; ids.push(id);
      await p.evaluate(() => { const ch = window._currentChoice, o = document.getElementById('choiceModalOverlay'), v = {
        'expertise-1': ['sigilo', 'juegomanos'], 'expertise-6': ['engano', 'persuasion'], 'subclase-3': ['sub-arcane-trickster'] }[ch.id];
        if (ch.type === 'asi') o.querySelector('[name=asiSingle][value=des]').click();
        else { const ops = [...o.querySelectorAll('input[type=radio],input[type=checkbox]')].filter(x => !x.disabled), e = v ? ops.filter(x => v.includes(x.value)) : [];
          (e.length ? e : ops.slice(0, ch.count || 1)).forEach(x => x.click()); }
        App._saveChoice(); });
      await sleep(80);
    } return ids; };
  const p = await crear('Pícaro', 8), ids = await elegir(p);
  chk('Pícaro 8: pide pericias, subclase, mejoras y 2 trucos', ['expertise-1', 'subclase-3', 'asi-4', 'expertise-6', 'asi-8'].every(x => ids.includes(x)), ids);
  await p.reload({ waitUntil: 'load' }); await sleep(1500);
  const r = await p.evaluate(() => { const c = App.getActiveChar(), o = document.getElementById('choiceModalOverlay'); return { s: c.stats, hp: c.hp.max, sub: c.subclase, exp: c.skillExpertise.length, prof: c.skillProfs, sl: [1, 2].map(i => c.spellSlots[i].max), modal: !!o && o.style.display !== 'none' && window._currentChoice && window._currentChoice.id }; });
  chk('DES 15+2+2+2 tope 20, INT 14, 59 PG, Arcane Trickster 4/2; Criminal da Juego de Manos y Sigilo', r.s.des === 20 && r.s.int === 14 && r.hp === 59 && r.sub === 'Arcane Trickster' && r.sl.join() === '4,2' && r.prof.includes('juegomanos') && r.prof.includes('sigilo') && r.prof.length === 6 && r.exp === 4 && !r.modal, r);
  for (const [cl, id] of [['Guerrero', 'subclase-3'], ['Mago', 'asi-4']]) { const q = await crear(cl, 5), l = await elegir(q); chk(cl + ' 5: pide lo suyo', l.includes(id) && l.includes('asi-4'), l); }
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})();
