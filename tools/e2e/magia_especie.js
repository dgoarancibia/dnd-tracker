/* Magia de especie 2024: elfos, gnomos y tieflings (conjuros, usos gratis, característica, Keen Senses). */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), errs = [];
  const p = await b.newPage(); p.on('pageerror', e => errs.push(e.message)); await p.setViewport({ width: 1400, height: 900 });
  const abrir = async (raza, sub, clase, nv, extra) => {
    await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
    await p.evaluate((raza, sub, clase, nv, extra) => {
      localStorage.clear(); localStorage.setItem('dnd_guest', '1'); sessionStorage.setItem('dnd_playing', '1');
      const c = Characters.buildDefaultChar('X', clase, nv); c.id = 'x-' + sub.replace(/\W/g, ''); c.stats = { for: 10, des: 16, con: 14, int: 14, sab: 12, car: 16 };
      Characters.applyRaza(c, raza, null, null); Characters.applySubraza(c, sub); Object.assign(c, extra || {});
      Storage.saveChar(c); Storage.setActiveId(c.id);
    }, raza, sub, clase, nv, extra || null);
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1300);
  };
  const ver = () => p.evaluate(() => { const c = App.getActiveChar(); return { l: c.spells.filter(s => s.linaje).map(s => s.name.replace(/ [◆○]/g, '')), dup: c.spells.length - new Set(c.spells.map(s => s.name.toLowerCase().replace(/[^a-z]/g, ''))).size, r: c.resources.filter(r => r.linaje).map(r => r.name + ' ' + r.current + '/' + r.max), prof: c.skillProfs }; });
  const casos = [
    ['Elfo', 'Alto Elfo', 'Guerrero', 1, 'Prestidigitation', 0], ['Elfo', 'Alto Elfo', 'Guerrero', 3, 'Prestidigitation,Detect Magic', 1],
    ['Elfo', 'Elfo de Bosque', 'Explorador', 5, 'Druidcraft,Longstrider,Pass without Trace', 2], ['Elfo', 'Drow', 'Hechicero', 5, 'Dancing Lights,Faerie Fire,Darkness', 2],
    ['Gnomo', 'Gnomo de Roca', 'Mago', 5, 'Mending,Prestidigitation', 0], ['Gnomo', 'Gnomo de Bosque', 'Guerrero', 5, 'Minor Illusion,Speak with Animals', 1],
    ['Tiefling', 'Linaje Infernal', 'Guerrero', 5, 'Fire Bolt,Thaumaturgy,Hellish Rebuke,Darkness', 2], ['Tiefling', 'Linaje Abisal', 'Mago', 5, 'Poison Spray,Thaumaturgy,Ray of Sickness,Hold Person', 2],
    ['Tiefling', 'Linaje Ctónico', 'Clérigo', 5, 'Chill Touch,Thaumaturgy,False Life,Ray of Enfeeblement', 2]];
  for (const [r, s, c, n, esp, usos] of casos) { await abrir(r, s, c, n); const v = await ver();
    chk(`${s} · ${c} ${n}`, v.l.map(x => x.toLowerCase()).sort().join() === esp.toLowerCase().split(',').sort().join() && v.r.length === usos && !v.dup, v); }

  // Uso gratis: se gasta, no vuelve a ofrecerse, el ritual no lo gasta y el descanso largo lo devuelve
  await abrir('Elfo', 'Alto Elfo', 'Guerrero', 5);
  const pasos = await p.evaluate(() => { const ids = Characters.getPendingChoices(App.getActiveChar(), 5, 0).map(x => x.id), c = App.getActiveChar();
    Characters.applyChoice(c, 'especie-sentidos', 'percepcion'); Characters.applyChoice(c, 'especie-stat', 'int');
    const dm = c.spells.find(s => s.name === 'Detect Magic'), ms = c.spells.find(s => s.name === 'Misty Step'), n = x => c.resources.find(r => r.id === x.usoGratis).current, o = [n(dm)];
    App.castSpell(dm.id, 0, 'other'); o.push(n(dm)); App.castSpell(ms.id, 0); o.push(n(ms), App.castOptions(ms.id).free);
    return { ids: ids.slice(0, 2), o, prof: c.skillProfs.includes('percepcion'), cd: Characters.calcCD(Characters.charParaConjuro(c, dm)), cdClase: Characters.calcCD(c) }; });
  chk('uso gratis: ritual no gasta, lanzar gasta, sin uso no se ofrece; CD 13 con INT', pasos.o.join() === '1,1,0,false' && pasos.ids.join() === 'especie-sentidos,especie-stat' && pasos.prof && pasos.cd === 13 && pasos.cdClase === null, pasos);

  // Alto elfo que cambió el truco: se respeta. Conjuro que ya estaba en la ficha: no se duplica
  await abrir('Elfo', 'Alto Elfo', 'Pícaro', 5, { spells: [{ id: 'message-m', name: 'Message', level: 0, cantrip_racial: true }, { id: 'detect-magic', name: 'Detect Magic', level: 1, domain: true }],
    resources: [{ id: 'detect-magic-elfo', name: 'Detect Magic (alto elfo)', current: 0, max: 1, recharge: 'long' }], skillProfs: ['percepcion'] });
  let v = await ver();
  const u = await p.evaluate(() => { const c = App.getActiveChar(); return { r: c.resources.filter(r => /elfo$/.test(r.id)).map(r => r.id + r.current), ops: Characters.eleccionesEspecie(c)[0].options.map(o => o.id) }; });
  chk('ficha hecha a mano: respeta Message, no duplica y ofrece "ya la tengo"', v.l.join() === 'Message,Detect Magic,Misty Step' && u.r.join() === 'detect-magic-elfo0,misty-step-elfo1' && u.ops.includes('ya'), { v, u });

  // Subir de nivel lo agrega; volver a cargar no cambia nada
  await abrir('Elfo', 'Drow', 'Guerrero', 4);
  const antes = (await ver()).l.length;
  await p.evaluate(() => { const c = App.getActiveChar(); c.nivel = 5; if (c.classes && c.classes[0]) c.classes[0].level = 5; Storage.saveChar(c); });
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1300); v = await ver();
  await p.reload({ waitUntil: 'load' }); await sleep(1300); const w = await ver();
  chk('drow 4 → 5 suma Darkness y al recargar queda igual', antes === 2 && v.l.length === 3 && JSON.stringify(v) === JSON.stringify(w), w);
  // Pantalla: el modal aparece y responderlo por la interfaz deja la habilidad
  const ui = await p.evaluate(async () => { const o = document.getElementById('choiceModalOverlay'), t = []; for (let i = 0; i < 2; i++) { t.push(window._currentChoice.id); o.querySelector('input[name=pick1][value=supervivencia],input[name=pick1][value=car]').click(); App._saveChoice(); await new Promise(r => setTimeout(r, 80)); }
    const c = App.getActiveChar(); return { t, s: c.skillProfs.includes('supervivencia'), st: Characters.statEspecie(c) }; });
  chk('la ficha pregunta Keen Senses y característica', ui.t.join() === 'especie-sentidos,especie-stat' && ui.s && ui.st === 'car', ui);
  await p.evaluate(() => { document.getElementById('choiceModalOverlay').style.display = 'none'; });
  await p.evaluate(() => App.switchTab('conjuros')); await sleep(400);
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO });
  const vista = await p.evaluate(() => ['Dancing Lights', 'Faerie Fire', 'Darkness'].every(n => document.getElementById('col-conjuros-izq').textContent.includes(n)));
  chk('un Guerrero drow ve sus conjuros en la pestaña (vista clásica)', vista, vista);
  await abrir('Elfo', 'Alto Elfo', 'Mago', 5);
  const cambio = await p.evaluate(() => { const c = App.getActiveChar(); c.spells.push({ ...Characters.CLASE_SPELLS.Mago.find(s => s.name === 'Message') });
    App.toggleCantripRacial(c.spells.find(s => s.name === 'Message').id); return c.spells.filter(s => s.level === 0 && (s.linaje || s.cantrip_racial)).map(s => s.name); });
  chk('alto elfo cambia Prestidigitation por Message', cambio.join() === 'Message', cambio);
  // Pícaro AT que ya había elegido Prestidigitation: el elfo se lo da y puede elegir otro truco
  const pre = { id: 'prestidigitation', name: 'Prestidigitation', level: 0 }, mi = { id: 'minor-illusion-m', name: 'Minor Illusion', level: 0 };
  await abrir('Elfo', 'Alto Elfo', 'Pícaro', 8, { subclase: 'Arcane Trickster', spellcastingStat: 'int', classes: [{ name: 'Pícaro', level: 8, subclass: 'Arcane Trickster' }], spells: [{ ...pre }, { ...mi }],
    choices: { 'cantripPick-at-1': mi, 'cantripPick-at-2': pre, 'subclase-3': 'sub-arcane-trickster', 'picaro-idioma': ['Orco'], 'especie-stat': 'int', 'especie-sentidos': 'percepcion' } });
  const lib = await p.evaluate(() => { const c = App.getActiveChar(), a = Characters.trucosPendientesAT(c).map(x => x.id), t = Characters.CLASE_SPELLS.Mago.find(s => s.name === 'Message');
    Characters.applyChoice(c, a[0], { ...t }); return { a, des: Characters.trucosPendientesAT(c).length, l: c.spells.filter(s => s.linaje).map(s => s.name) }; });
  chk('AT con Prestidigitation: elige otro truco una vez, y tiene Detect Magic y Misty Step', lib.a.length === 1 && lib.des === 0 && lib.l.join() === 'Prestidigitation,Detect Magic,Misty Step', lib);
  chk('sin errores de JS', !errs.filter(e => !/firebase/i.test(e)).length, errs.slice(0, 3));
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})();
