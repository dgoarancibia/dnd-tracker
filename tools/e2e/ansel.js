/* Hechicero Humano 8 de Wild Magic creado con los botones del asistente, como lo haría una persona:
   Mercader (2024), equipo, Skillful, Versatile → Skilled, dote, metamagia y conjuros. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), p = await b.newPage();
  await p.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 });
  const foto = n => process.env.FOTO && p.screenshot({ path: `${process.env.FOTO}_${n}.png` });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
  await p.evaluate(() => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa'); sessionStorage.setItem('dnd_playing', '1'); openCreateModal(); });
  const toca = async txt => { const ok = await p.evaluate(t => { const m = document.getElementById('wizStep' + _wizStep);
    const e = [...m.querySelectorAll('button,[onclick],label')].filter(x => x.offsetParent && x.innerText.trim().replace(/\s+/g, ' ').toLowerCase().includes(t.toLowerCase())).sort((a, b) => a.innerText.length - b.innerText.length)[0]; if (e) e.click(); return !!e; }, txt); if (!ok) chk('botón ' + txt, false, 0); await sleep(60); };
  const sig = async () => { await p.click('#wizBtnNext'); await sleep(150); };
  await p.type('#cmName', 'Ansel Quill'); await p.click('#cmNivel', { clickCount: 3 }); await p.keyboard.type('8');
  await toca('Hechicero'); await foto('1'); await sig();
  await toca('Humano'); await foto('2'); await sig();
  await toca('Mercader');
  for (const k of ['CAR', 'CON']) { await p.evaluate(k => [...document.querySelectorAll('#statBonusChips > *')].find(x => x.innerText.toUpperCase().includes(k)).click(), k); await sleep(60); }
  await foto('3b'); await sig();
  await toca('Arcanos'); await toca('Perspicacia'); await toca('Élfico'); await toca('Enano'); await foto('4'); await sig();
  await toca('Manual');
  for (const [k, v] of Object.entries({ for: 8, des: 14, con: 13, int: 10, sab: 12, car: 15 })) await p.$eval('#cmStat_' + k, (e, v) => { e.value = v; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); }, v);
  await foto('5'); await sig(); await foto('6'); await p.click('#saveBtn'); await sleep(400);
  await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1800);
  const Q = { 'humano-habilidad': ['percepcion'], 'humano-dote': ['feat-skilled'], 'skilled-humano': ['engano', 'interpretacion', 'historia'], 'subclase-1': ['sub-wild-magic'], 'metamagic-3': ['careful', 'subtle'] };
  const conj = ['Mage Armor', 'Chromatic Orb', 'Shield', 'Detect Magic', 'Suggestion', 'Misty Step', 'Enhance Ability', 'Fireball', 'Counterspell', 'Hypnotic Pattern', 'Polymorph', 'Dimension Door'],
    truc = ['Sorcerous Burst', 'Prestidigitation', 'Minor Illusion', 'Mage Hand', 'Message'];
  const pasos = [];
  for (let i = 0; i < 40; i++) {
    const ch = await p.evaluate(() => { const o = document.getElementById('choiceModalOverlay'); return o && o.style.display !== 'none' && window._currentChoice ? { id: window._currentChoice.id, t: window._currentChoice.type, l: window._currentChoice.label } : null; });
    if (!ch || (pasos.length && pasos[pasos.length - 1].id === ch.id)) break;
    if (ch.id === 'asi-4') { await p.evaluate(() => { [...document.querySelectorAll('#choiceModalBody button,#choiceModalBody [onclick]')].find(x => /feat|dote/i.test(x.innerText)).click(); }); await sleep(100);
      await p.evaluate(() => document.querySelector('[name=asiFeat][value=feat-inspiring-leader]').click()); await sleep(100); await foto('dote');
await p.evaluate(() => { const l = document.querySelector('[name=asiFeat][value=feat-inspiring-leader]').closest('label'); [...l.querySelectorAll('button')].find(x => /^CAR$/.test(x.innerText.trim())).click(); }); }
    const el = await p.evaluate((ch, q, conj, truc) => { const o = document.getElementById('choiceModalOverlay'), ops = [...o.querySelectorAll('input[type=radio],input[type=checkbox]')].filter(x => !x.disabled), txt = x => x.closest('label').querySelector('strong').innerText;
      let e = [];
      if (ch.id === 'asi-8') e = [o.querySelector('[name=asiSingle][value=car]')];
      else if (ch.t === 'spellPick' || ch.t === 'cantripPick') { const ya = App.getActiveChar().spells.map(s => s.name.replace(/[◆†]/g, '').trim()), n = (ch.t === 'spellPick' ? conj : truc).find(x => !ya.includes(x)); e = ops.filter(x => { const t = (x.closest('label') || x.parentElement).innerText; return t.trim().startsWith(n); }).slice(0, 1); }
      else if (q[ch.id]) e = ops.filter(x => q[ch.id].some(v => x.value === v || x.value.includes(v)));
      e.forEach(x => x.click()); return e.map(x => (x.closest('label') || x.parentElement).innerText.trim().split('\n')[0]); }, ch, Q, conj, truc);
    pasos.push({ ...ch, el }); if (/humano|skilled|metamagic|subclase/.test(ch.id) || ch.id === 'spellPick-1-1') await foto(ch.id);
    await p.evaluate(() => App._saveChoice()); await sleep(90);
  }
  pasos.forEach((x, i) => console.log('  ', i + 1, x.l, '→', x.el.join(', ')));
  await p.reload({ waitUntil: 'load' }); await sleep(1600);
  const r = await p.evaluate(() => { const c = App.getActiveChar(), o = document.getElementById('choiceModalOverlay'); return { s: c.stats, hp: c.hp.max, ca: Characters.calcCA(c), cd: Characters.calcCD(c), atq: Characters.calcAtaqueBonus(c), sub: c.subclase, prof: [...c.skillProfs].sort(), sl: [1, 2, 3, 4].map(i => c.spellSlots[i].max),
    tr: c.spells.filter(s => !s.level).length, co: c.spells.filter(s => s.level).map(s => s.name), feats: c.features.map(f => f.name), gp: c.currency.gp, it: c.consumables.map(x => `${x.name}×${x.qty}[${x.category}]`), res: c.resources.map(x => x.name + ' ' + x.max), idi: c.languages,
    modal: o && o.style.display !== 'none' && window._currentChoice && window._currentChoice.id, oleada: !!document.querySelector('.oleada') }; });
  await foto('ficha');
  chk('características 8/14/14/10/12/20', JSON.stringify(Object.values(r.s)) === '[8,14,14,10,12,20]', r.s);
  chk('50 PG, CD 16, ataque +8, espacios 4/3/3/2', r.hp === 50 && r.cd === 16 && r.atq === 8 && r.sl.join() === '4,3,3,2', r);
  chk('8 habilidades de la guía', r.prof.join() === ['arcanos', 'engano', 'historia', 'interpretacion', 'manejoanim', 'percepcion', 'perspicacia', 'persuasion'].join(), r.prof);
  chk('5 trucos, 12 conjuros, sin duplicados', r.tr === 5 && r.co.length === 12, r.co);
  chk('dotes, metamagia y Wild Magic', ['Lucky', 'Skilled', 'Inspiring Leader', 'Careful Spell', 'Subtle Spell', 'Tides of Chaos'].every(f => r.feats.includes(f)) && r.oleada && !r.modal, r.modal);
  chk('equipo 2024: 50 gp en total, lanza y 2 dagas', r.gp === 50 && r.it.some(x => /^Lanza×1\[Weapon/.test(x)) && r.it.some(x => /^Daga×2\[Weapon/.test(x)) && r.it.some(x => /^Bolsa×2/.test(x)), r.it);
  // En la Mesa, lo conocido está listo: sale en Conjuros (filtro por defecto) y en Combate, y el círculo no marca nada
  const m = await p.evaluate(async () => { const esp = () => new Promise(r => setTimeout(r, 250)), c = App.getActiveChar(), vis = s => [...document.querySelectorAll(s)].filter(x => x.offsetParent).map(x => x.innerText).join(' ');
    App.switchTab('conjuros'); await esp(); const l = vis('#mesaLista'), tocables = document.querySelectorAll('#mesaLista .mesa-pr[onclick]').length;
    const faltan = c.spells.filter(s => !l.includes(s.name)).map(s => s.name); App.setVistaConjuros('columnas'); App.switchTab('combate'); await esp();
    return { faltan, tocables, comb: ['Fireball', 'Shield', 'Counterspell', 'Misty Step', 'Chromatic Orb'].filter(n => !document.body.innerText.includes(n)), marcas: c.preparedToday.length, titulos: [...document.querySelectorAll('.mesa-acciones .mesa-col')].map(x => [...x.querySelectorAll('.mesa-sec-nv')].map(y => y.firstChild.textContent.trim()).join()) }; });
  await foto('combate'); await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 }); await sleep(200); await foto('movil'); await p.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 });
  chk('Mesa: los 12 conjuros a la vista y en Combate', !m.faltan.length && !m.tocables && !m.comb.length && !m.marcas, m);
  chk('Combate agrupado por nivel', m.titulos.join('|') === 'Trucos,Nivel 1,Nivel 3,Nivel 4|Nivel 2|Nivel 1,Nivel 3', m.titulos);
  // Cambiar la dote del humano quita Skilled y sus 3 habilidades
  const camb = await p.evaluate(async () => { App.reopenChoice('humano-dote'); document.querySelector('[name=pick1][value=feat-alert]').click(); App._saveChoice(); await new Promise(r => setTimeout(r, 200)); const c = App.getActiveChar(); return { n: c.skillProfs.length, f: c.features.filter(f => /-humano$/.test(f.id)).map(f => f.name), ch: c.choices['skilled-humano'] || null }; });
  chk('cambiar Skilled por Alert', camb.n === 5 && camb.f.join() === 'Alert' && !camb.ch, camb);
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})().catch(e => { console.log('MAL', e.stack); process.exit(1); });
