// Regla de mesa de Torvald: cambiar de bestia en cualquier momento (1 espacio, 1 minuto, 1 Agotamiento).
// Aparece como rasgo y como recordatorio bajo los tipos de bestia; otro Beast Master no la tiene.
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
  const cargar = async (nombre, id) => {
    await p.evaluate((nombre, id) => { localStorage.setItem('dnd_guest', '1'); localStorage.setItem('dnd_vista', 'mesa');
      const c = Characters.createNew(nombre, 'Explorador'); c.id = id; c.nivel = 4; c.subclase = 'Beast Master';
      c.classes = [{ name: 'Explorador', level: 4, subclass: 'Beast Master' }];
      c.companion = { beast: 'land', summoned: true, name: 'Grum', hp: 25 };
      Storage.saveChar(c); Storage.setActiveId(id); sessionStorage.setItem('dnd_playing', '1'); }, nombre, id);
    await p.goto(URL_BASE + '/app.html', { waitUntil: 'networkidle2' }); await sleep(1500);
  };
  await cargar('Torvald', 'tvr');
  const t = await p.evaluate(() => { const c = App.getActiveChar(); const f = c.features.find(x => x.id === 'rm-cambio-bestia');
    if (window.Mesa && Mesa.activo && !Mesa.activo()) Mesa.alternar && Mesa.alternar();
    return { f: f && f.name, n: c.features.filter(x => x.id === 'rm-cambio-bestia').length };
  });
  chk('Torvald recibe el rasgo una sola vez', t.f === 'Cambiar de bestia (regla de mesa)' && t.n === 1, t);
  await p.evaluate(() => Mesa.render && Mesa.render()); await sleep(300);
  const aviso = await p.evaluate(() => [...document.querySelectorAll('.mesa-regla')].map(e => e.textContent));
  chk('Mesa: recordatorio bajo los tipos de bestia', aviso.length >= 1 && /descanso largo cambias de bestia gratis.*otro momento te cuesta 1 espacio de conjuro, 1 minuto y 1 nivel de Agotamiento/.test(aviso[0]), aviso);
  await p.screenshot({ path: salida('regla_bestia.png') });
  // Sube de nivel: el rasgo se conserva
  await p.evaluate(() => { document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('show'));
    App.openLevelUp(); document.getElementById('luHPGained').value = '6'; App.applyLevelUp(); });
  await sleep(600);
  const sube = await p.evaluate(() => { const c = App.getActiveChar(); return { nivel: c.nivel, tiene: c.features.some(x => x.id === 'rm-cambio-bestia') }; });
  chk('al subir a nivel 5 conserva la regla', sube.nivel === 5 && sube.tiene, sube);
  await p.goto(URL_BASE + '/index.html', { waitUntil: 'networkidle2' });
  await cargar('Kael', 'kael');
  const otro = await p.evaluate(() => ({ f: App.getActiveChar().features.some(x => x.id === 'rm-cambio-bestia'), aviso: document.querySelectorAll('.mesa-regla').length }));
  chk('otro Beast Master no tiene la regla', !otro.f && otro.aviso === 0, otro);
  chk('sin errores de JS', errores.length === 0, errores);
  console.log(res.every(Boolean) ? 'TODO OK' : 'HAY FALLAS');
  await browser.close();
})();
