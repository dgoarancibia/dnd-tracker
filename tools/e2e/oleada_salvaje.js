/* Wild Magic Surge: se escribe el d100 tirado en la mesa y aparece el efecto de la tabla 2024. */
const pp = require('puppeteer-core'), { CHROME, URL_BASE } = require('./entorno');
const sleep = ms => new Promise(r => setTimeout(r, ms)); let mal = 0;
const chk = (n, ok, d) => { if (!ok) mal++; console.log(ok ? 'OK ' : 'MAL', n, JSON.stringify(d)); };
(async () => {
  const b = await pp.launch({ executablePath: CHROME, headless: 'new' }), p = await b.newPage(); const err = [];
  p.on('pageerror', e => { if (!/dynamically imported module/.test(e.message)) err.push(e.message); }); // Firebase puede no estar accesible
  await p.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 2 });
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'load' });
  const abrir = async (vista, o) => {
    await p.evaluate((vista, o) => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', vista); sessionStorage.setItem('dnd_playing', '1');
      const c = Characters.buildDefaultChar('Prueba', o.clase || 'Hechicero', o.nivel); c.id = 'wm' + Math.random(); c.stats.car = 16;
      if (o.sub) Characters.applyChoice(c, 'subclase-3', o.sub);
      if (o.classes) c.classes = o.classes; Storage.saveChar(c); Storage.setActiveId(c.id); }, vista, o);
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'load' }); await sleep(1300);
    await p.addStyleTag({ content: '.modal-overlay,#choiceModalOverlay{display:none!important}' });
  };
  const M = '.mesa-der .oleada', visible = s => p.evaluate(s => [...document.querySelectorAll(s)].filter(e => e.offsetParent).length, s);
  const poner = async (sel, v) => { await p.click(sel, { clickCount: 3 }); await p.keyboard.press('Backspace'); await p.keyboard.type(v); };
  const res = (s = M) => p.$eval(s + ' .oleada-res', e => e.innerText.replace(/\s+/g, ' ').trim());

  await abrir('mesa', { nivel: 3, sub: 'sub-wild-magic' });
  const tabla = await p.evaluate(() => { const r = []; for (let n = 1; n <= 100; n++) r.push(Characters.oleadaSalvaje(n)); return { filas: new Set(r.map(x => x.i)).size, n1: r[0].rango, n4: r[3].rango, n5: r[4].rango, n96: r[95].rango, n100: r[99].rango,
    subs: Characters.OLEADA_SALVAJE.filter(f => f.sub).map(f => f.sub.dado + ':' + f.sub.op.length), leer: ['00', '100', '0', '07', '7', '101', 'x', ''].map(Characters.leerD100) }; });
  chk('tabla: 25 filas de 4, 00 = 100 y dados extra completos', tabla.filas === 25 && tabla.n1 === '01-04' && tabla.n4 === '01-04' && tabla.n5 === '05-08' && tabla.n96 === '93-96' && tabla.n100 === '97-00'
    && tabla.subs.join() === '4:4,8:8,10:10,6:6' && JSON.stringify(tabla.leer) === '[100,100,null,7,7,null,null,null]', tabla);
  chk('la tarjeta aparece en Combate con un solo d100', await visible(M) === 1 && await visible(M + ' .oleada-in input') === 1, 1);
  const inp = M + ' .oleada-in input';
  await poner(inp, '38'); chk('38 → planta en maceta', /37-40.*maceta/i.test(await res()), await res());
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '_38.png' });
  await poner(inp, '58'); await poner(M + ' .oleada-sub input', '9');
  chk('58 y d10 = 9 → Polymorph sobre ti', /Polymorph.*cabra/.test(await res()), await res());
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '_58.png' });
  await poner(M + ' .oleada-sub input', '11'); chk('d10 = 11 avisa', /va de 1 a 10/.test(await res()), await res());
  await poner(inp, '00'); await poner(M + ' .oleada-sub input', '6');
  chk('00 y d6 = 6 → los 8 efectos de 17-20', /97-00/.test(await res()) && await p.$$eval(M + ' .oleada-sub-res li', l => l.length) === 8, 8);
  await poner(inp, '150'); chk('150 avisa', /del 1 al 100/.test(await res()), await res());
  await poner(inp, '5'); await p.evaluate(() => Mesa.render && Mesa.render()); await sleep(200);
  chk('al redibujar la ficha no se pierde lo escrito', await p.$eval(inp, e => e.value) === '5' && /05-08/.test(await res()), await res());
  await p.evaluate(() => { const c = App.getActiveChar(), i = c.resources.findIndex(r => r.id === 'wm-tides-of-chaos'); App.toggleResourceDot(c.resources[i].id, 0); }); await sleep(300);
  chk('Tides of Chaos gastada: avisa que se tira directo', /sin d20/.test(await p.$eval(M, e => e.innerText)), 1);

  await abrir('mesa', { nivel: 18, sub: 'sub-wild-magic' });
  chk('nivel 18: dos tiradas y Tamed Surge', await visible(M + ' .oleada-in input') === 2 && /Tamed Surge/.test(await p.$eval(M, e => e.innerText)), 2);
  await abrir('mesa', { nivel: 5, clase: 'Brujo', classes: [{ name: 'Brujo', level: 5 }, { name: 'Hechicero', level: 3, subclass: 'Wild Magic' }] });
  chk('multiclase con Hechicero 3', await visible(M) === 1, 1);
  await abrir('mesa', { nivel: 5, sub: 'sub-draconic-bloodline' });
  chk('otra subclase no la ve', await visible('.oleada') === 0, 0);
  await abrir('clasica', { nivel: 3, sub: 'sub-wild-magic' });
  const C = '#col-combate-der .oleada'; await poner(C + ' .oleada-in input', '90');
  chk('ficha clásica: 90 → relámpagos', await visible('.oleada') === 1 && /89-92.*4d10/.test(await res(C)), await res(C));
  if (process.env.FOTO) await p.screenshot({ path: process.env.FOTO + '_clasica.png' });
  chk('sin errores de JS', !err.length, err);
  console.log(mal ? 'HAY FALLAS' : 'TODO OK'); await b.close();
})().catch(e => { console.log('MAL', e.message); process.exit(1); });
