/* ═══════════════════════════════════════════════════════
   app.js — Lógica principal de la app
   Depende de: storage.js, characters.js
   Singleton global: App
   ═══════════════════════════════════════════════════════ */

const App = (() => {

  let _char = null;         // personaje activo en memoria
  let _initRunning = false; // guard: App.init() puede invocarse desde DOMContentLoaded
                            // y desde forcePullFromCloud — evita que dos corridas
                            // concurrentes se pisen sobre la variable _char.

  // Recalcula features de clase según nivel desde CLASE_FEATURES (fuente de verdad).
  // Reemplaza COMPLETAMENTE las features de clase y conserva solo las de subclase.
  // Guarda en storage para que Firestore reciba la versión limpia en el próximo sync.
  // Campos de reglas que manda el catálogo (lo usan _syncCharData y _syncSpellCatalog). No se tocan `prepared` ni marcas
  // propias del personaje (domain, mi, alwaysLabel…).
  const _CAMPOS_CONJURO = ['castTime', 'range', 'duration', 'concentration', 'ritual', 'combat', 'desc', 'fullDesc', 'damage', 'upcast'];

  function _refreshCharFeatures(c) {
    if (!c || c.id === 'lursey-brumaclara') return;
    const claseFeat = Characters.CLASE_FEATURES && Characters.CLASE_FEATURES[c.clase];
    if (!claseFeat || typeof claseFeat.features !== 'function') return;
    const nivel = c.nivel || 1;
    const rawFeats = claseFeat.features(nivel);
    const claseFeatList = rawFeats.map(f => {
      if (typeof f === 'object' && f !== null) return { ...f };
      const n = String(f);
      return { id: n.toLowerCase().replace(/[^a-z0-9]/g,'-').replace(/-+/g,'-'), name:n, source:c.clase, type:'passive', action:null, range:null, recharge:null, desc:'', fullDesc:'' };
    });
    // Multiclase: los rasgos de las otras clases, a su propio nivel
    Characters.clasesSecundarias(c).forEach(x => {
      const cf = Characters.CLASE_FEATURES[x.name];
      if (cf && typeof cf.features === 'function') cf.features(x.level).forEach(f => {
        if (f && f.id && !claseFeatList.some(y => y.id === f.id)) claseFeatList.push({ ...f });
      });
    });
    // Conservar las features que NO vienen del catálogo de clase: las de
    // subclase y las de trasfondo (Magic Initiate, Wanderer…). Antes solo
    // se salvaban las de subclase, así que un refresco borraba las del
    // trasfondo y el jugador perdía su feat de origen.
    const _subs = [c.subclase, ...Characters.clasesSecundarias(c).map(x => x.subclass)].filter(Boolean).map(x => x.toLowerCase());
    const esDeSubclase = (f) => f.source && _subs.some(x => f.source.toLowerCase().includes(x));
    const esDeTrasfondo = (f) =>
      (f.source && /trasfondo/i.test(f.source)) || (f.id && f.id.startsWith('bg-'));
    // Un rasgo narrativo de trasfondo que ya no está en el catálogo (p. ej.
    // Wanderer, que era de 2014) se quita.
    const bgCfg = Characters.TRASFONDOS_CONFIG && Characters.TRASFONDOS_CONFIG[c.trasfondo];
    const rasgoObsoleto = (f) =>
      f.id && f.id.startsWith('bg-trait-') && bgCfg && f.name !== bgCfg.feature;
    const conservadas = (c.features || []).filter(f => (esDeSubclase(f) || esDeTrasfondo(f)) && !rasgoObsoleto(f));
    const conservadasIds = new Set(conservadas.map(f => f.id));
    // Las de subclase se conservan, pero sus textos salen del catálogo: si no,
    // una corrección de reglas nunca llegaba a un personaje ya creado.
    const subCatalogo = {};
    const subs = _subclasesDe(c);
    if (!subs.length && c.subclase) subs.push([c.subclase, nivel]);
    for (const [sn, slv] of subs) {
      const sub = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[sn];
      if (sub && typeof sub.features === 'function') {
        sub.features(slv || nivel).forEach(f => { if (f && f.id) subCatalogo[f.id] = f; });
      }
    }
    conservadas.forEach(f => {
      const n = subCatalogo[f.id];
      if (!n) return;
      ['name', 'source', 'type', 'action', 'range', 'recharge', 'desc', 'fullDesc'].forEach(k => {
        if (n[k] !== undefined) f[k] = n[k];
      });
    });
    // Subclases ya pasadas a 2024 (tienen `prefijo`): su lista sale entera del catálogo,
    // para que se vayan los rasgos de 2014 y entren los del nivel actual.
    subs.forEach(([sn, slv]) => {
      const sub = Characters.SUBCLASES_CONFIG[sn];
      if (!sub || !sub.prefijo) return;
      for (let i = conservadas.length - 1; i >= 0; i--) if ((conservadas[i].id || '').startsWith(sub.prefijo)) conservadas.splice(i, 1);
      sub.features(slv || nivel).forEach(f => { conservadas.push({ ...f }); conservadasIds.add(f.id); });
    });
    c.features = [
      ...claseFeatList.filter(f => !conservadasIds.has(f.id)),
      ...conservadas,
    ];

    // Re-aplicar features derivadas de choices (feats tomados en ASI, metamagias elegidas)
    // Estas features no vienen de CLASE_FEATURES sino de decisiones del jugador.
    _rasgosDeFeats(c);
    if (c.choices) {
      Object.entries(c.choices).forEach(([choiceId, val]) => {
        // Metamagias elegidas (pickMultiple)
        if (choiceId.startsWith('metamagic-') && Array.isArray(val)) {
          const levelNum = choiceId.replace('metamagic-', '').replace('@', ' de ');
          val.forEach(mmId => {
            const mmDef = Characters.METAMAGIC_OPTIONS && Characters.METAMAGIC_OPTIONS.find(m => m.id === mmId);
            if (!mmDef) return;
            const fId = mmId + '-' + choiceId;
            if (!c.features.find(f => f.id === fId)) {
              c.features.push({ id:fId, name:mmDef.name, source:`Metamagia · Nivel ${levelNum}`, type:'passive', action:'Pasiva', range:'Personal', recharge:null, desc:mmDef.desc, fullDesc:mmDef.desc });
            }
          });
        }
      });
    }
  }

  // Los feats elegidos en una Mejora no vienen de ninguna lista fija: se
  // vuelven a poner como rasgo cada vez que los rasgos se reconstruyen.
  function _rasgosDeFeats(c) {
    if (!Array.isArray(c.features)) c.features = [];
    // Los ya guardados toman el texto vigente del catálogo
    c.features.forEach(f => {
      const d = /^(bg-)?feat-/.test(f.id || '') && Characters.fichaFeat(f.name);
      if (d) { f.desc = d.desc; f.fullDesc = d.fullDesc || ''; }
    });
    Object.entries(c.choices || {}).forEach(([choiceId, val]) => {
      // Dote de Origen del humano (Versatile): la lista de rasgos se rearma al cargar
      if (choiceId === 'humano-dote') {
        const d = Characters.GENERAL_FEATS.find(f => f.id === val), id = `${val}-humano`;
        if (d && !c.features.some(f => f.id === id)) c.features.push({ id, name: d.name, source: 'Humano · Versatile', type: 'passive', action: 'Pasiva', range: 'Personal', recharge: null, desc: d.desc, fullDesc: d.fullDesc || '' });
        return;
      }
      if (!choiceId.startsWith('asi-') || !val || val.mode !== 'feat' || !val.featId) return;
      const featDef = (Characters.GENERAL_FEATS || []).find(f => f.id === val.featId);
      const fId = val.featId + '-' + choiceId;
      if (!featDef || c.features.some(f => f.id === fId)) return;
      c.features.push({ id:fId, name:featDef.name, source:`Feat · Nivel ${choiceId.replace('asi-','').replace('@',' de ')}`, type:'passive', action:'Pasiva', range:'Personal', recharge:null, desc:featDef.desc, fullDesc:featDef.fullDesc || '',
        ...((val.asiAplicado || val.asiStat) ? { asiAplicado: val.asiAplicado !== undefined ? val.asiAplicado : val.asiStat } : {}) });
    });
  }

  // ── _syncCharData: aplica migraciones y syncs al personaje activo ───────────
  // Se llama tanto en init() como en reloadChar() para que los personajes que
  // llegan desde Firebase también reciban las migraciones correctamente.
  /* Devuelve [nombreSubclase, nivelDeEsaClase] para cada subclase que tenga
     el personaje. En multiclase c.subclase queda vacío y la subclase vive en
     classes[], así que buscar solo por c.subclase dejaba a un Guerrero 1 /
     Explorador 5 sin las features ni los recursos de Beast Master. El nivel
     que se devuelve es el de la clase dueña, no el total. */
  function _subclasesDe(c) {
    if (!c) return [];
    if (Array.isArray(c.classes) && c.classes.length) {
      return c.classes
        .filter(x => x && x.subclass)
        .map(x => [x.subclass, x.level || 0]);
    }
    return c.subclase ? [[c.subclase, c.nivel || 1]] : [];
  }

  function _syncCharData(c) {
    if (!c || c.id === 'lursey-brumaclara') return false;

    let changed = false;

    // 1. Renombrar IDs de spells obsoletos
    const SPELL_ID_RENAMES = { 'mind-whip-s': 'synaptic-static-s' };
    const SUBCLASS_PREFIXES = ['ab-', 'cs-', 'td-', 'pc-'];
    if (c.spells) {
      c.spells.forEach(s => {
        if (SPELL_ID_RENAMES[s.id]) { s.id = SPELL_ID_RENAMES[s.id]; changed = true; }
        if (SUBCLASS_PREFIXES.some(pfx => s.id.startsWith(pfx))) {
          if (s.level === 0 && !s.cantrip_subclass) { s.cantrip_subclass = true; changed = true; }
          if (s.level > 0  && !s.domain)            { s.domain = true;           changed = true; }
        }
      });
    }

    // 0. Torvald se creó con la mochila cerrada: se abre en sus objetos.
    //    Solo él; los demás ya tienen su equipo cargado a mano.
    if (/^torvald/i.test(c.name || '') && Characters.abrirPaquetes(c.consumables)) changed = true;
    if (Characters.clasificarEquipoInicial(c.consumables)) changed = true;
    if (Characters.normalizarMunicion(c.consumables)) changed = true;
    // 0a. Defense ahora suma solo en calcCA: el +1 manual que se cargaba a mano se quita una vez.
    //     Aztram cambió Defense por Dueling (2026-11-30) y su +1 manual quedó pegado: también se quita.
    if (!c._defensaAuto && c.bonuses && (c.bonuses.ca || 0) >= 1) {
      const fs = ['fighting-style', 'fighting-style-2', 'fighting-style-r'].map(k => c.choices && c.choices[k]);
      if (fs.includes('fs-defense') || (c.id === 'char-1779140594549-8vpnc' && fs[0] === 'fs-dueling')) { c.bonuses.ca -= 1; changed = true; }
    }
    if (!c._defensaAuto) { c._defensaAuto = true; changed = true; }
    // 0c. Dragon's Wrath Weapon: el catálogo viejo la traía con +1d6 de fuego, que es del nivel
    //     Stirring. La de Aztram está dormida (Slumbering, confirmado por Diego 2026-11-30): sin bono
    //     ni dado extra. Solo se tocan las que siguen con la nota del catálogo viejo.
    [...Object.values(c.equipment || {}), ...(c.weapons || []), ...(c.consumables || [])]
      .filter(w => w && /dragon'?s wrath/i.test(w.name || '') && /A nv3: \+2d6|Adaptar tipo de daño según dragón/.test(w.notes || ''))
      .forEach(w => { w.extraDie = ''; w.extraType = ''; w.notes = Characters.NOTA_DRAGONS_WRATH; changed = true; });
    // 0b. Regla de mesa de Torvald: cambiar de bestia en cualquier momento.
    if (/^torvald/i.test(c.name || '') && _subclasesDe(c).some(([s]) => /beast master/i.test(s)) && Array.isArray(c.features)
        ) {
      const r = Characters.REGLA_CAMBIO_BESTIA, f = c.features.find(x => x.id === 'rm-cambio-bestia');
      if (!f) { c.features.push({ ...r }); changed = true; }
      else if (f.desc !== r.desc || f.fullDesc !== r.fullDesc) { f.desc = r.desc; f.fullDesc = r.fullDesc; changed = true; }
    }

    // 1a. Salvaciones guardadas como 'fue': la clave de Fuerza es 'for', así
    //     que la salvación de FUE nunca contaba como competente.
    if (Array.isArray(c.savingThrows) && c.savingThrows.includes('fue')) {
      c.savingThrows = [...new Set(c.savingThrows.map(st => st === 'fue' ? 'for' : st))];
      changed = true;
    }

    // 1b. Favored Enemy (Explorador nv1, PHB 2024): Hunter's Mark siempre
    //     preparado y sin contar contra el límite. Antes era un conjuro más:
    //     había que prepararlo cada día y si no, no aparecía en combate.
    const esExplorador = (Array.isArray(c.classes) && c.classes.length)
      ? c.classes.some(x => x && x.name === 'Explorador' && (x.level || 0) >= 1)
      : c.clase === 'Explorador';
    if (esExplorador) {
      if (!Array.isArray(c.spells)) c.spells = [];
      let hm = c.spells.find(s => s.id === 'hunters-mark' || /hunter'?s mark/i.test(s.name || ''));
      if (!hm) {
        const cat = ((Characters.CLASE_SPELLS && Characters.CLASE_SPELLS['Explorador']) || []).find(s => s.id === 'hunters-mark');
        if (cat) { hm = { ...cat }; c.spells.push(hm); changed = true; }
      }
      if (hm && (!hm.domain || hm.alwaysLabel !== 'Favored Enemy')) {
        hm.domain = true;
        hm.alwaysLabel = 'Favored Enemy';
        changed = true;
      }
    }

    // 1c. Druidic (Druida nv1, PHB 2024): Speak with Animals siempre preparado.
    const esDruida = (Array.isArray(c.classes) && c.classes.length)
      ? c.classes.some(x => x && x.name === 'Druida' && (x.level || 0) >= 1)
      : c.clase === 'Druida';
    if (esDruida) {
      if (!Array.isArray(c.spells)) c.spells = [];
      let swa = c.spells.find(s => s.id === 'speak-with-animals-d' || /^speak with animals/i.test(s.name || ''));
      if (!swa) {
        const cat = ((Characters.CLASE_SPELLS && Characters.CLASE_SPELLS['Druida']) || []).find(s => s.id === 'speak-with-animals-d');
        if (cat) { swa = { ...cat }; c.spells.push(swa); changed = true; }
      }
      if (swa && (!swa.domain || swa.alwaysLabel !== 'Druidic')) {
        swa.domain = true;
        swa.alwaysLabel = 'Druidic';
        changed = true;
      }
    }

    // 1c-bis. Paladín / Explorador (medio lanzador): los espacios guardados se
    //     calcularon con la mitad redondeando hacia abajo (regla 2014) y un
    //     Explorador 3 quedó con 2 espacios de nivel 1 en vez de 3. Se ajustan
    //     al cálculo 2024 sin devolver los ya gastados.
    {
      const cls = c.classes && c.classes.length ? c.classes : [{ name: c.clase, level: c.nivel || 1, subclass: c.subclase || '' }];
      // El Brujo entra también: su tabla daba 3 y 4 espacios a niveles donde son 2 y 3.
      const medio = cls.some(x => x && /half|warlock/.test((Characters.CLASES_CONFIG[x.name] || {}).slotTable));
      if (medio) {
        const tabla = Characters.calcMulticlassSlots(cls);
        if (!c.spellSlots) c.spellSlots = {};
        for (let i = 1; i <= 9; i++) {
          const max = (tabla[i] && tabla[i].max) || 0, sl = c.spellSlots[i];
          if (!sl) { if (max) { c.spellSlots[i] = { current: max, max }; changed = true; } }
          else if (sl.max !== max) { sl.current = Math.min(max, (sl.current || 0) + Math.max(0, max - sl.max)); sl.max = max; changed = true; }
        }
      }
    }

    // 1d. Arcane Trickster: lanza con INT y tiene espacios de tercio de lanzador.
    //     Slippery Mind (Pícaro nv15): competencia en salvaciones de SAB y CAR.
    if (c.clase === 'Pícaro') {
      // Los Pícaros creados antes de 2026-12-31 traían la lista de Mago entera
      // sin ser lanzadores. Se conserva lo propio (Magic Initiate, raza, feats).
      if ((c.classes || []).length <= 1 && Array.isArray(c.spells)) {
        const deMago = new Set((Characters.CLASE_SPELLS['Mago'] || []).map(s => s.id));
        const suelto = s => deMago.has(s.id) && !s.mi && !s.domain && !s.dw && !s.porFeat && !s.cantrip_subclass && !s.cantrip_racial;
        const at = Characters.esArcaneTrickster(c), trucos = c.spells.filter(s => s.level === 0 && suelto(s)).length;
        const limpio = c.spells.filter(s => !suelto(s) || (at && (s.level > 0 || trucos <= Characters.getCantripsKnown(c))));
        if (limpio.length !== c.spells.length) { c.spells = limpio; changed = true; }
      }
      if (Characters.esArcaneTrickster(c)) {
        if (c.spellcastingStat !== 'int') { c.spellcastingStat = 'int'; changed = true; }
        const tabla = Characters.calcMulticlassSlots(c.classes && c.classes.length ? c.classes
          : [{ name: 'Pícaro', level: c.nivel || 1, subclass: 'Arcane Trickster' }]);
        if (!c.spellSlots) c.spellSlots = {};
        for (let i = 1; i <= 9; i++) {
          const max = (tabla[i] && tabla[i].max) || 0, s = c.spellSlots[i];
          if (!s) { c.spellSlots[i] = { current: max, max }; if (max) changed = true; }
          else if (s.max !== max) { s.current = Math.min(max, (s.current || 0) + Math.max(0, max - s.max)); s.max = max; changed = true; }
        }
      }
      if ((c.nivel || 1) >= 15) {
        if (!Array.isArray(c.savingThrows)) c.savingThrows = [];
        ['sab', 'car'].forEach(k => { if (!c.savingThrows.includes(k)) { c.savingThrows.push(k); changed = true; } });
      }
    }

    // 2. Reparar subclase vacío — tres fuentes posibles:
    //    a) classes[0].subclass
    //    b) choices['subclase-1'] → buscar nombre real en SUBCLASES_CONFIG
    if (!c.subclase) {
      // a) desde classes[]
      if (c.classes && c.classes[0] && c.classes[0].subclass) {
        c.subclase = c.classes[0].subclass;
        changed = true;
      }
      // b) desde choices['subclase-N'] — distintas clases usan subclase-1/2/3
      //    buscar la primera key que empiece con 'subclase-'
      const subclaseChoiceKey = c.choices && Object.keys(c.choices).find(k => k.startsWith('subclase-'));
      if (!c.subclase && subclaseChoiceKey) {
        const choiceId = c.choices[subclaseChoiceKey];
        // SUBCLASES_CONFIG tiene como keys los nombres reales ('Aberrant Mind', etc.)
        // Buscamos la key cuyo valor tenga coincidencia, o buscamos en CHOICES_CONFIG el name
        // Buscar el nombre real del choiceId recorriendo TODAS las opciones de subclase
        /* Se busca el nombre Y la clase dueña: distintas clases comparten la
           misma clave (Guerrero y Explorador usan las dos 'subclase-3'), así
           que asignarla a classes[0] ponía Beast Master en la clase
           equivocada en un Guerrero 1 / Explorador 5. */
        let foundName = null, ownerClase = null;
        Object.entries(Characters.CHOICES_CONFIG || {}).forEach(([clase, list]) => {
          (list || []).forEach(ch => {
            if (ch.id && ch.id.startsWith('subclase-') && ch.options) {
              const opt = ch.options.find(o => o.id === choiceId);
              if (opt && !foundName) { foundName = opt.name; ownerClase = clase; }
            }
          });
        });
        if (foundName) {
          c.subclase = foundName;
          if (Array.isArray(c.classes) && c.classes.length) {
            const dueña = c.classes.find(x => x && x.name === ownerClase);
            if (dueña) dueña.subclass = foundName;
            else if (c.classes[0]) c.classes[0].subclass = foundName;
          }
          changed = true;
        }
      }
    }

    // Helper: sincroniza un resource existente con la definición maestra.
    // action/desc/fullDesc/note siempre se sobreescriben desde characters.js
    // (son la fuente de verdad). current/max se ajustan respetando el uso actual.
    const _syncResource = (existing, newR) => {
      if (existing.max !== newR.max) {
        const gained = newR.max - existing.max;
        existing.max = newR.max;
        if (gained > 0) existing.current = Math.min((existing.current || 0) + gained, newR.max);
        else if ((existing.current || 0) > newR.max) existing.current = newR.max;
        changed = true;
      }
      // Siempre sobreescribir textos — characters.js es la fuente de verdad
      if (newR.action   !== undefined && existing.action   !== newR.action)   { existing.action   = newR.action;   changed = true; }
      if (newR.desc     !== undefined && existing.desc     !== newR.desc)     { existing.desc     = newR.desc;     changed = true; }
      if (newR.fullDesc !== undefined && existing.fullDesc !== newR.fullDesc) { existing.fullDesc = newR.fullDesc; changed = true; }
      if (newR.note     !== undefined && existing.note     !== newR.note)     { existing.note     = newR.note;     changed = true; }
      if (newR.recharge !== undefined && existing.recharge !== newR.recharge) { existing.recharge = newR.recharge; changed = true; }
      if (newR.linksTo  !== undefined && existing.linksTo  !== newR.linksTo)  { existing.linksTo  = newR.linksTo;  changed = true; }
    };

    // 2b. Re-sync recursos de clase — agrega nuevos y actualiza textos en existentes
    const claseFeatSync = Characters.CLASE_FEATURES && Characters.CLASE_FEATURES[c.clase];
    if (claseFeatSync && typeof claseFeatSync.resources === 'function') {
      if (!c.resources) c.resources = [];
      const nivel = c.nivel || 1;
      const claseResrcs = claseFeatSync.resources(nivel, c.subclase || '');
      claseResrcs.forEach(newR => {
        if (!newR.action && !newR.desc) return; // solo ability-card resources
        const existing = c.resources.find(r => r.id === newR.id);
        if (!existing) { c.resources.push({ ...newR }); changed = true; }
        else _syncResource(existing, newR);
      });
    }

    // 2c. Multiclase: recursos de las otras clases, a su nivel. Y fuera los del Brujo 2014 que
    //     ya no existen (los espacios de pacto viven en spellSlots).
    Characters.clasesSecundarias(c).forEach(x => {
      const cf = Characters.CLASE_FEATURES[x.name];
      if (!cf || typeof cf.resources !== 'function') return;
      if (!c.resources) c.resources = [];
      cf.resources(x.level, x.subclass || '').forEach(newR => {
        const existing = c.resources.find(r => r.id === newR.id);
        if (!existing) { c.resources.push({ ...newR }); changed = true; }
        else _syncResource(existing, newR);
      });
    });
    if ((c.resources || []).some(r => r.id === 'pact-slots' || r.id === 'eldritch-invocations')) {
      c.resources = c.resources.filter(r => r.id !== 'pact-slots' && r.id !== 'eldritch-invocations');
      changed = true;
    }

    // 2d. Multiclase: dados de golpe = nivel total (antes solo contaba la clase principal)
    const _nt = Characters.nivelTotal(c);
    if ((c.classes || []).length > 1 && c.hitDice && c.hitDice.max !== _nt) {
      c.hitDice.current = Math.min(_nt, (c.hitDice.current || 0) + Math.max(0, _nt - c.hitDice.max));
      c.hitDice.max = _nt; changed = true;
    }

    // 3. Re-sync recursos de subclase (dependen de stats: CON mod, Prof Bonus, etc.)
    for (const [_subNombre, _subNivel] of _subclasesDe(c)) {
      const subConf = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[_subNombre];
      if (subConf && typeof subConf.resources === 'function') {
        if (!c.resources) c.resources = [];
        const nivel = _subNivel || 1;
        const subResrcs = subConf.resources(nivel, c);
        subResrcs.forEach(newR => {
          const existing = c.resources.find(r => r.id === newR.id);
          if (!existing) { c.resources.push({ ...newR }); changed = true; }
          else _syncResource(existing, newR);
        });
      }
    }

    // 3b. Re-sync recursos de raza (ej. Shadar-Kai Blessing of the Raven Queen)
    if (c.raza) {
      const razaConf = Characters.RAZAS_CONFIG && Characters.RAZAS_CONFIG[c.raza];
      if (razaConf && typeof razaConf.resources === 'function') {
        if (!c.resources) c.resources = [];
        const nivel = c.nivel || 1;
        const razaResrcs = razaConf.resources(nivel);
        razaResrcs.forEach(newR => {
          const existing = c.resources.find(r => r.id === newR.id);
          if (!existing) { c.resources.push({ ...newR }); changed = true; }
          else _syncResource(existing, newR);
        });
      }
    }

    /* 3b. Magic Initiate: los conjuros elegidos podían quedar registrados en
       `choices` sin llegar nunca a spells[] — applyMagicInitiateSpells solo
       corría al elegir en el wizard, no al abrir una ficha ya creada. Es
       idempotente: si ya están, no hace nada. */
    if (c.trasfondo && Characters.applyMagicInitiateSpells) {
      try {
        if (Characters.applyMagicInitiateSpells(c)) changed = true;
      } catch (e) { console.warn('[sync] Magic Initiate:', e.message); }
    }

    // Lo mismo para los trucos de Druidic Warrior.
    if (Characters.applyDruidicWarriorSpells) {
      try {
        if (Characters.applyDruidicWarriorSpells(c)) changed = true;
      } catch (e) { console.warn('[sync] Druidic Warrior:', e.message); }
    }

    // 4. Re-sync subclassSpells (spells de dominio/juramento/psiónicos)
    for (const [_subNombre, _subNivel] of _subclasesDe(c)) {
      const subConf = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[_subNombre];
      if (subConf && typeof subConf.subclassSpells === 'function') {
        const nivel = _subNivel || 1;
        // Solo hasta el nivel de conjuro que el personaje ya puede lanzar: varias
        // subclases devuelven la lista completa sin mirar el nivel.
        const maxLvl = Characters.maxNivelConjuro(c);
        const subclSpells = subConf.subclassSpells(nivel, c).filter(s => !(s.level > maxLvl));
        if (!c.spells) c.spells = [];
        // Tabla 2024: fuera los conjuros de subclase guardados que ya no están en ella
        if (subConf.prefijoConjuros) {
          const vigentes = new Set(subclSpells.map(s => s.id)), n0 = c.spells.length;
          c.spells = c.spells.filter(s => !((s.domain || s.cantrip_subclass) && (s.id || '').startsWith(subConf.prefijoConjuros)) || vigentes.has(s.id));
          if (c.spells.length !== n0) changed = true;
        }
        // Circle of the Land: fuera los conjuros de un terreno que ya no es el elegido
        const antes = c.spells.length;
        c.spells = c.spells.filter(s => !s.land || s.land === c.landType);
        if (c.spells.length !== antes) changed = true;
        subclSpells.forEach(s => {
          const existing = c.spells.find(e => e.id === s.id);
          if (existing) {
            _CAMPOS_CONJURO.forEach(k => { if (s[k] !== undefined && existing[k] !== s[k]) { existing[k] = s[k]; changed = true; } });
            if (s.domain && !existing.domain)                       { existing.domain = true;           changed = true; }
            if (s.cantrip_subclass && !existing.cantrip_subclass)   { existing.cantrip_subclass = true; changed = true; }
          } else {
            c.spells.push({ ...s });
            changed = true;
          }
        });
      }
    }

    if (Characters.syncConjurationAdept(c)) changed = true;
    if (Characters.syncMagiaEspecie(c)) changed = true;
    if (Characters.syncIdiomasDeClase(c)) changed = true;
    if (_syncAlientoDW(c)) changed = true;
    return changed;
  }

  /* Dragon's Wrath Weapon despierta o ascendida: el cono de aliento es un uso por
     día (se recupera al amanecer; en la app, con el descanso largo). Aparece
     solo con el arma equipada y en ese nivel. */
  function _syncAlientoDW(c) {
    const eq = c.equipment || {};
    const w = [eq.mainHand, eq.offHand].find(x => Characters.esDragonsWrath(x) && Characters.nivelDragonsWrath(x) >= 2);
    if (!c.resources) c.resources = [];
    const i = c.resources.findIndex(r => r.id === 'dww-aliento');
    if (!w) { if (i >= 0) { c.resources.splice(i, 1); return true; } return false; }
    const n = Characters.DRAGONS_WRATH_NIVELES[Characters.nivelDragonsWrath(w)];
    const tipo = Characters.TIPOS_ALIENTO[(w.dww && w.dww.tipo) || w.extraType] || 'Fuego';
    const desc = `Acción: el arma suelta un cono de ${fmtDist(n.aliento.cono + ' ft')}. Cada criatura en el área hace una salvación de DES CD ${n.aliento.cd}: ${n.aliento.daño} de daño de ${tipo} si falla, la mitad si la supera. Una vez hasta el próximo amanecer.`;
    const note = `cono ${fmtDist(n.aliento.cono + ' ft')} · CD ${n.aliento.cd} DES · ${n.aliento.daño} ${tipo.toLowerCase()}`;
    if (i < 0) { c.resources.push({ id: 'dww-aliento', name: 'Aliento del arma', max: 1, current: 1, recharge: 'long', action: 'Acción', desc, note }); return true; }
    const r = c.resources[i];
    if (r.desc === desc && r.note === note) return false;
    Object.assign(r, { desc, note, action: 'Acción', max: 1 });
    return true;
  }

  // Cambia el nivel (0–3) o el tipo de daño de la Dragon's Wrath Weapon del slot
  function nivelDragonsWrath(slot, nivel, tipo) {
    const w = _char && _char.equipment && _char.equipment[slot];
    if (!Characters.esDragonsWrath(w)) return;
    const antes = Characters.nivelDragonsWrath(w);
    Characters.aplicarNivelDragonsWrath(w, nivel == null ? antes : nivel, tipo);
    _syncAlientoDW(_char);
    _saveChar(true);
    _renderCombateDer();
    if (window.Mesa) Mesa.render();
    const n = Characters.DRAGONS_WRATH_NIVELES[w.dww.nivel];
    if (nivel != null && nivel !== antes) showToast(`${w.name}: ${n.nombre}${n.bono ? ` · +${n.bono} y ${n.dado}` : ''}${n.aliento ? ' · aliento 1/día' : ''}`);
  }

  /* Agrega al personaje los conjuros de su clase que aún no tenga.
     Solo prepare casters (Clérigo, Druida, Mago, Paladín, Explorador): los
     known casters (Hechicero, Bardo, Brujo) eligen a mano y auto-agregar
     les rompería el límite de conocidos. */

  function _syncSpellCatalog(c) {
    const catalog = (Characters.CLASE_SPELLS && Characters.CLASE_SPELLS[c.clase]) || [];
    // Los conjuros ya copiados toman las correcciones del catálogo: antes solo
    // se agregaban los que faltaban y un texto corregido nunca llegaba.
    const porId = new Map(catalog.map(s => [s.id, s]));
    (c.spells || []).forEach(sp => {
      const fresh = porId.get(sp.id);
      if (!fresh) return;
      _CAMPOS_CONJURO.forEach(k => { if (fresh[k] !== undefined) sp[k] = fresh[k]; });
    });
    if (!catalog.length || Characters.isKnownCaster(c)) return 0;

    const savedPrepared = c.preparedToday || [];
    const existingIds   = new Set((c.spells || []).map(s => s.id));
    // También por nombre: el mismo hechizo aparece con ids distintos según
    // la fuente (ej. 'toll-dead' en la lista de Lursey vs 'toll-the-dead'
    // en el catálogo de clase), y comparar solo por id lo duplicaba.
    const normName = n => (n || '').toLowerCase().replace(/[^a-z0-9áéíóúñ]/g, '');
    const existingNames = new Set((c.spells || []).map(s => normName(s.name)));
    // Solo hasta el nivel de slot que el personaje realmente tiene: un
    // Clérigo nv7 llega a slots de nivel 4, así que agregar conjuros de
    // nivel 5+ le ensuciaba la lista con cosas que no puede lanzar.
    const maxLvl = Characters.getMaxSpellLevel
      ? Characters.getMaxSpellLevel(c.clase, c.nivel || 1, c)
      : 9;
    const newSpells = catalog
      .filter(s => s.level > 0 && s.level <= maxLvl
                && !existingIds.has(s.id) && !existingNames.has(normName(s.name)))
      .map(s => ({ ...s }));
    if (newSpells.length) c.spells = [...(c.spells || []), ...newSpells];
    c.preparedToday = savedPrepared;
    return newSpells.length;
  }

  // Elimina duplicados de spells (por id) y recorta cantrips al máximo de la tabla.
  // Preserva cantrips de subclase (cantrip_subclass:true) fuera del límite.
  function _cleanSpells(c) {
    if (!c || !c.spells) return;
    let changed = false;

    // 1. Deduplicar por id (conservar primera aparición)
    const seen = new Set();
    const deduped = c.spells.filter(s => {
      if (seen.has(s.id)) { changed = true; return false; }
      seen.add(s.id); return true;
    });
    if (changed) c.spells = deduped;

    // 2. Recortar cantrips al máximo de la tabla (si aplica)
    const maxCantrips = Characters.getCantripsKnown(c);
    if (maxCantrips !== null) {
      // Los de subclase y los raciales no cuentan para el límite.
      const libre = s => s.cantrip_subclass || s.cantrip_racial;
      const freeC = c.spells.filter(s => s.level === 0 && libre(s));
      const paidC = c.spells.filter(s => s.level === 0 && !libre(s));
      if (paidC.length > maxCantrips) {
        // Recortar a los primeros maxCantrips pagados
        const trimmed = paidC.slice(0, maxCantrips);
        c.spells = [
          ...freeC,
          ...trimmed,
          ...c.spells.filter(s => s.level > 0),
        ];
        changed = true;
      }
    }

    return changed;
  }

  let _activeTab = 'combate';
  let _showingHidden = false; // muestra features ocultas sin desocultarlas permanentemente
  let _pouchDetailOpen = false; // detalle expandido del panel "Tu pouch" de dados
  let _toastTimer = null;
  let _concAlertTimer = null;
  let _diaryOpen = false;
  let _iftttOpen = false;
  let _spellDetailOpen = false;
  let _combatLogOpen = false;

  // Combat log — session only, max 200 entries
  const COMBAT_LOG_MAX = 200;
  let _combatLog = [];   // { id, round, text, type, ts }

  // Combat round tracker (session-only, not persisted)
  let _combatRound = 0;
  let _combatTurn  = 0;   // turn counter within the current round
  let _combatActive = false;

  // Initiative tracker — session only
  // combatants: [{ id, name, init, ac, hp, isPlayer, status:'ok'|'bloodied'|'dead', conditions:[] }]
  let _combatants   = [];
  let _activeTurnId = null;   // id del combatant con el turno activo
  let _combatantSeq = 0;
  // Legacy alias para compatibilidad con código existente
  let _enemies = [];
  let _enemyIdSeq = 0;

  // HP history for smart chips (last 5 non-zero deltas)
  let _hpHistory = [];

  /* ── Undo stack (hasta 5 snapshots) ── */
  const UNDO_MAX = 5;
  let _undoStack = [];
  let _undoBtn   = null;

  /* ══════════════════════════════════════════════════════
     INICIALIZACIÓN
  ══════════════════════════════════════════════════════ */

  async function init() {
    if (_hojasOk() && !_hojasIniciado) { Hojas.init(_hojasCtx()); _hojasIniciado = true; }
    if (typeof Bastion !== 'undefined') Bastion.init({
      getChar: () => _char,
      save: (silencioso) => _saveChar(silencioso),
      toast: (t) => showToast(t),
      confirm: (msg, ok) => _confirmChoice('🏰 Bastión', msg, 'Sí', 'Cancelar', ok),
      refresh: () => { if (_activeTab === 'combate') _renderCombateTab(); },
    });
    // Guard de concurrencia: si ya hay un init() corriendo, esperar a que
    // termine en vez de solaparse (evita que dos corridas escriban _char en
    // paralelo y una pise datos que la otra acaba de traer de la nube).
    if (_initRunning) {
      const t0 = Date.now();
      while (_initRunning && Date.now() - t0 < 8000) {
        await new Promise(r => setTimeout(r, 100));
      }
      return;
    }
    _initRunning = true;
    try {
      await _initInner();
    } finally {
      _initRunning = false;
    }
  }

  async function _initInner() {
    // ── Guard de entrada: siempre pasar por el home ──────────────────────────
    // app.html solo debe cargarse cuando el usuario eligió "Jugar" un PJ desde
    // el home (index.html). Al abrir en frío (marcador, ícono PWA, nueva pestaña)
    // no hay bandera de intención → redirigir al home. La bandera vive en
    // sessionStorage, así que sobrevive recargas de ESTA pestaña (seguir jugando)
    // pero no una apertura nueva. Evita quedar "pegado" en un PJ viejo.
    // Acepta flag de localStorage cuando venimos de un SW update (no hay sessionStorage)
    if (localStorage.getItem('dnd_sw_update_playing')) {
      sessionStorage.setItem('dnd_playing', '1');
      localStorage.removeItem('dnd_sw_update_playing');
    }
    if (!sessionStorage.getItem('dnd_playing')) {
      window.location.replace('index.html');
      return;
    }

    // Mostrar versión SW en el badge del header
    (function() {
      const badge = document.getElementById('appVersionBadge');
      if (!badge) return;
      const cached = localStorage.getItem('dnd_sw_ver');
      if (cached) badge.textContent = 'v' + cached;
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'GET_VERSION' });
        const h = e => { if (e.data?.type === 'SW_VERSION') { badge.textContent = 'v' + e.data.version; navigator.serviceWorker.removeEventListener('message', h); } };
        navigator.serviceWorker.addEventListener('message', h);
      }
    })();

    // Limpiar del localStorage chars que están en la lista negra (eliminados)
    // Corre antes de todo para que Firebase no los restaure silenciosamente
    Storage.purgeDeletedFromLocal();

    // Intentar restaurar desde IDB shadow backup si el localStorage quedó vacío
    // (pasa después de "Clear site data" para actualizar el SW)
    await Storage.restoreFromIDB();

    // Si IDB y localStorage están ambos vacíos → sugerir restore desde cloud
    document.addEventListener('storage:idb-empty-on-restore', () => {
      // Pequeño delay para que Cloud.forcePullFromCloud esté disponible
      setTimeout(() => {
        showToast('Sin datos locales — podés restaurar desde la nube con el botón 🔄', 'warn', 5000);
      }, 2000);
    }, { once: true });

    // Primer run: cargar Lursey
    if (Storage.isFirstRun()) {
      const lursey = Characters.buildLursey();
      Storage.saveChar(lursey);
      Storage.setActiveId(lursey.id);
    }

    _char = Storage.getActiveChar();
    if (!_char) {
      // Puede haber chars pero sin activeId — usar el primero disponible
      const all = Storage.getAllChars();
      const ids = Object.keys(all);
      if (ids.length > 0) {
        Storage.setActiveId(ids[0]);
        _char = Storage.getActiveChar();
      }
    }
    if (!_char) {
      // Sin personaje local → volver al home. El home (index.html) se encarga
      // de restaurar desde la nube si el localStorage quedó vacío. app.html ya
      // no espera un sync propio (el modelo savepoint eliminó el sync-on-login).
      window.location.replace('index.html');
      return;
    }

    _cargarCombatLog();

    // ── Migración y sync de datos del personaje ─────────────────────────────
    // Solo se guarda en local: subirlo acá pisaría en Firestore cualquier
    // versión más nueva que todavía no bajó (el pull/listener corre después
    // de este punto). La migración llega a la nube en el próximo cambio real
    // del usuario o la próxima sincronización manual, no automáticamente al cargar.
    // saveCharRaw (no saveChar): estas migraciones son datos derivados de
    // characters.js, no ediciones del usuario — no deben tocar updatedAt, o el
    // merge entre dispositivos las trata como "cambio nuevo" y pisa datos reales.
    const _initSyncChanged = _syncCharData(_char);
    if (_initSyncChanged) {
      Storage.saveCharRaw(_char);
    }

    // ── Limpiar duplicados y excedentes de spells (corre siempre, todos los personajes) ──
    if (_cleanSpells(_char)) Storage.saveCharRaw(_char);


    // ── Sincronizar datos maestros desde characters.js ──────────────────────
    // Preserva: spellSlots usados, preparedToday, cantidades de consumables
    // Aplica a TODOS los personajes (no solo Lursey)

    _normalizarAmuletoDevoto(_char);

    if (_char.id === 'lursey-brumaclara') {
      // Lursey tiene sync completo: spells, features, consumables, resources, slotPriority, combatTips
      const freshLursey = Characters.buildLursey();

      const savedPrepared = _char.preparedToday || [];
      _char.spells = freshLursey.spells.map(freshSpell => {
        const saved = (_char.spells || []).find(s => s.id === freshSpell.id);
        return { ...freshSpell, prepared: saved ? saved.prepared : freshSpell.prepared };
      });
      _char.preparedToday = savedPrepared;
      // Su lista propia es la base, pero el catálogo de Clérigo tiene
      // conjuros que ella no tenía; antes esta rama se lo saltaba y quedaba
      // congelada en los 35 de buildLursey().
      _syncSpellCatalog(_char);

      if (!_char.ifttt || _char.ifttt.length === 0) _char.ifttt = freshLursey.ifttt;
      // Rasgos con nivelMin (los que ganó al subir de nivel) solo si ya los tiene.
      // Los feats salen de sus elecciones (_rasgosDeFeats, abajo): si cambia uno, no vuelve el viejo.
      _char.features     = freshLursey.features.filter(f => !/^feat-/.test(f.id) && (!f.nivelMin || f.nivelMin <= (_char.nivel || 1)));
      _char.choices = { ...(freshLursey.choices || {}), ...(_char.choices || {}) };
      // Sus rasgos y conjuros se rehacen en cada carga: el feat elegido al subir
      // de nivel (y los conjuros que da) hay que volver a ponerlo.
      _rasgosDeFeats(_char);
      Characters.syncConjurationAdept(_char);
      // Bastión (DMG 2024): la mesa lo agregó en 2026-11; se crea vacío y
      // ella elige sus instalaciones.
      if (!_char.bastion && typeof Bastion !== 'undefined') _char.bastion = Bastion.nuevo();
      _char.slotPriority = freshLursey.slotPriority;
      _char.combatTips   = freshLursey.combatTips;

      const savedCons = _char.consumables || [];
      freshLursey.consumables.forEach(fresh => {
        const exists = savedCons.find(s => s.id === fresh.id);
        if (!exists) savedCons.push(fresh);
        else { exists.name = fresh.name; exists.desc = fresh.desc; exists.category = fresh.category; }
      });
      _char.consumables = savedCons;

      // Recursos de raza (Stonecunning): no vienen en buildLursey y sus usos
      // dependen del nivel actual, no del nivel con que se construyó.
      const _razaLursey = Characters.RAZAS_CONFIG && Characters.RAZAS_CONFIG[_char.raza];
      if (_razaLursey && typeof _razaLursey.resources === 'function') {
        if (!_char.resources) _char.resources = [];
        _razaLursey.resources(_char.nivel || 1).forEach(fresh => {
          const saved = _char.resources.find(r => r.id === fresh.id);
          if (!saved) { _char.resources.push({ ...fresh }); return; }
          const gained = fresh.max - saved.max;
          Object.assign(saved, { name: fresh.name, max: fresh.max, action: fresh.action, range: fresh.range,
            recharge: fresh.recharge, desc: fresh.desc, fullDesc: fresh.fullDesc });
          if (gained > 0) saved.current = Math.min((saved.current || 0) + gained, saved.max);
          if (saved.current > saved.max) saved.current = saved.max;
        });
      }

      freshLursey.resources.forEach(fresh => {
        const saved = (_char.resources || []).find(r => r.id === fresh.id);
        if (saved) {
          saved.name = fresh.name; saved.max = fresh.max; saved.note = fresh.note;
          // action/desc se agregaron después: sin esto los recursos ya
          // guardados nunca aparecían como tarjeta activable.
          saved.action = fresh.action; saved.desc = fresh.desc;
          if (saved.current > saved.max) saved.current = saved.max;
        }
      });

      // Al final, con sus stats ya completas. El texto guardado del plan de turno
      // traía el +4 de cuando tenía 19 de SAB.
      Characters.actualizarNumerosLursey(_char);
      (_char.ifttt || []).forEach(t => { if (t.action) t.action = t.action.replace('2d6+4 a cada uno', '2d6+SAB a cada uno'); });
      Storage.saveCharRaw(_char);

    } else {
      // Otros personajes: sync de catálogo de spells por clase
      _syncSpellCatalog(_char);
      // _syncCharData ya se encargó del sync de recursos (clase + subclase + raza)
      _refreshCharFeatures(_char);
      Storage.saveCharRaw(_char);
    }

    Tema.montar(document.getElementById('temaSelectorApp'));
    _applyDistUnit(localStorage.getItem('dnd_dist_unit') || 'm');
    document.documentElement.setAttribute('data-layout', _layoutEfectivo());
    Memorial.marca();
    const layoutLabel = document.getElementById('layoutModeLabel');
    if (layoutLabel) layoutLabel.textContent = (localStorage.getItem('dnd_layout') === 'classic') ? 'Clásica' : 'Barra lateral';
    _renderHeader();
    _populateCharSelector();
    _updateBackupBtn();
    _renderActiveTab();
    _updateCombatHUD();
    _setupHPSwipe();

    // Estado base del indicador de guardado (se refina en _checkCloudVersionOnOpen).
    _renderCloudDirty();
    // Al abrir un PJ: si la nube tiene una versión distinta a la local, ofrecer
    // elegir cuál cargar (modelo savepoint). No baja nada solo; solo pregunta.
    _checkCloudVersionOnOpen();
    // Y la lista completa, en segundo plano: personajes creados o borrados en
    // otro dispositivo (el abierto lo gestiona la verificación de arriba).
    _sincronizarListaApp();
    // Iniciar el autoguardado periódico a la nube (cada 10 min, con protecciones).
    _startAutoSaveCloud();
    // Detectar si el mismo personaje ya está abierto en otra pestaña.
    _setupMultiTabDetection();

    // Disparar elecciones pendientes si el personaje tiene elecciones sin resolver
    // (esperar un tick para que el DOM esté listo)
    setTimeout(() => {
      if (_char && _char.id !== 'lursey-brumaclara') {
        // fromLevel 0: acá sí queremos TODAS las elecciones sin resolver desde
        // nivel 1 (personaje recién creado o importado incompleto). Al subir de
        // nivel, en cambio, se pasa el nivel anterior para no repetir elecciones
        // que el jugador ya hizo en niveles previos.
        const pending = Characters.getPendingChoices(_char, _char.nivel || 1, 0);
        if (pending.length > 0) {
          openChoicesQueue(pending, () => {
            _renderCombateTab();
            _renderHabilidadesTab();
          });
        }
      }
    }, 400);

    // Botón undo
    _undoBtn = document.getElementById('undoBtn');
    if (_undoBtn) {
      _undoBtn.disabled = true;
      _undoBtn.addEventListener('click', undoLastChange);
    }

    // Grupos del menú: recordar cuáles quedaron abiertos
    const _gruposKey = 'dnd_menu_grupos';
    let _gruposAbiertos = [];
    try { _gruposAbiertos = JSON.parse(localStorage.getItem(_gruposKey)) || []; } catch (e) {}
    document.querySelectorAll('.hm-grupo').forEach(g => {
      g.open = _gruposAbiertos.includes(g.dataset.grupo);
      g.addEventListener('toggle', () => {
        const abiertos = [...document.querySelectorAll('.hm-grupo[open]')].map(x => x.dataset.grupo);
        try { localStorage.setItem(_gruposKey, JSON.stringify(abiertos)); } catch (e) {}
      });
    });

    // Cerrar header menu al click fuera
    document.addEventListener('click', e => {
      if (_headerMenuOpen && !document.getElementById('headerMenuWrap')?.contains(e.target)) {
        closeHeaderMenu();
      }
    });

    /* Mientras escribís, los botones flotantes se esconden: en iPad tapaban
       justo la línea que estabas escribiendo. */
    if (!document.body.dataset.fabFoco) {
      document.body.dataset.fabFoco = '1';
      const editable = el => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' ||
        (el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/i.test(el.type)));
      document.addEventListener('focusin', e => {
        if (editable(e.target)) document.body.classList.add('escribiendo');
      });
      document.addEventListener('focusout', () => {
        // El foco puede saltar a otro campo: se mira dónde quedó después.
        setTimeout(() => {
          if (!editable(document.activeElement)) document.body.classList.remove('escribiendo');
        }, 0);
      });
    }

    // Shortcuts para abrir nota rápida:
    // - Alt+Space (Option+Space) → Mac
    // - Cmd+Shift+Space → Mac/iPad
    // - Option+N (Alt+N) → Mac/iPad
    document.addEventListener('keydown', e => {
      const isAltSpace     = e.altKey && !e.metaKey && !e.shiftKey && e.code === 'Space';
      const isCmdShiftSpace = e.metaKey && e.shiftKey && !e.altKey && e.code === 'Space';
      const isOptionN      = e.altKey && !e.metaKey && !e.shiftKey && e.code === 'KeyN';
      if (!isAltSpace && !isCmdShiftSpace && !isOptionN) return;
      // Si el modal ya está abierto → cerrar siempre (incluso con foco en textarea)
      const qnModal = document.getElementById('quickNoteModal');
      if (qnModal && qnModal.classList.contains('show')) {
        e.preventDefault();
        closeQuickNote();
        return;
      }
      // No abrir si el foco está en un input/textarea de otra parte de la app
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      // No abrir si hay otro modal abierto
      const anyModal = document.querySelector('.modal.show, [id$="Modal"].show');
      if (anyModal) return;
      e.preventDefault();
      openQuickNote();
    });

    // Cloud.init() se llama desde cloud.js al cargarse (después del módulo ESM)

    // Al salir/ocultar: SOLO guardado local (nunca subir a nube).
    // Subir acá pisaba silenciosamente datos más nuevos de otro dispositivo
    // cuando esta pestaña estuvo abierta con una versión vieja en memoria.
    // La subida a nube es explícita (botón guardar) o por autosave verificado.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        _saveChar();
        // Al salir, intentar subir lo pendiente: el iPad puede no volver a
        // abrir la app hasta la próxima sesión. saveNow no pisa una nube
        // que cambió, así que es seguro.
        _autoSaveTick({ alSalir: true });
      } else if (Date.now() - _ultimaVerificacion > 15000) {
        _verificarNube('volver');
      }
    });
    window.addEventListener('focus', () => {
      if (Date.now() - _ultimaVerificacion > 15000) _verificarNube('volver');
    });
    window.addEventListener('online', () => {
      _verificarNube('red').then(() => _autoSaveTick());
    });

    window.addEventListener('pagehide', () => {
      _saveChar();
    });

    // Aviso al cerrar si hay cambios locales sin subir a la nube.
    // (En PWA iOS beforeunload es poco confiable, pero en desktop/navegador ayuda.)
    window.addEventListener('beforeunload', (e) => {
      if (_cloudDirty && window.Cloud && Cloud.isLoggedIn()) {
        e.preventDefault();
        e.returnValue = ''; // el navegador muestra su diálogo estándar
        return '';
      }
    });

    // Nivel sugerido en modal
    document.getElementById('luClase').addEventListener('change', luElegirClase);
    document.getElementById('luNewLevel').addEventListener('input', () => { _luValorFijo(); _updateLevelUpPreview(); });
    document.getElementById('luHPGained').addEventListener('input', _updateLevelUpPreview);
    document.getElementById('srDiceQty').addEventListener('input', _updateShortRestPreview);
    document.getElementById('srDiceResult').addEventListener('input', _updateShortRestPreview);
  }

  /* ══════════════════════════════════════════════════════
     GUARDAR
  ══════════════════════════════════════════════════════ */

  /* Amulet of the Devout (Tasha's): además del +1 a CD y ataque de conjuros,
     1 Channel Divinity sin gastar uso por día. Si el jugador lo anotó como
     recurso propio ("Amulet Of devoltion"), se ordena: un uso que vuelve con
     el descanso largo y que Channel Divinity ofrece como "gratis". */
  function _normalizarAmuletoDevoto(c) {
    const r = (c.resources || []).find(x => x.id === 'amulet-devout' || /amul\w*.*devo/i.test(x.name || ''));
    if (!r) return;
    Object.assign(r, {
      id: 'amulet-devout', name: 'Amulet of the Devout', max: 1, recharge: 'long', action: '',
      current: Math.min(1, Math.max(0, r.current == null ? 1 : r.current)),
      note: 'Channel Divinity sin gastar uso · vuelve al amanecer',
      desc: 'Una vez por día puedes usar Channel Divinity sin gastar uno de sus usos. También da +1 a la CD y al ataque de conjuros.',
      usaPara: 'channel-divinity',
    });
  }

  function _pushUndo() {
    if (!_char) return;
    // Quien llama ya modificó _char: lo guardado es el estado de antes del cambio.
    const antes = Storage.getChar(_char.id);
    if (!antes) return;
    _undoStack.push(antes);
    if (_undoStack.length > UNDO_MAX) _undoStack.shift();
    if (_undoBtn) _undoBtn.disabled = false;
  }

  function _saveChar(pushUndo = false) {
    if (!_char) return;
    if (pushUndo) _pushUndo();
    const before = _char.updatedAt;
    Storage.saveChar(_char);
    // Si el guardado local avanzó el updatedAt, hubo un cambio real → marcar
    // que hay algo pendiente de subir a la nube (indicador en botón Guardar).
    if (_char.updatedAt !== before) {
      _markCloudDirty();
    }
    // scheduleSave es no-op en modelo savepoint (subida explícita), se deja por compat.
    if (window.Cloud && Cloud.isLoggedIn()) {
      Cloud.scheduleSave(_char);
    }
    // Vista Mesa (js/mesa.js): se repinta con cada cambio guardado
    if (window.Mesa) Mesa.render();
  }

  /* ── Indicador de cambios sin subir a la nube ── */
  let _cloudDirty = false;
  let _lastCloudSaveHm = null; // hora "HH:MM" del último guardado exitoso

  function _markCloudDirty() {
    _cloudDirty = true;
    _renderCloudDirty();
    _programarAutoSubida();
  }
  function _markCloudClean() {
    _cloudDirty = false;
    _lastCloudSaveHm = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
    _renderCloudDirty();
  }
  function _renderCloudDirty() {
    const btn = document.getElementById('cloudSaveBtn');
    const toggle = document.getElementById('headerMenuToggle');
    if (btn) btn.classList.toggle('has-unsaved', _cloudDirty);
    // Puntito en el botón ⋯ del header para verlo sin abrir el menú.
    if (toggle) toggle.classList.toggle('has-unsaved-dot', _cloudDirty);

    // Indicador persistente en el header (siempre visible con sesión activa).
    const el = document.getElementById('syncStatus');
    if (!el) return;
    if (!window.Cloud || !Cloud.isLoggedIn()) { el.style.display = 'none'; return; }
    el.classList.remove('sync-saving', 'sync-error', 'sync-idle');
    if (_cloudDirty) {
      el.className = 'sync-status sync-dirty';
      el.textContent = '● Sin guardar';
      el.title = 'Tenés cambios que no están en la nube. Usá "Guardar en nube".';
    } else {
      el.className = 'sync-status sync-clean';
      el.textContent = _lastCloudSaveHm ? `☁ Guardado ${_lastCloudSaveHm}` : '☁ Al día';
      el.title = 'Tu progreso está guardado en la nube.';
    }
    el.style.display = 'flex';
  }

  function undoLastChange() {
    if (_undoStack.length === 0) { showToast('Sin cambios para deshacer'); return; }
    const prev = _undoStack.pop();
    _char = prev;
    const before = _char.updatedAt;
    Storage.saveChar(_char);
    // Deshacer es un cambio real → marcar pendiente de subir (igual que _saveChar).
    if (_char.updatedAt !== before) _markCloudDirty();
    _renderHeader();
    _renderActiveTab();
    showToast('Cambio deshecho');
    if (_undoBtn) _undoBtn.disabled = _undoStack.length === 0;
  }

  /* ══════════════════════════════════════════════════════
     TEMA
  ══════════════════════════════════════════════════════ */

  /* ══════════════════════════════════════════════════════
     COMBAT LOG
  ══════════════════════════════════════════════════════ */

  /* El log vive en el personaje, no en memoria: antes se perdía entero al
     recargar, y con él las estadísticas de campaña (que además leían el
     texto con regex). Ahora cada entrada guarda `amount` y `name` como
     datos, así las stats no dependen de cómo esté escrito el texto. */
  function _logCombat(text, type = 'info', extra) {
    const entry = {
      id: 'cl-' + Date.now() + '-' + Math.random().toString(36).slice(2,5),
      round: _combatActive ? _combatRound : 0,
      text,
      type,  // 'dmg' | 'heal' | 'spell' | 'resource' | 'cond' | 'rest' | 'info'
      ts: Date.now(),
      sessionId: (_getOpenSession() || {}).id || null,
      ...(extra || {}),
    };
    _combatLog.unshift(entry);
    if (_combatLog.length > COMBAT_LOG_MAX) _combatLog.pop();
    if (_char) { _char.combatLog = _combatLog; _saveChar(true); }
    // Update badge
    const badge = document.getElementById('nbLogBadge');
    if (badge) badge.textContent = _combatLog.length > 0 ? _combatLog.length : '';
    // Live update if panel open
    if (_combatLogOpen) _renderCombatLog();
  }

  // Notebook state
  let _notebookOpen = false;
  // Hojas es el diario definitivo y abre primero; 'diary' son las notas rápidas de chat
  let _notebookTab  = 'pages'; // 'pages' | 'diary' | 'codex' | 'log' | 'stats' | 'maps' | 'timeline'
  let _diaryCatFilter = '';    // '' = todas las categorías
  let _diarySearch    = '';    // texto de búsqueda
  let _newDiaryCat    = '';    // categoría de la próxima entrada

  // Menciones (@/npc, /quest) y tags (#tag) del composer de diario
  let _pendingMentions = []; // [{type,id,name}]
  let _pendingTags     = []; // [string]
  let _mentionDropdown = {
    open: false,
    kind: null,      // 'mention' | 'tag'
    entityType: null, // 'npc' | 'quest' (solo para kind='mention')
    query: '',
    matchStart: -1,   // índice en el texto donde empieza el patrón matcheado
    items: [],        // lista actual mostrada (con la opción crear al final)
    selIdx: 0,
  };

  let _combatPanelOpen = false;
  function toggleCombatPanel() {
    _combatPanelOpen = !_combatPanelOpen;
    const panel = document.getElementById('combatPanelOverlay');
    if (panel) panel.classList.toggle('open', _combatPanelOpen);
    if (_combatPanelOpen) {
      _updateRoundDisplay();
      _renderInitTracker();
    }
  }

  function toggleNotebook() {
    _hojasFlush();
    _notebookOpen = !_notebookOpen;
    const panel = document.getElementById('notebookPanel');
    if (panel) panel.classList.toggle('open', _notebookOpen);
    document.body.classList.toggle('diario-abierto', _notebookOpen); // el 📓 flotante tapaba "Enviar"
    document.getElementById('overlayBackdrop').classList.toggle('show', _notebookOpen || _iftttOpen);
    // switchNotebookTab deja visible el panel correcto (el HTML arranca con el del chat)
    if (_notebookOpen) switchNotebookTab(_notebookTab);
  }


  // Botón de mapas de Mesa: abre el cuaderno directo en Mapas
  function abrirMapas() {
    _notebookTab = 'maps';
    if (_notebookOpen) switchNotebookTab('maps'); else toggleNotebook();
  }

  /* HOJAS: el notetaker vive en js/hojas.js (singleton Hojas). Aquí solo
     queda el puente: qué personaje está activo, cómo guardar y sesiones. */
  function _hojasCtx() {
    return {
      getChar: () => _char,
      save: (silencioso) => _saveChar(silencioso),
      toast: (t) => showToast(t),
      confirm: (msg, ok) => _confirm(msg, ok),
      openSession: () => _getOpenSession(),
      getAllChars: () => Storage.getAllChars(),
      sessionLabel: (id) => {
        const n = _sessionNumber(id);
        const sess = (_char.sessions || []).find(x => x.id === id);
        if (!n || !sess) return '';
        const d = new Date(sess.startedAt).toLocaleDateString('es', { day: '2-digit', month: '2-digit' });
        return `Sesión ${n} · ${d}`;
      },
    };
  }
  const _hojasOk = () => typeof Hojas !== 'undefined';
  let _hojasIniciado = false;
  function _hojasFlush() { if (_hojasOk()) Hojas.salir(); }

  function switchNotebookTab(tab) {
    _hojasFlush();
    _notebookTab = tab;
    document.getElementById('nbTabDiary')?.classList.toggle('active', tab === 'diary');
    document.getElementById('nbTabCodex')?.classList.toggle('active', tab === 'codex');
    document.getElementById('nbTabLog')?.classList.toggle('active',   tab === 'log');
    document.getElementById('nbTabStats')?.classList.toggle('active', tab === 'stats');
    document.getElementById('nbTabMaps')?.classList.toggle('active',  tab === 'maps');
    document.getElementById('nbTabTimeline')?.classList.toggle('active', tab === 'timeline');
    document.getElementById('nbTabPages')?.classList.toggle('active', tab === 'pages');
    document.getElementById('nbPaneDiary').style.display  = tab === 'diary'  ? 'flex' : 'none';
    const codexPane = document.getElementById('nbPaneCodex');
    if (codexPane) codexPane.style.display = tab === 'codex' ? 'flex' : 'none';
    document.getElementById('nbPaneLog').style.display    = tab === 'log'    ? 'flex' : 'none';
    document.getElementById('nbPaneStats').style.display  = tab === 'stats'  ? 'flex' : 'none';
    document.getElementById('nbPaneMaps').style.display   = tab === 'maps'   ? 'flex' : 'none';
    const timelinePane = document.getElementById('nbPaneTimeline');
    if (timelinePane) timelinePane.style.display = tab === 'timeline' ? 'flex' : 'none';
    const pagesPane = document.getElementById('nbPanePages');
    if (pagesPane) pagesPane.style.display = tab === 'pages' ? 'flex' : 'none';
    if (tab === 'pages')      { if (_hojasOk()) Hojas.render(); }
    if (tab === 'codex')      _renderCodex();
    else if (tab === 'log')   _renderCombatLog();
    else if (tab === 'stats') _renderCampaignStats();
    else if (tab === 'maps')  { if (typeof Maps !== 'undefined' && _char) Maps.init(_char.id); }
    else if (tab === 'timeline') _renderTimeline();
    else { _renderDiaryEntries(); _renderSessionBar(); }
  }

  // Vista Codex: agrupa las entradas del diario de tipo npc y quest en fichas
  // para encontrarlas rápido (quién era X, qué misiones tengo).
  // Vista Codex: itera _char.entities (NPCs y quests creados vía menciones /npc /quest)
  // y muestra por cada uno una tarjeta con backlinks a las notas que lo mencionan.
  function _renderCodex() {
    const cont = document.getElementById('codexBody');
    if (!cont) return;
    const entities = (_char.entities || []);
    const diary = (_char.diary || []);
    const npcs    = entities.filter(en => en.type === 'npc');
    const quests  = entities.filter(en => en.type === 'quest');
    const lugares = entities.filter(en => en.type === 'lugar');
    // Tipos creados desde Hojas (objeto, facción, criatura, PJ, otro).
    const otros   = entities.filter(en => !['npc', 'quest', 'lugar'].includes(en.type));

    const entityById = (id) => entities.find(en => en.id === id);

    const backlinksFor = (entity) => {
      return diary
        .filter(e => (e.mentions || []).some(m => m.id === entity.id))
        .slice()
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    };

    const sessionLabelFor = (entry) => {
      if (!entry.sessionId) return 'Sin sesión';
      const n = _sessionNumber(entry.sessionId);
      const sess = (_char.sessions || []).find(s => s.id === entry.sessionId);
      if (!n || !sess) return 'Sin sesión';
      const d = new Date(sess.startedAt).toLocaleDateString('es', { day: '2-digit', month: '2-digit' });
      return `Sesión ${n} · ${d}`;
    };

    const card = (entity) => {
      const initial = (entity.name || '?').trim().charAt(0).toUpperCase();
      const links = backlinksFor(entity);
      const sessionsSet = new Set(links.map(l => l.sessionId).filter(Boolean));
      // "mención"→"menciones" y "sesión"→"sesiones": el plural pierde la
      // tilde, concatenar 'es' daba "sesiónes".
      const metaText = `${links.length} ${links.length === 1 ? 'mención' : 'menciones'} · ${sessionsSet.size} ${sessionsSet.size === 1 ? 'sesión' : 'sesiones'}`;

      let statusHtml = '';
      if (entity.type === 'quest') {
        const resolved = entity.status === 'resolved';
        statusHtml = `<span class="status-pill${resolved ? ' resolved' : ''}" onclick="App.toggleEntityStatus('${entity.id}')">${resolved ? 'Resuelta' : 'Activa'}</span>`;
      }

      let relatedHtml = '';
      if (entity.relatedTo && entity.relatedTo.length) {
        const chips = entity.relatedTo.map(r => {
          const other = entityById(r.id);
          if (!other) return '';
          const chipCls = r.type === 'npc' ? 'related-chip npc' : (r.type === 'lugar' ? 'related-chip lugar' : 'related-chip');
          const emoji = r.type === 'npc' ? '🧑' : (r.type === 'lugar' ? '📍' : '⚔️');
          return `<span class="${chipCls}">${emoji} ${other.name.replace(/</g,'&lt;')}</span>`;
        }).join('');
        if (chips) relatedHtml = `<div class="related-row">${chips}</div>`;
      }

      let backlinksHtml = '';
      if (links.length) {
        backlinksHtml = `<div class="backlinks-hd">Backlinks</div>` + links.map(entry => {
          let txt = entry.text.replace(/</g,'&lt;').replace(/>/g,'&gt;');
          const esc = entity.name.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (esc) txt = txt.replace(new RegExp(esc, 'gi'), (m) => `<span class="hl">${m}</span>`);
          return `<div class="backlink-item">
            <span class="backlink-session">${sessionLabelFor(entry)}</span>
            <span class="backlink-text">${txt}</span>
          </div>`;
        }).join('');
      } else {
        backlinksHtml = `<div class="codex-empty">Sin menciones todavía.</div>`;
      }

      return `<div class="entity-card" data-id="${entity.id}">
        <div class="entity-hd">
          <div class="entity-avatar">${initial}</div>
          <div style="flex:1;min-width:0;">
            <div class="entity-name${_hojasOk() ? ' link' : ''}"${_hojasOk() ? ` onclick="App.abrirEntidadEnHojas('${entity.id}')" title="Abrir su página en Hojas"` : ''}>${entity.name.replace(/</g,'&lt;')}</div>
            <div class="entity-meta">${metaText}</div>
          </div>
          ${statusHtml}
        </div>
        <div class="entity-body">
          ${relatedHtml}
          ${backlinksHtml}
        </div>
      </div>`;
    };

    let html = '';
    html += `<div class="codex-section-hd">🧑 NPCs <span class="codex-count">${npcs.length}</span></div>`;
    html += npcs.length
      ? npcs.map(card).join('')
      : `<div class="codex-empty">Sin NPCs. Usa /npc en una nota del diario para crear uno.</div>`;
    html += `<div class="codex-section-hd" style="margin-top:14px;">⚔️ Misiones <span class="codex-count">${quests.length}</span></div>`;
    html += quests.length
      ? quests.map(card).join('')
      : `<div class="codex-empty">Sin misiones. Usa /quest en una nota del diario para crear una.</div>`;
    html += `<div class="codex-section-hd" style="margin-top:14px;">📍 Lugares <span class="codex-count">${lugares.length}</span></div>`;
    html += lugares.length
      ? lugares.map(card).join('')
      : `<div class="codex-empty">Sin lugares. Escribí el nombre de un sitio en una nota y se detecta solo.</div>`;
    if (otros.length) {
      html += `<div class="codex-section-hd" style="margin-top:14px;">🎒 Otros <span class="codex-count">${otros.length}</span></div>`;
      html += otros.map(card).join('');
    }
    cont.innerHTML = html;
  }

  function abrirEntidadEnHojas(id) {
    if (!_hojasOk()) return;
    switchNotebookTab('pages');
    Hojas.abrirEntidad(id);
  }

  function toggleEntityStatus(id) {
    const entity = (_char.entities || []).find(en => en.id === id);
    if (!entity || entity.type !== 'quest') return;
    entity.status = entity.status === 'resolved' ? 'active' : 'resolved';
    _saveChar();
    _renderCodex();
  }

  /* ══════════════════════════════════════════════════════
     TIMELINE DE SESIONES
  ══════════════════════════════════════════════════════ */
  function _renderTimeline() {
    const cont = document.getElementById('timelineBody');
    if (!cont) return;
    const sessions = (_char.sessions || []).slice().sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    if (!sessions.length) {
      cont.innerHTML = `<div class="empty-state"><div class="es-icon">📅</div><div class="es-title">Sin sesiones aún</div><div class="es-text">Escribí tu primera nota en el Diario: la sesión se abre sola.</div></div>`;
      return;
    }
    const diary = (_char.diary || []);
    const descSessions = sessions.slice().reverse(); // más reciente primero

    const catLabel = { combate: 'Combates', npc: 'NPCs', quest: 'Misiones', item: 'Ítems', nota: 'Notas', lugar: 'Lugares', historia: 'Historia', '': 'Sueltas' };

    const summaryFor = (session) => {
      const notes = diary.filter(e => e.sessionId === session.id);
      const npcMentioned = new Set();
      notes.forEach(n => (n.mentions || []).forEach(m => { if (m.type === 'npc') npcMentioned.add(m.id); }));
      const questIds = new Set();
      notes.forEach(n => (n.mentions || []).forEach(m => { if (m.type === 'quest') questIds.add(m.id); }));
      let questsActive = 0, questsResolved = 0;
      questIds.forEach(qid => {
        const ent = (_char.entities || []).find(e => e.id === qid);
        if (!ent) return;
        if (ent.status === 'resolved') questsResolved++; else questsActive++;
      });
      // Antes solo se contaban combate/item/sueltas, así que el resumen
      // omitía los lugares y la historia de esa misma sesión.
      const cuenta = (cat) => notes.filter(n => (n.cat || '') === cat).length;
      const combateCount = cuenta('combate');
      const itemCount    = cuenta('item');
      const lugarCount   = cuenta('lugar');
      const loreCount    = cuenta('historia');
      const fotoCount    = notes.filter(n => n.image).length;
      const sueltasCount = notes.filter(n => !n.cat).length;
      const plural = (n, sing, plur) => n === 1 ? sing : plur;
      const stats = [];
      if (npcMentioned.size) stats.push({ label: plural(npcMentioned.size, 'NPC', 'NPCs'), val: npcMentioned.size });
      if (questsActive) stats.push({ label: plural(questsActive, 'Misión activa', 'Misiones activas'), val: questsActive });
      if (questsResolved) stats.push({ label: plural(questsResolved, 'Misión resuelta', 'Misiones resueltas'), val: questsResolved });
      if (lugarCount) stats.push({ label: plural(lugarCount, 'Lugar', 'Lugares'), val: lugarCount });
      if (itemCount) stats.push({ label: plural(itemCount, 'Ítem', 'Ítems'), val: itemCount });
      if (combateCount) stats.push({ label: plural(combateCount, 'Combate', 'Combates'), val: combateCount });
      if (loreCount) stats.push({ label: 'Historia', val: loreCount });
      if (fotoCount) stats.push({ label: plural(fotoCount, 'Foto', 'Fotos'), val: fotoCount });
      if (sueltasCount) stats.push({ label: plural(sueltasCount, 'Nota suelta', 'Notas sueltas'), val: sueltasCount });
      return stats;
    };

    let html = '<div class="timeline">';
    descSessions.forEach(session => {
      const n = _sessionNumber(session.id);
      const isOpen = session.endedAt === null;
      const startD = new Date(session.startedAt);
      const startStr = startD.toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      let rangeStr;
      if (isOpen) {
        rangeStr = `en curso desde ${startD.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`;
      } else {
        const endStr = new Date(session.endedAt).toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        rangeStr = `${startStr} – ${endStr}`;
      }
      const stats = summaryFor(session);
      const statsHtml = stats.length
        ? `<div class="tl-summary">${stats.map(s => `<span class="tl-stat"><b>${s.val}</b> ${s.label}</span>`).join('')}</div>`
        : '';
      html += `<div class="tl-item">
        <div class="tl-dot${isOpen ? ' open' : ''}"></div>
        <div class="tl-content">
          <div class="tl-title-row">
            <span class="tl-title">${session.label ? `Sesión ${n} · ${session.label.replace(/</g,'&lt;')}` : `Sesión ${n}`}</span>
            <span class="tl-range">${rangeStr}</span>
          </div>
          ${session.resumen ? `<div class="tl-resumen">${session.resumen.replace(/</g,'&lt;')}</div>` : ''}
          ${statsHtml}
          <div class="tl-actions">
            <button class="tl-ai-btn" onclick="App.exportSessionForAI('${session.id}')">🤖 ${session.resumen ? 'Regenerar resumen' : 'Resumir con IA'}</button>
            <button class="tl-ai-btn" onclick="App.renameSession('${session.id}')">✎ Nombre</button>
          </div>
        </div>
      </div>`;
    });
    html += '</div>';
    cont.innerHTML = html;
  }

  // Legacy shims (used by closeAllOverlays etc.)
  function toggleCombatLog() { if (!_notebookOpen) toggleNotebook(); switchNotebookTab('log'); }
  function _renderCombatLog() {
    const container = document.getElementById('combatLogEntries');
    if (!container) return;
    if (_combatLog.length === 0) {
      container.innerHTML = `<div class="empty-state"><div class="es-icon">⚔️</div><div class="es-title">Sin eventos</div><div class="es-text">Las acciones de combate aparecerán aquí.</div></div>`;
      return;
    }
    container.innerHTML = _combatLog.map(e => {
      const d = new Date(e.ts);
      const ts = d.toLocaleTimeString('es', { hour:'2-digit', minute:'2-digit', second:'2-digit' });
      const rnd = e.round > 0 ? `<span class="cl-round">R${e.round}</span>` : '';
      return `<div class="cl-entry cl-${e.type}">
        <div class="cl-meta">${rnd}<span class="cl-ts">${ts}</span></div>
        <div class="cl-text">${e.text}</div>
      </div>`;
    }).join('');
  }

  // Trae el log guardado del personaje a memoria. Se llama al cargar y al
  // cambiar de personaje: cada uno tiene el suyo.
  function _cargarCombatLog() {
    _combatLog = (_char && Array.isArray(_char.combatLog)) ? _char.combatLog : [];
    const badge = document.getElementById('nbLogBadge');
    if (badge) badge.textContent = _combatLog.length > 0 ? _combatLog.length : '';
    const fab = document.getElementById('combatLogFab');
    if (fab) fab.setAttribute('data-count', String(_combatLog.length));
  }

  function clearCombatLog() {
    _combatLog = [];
    if (_char) { _char.combatLog = []; _saveChar(true); }
    const fab = document.getElementById('combatLogFab');
    if (fab) fab.setAttribute('data-count', '0');
    _renderCombatLog();
    showToast('Log limpiado');
  }

  function exportCombatLog() {
    if (_combatLog.length === 0) { showToast('Log vacío'); return; }
    const lines = _combatLog.slice().reverse().map(e => {
      const d = new Date(e.ts);
      const ts = d.toLocaleTimeString('es', { hour:'2-digit', minute:'2-digit', second:'2-digit' });
      const rnd = e.round > 0 ? `[R${e.round}] ` : '';
      return `${ts} ${rnd}${e.text}`;
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `combat-log-${new Date().toISOString().slice(0,10)}.txt`;
    a.click();
  }

  /* ══════════════════════════════════════════════════════
     LAYOUT — barra lateral fija (tipo DnDBeyond) vs. clásico por pestañas
  ══════════════════════════════════════════════════════ */

  /* En ventana angosta (iPad con la app en 1/3 de pantalla) la barra lateral
     de skills no cabe: con su mínimo de 300px dejaba ~75px a las pestañas.
     Ahí se usa el modo clásico (skills dentro de Habilidades) sin tocar la
     preferencia guardada, que vuelve sola al agrandar la ventana. */
  const _MQ_ANGOSTA = window.matchMedia('(max-width: 560px)');

  function _layoutEfectivo() {
    return _MQ_ANGOSTA.matches ? 'classic' : (localStorage.getItem('dnd_layout') || 'sidebar');
  }

  function _aplicarLayoutEfectivo() {
    const antes = document.documentElement.getAttribute('data-layout');
    const ahora = _layoutEfectivo();
    document.documentElement.setAttribute('data-layout', ahora);
    // Re-renderizar para que Stats/Saves/Skills aparezcan en el contenedor correcto.
    if (_char && antes !== ahora) { _renderStatsSidebar(); _renderActiveTab(); }
  }
  _MQ_ANGOSTA.addEventListener('change', () => _aplicarLayoutEfectivo());

  function _applyLayout(mode) {
    localStorage.setItem('dnd_layout', mode);
    const label = document.getElementById('layoutModeLabel');
    if (label) label.textContent = mode === 'classic' ? 'Clásica' : 'Barra lateral';
    _aplicarLayoutEfectivo();
    if (_char) _renderStatsSidebar();
  }

  function toggleLayout() {
    const current = document.documentElement.getAttribute('data-layout') || 'sidebar';
    _applyLayout(current === 'sidebar' ? 'classic' : 'sidebar');
  }

  /* ══════════════════════════════════════════════════════
     UNIDADES DE DISTANCIA
  ══════════════════════════════════════════════════════ */
  let _distUnit = 'm'; // 'm' | 'ft'

  function _applyDistUnit(unit) {
    _distUnit = unit;
    localStorage.setItem('dnd_dist_unit', unit);
    const lbl = document.getElementById('distUnitLabel');
    if (lbl) lbl.textContent = unit === 'm' ? 'm' : 'ft';
  }

  const getDistUnit = () => _distUnit;
  function toggleDistUnit() {
    _applyDistUnit(_distUnit === 'm' ? 'ft' : 'm');
    _renderActiveTab();
    if (window.Mesa) Mesa.render();   // Mesa no se repintaba: seguía mostrando la unidad anterior
    showToast(_distUnit === 'm' ? 'Distancias en metros' : 'Distancias en pies');
  }

  // Convierte todas las distancias dentro de un texto descriptivo
  function fmtDesc(text) {
    if (!text) return text;
    return fmtDist(text);
  }

  // Convierte un string de distancia al sistema activo
  // Acepta: "9 m", "1,5 m", "4,5 m", "30 ft", "60 ft", "Personal", "Toque", etc.
  function fmtDist(val) {
    if (!val || typeof val !== 'string') return val;
    if (val === 'Personal' || val === 'Toque' || val === 'Touch' || val === 'Especial' || val === 'Ilimitado') return val;

    if (_distUnit === 'ft') {
      // metros → pies (1 m = 3.28 ft; D&D usa multiplos de 1.5m = 5ft)
      return val.replace(/([\d,\.]+)\s*m\b/g, (_, n) => {
        const meters = parseFloat(n.replace(',', '.'));
        const feet = Math.round(meters * 3.28084 / 5) * 5; // redondear al múltiplo de 5 más cercano
        return feet + ' ft';
      });
    } else {
      // pies → metros
      return val.replace(/([\d,\.]+)\s*ft\b/g, (_, n) => {
        const feet = parseFloat(n.replace(',', '.'));
        // Convención de D&D en español: 5 ft = 1,5 m (60 ft = 18 m, no 18,5)
        const rounded = Math.round(feet / 5 * 1.5 * 10) / 10;
        return (rounded % 1 === 0 ? rounded : String(rounded).replace('.', ',')) + ' m';
      });
    }
  }

  // Distancia + casillas del mapa: "18 m (12 casillas)". Una casilla = 1,5 m
  // (5 ft), la grilla estándar de D&D. Se usa donde el alcance importa para
  // medir en el tablero; para chips cortos se sigue usando fmtDist a secas.
  function fmtDistGrid(val) {
    const base = fmtDist(val);
    if (!val || typeof val !== 'string') return base;
    // Extraer los metros del valor original (siempre viene en metros del dato)
    const m = val.match(/([\d,\.]+)\s*m\b/);
    if (!m) return base; // Toque, Personal, Ilimitado… no se miden en casillas
    const metros = parseFloat(m[1].replace(',', '.'));
    const casillas = Math.round(metros / 1.5);
    if (!casillas) return base;
    return `${base} (${casillas} ${casillas === 1 ? 'casilla' : 'casillas'})`;
  }

  /* ══════════════════════════════════════════════════════
     HEADER
  ══════════════════════════════════════════════════════ */

  function _renderHeader() {
    if (!_char) return;
    // Pergamino muestra motivos propios de la clase en la cabecera (css/pergamino.css)
    document.documentElement.dataset.clase = _char.clase || '';
    const prof = Characters.calcProfBonus(Characters.nivelTotal(_char));
    const cd   = Characters.calcCD(_char);
    const atq  = Characters.calcAtaqueBonus(_char);
    const init = Characters.calcInit(_char);
    const ca   = Characters.calcCA(_char);

    {
      const n = Characters.partirNombre(_char.name);
      const esc = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
      document.getElementById('headerCharName').innerHTML =
        `<span class="nm-nombres">${esc(n.nombres)}</span>${n.apellido ? `<span class="nm-apellido">${esc(n.apellido)}</span>` : ''}`;
      document.getElementById('headerCharName').title = _char.name || '';
    }

    // Subtítulo: "Clérigo 6" o "Clérigo 4 / Guerrero 2" si hay multiclase
    const subtitleEl = document.getElementById('headerCharSubtitle');
    if (subtitleEl) {
      const classes = _char.classes && _char.classes.length > 0 ? _char.classes : [{ name: _char.clase, level: _char.nivel }];
      subtitleEl.textContent = classes.map(c => `${c.name} ${c.level}`).join(' / ');
    }

    document.getElementById('hdrCA').textContent   = ca;
    document.getElementById('hdrCA').dataset.calc = 'CA: ' + Characters.textoDesglose(Characters.desgloseCA(_char), ca);
    const cdBonus  = (_char.bonuses && _char.bonuses.cd)     || 0;
    const atqBonus = (_char.bonuses && _char.bonuses.ataque) || 0;
    document.getElementById('hdrCD').textContent   = cd  !== null ? cd  : '—';
    document.getElementById('hdrATQ').textContent  = atq !== null ? (atq >= 0 ? '+' : '') + atq : '—';
    // Indicador de bonus activo en header
    const cdEl  = document.getElementById('hdrCD');
    const atqEl = document.getElementById('hdrATQ');
    if (cdEl)  cdEl.title  = cdBonus  ? `CD base + ${cdBonus} (ítem/rasgo) = ${cd}`  : 'CD de Conjuros';
    if (atqEl) atqEl.title = atqBonus ? `Ataque base + ${atqBonus} (ítem/rasgo) = ${atq >= 0 ? '+' : ''}${atq}` : 'Bonus Ataque Mágico';
    // Marcar visualmente si hay bonus
    const cdBox  = cdEl?.closest('.stat-box');
    const atqBox = atqEl?.closest('.stat-box');
    if (cdBox)  cdBox.classList.toggle('has-bonus',  !!cdBonus);
    if (atqBox) atqBox.classList.toggle('has-bonus', !!atqBonus);
    document.getElementById('hdrINIT').textContent = (init >= 0 ? '+' : '') + init;
    document.getElementById('hdrINIT').dataset.calc = 'Iniciativa: ' + (Characters.textoDesglose(Characters.desgloseInit(_char), (init >= 0 ? '+' : '') + init) || 'DES +0');
    // ATK: el ataque del arma en la mano principal; sin arma, el mejor entre
    // FUE y DES más competencia.
    const armaPpal = Characters.calcArma(_char, 'mainHand');
    const strMod = Characters.calcMod(_char.stats.for);
    const dexMod = Characters.calcMod(_char.stats.des);
    const physAtk = armaPpal ? armaPpal.ataque : Math.max(strMod, dexMod) + prof;
    document.getElementById('hdrPROF').textContent = (physAtk >= 0 ? '+' : '') + physAtk;
    document.getElementById('hdrPROF').title = armaPpal
      ? `${_char.equipment.mainHand.name}: ${physAtk >= 0 ? '+' : ''}${physAtk} al golpe · ${armaPpal.daño} de daño`
      : 'Ataque sin arma equipada';
    const percEl = document.getElementById('hdrPERC');
    if (percEl) percEl.textContent = Characters.calcPercPasiva(_char);

    const inspBtn = document.getElementById('hdrInspBtn');
    if (inspBtn) inspBtn.classList.toggle('active', !!_char.inspiration);

    _updateHPDisplay();
    _updateTempHPDisplay();
    _updateHeaderStatus();
    _renderAvatar();
    if (window.Mesa) Mesa.render();
  }

  function _renderAvatar() {
    const img      = document.getElementById('charAvatarImg');
    const initials = document.getElementById('charAvatarInitials');
    if (!img || !initials || !_char) return;
    // Usar avatar del char o fallback al guardado en localStorage
    const src = _char.avatar || (localStorage.getItem('dnd_avatar_' + _char.id) || '');
    // Si el char no tenía avatar pero hay uno local, restaurarlo
    if (!_char.avatar && src) { _char.avatar = src; Storage.saveChar(_char); }
    if (src) {
      img.src = src;
      img.style.display = 'block';
      initials.style.display = 'none';
    } else {
      img.style.display = 'none';
      initials.style.display = '';
      initials.textContent = (_char.name || '?')[0].toUpperCase();
    }
  }

  // ─── Avatar crop modal ───────────────────────────────────────────────────
  let _cropState = null;  // { img, scale, offsetX, offsetY, size, canvas, ctx }

  function uploadAvatar(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    input.value = '';
    const reader = new FileReader();
    reader.onload = e => _openAvatarCrop(e.target.result);
    reader.readAsDataURL(file);
  }

  function _openAvatarCrop(dataUrl) {
    // Cerrar si ya existe
    const existing = document.getElementById('avatarCropModal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'avatarCropModal';
    modal.className = 'avatar-crop-modal';

    const SIZE = Math.min(280, window.innerWidth * 0.8);

    modal.innerHTML = `
      <div style="font-family:'Cinzel',serif;color:var(--gold);font-size:14px;letter-spacing:1px;">Ajustar foto</div>
      <canvas id="avatarCropCanvas" class="avatar-crop-canvas" width="${SIZE}" height="${SIZE}"></canvas>
      <input type="range" class="avatar-crop-slider" id="avatarCropZoom" min="0.5" max="3" step="0.01" value="1">
      <div class="avatar-crop-hint">Arrastra para reencuadrar · Desliza para hacer zoom</div>
      <div class="avatar-crop-actions">
        <button class="btn-secondary" onclick="App.cancelAvatarCrop()">Cancelar</button>
        <button class="btn-primary"   onclick="App.confirmAvatarCrop()">Guardar</button>
      </div>
    `;
    document.body.appendChild(modal);

    const canvas = document.getElementById('avatarCropCanvas');
    const ctx    = canvas.getContext('2d');
    const zoom   = document.getElementById('avatarCropZoom');

    const image  = new Image();
    image.onload = () => {
      _cropState = {
        img: image, scale: 1,
        offsetX: 0, offsetY: 0,
        size: SIZE, canvas, ctx,
        dragging: false, lastX: 0, lastY: 0,
      };
      // Ajuste inicial: centrar y escalar para cubrir el círculo
      const fit = Math.max(SIZE / image.naturalWidth, SIZE / image.naturalHeight);
      _cropState.scale = fit;
      _cropState.offsetX = (SIZE - image.naturalWidth  * fit) / 2;
      _cropState.offsetY = (SIZE - image.naturalHeight * fit) / 2;
      zoom.value = fit;
      zoom.min   = fit * 0.5;
      zoom.max   = fit * 4;
      zoom.step  = fit * 0.01;
      _drawCrop();

      // Zoom slider
      zoom.addEventListener('input', () => {
        const prev = _cropState.scale;
        const next = parseFloat(zoom.value);
        // Escalar centrado en el canvas
        const cx = SIZE / 2;
        const cy = SIZE / 2;
        _cropState.offsetX = cx - (cx - _cropState.offsetX) * (next / prev);
        _cropState.offsetY = cy - (cy - _cropState.offsetY) * (next / prev);
        _cropState.scale   = next;
        _drawCrop();
      });

      // Drag — mouse
      canvas.addEventListener('mousedown',  e => { _cropState.dragging = true; _cropState.lastX = e.clientX; _cropState.lastY = e.clientY; });
      canvas.addEventListener('mousemove',  e => {
        if (!_cropState.dragging) return;
        _cropState.offsetX += e.clientX - _cropState.lastX;
        _cropState.offsetY += e.clientY - _cropState.lastY;
        _cropState.lastX    = e.clientX;
        _cropState.lastY    = e.clientY;
        _drawCrop();
      });
      canvas.addEventListener('mouseup',   () => _cropState.dragging = false);
      canvas.addEventListener('mouseleave',() => _cropState.dragging = false);

      // Drag — touch
      canvas.addEventListener('touchstart', e => {
        if (e.touches.length !== 1) return;
        _cropState.dragging = true;
        _cropState.lastX = e.touches[0].clientX;
        _cropState.lastY = e.touches[0].clientY;
      }, { passive: true });
      canvas.addEventListener('touchmove', e => {
        if (!_cropState.dragging || e.touches.length !== 1) return;
        e.preventDefault();
        _cropState.offsetX += e.touches[0].clientX - _cropState.lastX;
        _cropState.offsetY += e.touches[0].clientY - _cropState.lastY;
        _cropState.lastX    = e.touches[0].clientX;
        _cropState.lastY    = e.touches[0].clientY;
        _drawCrop();
      }, { passive: false });
      canvas.addEventListener('touchend', () => _cropState.dragging = false);
    };
    image.src = dataUrl;
  }

  function _drawCrop() {
    const { img, scale, offsetX, offsetY, size, ctx } = _cropState;
    ctx.clearRect(0, 0, size, size);
    ctx.save();
    // clip circular
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, offsetX, offsetY, img.naturalWidth * scale, img.naturalHeight * scale);
    ctx.restore();
  }

  function cancelAvatarCrop() {
    const modal = document.getElementById('avatarCropModal');
    if (modal) modal.remove();
    _cropState = null;
  }

  function confirmAvatarCrop() {
    if (!_cropState) return;
    const { canvas, size } = _cropState;

    // Exportar a JPEG comprimido (max ~80KB para no inflar Firestore)
    const out = document.createElement('canvas');
    const EXPORT_SIZE = 200;
    out.width  = EXPORT_SIZE;
    out.height = EXPORT_SIZE;
    const octx = out.getContext('2d');
    octx.save();
    octx.beginPath();
    octx.arc(EXPORT_SIZE/2, EXPORT_SIZE/2, EXPORT_SIZE/2, 0, Math.PI*2);
    octx.clip();
    octx.drawImage(canvas, 0, 0, size, size, 0, 0, EXPORT_SIZE, EXPORT_SIZE);
    octx.restore();

    const dataUrl = out.toDataURL('image/jpeg', 0.82);
    _char.avatar  = dataUrl;
    // Guardar en localStorage independiente de Firestore (persiste aunque cloud pise el char)
    try { localStorage.setItem('dnd_avatar_' + _char.id, dataUrl); } catch(e) {}
    Storage.saveChar(_char);
    Cloud.scheduleSave(_char);
    _renderAvatar();
    cancelAvatarCrop();
    showToast('Foto guardada');
  }

  function _updateHeaderStatus() {
    const el = document.getElementById('hdrStatus');
    if (!el || !_char) return;
    let html = '';
    // Concentración activa
    if (_char.concentration) {
      const sp = (_char.spells || []).find(s => s.id === _char.concentration);
      const name = sp ? sp.name : _char.concentration;
      const rounds = _concRoundsActive();
      const roundsStr = rounds ? ` · R${rounds}` : '';
      html += `<span class="hdr-status-chip conc" onclick="App.switchTab('combate')" title="Romper concentración · toca Combate">◆ ${name}${roundsStr}</span>`;
    }
    // Agotamiento activo
    if (_char.exhaustion > 0) {
      const exClass = _char.exhaustion >= 6 ? 'exhaustion-dead' : _char.exhaustion >= 3 ? 'exhaustion-warn' : 'exhaustion';
      html += `<span class="hdr-status-chip ${exClass}" onclick="App.switchTab('combate')" title="Agotamiento nivel ${_char.exhaustion}">😴 Ago. ${_char.exhaustion}</span>`;
    }
    // Condiciones activas (máx 3 visibles)
    const conds = (_char.conditions || []).slice(0, 3);
    conds.forEach(cid => {
      const labels = { caido:'Caído', envenenado:'Envenenado', aturdido:'Aturdido', asustado:'Asustado', paralizado:'Paralizado', incapacitado:'Incapac.' };
      html += `<span class="hdr-status-chip cond">${labels[cid] || cid}</span>`;
    });
    if ((_char.conditions || []).length > 3) {
      html += `<span class="hdr-status-chip cond">+${_char.conditions.length - 3}</span>`;
    }
    el.innerHTML = html;
    el.style.display = html ? 'flex' : 'none';
  }

  function _updateHPDisplay() {
    if (!_char) return;
    const { current, max, temp } = _char.hp;
    const pct = max > 0 ? Math.min(100, (current / max) * 100) : 0;
    // Las variables --hp-* solo existen en Pizarra y latón (css/tema.css); el resto usa el color fijo.
    const col = pct > 50 ? 'var(--hp-bar-ok,#4a8a5a)' : pct > 25 ? 'var(--hp-bar-mid,#a0802a)' : 'var(--hp-bar-crit,#8a3a3a)';
    const textCol = pct <= 0 ? 'var(--hp-crit,#ff4040)' : pct <= 25 ? 'var(--hp-crit,#e05050)' : pct <= 50 ? 'var(--hp-mid,#e08050)' : 'var(--text)';

    const hdrHP = document.getElementById('hdrHP');
    if (hdrHP) { hdrHP.textContent = current; hdrHP.style.color = textCol; }

    const hdrMax = document.getElementById('hdrHPMax');
    if (hdrMax) hdrMax.value = max;

    const bar = document.getElementById('hdrHPBar');
    if (bar) { bar.style.width = pct + '%'; bar.style.background = col; }

    const tempEl = document.getElementById('hdrHPTemp');
    if (tempEl) {
      if (temp > 0) { tempEl.textContent = '+' + temp; tempEl.style.display = 'inline'; }
      else tempEl.style.display = 'none';
    }

    // Estado caído
    const header = document.getElementById('appHeader');
    if (header) header.classList.toggle('dying', current <= 0);

    let dyingBadge = document.getElementById('dyingBadge');
    if (current <= 0) {
      if (!dyingBadge) {
        dyingBadge = document.createElement('div');
        dyingBadge.id = 'dyingBadge';
        dyingBadge.className = 'dying-badge';
        dyingBadge.textContent = '☠ Caído · Tiradas de muerte';
        document.querySelector('.stats-strip').prepend(dyingBadge);
      }
    } else if (dyingBadge) {
      dyingBadge.remove();
    }
  }

  function _populateCharSelector() {
    const sel = document.getElementById('charSelector');
    sel.innerHTML = '';
    const chars = Storage.getAllCharsList();
    chars.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.name} (Nvl ${c.nivel})`;
      if (c.id === _char.id) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function _updateBackupBtn() {
    const ts = Storage.getBackupTimestamp();
    const el = document.getElementById('backupTs');
    if (!ts) {
      if (el) el.textContent = 'Sin backup';
      return;
    }
    const diff = Date.now() - new Date(ts).getTime();
    const hours = Math.floor(diff / 3600000);
    const mins  = Math.floor(diff / 60000);
    if (el) {
      if (mins < 1) el.textContent = 'Hace un momento';
      else if (mins < 60) el.textContent = `Hace ${mins} min`;
      else el.textContent = `Hace ${hours}h`;
    }
  }

  let _headerMenuOpen = false;

  function toggleHeaderMenu() {
    _headerMenuOpen = !_headerMenuOpen;
    const dd = document.getElementById('headerMenuDropdown');
    if (dd) dd.classList.toggle('open', _headerMenuOpen);
    document.body.classList.toggle('menu-abierto', _headerMenuOpen); // que los flotantes no tapen el menú
    if (dd && _headerMenuOpen) {
      // Que nunca se salga de la pantalla: si no cabe, scroll dentro del menú
      dd.style.maxHeight = Math.max(200, window.innerHeight - dd.getBoundingClientRect().top - 12) + 'px';
      // Cuántas opciones hay en cada grupo (las de la nube solo existen con sesión)
      dd.querySelectorAll('.hm-grupo').forEach(g => {
        const n = [...g.querySelectorAll('.hm-grupo-body > .hm-btn')].filter(b => b.style.display !== 'none').length;
        let el = g.querySelector('.hm-grupo-n');
        if (!el) { el = document.createElement('span'); el.className = 'hm-grupo-n'; g.querySelector('summary').append(el); }
        el.textContent = n;
      });
    }
    // Mostrar versión del SW activo
    if (_headerMenuOpen && 'serviceWorker' in navigator && navigator.serviceWorker.controller) {
      const lbl = document.getElementById('appVersionLabel');
      if (lbl) {
        const cached = localStorage.getItem('dnd_sw_ver');
        lbl.textContent = cached || '?';
        navigator.serviceWorker.controller.postMessage({ type: 'GET_VERSION' });
        const h = e => { if (e.data?.type === 'SW_VERSION') { lbl.textContent = e.data.version; navigator.serviceWorker.removeEventListener('message', h); } };
        navigator.serviceWorker.addEventListener('message', h);
      }
    }
  }

  function closeHeaderMenu() {
    _headerMenuOpen = false;
    const dd = document.getElementById('headerMenuDropdown');
    if (dd) dd.classList.remove('open');
    document.body.classList.remove('menu-abierto');
  }

  function forceAppUpdate() {
    closeHeaderMenu();
    // Usar timestamp como bust — garantiza HTTP real sin importar qué versión tiene el SW viejo
    const bust = Date.now();
    if (!('serviceWorker' in navigator)) {
      window.location.replace(window.location.pathname + '?v=' + bust);
      return;
    }
    navigator.serviceWorker.getRegistrations().then(regs => {
      Promise.all(regs.map(r => r.unregister()))
        .then(() => caches.keys())
        .then(keys => Promise.all(keys.map(k => caches.delete(k))))
        .finally(() => {
          // El HTML con ?v=timestamp llega siempre fresco desde el servidor
          // La lógica de redirección en el <head> lo normaliza a ?v=_V correcto
          window.location.replace(window.location.pathname + '?v=' + bust);
        });
    });
  }

  /* ══════════════════════════════════════════════════════
     TABS
  ══════════════════════════════════════════════════════ */

  function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    document.querySelector(`[data-tab="${name}"]`).classList.add('active');
    document.getElementById(`tab-${name}`).classList.add('active');
    _activeTab = name;

    // El sidebar de skills se oculta en Biblioteca (no es del PJ, necesita todo
    // el ancho para el PDF) y en Conjuros: con 45+ hechizos la lista quedaba en
    // dos columnas de ~250px con los nombres partidos en 3 líneas, mientras la
    // columna de skills —que no se mira al elegir un conjuro— ocupaba la mitad.
    const sinSidebar = name === 'biblioteca' || name === 'conjuros';
    const sidebar = document.getElementById('statsSidebar');
    if (sidebar) sidebar.style.display = sinSidebar ? 'none' : 'flex';
    // La franja de Stats sí se mantiene en Conjuros: SAB y CD son contexto útil
    // al preparar. Solo Biblioteca la oculta.
    const stripBar = document.getElementById('statsStripBar');
    if (stripBar) stripBar.style.display = name === 'biblioteca' ? 'none' : '';
    if (name !== 'biblioteca') _renderStatsSidebar();

    const renders = {
      combate: _renderCombateTab,
      conjuros: _renderConjurosTab,
      equipo: _renderEquipoTab,
      habilidades: _renderHabilidadesTab,
      biblioteca: () => { if (typeof Biblioteca !== 'undefined') Biblioteca.onTabActivated(); },
      bastion: () => { if (typeof Bastion !== 'undefined') Bastion.render(); },
    };
    if (renders[name]) renders[name]();
    if (window.Mesa) Mesa.render();
  }

  function _renderActiveTab() {
    // La pestaña Bastión solo existe si el personaje tiene uno.
    const tabBastion = document.getElementById('tabBtnBastion');
    if (tabBastion) tabBastion.style.display = _char && _char.bastion ? '' : 'none';
    if (_activeTab === 'bastion' && !(_char && _char.bastion)) _activeTab = 'combate';
    switchTab(_activeTab);
  }

  /* ══════════════════════════════════════════════════════
     TAB COMBATE
  ══════════════════════════════════════════════════════ */

  function _renderCombateTab() {
    _renderCombateIzq();
    _renderCombateDer();
  }

  // Efectos según el glosario de reglas 2024 (PHB 2024 / D&D Beyond free rules)
  const CONDITIONS = [
    { id:'caido',         label:'Caído',         effect:'Solo puedes arrastrarte, o gastar la mitad de tu velocidad para pararte · desventaja en tus ataques · ataques contra ti: ventaja a 1,5 m, desventaja más lejos' },
    { id:'envenenado',    label:'Envenenado',    effect:'Desventaja en tiradas de ataque y pruebas de característica' },
    { id:'aturdido',      label:'Aturdido',      effect:'Incapacitado · fallas las salvaciones de FUE y DES · ataques contra ti con ventaja' },
    { id:'agarrado',      label:'Agarrado',      effect:'Velocidad 0 · desventaja en ataques contra quien no sea tu agarrador · te puede arrastrar (le cuesta movimiento extra)' },
    { id:'asustado',      label:'Asustado',      effect:'Desventaja en pruebas y ataques mientras veas la fuente · no puedes acercarte a ella por voluntad propia' },
    { id:'incapacitado',  label:'Incapacitado',  effect:'Sin acciones, acciones adicionales ni reacciones · pierdes la concentración · no puedes hablar · desventaja en iniciativa' },
    { id:'cegado',        label:'Cegado',        effect:'Fallas las pruebas que requieren vista · tus ataques con desventaja · ataques contra ti con ventaja' },
    { id:'encantado',     label:'Encantado',     effect:'No puedes atacar al encantador ni dañarlo con rasgos o magia · él tiene ventaja en pruebas sociales contigo' },
    { id:'ensordecido',   label:'Ensordecido',   effect:'Fallas las pruebas que requieren oído' },
    { id:'invisible',     label:'Invisible',     effect:'Ventaja en iniciativa · no te afectan efectos que requieran verte · tus ataques con ventaja y los ataques contra ti con desventaja (salvo que te vean)' },
    { id:'paralizado',    label:'Paralizado',    effect:'Incapacitado · velocidad 0 · fallas salvaciones de FUE y DES · ataques contra ti con ventaja · golpes desde 1,5 m son críticos' },
    { id:'apresado',      label:'Apresado',      effect:'Velocidad 0 · tus ataques con desventaja · ataques contra ti con ventaja · desventaja en salvaciones de DES' },
    { id:'inconsciente',  label:'Inconsciente',  effect:'Incapacitado y Caído · sueltas lo que tengas · velocidad 0 · fallas salvaciones de FUE y DES · ataques contra ti con ventaja · golpes desde 1,5 m son críticos' },
    { id:'petrificado',   label:'Petrificado',   effect:'Incapacitado · velocidad 0 · fallas salvaciones de FUE y DES · ataques contra ti con ventaja · resistencia a todo el daño · inmune a Envenenado' },
  ];

  // Condiciones: se movió al sidebar fijo (antes vivía en Combate-izquierda),
  // así queda visible sin importar la tab activa.
  function _buildConditionsHTML(c) {
    let html = `
    <div class="conditions-block">
      <div class="rc-header">
        <span class="rc-name">Condiciones</span>
        <button class="btn-sm" onclick="App.clearConditions()">Limpiar</button>
      </div>
      <div class="conditions-grid">`;

    CONDITIONS.forEach(cond => {
      const active = c.conditions.includes(cond.id);
      html += `<button class="cond-btn ${active ? 'active' : ''}" onclick="App.toggleCondition('${cond.id}')" title="${cond.effect}">${cond.label}</button>`;
    });

    html += `</div>`;

    const activeConditions = CONDITIONS.filter(cond => c.conditions.includes(cond.id));
    if (activeConditions.length > 0) {
      html += `<div class="cond-effects">`;
      activeConditions.forEach(cond => {
        html += `<div class="cond-effect-row"><span class="cond-effect-name">${cond.label}</span><span class="cond-effect-text">${cond.effect}</span></div>`;
      });
      html += `</div>`;
    }

    html += `</div>`;
    return html;
  }

  // D&D 2024: cada nivel agrega -2 acumulativo a todos los d20 tests. Nivel 6 = muerte.
  // PHB 2024: penalización -2 por nivel a d20 tests y -1,5 m (5 ft) de
  // velocidad por nivel. Los efectos de 2014 (velocidad a la mitad/0 y HP máximo
  // reducido a la mitad) ya no existen; nivel 6 sigue siendo muerte.
  const EXHAUSTION_EFFECTS = [
    null,
    '-2 a todos los d20 tests (ataques, checks, saves) · Velocidad -1,5 m',
    '-4 a todos los d20 tests · Velocidad -3 m',
    '-6 a todos los d20 tests · Velocidad -4,5 m',
    '-8 a todos los d20 tests · Velocidad -6 m',
    '-10 a todos los d20 tests · Velocidad -7,5 m',
    'Muerte',
  ];

  // Agotamiento: se movió al sidebar fijo (antes vivía en Combate-izquierda).
  function _buildExhaustionHTML(c) {
    const exhaustion = c.exhaustion || 0;
    const exEffect   = exhaustion > 0 ? EXHAUSTION_EFFECTS[exhaustion] : null;
    return `
    <div class="exhaustion-block">
      <div class="rc-header" style="margin-bottom:8px;">
        <span class="rc-name">Agotamiento</span>
        <div class="exh-controls">
          <button class="exh-btn minus" onclick="App.adjustExhaustion(-1)" ${exhaustion <= 0 ? 'disabled' : ''}>−</button>
          <span class="exh-level ${exhaustion > 0 ? (exhaustion >= 5 ? 'danger' : exhaustion >= 3 ? 'warning' : 'active') : ''}">${exhaustion}</span>
          <button class="exh-btn plus" onclick="App.adjustExhaustion(1)" ${exhaustion >= 6 ? 'disabled' : ''}>+</button>
        </div>
      </div>
      <div class="exh-pips">
        ${[1,2,3,4,5,6].map(n => `<div class="exh-pip ${n <= exhaustion ? (exhaustion >= 6 ? 'dead' : exhaustion >= 5 ? 'danger' : exhaustion >= 3 ? 'warning' : 'filled') : ''}" onclick="App.setExhaustion(${n === exhaustion ? 0 : n})" title="Nivel ${n}: ${EXHAUSTION_EFFECTS[n]}"></div>`).join('')}
      </div>
      ${exEffect ? `<div class="exh-effect">${exEffect}${exhaustion > 0 && exhaustion < 6 ? '<br><span style="opacity:0.7;font-size:10px;">Se quita 1 nivel por descanso largo</span>' : ''}</div>` : '<div class="exh-none">Sin agotamiento</div>'}
    </div>`;
  }

  function _renderCombateIzq() {
    const c = _char;
    const prof = Characters.calcProfBonus(Characters.nivelTotal(c));
    const conMod = Characters.calcMod(c.stats.con);

    let html = `
    <!-- TIRADAS DE MUERTE -->
    ${c.hp.current === 0 ? _buildDeathSavesHTML(c) : ''}

    <!-- CONCENTRACIÓN: solo se muestra si hay algo activo. Para elegir/cambiar
         en qué estás concentrado, se abre desde el conjuro correspondiente. -->
    ${c.concentration ? `
    <div class="conc-block conc-active">
      <span class="conc-label">◆ Concentración activa</span>
      <div class="conc-btns" id="concBtns">${_buildConcBtns(c)}</div>
    </div>` : ''}

    <!-- RECURSOS CON CONTADORES -->
    <div class="section-hd" style="margin-top:12px;display:flex;align-items:center;justify-content:space-between;">Recursos<button class="btn btn-ghost" style="font-size:10px;padding:2px 8px;min-height:0;" onclick="App.openCustomResource()">+ Agregar</button></div>`;

    html += `<div class="resources-grid">`;

    // 1. SPELL SLOTS — ancho completo, primero
    html += `<div class="slots-card full-width-card"><div class="rc-top" style="margin-bottom:4px;"><span class="rc-name">Spell Slots</span><span class="rc-recharge">↺ Largo</span></div>`;
    for (let i = 1; i <= 9; i++) {
      const slot = c.spellSlots[i];
      if (!slot || slot.max === 0) continue;
      let dotsHtml = '';
      for (let d = 0; d < slot.max; d++) {
        const used = d >= slot.current;
        dotsHtml += `<div class="slot-dot${used ? ' used' : ''}" onclick="App.toggleSlotDot(${i},${d})"></div>`;
      }
      html += `<div class="slot-row"><span class="slot-lv">Nvl ${i}</span><div class="slot-dots" id="slot-dots-${i}">${dotsHtml}</div></div>`;
    }
    html += `</div>`;

    // 2. DADOS DE GOLPE — full width, todos juntos
    if (!c.hitDice) c.hitDice = { current: c.nivel || 1, max: c.nivel || 1 };
    let hdDotsHtml = '';
    for (let d = 0; d < c.hitDice.max; d++) {
      const used = d >= c.hitDice.current;
      hdDotsHtml += `<div class="slot-dot${used ? ' used' : ''}" onclick="App.toggleHitDieDot(${d})"></div>`;
    }
    html += `<div class="resource-card full-width-card"><div class="rc-top"><span class="rc-name">Dados de Golpe (d${c.hitDie})</span><span class="rc-recharge">↺ Largo (mitad)</span></div><div class="slot-dots" id="hd-dots">${hdDotsHtml}</div></div>`;

    // 3. RECURSOS con max > 0 — grilla 3 columnas
    html += `</div><div class="resources-grid resources-grid--3col">`;
    (c.resources || []).filter(r => r.max > 0).forEach(r => {
      const rechargeLabel = { short: '↺ Corto', short1: '↺ Corto (+1)', long: '↺ Largo', dawn: '↺ Amanecer', never: '—' }[r.recharge] || r.recharge;
      // Borrable solo si lo creó el jugador. Antes era una lista fija de ids
      // de Lursey, que además omitía 'servirse-poder-divino' — ese sí salía
      // con ✕ y los otros no. Ahora se marca el origen en el propio recurso.
      const isCustom = r.custom === true || !_esRecursoDeCatalogo(r.id);
      let dotsHtml = '';
      for (let d = 0; d < r.max; d++) {
        const used = d >= r.current;
        dotsHtml += `<div class="slot-dot${used ? ' used' : ''}" onclick="App.toggleResourceDot('${r.id}',${d})"></div>`;
      }
      html += `<div class="resource-card"><div class="rc-top"><span class="rc-name">${r.name}</span><span class="rc-recharge">${rechargeLabel}</span>${isCustom ? `<button class="btn-sm" style="color:var(--red-light);border-color:rgba(138,58,58,0.3);padding:1px 5px;min-height:20px;font-size:10px;" onclick="App.deleteResource('${r.id}')">✕</button>` : ''}</div><div class="slot-dots" id="rc-dots-${r.id}">${dotsHtml}</div></div>`;
    });

    html += `</div>`; // cierra resources-grid--3col

    document.getElementById('col-combate-izq').innerHTML = html;
    _updateRoundDisplay();
    _updateConcBlock();
  }

  /* Ids de recursos que provienen de CLASE_FEATURES / SUBCLASES_CONFIG.
     Se calcula una vez sobre todas las clases y subclases porque el set no
     cambia en runtime. */
  let _catalogResourceIds = null;
  function _esRecursoDeCatalogo(id) {
    if (!_catalogResourceIds) {
      _catalogResourceIds = new Set();
      const recolecta = (cfg) => {
        if (!cfg || typeof cfg.resources !== 'function') return;
        // Nivel 20: la definición más amplia, incluye recursos que solo
        // aparecen en niveles altos.
        try {
          (cfg.resources(20) || []).forEach(r => r && r.id && _catalogResourceIds.add(r.id));
        } catch (e) { /* preset que exige más contexto: se ignora */ }
      };
      Object.values(Characters.CLASE_FEATURES || {}).forEach(recolecta);
      Object.values(Characters.SUBCLASES_CONFIG || {}).forEach(recolecta);
      // Recursos de raza (Stonecunning del Enano).
      Object.values(Characters.RAZAS_CONFIG || {}).forEach(recolecta);
      // Recursos de Lursey que no vienen de un preset de clase.
      ['guiding-bolt-mi', 'servirse-poder-divino'].forEach(id => _catalogResourceIds.add(id));
    }
    return _catalogResourceIds.has(id) || /-(elfo|gnomo|tiefling)$/.test(id);
  }

  function _buildDeathSavesHTML(c) {
    if (!c.deathSaves) c.deathSaves = { successes: 0, failures: 0 };
    const { successes, failures } = c.deathSaves;

    let succDots = '';
    for (let i = 0; i < 3; i++) {
      succDots += `<div class="ds-dot success ${i < successes ? 'filled' : ''}" onclick="App.toggleDeathSave('success',${i})"></div>`;
    }
    let failDots = '';
    for (let i = 0; i < 3; i++) {
      failDots += `<div class="ds-dot failure ${i < failures ? 'filled' : ''}" onclick="App.toggleDeathSave('failure',${i})"></div>`;
    }

    const status = successes >= 3
      ? '<span class="ds-status stable">✦ Estable</span>'
      : failures >= 3
      ? '<span class="ds-status dead">☠ Muerto</span>'
      : '<span class="ds-status dying">⚠ Caído</span>';

    return `
    <div class="death-saves-block" id="deathSavesBlock">
      <div class="rc-header">
        <span class="rc-name">☠ Tiradas de Muerte</span>
        ${status}
        ${failures >= 3 ? `<button class="btn-sm" onclick="Memorial.despedir('${c.id}')">Pasar a En memoria</button>` : ''}
        <button class="btn-sm" onclick="App.resetDeathSaves()">Resetear</button>
      </div>
      <div class="ds-row">
        <span class="ds-label success-label">Éxitos</span>
        <div class="ds-dots">${succDots}</div>
      </div>
      <div class="ds-row">
        <span class="ds-label failure-label">Fallos</span>
        <div class="ds-dots">${failDots}</div>
      </div>
    </div>`;
  }

  function _buildConcBtns(c) {
    const active = c.concentration;
    // Solo los que realmente podés lanzar hoy: preparados + dominio/MI (siempre
    // disponibles) + el que ya esté activo. Antes listaba todos los conocidos,
    // lo que hacía la lista innecesariamente larga en mesa.
    const prep = new Set(c.preparedToday || []);
    const esKnownCaster = Characters.CLASES_CONFIG
      && Characters.CLASES_CONFIG[c.clase]
      && Characters.CLASES_CONFIG[c.clase].knownCaster;
    const allConc = (c.spells || []).filter(s =>
      s.concentration && s.level > 0 &&
      // known casters (Brujo, Bardo, Hechicero) no preparan: todo lo conocido cuenta
      (esKnownCaster || prep.has(s.id) || s.domain || s.mi || active === s.id)
    );

    let html = active
      ? `<button class="conc-btn none conc-romper" onclick="App.setConc(null)">✕ Romper</button>`
      : ``;
    allConc.forEach(sp => {
      html += `<button class="conc-btn ${active === sp.id ? 'active' : ''}" onclick="App.setConc('${sp.id}')">${sp.name.replace(' ◆','').replace(' ●','')}</button>`;
    });
    return html;
  }

  // ── DICE POUCH: cuántos dados físicos de cada tipo llevar a mesa ─────────
  // Calculado SOLO desde lo activo hoy: arma equipada + hechizos preparados.
  // Para cada cara de dado (d4,d6,d8,d10,d12,d20) el número recomendado es
  // el MÁXIMO "N dados iguales en una sola tirada" entre todas las fuentes.
  const _DICE_FACES = [4, 6, 8, 10, 12, 20];

  function _parseDiceFromText(text) {
    // Devuelve [{n, face}, ...] por cada match NdM en el texto (case-insensitive)
    if (!text) return [];
    const out = [];
    const re = /(\d+)d(\d+)/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push({ n: parseInt(m[1], 10), face: parseInt(m[2], 10) });
    }
    return out;
  }

  function _calcDicePouch(char) {
    const c = char || {};
    const pouch = {};
    _DICE_FACES.forEach(f => { pouch['d' + f] = { count: 0, sources: [] }; });

    const addSource = (name, n, face) => {
      const key = 'd' + face;
      if (!pouch[key]) pouch[key] = { count: 0, sources: [] };
      pouch[key].sources.push({ name, dice: `${n}d${face}` });
      if (n > pouch[key].count) pouch[key].count = n;
    };

    // Arma(s) equipada(s): mainHand y offHand si son kind:'weapon'
    const eq = c.equipment || {};
    ['mainHand', 'offHand'].forEach(slot => {
      const item = eq[slot];
      if (item && item.kind === 'weapon' && item.die) {
        _parseDiceFromText(item.die).forEach(({ n, face }) => addSource(item.name, n, face));
      }
    });

    // Hechizos preparados hoy + cantrips (nivel 0): los trucos nunca se
    // preparan, están siempre disponibles, así que sus dados siempre cuentan.
    (c.spells || []).forEach(sp => {
      if (!Characters.conjuroListo(c, sp)) return;
      const text = (sp.damage && sp.damage.trim()) ? sp.damage : sp.desc;
      _parseDiceFromText(text).forEach(({ n, face }) => addSource(sp.name, n, face));
    });

    // Bonuses pasivos de features (ej. Blessed Strikes nv7: +1d8 radiante).
    // Se tiran junto con el daño, así que suman dados al pouch.
    if (typeof Characters !== 'undefined' && Characters.getPassiveDamageBonuses) {
      const vistos = new Set();
      ['weapon', 'spell'].forEach(ctx => {
        (Characters.getPassiveDamageBonuses(c, ctx) || []).forEach(b => {
          if (vistos.has(b.label)) return; // no duplicar si aplica a ambos contextos
          vistos.add(b.label);
          _parseDiceFromText(b.dice).forEach(({ n, face }) => addSource(b.label, n, face));
        });
      });
    }

    // d20 siempre mínimo 1 — cualquier ataque/save/check lo usa
    if (!pouch.d20.sources.length) {
      pouch.d20.sources.push({ name: 'Ataques y saves', dice: '1d20' });
    }
    if (pouch.d20.count < 1) pouch.d20.count = 1;

    return pouch;
  }

  // Modal del pouch: se consulta una vez antes de la sesión (armar los dados
  // físicos), no necesita estar ocupando espacio permanente en Combate.
  /* ══════════════════════════════════════════════════════
     PREPARACIÓN DE SESIÓN

     Todo lo que se revisa antes de sentarse a jugar, que hoy está
     repartido en cuatro pestañas: dónde quedamos (resumen de la última
     sesión), con qué llegás (HP, slots, recursos), qué tenés preparado,
     qué quedó pendiente y qué dados llevar.
  ══════════════════════════════════════════════════════ */

  function _prepUltimaSesion() {
    const sesiones = (_char.sessions || []).slice()
      .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    // La última CERRADA: si hay una abierta es la de hoy, no la anterior.
    return sesiones.find(s => s.endedAt) || sesiones[0] || null;
  }

  function _prepPendientesHTML() {
    const activas = (_char.entities || []).filter(e => e.type === 'quest' && e.status !== 'resolved');
    if (!activas.length) return '<div class="prep-empty">Sin misiones activas.</div>';
    return activas.map(q => `<div class="prep-quest">${q.name.replace(/</g,'&lt;')}</div>`).join('');
  }

  /* ══════════════════════════════════════════════════════
     COMPARTIR FICHA CON EL DM

     Publica una COPIA de solo lectura en /shared/{token}. El token es la
     credencial: quien tenga el link ve la ficha, sin necesitar cuenta.
     El diario, el Codex y las sesiones NO viajan (ver _SHARE_OMIT).
     Es una foto del momento: hay que actualizar para reflejar cambios.
  ══════════════════════════════════════════════════════ */

  function _shareUrl(token) {
    const base = location.href.replace(/\/[^/]*$/, '/');
    return base + 'ficha.html?t=' + token;
  }

  async function openShareModal() {
    if (!_char) return;
    const user = (typeof FirebaseApp !== 'undefined' && FirebaseApp.getCurrentUser) ? FirebaseApp.getCurrentUser() : null;
    if (!user) {
      showToast('Iniciá sesión para compartir la ficha');
      return;
    }

    let overlay = document.getElementById('shareOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'shareOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.onclick = (e) => { if (e.target === overlay) closeShareModal(); };
      document.body.appendChild(overlay);
    }
    _renderShareModal();
    overlay.style.display = 'flex';
  }

  function _renderShareModal(estado) {
    const overlay = document.getElementById('shareOverlay');
    if (!overlay) return;
    const token = _char.shareToken;
    const url = token ? _shareUrl(token) : null;
    const fecha = _char.sharedAt ? new Date(_char.sharedAt).toLocaleString('es') : null;

    const cuerpo = url
      ? `<div class="share-url-box">
           <input type="text" class="share-url" id="shareUrlInput" readonly value="${url}" onclick="this.select()">
           <button class="share-copy" onclick="App.copyShareUrl()">Copiar</button>
         </div>
         ${fecha ? `<div class="share-meta">Actualizada el ${fecha}</div>` : ''}
         <div class="share-note">Es una foto del momento: si cambiás la ficha, tocá <b>Actualizar</b> para que tu DM vea lo nuevo.</div>
         <div class="share-actions">
           <button class="share-btn" onclick="App.publishShare()">↻ Actualizar</button>
           <button class="share-btn danger" onclick="App.revokeShare()">Revocar link</button>
         </div>`
      : `<div class="share-note">Genera un link de <b>solo lectura</b> para mandarle a tu DM. No necesita cuenta: abre y ve la ficha.</div>
         <div class="share-warn">Cualquiera con el link puede verla, así que compartilo solo con quien quieras. Podés revocarlo cuando quieras.</div>
         <div class="share-actions">
           <button class="share-btn primary" onclick="App.publishShare()">Crear link</button>
         </div>`;

    overlay.innerHTML = `
      <div class="modal" style="max-width:480px;width:100%;">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>🔗 Compartir con el DM</span>
          <span class="ref-close" onclick="App.closeShareModal()">✕</span>
        </div>
        <div class="modal-body">
          ${estado ? `<div class="share-estado">${estado}</div>` : ''}
          <div class="share-que">Se comparte: características, combate, conjuros preparados y recursos.<br>
            <span class="share-no">No se comparte: tu diario, el Codex ni las sesiones.</span></div>
          ${cuerpo}
        </div>
      </div>`;
  }

  function closeShareModal() {
    const o = document.getElementById('shareOverlay');
    if (o) o.style.display = 'none';
  }

  async function publishShare() {
    if (!_char) return;
    const user = (typeof FirebaseApp !== 'undefined' && FirebaseApp.getCurrentUser) ? FirebaseApp.getCurrentUser() : null;
    if (!user) { showToast('Iniciá sesión para compartir'); return; }

    _renderShareModal('Publicando…');
    try {
      // La CA y la velocidad son calculadas, no viven en el documento:
      // se agregan para que la vista pública no tenga que recalcular.
      const copia = { ..._char };
      copia._ca = Characters.calcCA(_char);
      const token = await FirebaseApp.publishSharedChar(user.uid, copia, _char.shareToken);
      _char.shareToken = token;
      _char.sharedAt = new Date().toISOString();
      _saveChar();
      _renderShareModal('✓ Link actualizado');
      showToast('Ficha compartida');
    } catch (e) {
      _renderShareModal('No se pudo publicar. Revisá tu conexión.');
      showToast('Error al compartir');
    }
  }

  async function revokeShare() {
    if (!_char || !_char.shareToken) return;
    _confirm('¿Revocar el link? Tu DM dejará de poder ver la ficha.', async () => {
      const token = _char.shareToken;
      try {
        await FirebaseApp.revokeSharedChar(token);
      } catch (e) { /* si ya no existe, igual limpiamos local */ }
      delete _char.shareToken;
      delete _char.sharedAt;
      _saveChar();
      _renderShareModal('Link revocado');
      showToast('Link revocado');
    });
  }

  function copyShareUrl() {
    const input = document.getElementById('shareUrlInput');
    if (!input) return;
    _copyToClipboard(input.value)
      .then(() => showToast('Link copiado'))
      .catch(() => showToast('No se pudo copiar'));
  }

  /* ── Antes de jugar (HU-43): qué quedó colgado de la sesión anterior ──
     Cada aviso dice qué pasa y, si se puede, trae el botón que lo resuelve.
     Solo informa: no decide por el jugador (nada se limpia sin tocar). */
  function _prepAvisos(c) {
    const av = [];
    const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const add = (txt, fix, btn, nivel) => av.push({ txt, fix, btn, nivel: nivel || 'warn' });

    // Recursos que vuelven con un descanso largo
    const gastado = [];
    const hp = c.hp || { current: 0, max: 0 };
    if (hp.current < hp.max) gastado.push(`PG ${hp.current}/${hp.max}`);
    const slots = [];
    for (let i = 1; i <= 9; i++) {
      const sl = c.spellSlots && c.spellSlots[i];
      if (sl && sl.max && sl.current < sl.max) slots.push(`nv${i} ${sl.current}/${sl.max}`);
    }
    if (slots.length) gastado.push('espacios ' + slots.join(', '));
    if (c.hitDice && c.hitDice.current < c.hitDice.max) gastado.push(`dados de golpe ${c.hitDice.current}/${c.hitDice.max}`);
    (c.resources || []).filter(r => r.max > 0 && r.current < r.max).forEach(r => gastado.push(`${r.name} ${r.current}/${r.max}`));
    if (gastado.length)
      add(`Llegas con cosas gastadas: ${esc(gastado.join(' · '))}. Si descansaron desde la última sesión, haz el descanso.`, 'largo', 'Descanso largo', hp.current <= 0 ? 'bad' : 'warn');

    if (hp.temp > 0) add(`Tienes ${hp.temp} PG temporales de la sesión pasada.`, 'temp', 'Quitar');
    if (c.concentration) {
      const sp = (c.spells || []).find(x => x.id === c.concentration);
      add(`Sigues concentrado en ${esc(sp ? sp.name : 'un conjuro')}${c.markTarget ? ` (marca: ${esc(c.markTarget)})` : ''}.`, 'conc', 'Terminar');
    } else if (c.markTarget) add(`Quedó marcado “${esc(c.markTarget)}” sin concentración.`, 'marca', 'Quitar');
    if (c.conditions && c.conditions.length) {
      const noms = c.conditions.map(id => (CONDITIONS.find(x => x.id === id) || {}).label || id);
      add(`Condiciones activas: ${esc(noms.join(', '))}.`, 'cond', 'Quitar todas');
    }
    if (c.exhaustion > 0) add(`Agotamiento ${c.exhaustion}: −${c.exhaustion * 2} a las pruebas d20. Baja 1 por descanso largo.`, null, null);
    const ds = c.deathSaves || {};
    if (ds.successes || ds.failures) add(`Tiradas de muerte marcadas (${ds.successes || 0} éxitos, ${ds.failures || 0} fallos).`, 'muerte', 'Limpiar');
    const t = c.turn || {};
    if (t.action || t.bonus || t.reaction || t.movement || t.ataques) add('El turno quedó con acciones marcadas.', 'turno', 'Limpiar');
    if (c.resistTodo) add('Sigue activa la resistencia a todo el daño.', 'resist', 'Quitar');
    if (c.echoActive) add('El eco quedó invocado.', 'eco', 'Descartar');
    const nb = c.statBuffs ? ['ca', 'attack', 'save', 'spellDc'].reduce((n, k) => n + ((c.statBuffs[k] || []).length), 0) : 0;
    if (nb) add(`${nb} bono${nb === 1 ? '' : 's'} temporal${nb === 1 ? '' : 'es'} (CA, ataque, salvación o CD) sigue${nb === 1 ? '' : 'n'} aplicado${nb === 1 ? '' : 's'}.`, 'buffs', 'Quitar');

    // Compañero del Beast Master
    if (c.companion && c.companion.beast && esBeastMaster(c)) {
      const b = Characters.PRIMAL_COMPANION_BEASTS[c.companion.beast];
      if (b) {
        const max = b.calcMaxHP(getRangerLevel(c));
        const cur = c.companion.hp != null ? c.companion.hp : max;
        const nom = esc(c.companion.name || b.name);
        if (cur <= 0) add(`${nom} está caído.`, 'bestia', 'Restaurar', 'bad');
        else if (cur < max) add(`${nom} está con ${cur}/${max} PG.`, null, null);
      }
    }

    // Munición de las armas equipadas
    const vistos = new Set();
    ['mainHand', 'offHand'].forEach(sl => {
      const w = c.equipment && c.equipment[sl];
      const tipo = w && Characters.getAmmoType && Characters.getAmmoType(w);
      if (!tipo || vistos.has(tipo.key)) return;
      vistos.add(tipo.key);
      const lbl = esc(tipo.label || 'Munición').toLowerCase();
      const it = Characters.getAmmoItem(c, tipo, w);
      const pend = ((c.ammo || {})[tipo.key] || {}).spent || 0;
      if (pend) add(`Quedaron ${pend} ${lbl} disparados sin recoger (recuperas la mitad).`, 'municion:' + tipo.key, 'Recuperar');
      if (!it || !it.item) add(`No tienes ${lbl} en Ítems para ${esc(w.name)}.`, null, null);
      else {
        const qty = parseInt(it.item.qty) || 0;
        if (qty <= 5) add(`Te quedan ${qty} ${lbl} para ${esc(w.name)}.`, null, null, qty ? 'warn' : 'bad');
      }
    });

    const sint = Characters.calcAttunementCount(c.equipment, c.consumables);
    if (sint > Characters.ATTUNEMENT_MAX) add(`Tienes ${sint} objetos sintonizados: el máximo es ${Characters.ATTUNEMENT_MAX}.`, null, null, 'bad');

    const nvTotal = Characters.nivelTotal(c); // la XP va con el nivel total, no con el de una clase
    if (c.progresion !== 'hito' && nvTotal < 20) {
      const sig = Characters.getNextLevelXP(nvTotal);
      if (sig && (c.xp || 0) >= sig) add(`Tu XP alcanza para subir a nivel ${nvTotal + 1}.`, 'nivel', 'Subir de nivel', 'info');
    }

    const prepMax = Characters.getPreparedMax ? Characters.getPreparedMax(c) : 0;
    const conoce = Characters.isKnownCaster(c);
    const prepN = (c.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi && Characters.conjuroListo(c, s)).length;
    if (prepMax && prepN < prepMax) add(`Te faltan ${prepMax - prepN} conjuros por ${conoce ? 'elegir' : 'preparar'} (${prepN}/${prepMax}).`, 'conjuros', 'Ir a Conjuros', 'info');
    return av;
  }

  function prepAvisosCount() {
    return _char ? _prepAvisos(_char).filter(a => a.nivel !== 'info').length : 0;
  }

  function prepArreglar(clave) {
    const c = _char;
    if (!c) return;
    const [k, arg] = String(clave).split(':');
    if (k === 'largo') { closePrepSesion(); longRest(); return; }
    if (k === 'bestia') { closePrepSesion(); openCompanionRevive(); return; }
    if (k === 'nivel') { closePrepSesion(); openLevelUp(); return; }
    if (k === 'conjuros') { closePrepSesion(); switchTab('conjuros'); return; }
    if (k === 'municion') { recuperarMunicion(arg); openPrepSesion(); return; }
    if (k === 'temp') c.hp.temp = 0;
    if (k === 'conc') { c.concentration = null; delete c.markTarget; }
    if (k === 'marca') delete c.markTarget;
    if (k === 'cond') c.conditions = [];
    if (k === 'muerte') c.deathSaves = { successes: 0, failures: 0 };
    if (k === 'turno') c.turn = { action: false, bonus: false, reaction: false, movement: false };
    if (k === 'resist') delete c.resistTodo;
    if (k === 'eco') c.echoActive = false;
    if (k === 'buffs') c.statBuffs = { ca: [], attack: [], save: [], spellDc: [] };
    _saveChar();
    _renderHeader();
    _renderCombateTab();
    _updateCombatHUD();
    openPrepSesion();
  }

  // Última nota de Hojas (el diario actual): título y comienzo del texto.
  function _prepUltimaHoja(c) {
    const pages = (c.pages || []).filter(p => p && p.doc)
      .slice().sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
    const txt = n => !n ? '' : n.type === 'text' ? (n.text || '') : n.type === 'mention' ? ((n.attrs && n.attrs.label) || '') : (n.content || []).map(txt).join('');
    for (const p of pages) {
      const lineas = (p.doc.content || []).map(txt).map(x => x.trim()).filter(Boolean);
      if (lineas.length) return { id: p.id, titulo: lineas[0].slice(0, 80), cuerpo: lineas.slice(1).join(' · ').slice(0, 240) };
    }
    return null;
  }

  function openPrepSesion() {
    if (!_char) return;
    let overlay = document.getElementById('prepSesionOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'prepSesionOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.onclick = (e) => { if (e.target === overlay) closePrepSesion(); };
      document.body.appendChild(overlay);
    }
    const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');

    const avisos = _prepAvisos(_char);
    const avisosHTML = (avisos.some(a => a.nivel !== 'info') ? '' : '<div class="prep-ok">Todo listo: nada quedó colgado de la sesión anterior.</div>')
      + avisos.map(a => `<div class="prep-av ${a.nivel}"><span>${a.txt}</span>${a.fix
          ? `<button class="prep-fix" onclick="App.prepArreglar('${a.fix}')">${a.btn}</button>` : ''}</div>`).join('');

    const sesion = _prepUltimaSesion();
    const hoja = _prepUltimaHoja(_char);
    let dondeHTML;
    if (sesion && sesion.resumen) {
      const titulo = sesion.label ? ` · ${esc(sesion.label)}` : '';
      dondeHTML = `<div class="prep-resumen-hd">Sesión ${_sessionNumber(sesion.id)}${titulo}</div>
                   <div class="prep-resumen">${esc(sesion.resumen)}</div>`;
    } else if (hoja) {
      dondeHTML = `<div class="prep-resumen-hd">Última nota en Hojas</div>
                   <div class="prep-resumen"><b>${esc(hoja.titulo)}</b>${hoja.cuerpo ? '<br>' + esc(hoja.cuerpo) : ''}</div>
                   <button class="prep-link" onclick="App.prepAbrirHoja('${hoja.id}')">Abrir en Hojas →</button>`;
    } else {
      dondeHTML = '<div class="prep-empty">Todavía no hay notas.</div>';
    }

    overlay.innerHTML = `
      <div class="modal prep-modal">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>Antes de jugar</span>
          <span class="ref-close" onclick="App.closePrepSesion()">✕</span>
        </div>
        <div class="modal-body prep-body">
          <div class="prep-sec">
            <div class="prep-sec-hd">Para revisar</div>
            ${avisosHTML}
          </div>
          <div class="prep-sec">
            <div class="prep-sec-hd">Dónde quedamos</div>
            ${dondeHTML}
          </div>
          <div class="prep-sec">
            <div class="prep-sec-hd">Misiones abiertas</div>
            ${_prepPendientesHTML()}
          </div>
        </div>
        <div class="modal-footer">
          <button class="ref-ok-btn" onclick="App.closePrepSesion()">Listo, a jugar</button>
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function prepAbrirHoja(id) {
    closePrepSesion();
    _notebookTab = 'pages';
    if (_notebookOpen) switchNotebookTab('pages'); else toggleNotebook();
    if (window.Hojas) Hojas.abrirNota(id);
  }

  function closePrepSesion() {
    const overlay = document.getElementById('prepSesionOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function openDicePouchModal() {
    if (!_char) return;
    let overlay = document.getElementById('dicePouchOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'dicePouchOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.onclick = (e) => { if (e.target === overlay) closeDicePouchModal(); };
      document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
      <div class="modal" style="max-width:420px;width:100%;">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>🎲 Tu pouch para hoy</span>
          <span class="ref-close" onclick="App.closeDicePouchModal()">✕</span>
        </div>
        <div class="modal-body">${_renderDicePouch(_char)}</div>
        <div class="modal-footer">
          <button class="ref-ok-btn" onclick="App.closeDicePouchModal()">Listo</button>
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function closeDicePouchModal() {
    const overlay = document.getElementById('dicePouchOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function _renderDicePouch(char) {
    const pouch = _calcDicePouch(char);
    const order = [20, 12, 10, 8, 6, 4]; // para el resumen: mayor a menor cara

    // Cards: solo las que tengan count > 0 (d20 siempre cuenta con 1)
    const cardFaces = _DICE_FACES.filter(f => pouch['d' + f].count > 0);
    const maxCount = Math.max(...cardFaces.map(f => pouch['d' + f].count));

    const cards = cardFaces.map(f => {
      const key = 'd' + f;
      const entry = pouch[key];
      // Fuente ganadora: la que aportó el count máximo de esta cara
      const winner = entry.sources.find(s => {
        const m = s.dice.match(/^(\d+)d/);
        return m && parseInt(m[1], 10) === entry.count;
      }) || entry.sources[0];
      const isMax = entry.count === maxCount;
      return `
      <div class="die-chip${isMax ? ' max' : ''}">
        ${isMax ? '<span class="die-star">⭐</span>' : ''}
        <div class="die-count">${entry.count}</div>
        <div class="die-label">×${key}</div>
        <div class="die-source">${winner ? winner.name : ''}</div>
      </div>`;
    }).join('');

    const summary = order
      .filter(f => pouch['d' + f].count > 0)
      .map(f => `${pouch['d' + f].count}×d${f}`)
      .join(' · ');

    // Detalle: todas las fuentes individuales, agrupadas por cara de dado
    const detailRows = order
      .filter(f => pouch['d' + f].sources.length)
      .map(f => pouch['d' + f].sources.map(s =>
        `<div class="detail-row"><span class="dr-name">${s.name}</span><span class="dr-dice">${s.dice}</span></div>`
      ).join(''))
      .join('');

    return `
    <div class="section-hd" style="margin-top:14px;">🎲 Tu pouch</div>
    <div class="dice-grid">${cards}</div>
    <div class="pouch-summary">Llevá al menos: <b>${summary}</b></div>
    <button class="feat-show-hidden-btn" onclick="App.togglePouchDetail()">${_pouchDetailOpen ? '🙈 Ocultar detalle' : '👁 Ver detalle por fuente'}</button>
    ${_pouchDetailOpen ? `<div class="detail-list">${detailRows}</div>` : ''}`;
  }

  function togglePouchDetail() {
    _pouchDetailOpen = !_pouchDetailOpen;
    // El pouch vive en su propio modal (no en la pestaña Combate): hay que
    // repintar el cuerpo del modal, no la columna derecha de combate.
    const body = document.querySelector('#dicePouchOverlay .modal-body');
    if (body && _char) body.innerHTML = _renderDicePouch(_char);
  }

  function _renderCombateDer() {
    try {
    const c = _char;
    const colDer = document.getElementById('col-combate-der');
    if (!c || !colDer) return;

    // Asegurar que los recursos tienen action/desc antes de renderizar
    // (pueden faltar si el personaje llegó de Firebase antes del sync)
    // Solo se guarda en local — ver nota en App.init() sobre por qué esta
    // migración no debe subirse sola a la nube.
    if (c.id !== 'lursey-brumaclara') {
      const didSync = _syncCharData(c);
      if (didSync) {
        Storage.saveCharRaw(c);
      }
    }

    // Conjuros clave referencia:
    // - Cantrips conocidos: TODOS los que el jugador eligió (combat:false se ignora — si lo eligió, lo quiere ver)
    // - Domain/MI: siempre incluidos (subclase siempre preparados)
    // - Known casters (Hechicero/Bardo/Brujo): todos sus spells conocidos nivel 1+
    // - Prepare casters: los preparados hoy
    const isKnownCasterCtx = Characters.isKnownCaster(c);
    const keySells = (c.spells || []).filter(s => {
      if (s.level === 0) return true;          // cantrips: siempre mostrar los elegidos
      if (s.mi || s.dw || s.domain) return true; // siempre disponibles
      if (isKnownCasterCtx) return true;       // known caster: todos sus conocidos
      return (c.preparedToday || []).includes(s.id);
    });

    // Iniciar combate / ronda / turno / iniciativa: ahora viven en el panel
    // flotante (FAB ⚔️), no en el flujo normal de esta columna.
    let html = `
    <div id="turnTracker" class="turn-tracker"></div>
    ${_combatActive ? _bloqueMarkTarget(c) : ''}
    ${_combatActive ? _bloqueVinculos(c) : ''}`;

    // Primal Companion (Beast Master) — arriba del todo
    if (esBeastMaster(c)) {
      html += _renderCompanionHTML(c);
    }
    // Hechicero de Wild Magic: escribes tu d100 y sale el efecto (misma tarjeta que en Mesa)
    if (window.Mesa) html += Mesa.oleadaHTML(c);

    // ── ARMAS EQUIPADAS COMO ACCIÓN DE COMBATE ───────────────────────────────
    // Solo armas reales (kind:'weapon'); si offHand es escudo u otro ítem, no se muestra.
    const eq = c.equipment || {};
    const weaponSlots = [
      { slot: 'mainHand', label: 'Mano principal' },
      { slot: 'offHand',  label: 'Mano secundaria' },
    ].filter(w => eq[w.slot] && eq[w.slot].kind === 'weapon');

    if (weaponSlots.length) {
      // Maestría activa del arma: solo si el personaje la eligió. Es lo que
      // más se olvida en mesa, así que va en la tarjeta del ataque.
      const _masteryDe = (item) => _maestriaDe(c, item);

      const weaponCards = weaponSlots.map(w => {
        const item = eq[w.slot];
        const _calc = Characters.calcArma(_char, w.slot);
        const typeLabel = (_calc ? _calc.aDistancia : item.type === 'ranged') ? 'Distancia' : 'Cuerpo a cuerpo';
        const prop = _masteryDe(item);
        const m = prop ? (Characters.WEAPON_MASTERIES[prop] || {}) : null;
        return `
        <div class="ability-card">
          <div class="ability-card-top">
            <div class="ability-card-info">
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
                <span class="ability-card-name"><span class="arma-ic" data-grabado="${_grabadoArma(item)}" aria-hidden="true">⚔️</span> ${item.name}</span>
                ${prop ? `<button class="mastery-badge" onclick="event.stopPropagation();App.openMasteryDetail('${prop}')"
                  title="${(m.short||'').replace(/"/g,'&quot;')}">${prop}</button>` : ''}
              </div>
              <div class="ability-card-desc">${(() => {
                const a = Characters.calcArma(c, w.slot);
                return a ? `<strong class="arma-num">${a.ataque >= 0 ? '+' : ''}${a.ataque}</strong> al golpe · <strong class="arma-num">${a.daño}</strong>${a.extra ? ` + ${a.extra}` : ''} · ` : '';
              })()}${w.label} · ${typeLabel}</div>
              ${prop ? `<div class="mastery-reminder">${m.short || ''}</div>` : ''}
            </div>
            <button class="cast-btn" onclick="App.attackWithWeapon('${w.slot}')">Atacar</button>
          </div>
          ${_bloqueMunicion(c, w.slot)}
        </div>`;
      }).join('');
      html += `<div class="section-hd" style="margin-top:14px;">⚔️ Ataques</div><div class="ability-cards-grid">${weaponCards}</div>`;
    }

    // ── HABILIDADES ACTIVABLES (todos los recursos con action o desc) ───────────
    // Los recursos con max>0 TAMBIÉN aparecen como dots en la columna izquierda.
    // Aquí se muestran como tarjetas activables en la derecha para poder usarlos.
    const activables = (c.resources || []).filter(r => r.action || r.desc);
    const isEchoKnight = c.subclase === 'Echo Knight';
    if (activables.length || isEchoKnight) {
      const rechargeLabel = rc => ({ short:'↺ Corto', short1:'↺ Corto (+1)', long:'↺ Largo', dawn:'↺ Amanecer', never:'—' }[rc] || rc || '');

      const abilityCards = activables.map(r => {
        const hasUses = r.max > 0;
        const usable = hasUses && r.current > 0;

        // Recurso que usa slots de otro (ej. Mente Táctica → second-wind)
        const linkedId = r.linksTo || null;
        const linkedRes = linkedId ? (_char.resources || []).find(lr => lr.id === linkedId) : null;
        const linkedUsable = linkedRes ? linkedRes.current > 0 : false;

        // Determinar si el botón es operable y qué acción ejecuta
        const canUse = hasUses ? usable : linkedUsable;
        const onclickAction = hasUses
          ? `App.adjustResource('${r.id}',-1)`
          : linkedId ? `App.adjustResource('${linkedId}',-1)` : '';

        // Label del botón según tipo de habilidad — sin contador, solo la palabra
        const btnLabel = (() => {
          if (!hasUses && linkedRes) return linkedUsable ? 'Usar' : '<span style="font-size:10px;">SW Agotado</span>';
          if (!hasUses) return '<span style="font-size:10px;">↳ SW</span>';
          if (!usable) return '<span style="font-size:10px;">Agotado</span>';
          const id = r.id || '';
          const name = (r.name || '').toLowerCase();
          if (id.includes('echo') || name.includes('echo')) return 'Invocar';
          if (r.action && r.action.toLowerCase().includes('lanzar')) return 'Lanzar';
          return 'Usar';
        })();
        const btnDisabled = !canUse;
        const btnStyle = !canUse ? ' style="opacity:0.45;cursor:default;"' : '';

        return `
        <div class="ability-card${canUse ? '' : ' ability-card--spent'}">
          <div class="ability-card-top">
            <div class="ability-card-info" onclick="App.openAbilityDetail('${r.id}')">
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
                <span class="ability-card-name">${r.name}</span>
                ${r.action ? `<span class="ability-action-tag ${_claseAccion(r.action)}">${_tagDoble(r.action, _accionCorta(r.action))}</span>` : ''}
                ${r.recharge ? `<span class="ability-recharge-tag">${rechargeLabel(r.recharge)}</span>` : ''}
              </div>
              ${r.desc ? `<div class="ability-card-desc">${fmtDesc(r.desc)}</div>` : ''}
            </div>
            <button class="ability-use-btn${btnDisabled ? ' disabled' : ''}"${btnStyle} ${canUse && onclickAction ? `onclick="${onclickAction}"` : 'disabled'}>
              ${btnLabel}
            </button>
          </div>
        </div>`;
      }).join('');

      // Panel del Echo — solo para Echo Knight
      const echoPanel = isEchoKnight ? (() => {
        const echoCA = 14 + Characters.calcProfBonus(Characters.nivelTotal(c));   // el eco tiene CA 14 + BC, no la tuya
        const active = !!c.echoActive;
        return `
        <div class="ability-card${active ? ' echo-active-card' : ''}" style="margin-bottom:8px;">
          <div class="ability-card-top">
            <div class="ability-card-info">
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
                <span class="ability-card-name">👻 Manifest Echo</span>
                <span class="ability-action-tag">Acción bonus</span>
              </div>
              <div class="ability-card-desc">Invocás/descartas una copia fantasmal. Mientras activo: CA ${echoCA} · HP 1 · alcance ${fmtDist('9 m')}.</div>
            </div>
            <button class="ability-use-btn${active ? ' echo-btn-active' : ''}" onclick="App.toggleEcho()">
              ${active ? `Activo<br><span style="font-size:10px;">Descartar</span>` : `Invocar`}
            </button>
          </div>
          ${active ? `
          <div class="echo-panel-stats" style="margin-top:8px;padding-top:6px;border-top:1px solid rgba(160,120,240,0.2);">
            <div class="echo-stat-block"><div class="echo-stat-val">${echoCA}</div><div class="echo-stat-label">CA</div></div>
            <div class="echo-stat-block"><div class="echo-stat-val">1</div><div class="echo-stat-label">HP</div></div>
            <div style="flex:2;padding-left:10px;font-size:10px;color:var(--text-dim);line-height:1.6;">
              Acción bonus → mover ${fmtDist('9 m')}<br>
              Acción bonus → teleportarse al Echo<br>
              Atacar desde su posición
            </div>
          </div>` : ''}
        </div>`;
      })() : '';

      html += `<div class="section-hd" style="margin-top:14px;">⚡ Habilidades</div>${echoPanel}<div class="ability-cards-grid">${abilityCards}</div>`;
    }

    html += `<div class="section-hd" style="margin-top:14px;">✨ Conjuros de Referencia</div>`;

    const byLevel = {};
    keySells.forEach(s => {
      const lv = s.level === 0 ? 'Cantrip' : `Nivel ${s.level}`;
      if (!byLevel[lv]) byLevel[lv] = [];
      byLevel[lv].push(s);
    });

    Object.keys(byLevel).sort().forEach(lv => {
      html += `<div class="spell-group-title">${lv}</div>`;
      byLevel[lv].forEach(sp => {
        const tags = _buildTagsHTML(sp);
        // Determine if castable / has slots
        let castable = true;
        let castLabel = 'Lanzar';
        if (sp.level > 0 && !sp.domain && !sp.mi) {
          let hasSlot = false;
          for (let i = sp.level; i <= 9; i++) {
            const s = _char.spellSlots && _char.spellSlots[i];
            if (s && s.current > 0) { hasSlot = true; break; }
          }
          if (!hasSlot) { castable = false; castLabel = 'Sin slots'; }
        }
        html += `
        <div class="spell-card" onclick="this.querySelector('.spell-desc').classList.toggle('expanded')">
          <div class="spell-info">
            <div class="spell-top">
              <span class="spell-lvl">${sp.level === 0 ? 'C' : sp.level}</span>
              <span class="spell-name" onclick="event.stopPropagation();App.openSpellDetail('${sp.id}')">${_nombreConjuro(sp)}</span>${tags}
            </div>
            <div class="spell-desc">${fmtDesc(sp.desc)}</div>
          </div>
          <button class="cast-btn${castable ? '' : ' cast-btn-disabled'}" onclick="event.stopPropagation();App.castSpell('${sp.id}')" ${castable ? '' : 'disabled'}>${castLabel}</button>
        </div>`;
      });
    });

    // Habilidades — separar clase vs subclase para secciones distintas
    const features = c.features || [];
    const _subNoms = [c.subclase, ...Characters.clasesSecundarias(c).map(x => x.subclass)].filter(Boolean).map(x => x.toLowerCase());
    const isSubclaseFeat = f => f.source && _subNoms.some(x => f.source.toLowerCase().includes(x));
    const classFeats = features.filter(f => !isSubclaseFeat(f));
    const subclassFeats = features.filter(f => isSubclaseFeat(f));

    const _hidden = new Set(c.hiddenFeatures || []);
    const _renderFeatCard = (f) => {
      if (_hidden.has(f.id)) {
        if (!_showingHidden) return '';
        // Mostrar tenue con opción de restaurar individualmente
        return `<div class="feat-card feat-card--hidden-preview" style="opacity:0.45;border-style:dashed;">
          <div class="feat-top">
            <span class="feat-name">${_nmEs(f.name)}</span>
            <button class="feat-hide-btn" title="Restaurar" onclick="event.stopPropagation();App.toggleHideFeature('${f.id}')" style="color:var(--gold);">👁 Restaurar</button>
          </div>
          <div class="feat-source">${f.source || ''}</div>
          <div class="feat-desc">${fmtDesc(f.desc) || ''}</div>
        </div>`;
      }

      // Placeholder de subclase no elegida → mostrar card especial con botón directo
      if (f.id.endsWith('-subclass') && !c.subclase) {
        return `<div class="feat-card feat-card--pending" onclick="App.openSubclaseModal()">
          <div class="feat-top">
            <span class="feat-name">${_nmEs(f.name)}</span>
            <span class="feat-badge feat-active" style="background:rgba(201,151,58,0.2);color:var(--gold);">Pendiente</span>
          </div>
          <div class="feat-source">${f.source}</div>
          <div class="feat-desc" style="color:var(--gold-dim);">Tocá para elegir tu subclase →</div>
        </div>`;
      }

      const badge = f.type === 'passive'
        ? `<span class="feat-badge feat-passive">Pasiva</span>`
        : `<span class="feat-badge feat-active">Activa</span>`;

      // Si la feature tiene una elección asociada, mostrar la opción elegida
      let displayDesc = f.desc;
      let choiceBtn = '';
      const claseCfg = Characters.CHOICES_CONFIG[c.clase] || [];
      const linkedChoice = claseCfg.find(ch => ch.id === f.id || f.id.startsWith(ch.id.replace(/-\d+$/,'')));
      if (linkedChoice && linkedChoice.type === 'pick1') {
        const chosenId = c.choices && c.choices[linkedChoice.id];
        if (chosenId) {
          const opt = linkedChoice.options.find(o => o.id === chosenId);
          if (opt) {
            displayDesc = `<strong style="color:var(--gold-light);">${opt.name}</strong>${opt.desc ? ' — ' + opt.desc : ''}`;
          }
        } else {
          displayDesc = `<em style="color:var(--text-dim);">Sin elegir</em>`;
          choiceBtn = `<button class="btn-choice-inline" onclick="event.stopPropagation();App._promptChoice('${linkedChoice.id}')">Elegir</button>`;
        }
      }
      const hideBtn = `<button class="feat-hide-btn" title="Ocultar" onclick="event.stopPropagation();App.toggleHideFeature('${f.id}')">👁</button>`;
      return `<div class="feat-card" onclick="App.openFeatureDetail('${f.id}')">
        <div class="feat-top"><span class="feat-name">${_nmEs(f.name)}</span>${badge}${choiceBtn}${hideBtn}</div>
        <div class="feat-source">${f.source}</div>
        <div class="feat-desc">${displayDesc}</div>
      </div>`;
    };

    // Bloque de referencia de solo-lectura (feats, rasgos, clase, maniobras,
    // prioridad de slots). Siempre visible al final — un <details> colapsable
    // se cerraba solo en cada re-render de este panel (HP, recursos, etc.
    // reescriben el HTML y el navegador recrea el elemento cerrado).
    html += `<div class="combat-ref-block"><div class="combat-ref-title">📖 Referencia (Feats · Rasgos · Clase · Maniobras)</div>`;

    if (classFeats.length) {
      html += `<div class="section-hd" style="margin-top:16px;">⚡ Habilidades de Clase</div>`;
      classFeats.forEach(f => { html += _renderFeatCard(f); });
    }

    // Habilidades de subclase (sección separada)
    if (subclassFeats.length) {
      html += `<div class="section-hd" style="margin-top:16px;">✦ Habilidades de Subclase <span style="font-size:10px;font-weight:400;color:var(--text-dim);text-transform:none;">${c.subclase}</span></div>`;
      subclassFeats.forEach(f => { html += _renderFeatCard(f); });
    }

    // Battle Master maneuvers — mostrar las elegidas
    if (c.subclase === 'Battle Master' && c.maneuvers && c.maneuvers.length > 0) {
      const allSubs = Characters.SUBCLASES_CONFIG;
      const bmSub = allSubs && allSubs['Battle Master'];
      const allManeuverDefs = (bmSub && bmSub.maneuvers) || [];
      const nivel = c.nivel || 1;
      const diceCount = nivel >= 15 ? 6 : nivel >= 7 ? 5 : 4;
      const diceSide  = nivel >= 18 ? 12 : nivel >= 10 ? 10 : 8;
      html += `<div class="section-hd" style="margin-top:16px;">🗡 Maniobras (d${diceSide} × ${diceCount})</div>`;
      c.maneuvers.forEach(mId => {
        const mDef = allManeuverDefs.find(m => m.id === mId);
        if (!mDef) return;
        html += `<div class="feat-card">
          <div class="feat-top"><span class="feat-name">${_nmEs(mDef.name)}</span><span class="feat-badge feat-active">1 dado</span></div>
          <div class="feat-desc">${fmtDesc(mDef.desc)}</div>
        </div>`;
      });
    }

    // Si es Battle Master pero no tiene maniobras elegidas aún
    if (c.subclase === 'Battle Master' && (!c.maneuvers || c.maneuvers.length === 0)) {
      html += `<div class="section-hd" style="margin-top:16px;">🗡 Maniobras</div>
        <div class="empty-state-mini">
          <div>Elige tus maniobras en Habilidades → Subclase</div>
          <button class="btn btn-gold" style="margin-top:8px;font-size:12px;padding:6px 14px;" onclick="App.openSubclaseModal()">Elegir maniobras</button>
        </div>`;
    }

    // Prioridad de slots
    const prio = c.slotPriority || [];
    if (prio.length > 0) {
      html += `<div class="section-hd" style="margin-top:16px;">🎯 Prioridad de Slots</div>`;
      prio.forEach((p, i) => {
        html += `<div class="prio-item"><span class="prio-num">${i+1}</span><span class="prio-text"><strong>${p.label}</strong><small>${p.note}</small></span></div>`;
      });
    }

    // ── FEATS de referencia ─────────────────────────────────────────────────
    // Mostrar feats del personaje: features con source "Feat ·" o "Raza ·"
    const featFeatures = (c.features || []).filter(f =>
      f.source && (f.source.startsWith('Feat ·') || f.source.startsWith('feat-') ||
      (f.source.startsWith('Trasfondo') && f.id && f.id.startsWith('bg-feat-')))
    );
    // También buscar feats elegidos en ASIs (choices)
    const asiFeats = [];
    if (c.choices) {
      Object.entries(c.choices).forEach(([choiceId, val]) => {
        if (choiceId.startsWith('asi-') && val && val.mode === 'feat' && val.featId) {
          const featDef = Characters.GENERAL_FEATS && Characters.GENERAL_FEATS.find(f => f.id === val.featId);
          // Evitar duplicados con featFeatures
          const alreadyShown = featFeatures.some(f => f.id === val.featId + '-' + choiceId || f.name === (featDef && featDef.name));
          if (featDef && !alreadyShown) {
            asiFeats.push({ ...featDef, source: `ASI · Nivel ${choiceId.replace('asi-','').replace('@',' de ')}` });
          }
        }
      });
    }
    const combatHidden = new Set(c.hiddenFeatures || []);
    const allFeats = [...featFeatures, ...asiFeats];
    if (allFeats.length > 0) {
      html += `<div class="section-hd" style="margin-top:16px;">🏅 Feats</div>`;
      allFeats.forEach(f => {
        const hideId = f.id || f.name;
        if (combatHidden.has(hideId)) {
          if (!_showingHidden) return;
          html += `<div class="feat-card feat-card--hidden-preview" style="opacity:0.45;border-style:dashed;">
            <div class="feat-top">
              <span class="feat-name">${_nmEs(f.name)}</span>
              <span class="feat-badge feat-passive" style="background:rgba(80,60,140,0.25);color:#b8a0e8;border-color:rgba(120,90,200,0.3);">Feat</span>
              <button class="feat-hide-btn" title="Restaurar" onclick="App.toggleHideFeature('${hideId}')" style="color:var(--gold);">👁 Restaurar</button>
            </div>
            <div class="feat-desc">${fmtDesc(f.desc) || ''}</div>
          </div>`;
          return;
        }
        html += `<div class="feat-card">
          <div class="feat-top">
            <span class="feat-name">${_nmEs(f.name)}</span>
            <span class="feat-badge feat-passive" style="background:rgba(80,60,140,0.25);color:#b8a0e8;border-color:rgba(120,90,200,0.3);">Feat</span>
            <button class="feat-hide-btn" title="Ocultar" onclick="App.toggleHideFeature('${hideId}')">👁</button>
          </div>
          <div class="feat-source">${f.source || ''}</div>
          <div class="feat-desc">${fmtDesc(f.desc) || ''}</div>
        </div>`;
      });
    }

    // Rasgos de raza en combate (referencia rápida)
    if (c.raza) {
      const razaCfg = Characters.RAZAS_CONFIG && Characters.RAZAS_CONFIG[c.raza];
      if (razaCfg && razaCfg.traits && razaCfg.traits.length > 0) {
        html += `<div class="section-hd" style="margin-top:16px;">🧬 Rasgos de Raza <span style="font-size:10px;font-weight:400;color:var(--text-dim);text-transform:none;">${c.raza}</span></div>`;
        razaCfg.traits.forEach(t => {
          const parts = t.split(' — ');
          const name = parts[0];
          const desc = fmtDesc(parts.slice(1).join(' — '));
          const hideId = 'raza-' + name.toLowerCase().replace(/[^a-z0-9]/g,'-');
          if (combatHidden.has(hideId)) {
            if (!_showingHidden) return;
            html += `<div class="feat-card feat-card--hidden-preview" style="opacity:0.45;border-style:dashed;">
              <div class="feat-top">
                <span class="feat-name">${name}</span>
                <button class="feat-hide-btn" title="Restaurar" onclick="App.toggleHideFeature('${hideId}')" style="color:var(--gold);">👁 Restaurar</button>
              </div>
              ${desc ? `<div class="feat-desc">${desc}</div>` : ''}
            </div>`;
            return;
          }
          html += `<div class="feat-card">
            <div class="feat-top">
              <span class="feat-name">${name}</span>
              <button class="feat-hide-btn" title="Ocultar" onclick="App.toggleHideFeature('${hideId}')">👁</button>
            </div>
            ${desc ? `<div class="feat-desc">${desc}</div>` : ''}
          </div>`;
        });
      }
    }

    // Botón "Mostrar ocultos" si hay features escondidas
    const totalHidden = (c.hiddenFeatures || []).length;
    if (totalHidden > 0) {
      const showingLabel = _showingHidden
        ? `🙈 Ocultar ocultos (${totalHidden})`
        : `👁 Ver ocultos (${totalHidden})`;
      html += `<button class="feat-show-hidden-btn" onclick="App.toggleShowHidden()">${showingLabel}</button>`;
    }

    html += `</div>`;

    /* Maestrías de arma al final: es una configuración que se toca poco,
       no algo que se consulte en cada turno. El recordatorio de qué hace
       cada una vive en la tarjeta del ataque, que sí está arriba. */
    html += _renderMasteriesHTML(c);

    // Tips de combate
    const tips = c.combatTips || [];
    if (tips.length > 0) {
      html += `<div style="margin-top:14px;">`;
      tips.forEach(t => {
        html += `<div class="note-block">${t.text}</div>`;
      });
      html += `</div>`;
    }

    colDer.innerHTML = html;
    _renderTurnTracker();
    _renderInitTracker();
    } catch(e) {
      console.error('[_renderCombateDer] Error:', e);
      const colDer = document.getElementById('col-combate-der');
      if (colDer) colDer.innerHTML = `<div style="color:red;padding:12px;font-size:11px;">Error render: ${e.message}</div>`;
    }
  }

  /* Chips de un conjuro. Cada chip lleva versión larga y corta: en
     ventanas angostas (iPad a media pantalla) el CSS muestra la corta
     (A, AA, R, C, "18m", solo los dados) para que no pisen el botón. */
  function _tagDoble(largo, corto) {
    return corto && corto !== largo
      ? `<span class="t-full">${largo}</span><span class="t-short">${corto}</span>`
      : largo;
  }

  function _tiempoLanzamiento(ct) {
    const t = String(ct || '').trim();
    if (!t) return null;
    if (/bonus|adicional/i.test(t)) return { largo: 'Bonus', corto: 'AA', tipo: 'aa', bonus: true };
    if (/^reacci[óo]n/i.test(t))    return { largo: 'Reac',  corto: 'R',  tipo: 'r' };
    if (/^(1\s+)?acci[óo]n$/i.test(t)) return { largo: 'Acc', corto: 'A', tipo: 'a' };
    return { largo: t, corto: t.replace(/minutos?/i, 'min').replace(/horas?/i, 'h'), tipo: 'otro' };
  }

  // "Acción adicional" → AA, "Lanzar · Acción" → A, "Reacción" → R.
  function _accionCorta(accion) {
    const t = String(accion || '');
    if (/adicional|bonus/i.test(t)) return 'AA';
    if (/reacci[óo]n/i.test(t)) return 'R';
    if (/acci[óo]n/i.test(t)) return 'A';
    return t;
  }

  function _claseAccion(accion) {
    const c = _accionCorta(accion);
    return { AA: 'act-aa', R: 'act-r', A: 'act-a' }[c] || '';
  }

  function _tituloComp(comp) {
    return 'V verbal · S somático · C componente material' + (comp.material ? `: ${comp.material}${comp.consume ? ', se consume' : ''}` : '');
  }

  function _buildTagsHTML(sp) {
    let tags = '';
    const ct = _tiempoLanzamiento(sp.castTime);
    const rng = sp.range ? fmtDist(sp.range) : '';
    if (ct || rng) {
      // Escritorio: un chip "Acc · 18 m". Ventana angosta: un dato por chip,
      // y la acción con color según su tipo (A / AA / R).
      const largo = [ct && ct.largo, rng].filter(Boolean).join(' · ');
      tags += `<span class="tag tag-quick solo-ancho">${largo}</span>`;
      if (ct) tags += `<span class="tag tag-act act-${ct.tipo} solo-angosto">${ct.corto}</span>`;
      if (rng) tags += `<span class="tag tag-quick solo-angosto">${rng.replace(/(\d)\s+(m|ft)\b/g, '$1$2')}</span>`;
    }
    if (sp.desc) {
      const dmgMatch = sp.desc.match(/(\d+d\d+(?:[+\-]\w+)?)\s*(radiante|necrótico|fuego|frío|rayo|trueno|ácido|veneno|psíquico|fuerza|HP)?/i);
      if (dmgMatch) {
        const pot = _TIPO_DAÑO.test(dmgMatch[0]) ? _bonoPotente(sp) : 0;
        const conTipo = _escalarTruco(sp, dmgMatch[0].trim());
        const soloDados = conTipo === dmgMatch[0].trim() ? dmgMatch[1] : conTipo.match(/\d+d\d+/)[0];
        tags += `<span class="tag tag-quick" style="color:var(--gold-light)"${pot ? ` title="Incluye +${pot} de Potent Spellcasting"` : ''}>${_tagDoble(_sumarADados(conTipo, pot), _sumarADados(soloDados, pot))}</span>`;
      }
    }
    const comp = Characters.componentes(sp);
    if (comp) tags += `<span class="tag tag-quick tag-comp" title="${_tituloComp(comp)}">${comp.corto}</span>`;
    if (sp.concentration) tags += `<span class="tag tag-c">${_tagDoble('Conc', 'C')}</span>`;
    // "Bonus" aparte solo si el tiempo de lanzamiento no lo dice ya.
    if (sp.bonus && !(ct && ct.bonus)) {
      tags += `<span class="tag tag-b solo-ancho">Bonus</span><span class="tag tag-act act-aa solo-angosto">AA</span>`;
    }
    // Dominio: en escritorio va como chip; en ventana angosta el CSS lo
    // oculta y el ◆ queda solo en el nombre (ver _nombreConjuro).
    if (sp.domain) tags += `<span class="tag tag-dom">◆ ${sp.alwaysLabel || 'Dominio'}</span>`;
    // MI / DW: en ventana angosta sobran, el ○ y el ◈ ya van en el nombre.
    if (sp.mi) tags += '<span class="tag tag-mi solo-ancho">MI</span>';
    if (sp.dw) tags += '<span class="tag tag-dw solo-ancho">DW</span>';
    if (sp.ritual) tags += `<span class="tag tag-r">${_tagDoble('Ritual', 'Rit')}</span>`;
    return tags;
  }

  /* Nombre en inglés + español entre paréntesis ("Favored Enemy (Enemigo
     predilecto)"). La tabla es la misma que usan las copias a Roll20. */
  function _nmEs(nombre) {
    const n = String(nombre || '');
    const es = window.Roll20Es ? Roll20Es.nombre(n) : null;
    const base = n.replace(/\s*[◆†○]/g, '').trim();
    if (!es || es === base) return n;
    // "Spellcasting (SAB)" → "Spellcasting (Lanzamiento de conjuros) (SAB)":
    // el sufijo va al final, no dentro del paréntesis del español.
    const suf = base.match(/^(.*?)\s*(\([^)]*\))$/);
    if (suf && es.endsWith(suf[2])) {
      return `${suf[1]}<span class="nm-es"> (${es.slice(0, -suf[2].length).trim()})</span> ${suf[2]}${n.slice(base.length)}`;
    }
    return `${n}<span class="nm-es"> (${es})</span>`;
  }

  /* El nombre de Lursey ya trae el ◆; los del catálogo de clase no. Para
     esos se agrega un ◆ que solo se ve en ventana angosta, donde el chip
     "Dominio" se oculta. En escritorio el nombre queda como estaba. */
  function _nombreConjuro(sp) {
    const nombre = String(sp.name || '');
    if (!sp.domain || /◆/.test(nombre)) return _nmEs(nombre);
    return `${_nmEs(nombre)}<span class="spell-dom" title="Siempre preparado${sp.alwaysLabel ? ' (' + sp.alwaysLabel + ')' : ''}">&nbsp;◆</span>`;
  }

  /* ══════════════════════════════════════════════════════
     TAB CONJUROS
  ══════════════════════════════════════════════════════ */

  // Spell filter state
  let _spellFilter = { tag: 'all', level: null };
  let _spellSearch = '';

  function setSpellFilter(tag, level) {
    _spellFilter = { tag, level: level !== undefined ? level : null };
    _renderConjurosIzq();
    // Update chip active states
    document.querySelectorAll('.sf-chip').forEach(el => {
      const t = el.dataset.tag;
      const l = el.dataset.level !== undefined ? +el.dataset.level : null;
      el.classList.toggle('active', t === tag && (l === null ? level === undefined : l === level));
    });
  }

  function setSpellSearch(val) {
    _spellSearch = val;
    _renderConjurosIzq();
    // Reponer foco y cursor: el re-render por innerHTML destruye el input.
    const input = document.getElementById('spellSearchInput');
    if (input) { input.focus(); input.setSelectionRange(val.length, val.length); }
  }

  function _renderConjurosIzq() {
    const c = _char;
    const prepared = c.preparedToday || [];
    const { tag, level } = _spellFilter;
    const isKnownCasterCtx = Characters.isKnownCaster(c);

    // Catálogo completo de la clase (used for both known and prepare casters)
    const classCatalog = Characters.catalogoDe(c);
    // Para prepare casters: unión de catálogo + spells propios del personaje (de subclase/dominio/raza)
    // Para known casters: catálogo completo solamente
    let sourceSpells;
    if (isKnownCasterCtx) {
      const nombres = new Set(classCatalog.map(s => s.name.toLowerCase()));
      sourceSpells = [...classCatalog, ...(c.spells || []).filter(s => s.linaje && !nombres.has(s.name.toLowerCase()))];
    } else {
      // Prepare caster: catálogo + spells del char que no están en el catálogo (dominio, magia de subclase, etc.)
      // Comparar también por nombre: el mismo conjuro tiene ids distintos según
      // la fuente (ej. 'guidance' en la ficha vs 'guidance-c' en el catálogo),
      // y mirar solo el id lo mostraba dos veces en la lista.
      const normName = n => (n || '').toLowerCase().replace(/[^a-z0-9áéíóúñ]/g, '');
      const catalogIds   = new Set(classCatalog.map(s => s.id));
      const catalogNames = new Set(classCatalog.map(s => normName(s.name)));
      const extraSpells = (c.spells || []).filter(s =>
        !catalogIds.has(s.id) && !catalogNames.has(normName(s.name))
      );
      sourceSpells = classCatalog.length > 0
        ? [...classCatalog, ...extraSpells]
        : (c.spells || []);
    }

    const knownIds = new Set((c.spells || []).map(s => s.id));
    // Índice por nombre normalizado: permite reconocer el conjuro del personaje
    // aunque la tarjeta venga del catálogo con otro id ('guidance' vs 'guidance-c').
    const _normSpellName = n => (n || '').toLowerCase().replace(/[^a-z0-9áéíóúñ]/g, '');
    const charSpellByName = new Map((c.spells || []).map(s => [_normSpellName(s.name), s]));
    const findCharSpell = sp =>
      (c.spells || []).find(s => s.id === sp.id) || charSpellByName.get(_normSpellName(sp.name));

    // Build filter chips from sourceSpells levels
    // Solo los niveles que el personaje puede lanzar: el catálogo de clase llega
    // hasta nivel 9, pero ofrecer "Nvl 6" a un Clérigo nv6 (que llega a 3) es
    // un filtro que nunca devuelve nada.
    const maxLvlAccesible = Characters.getMaxSpellLevel
      ? Characters.maxNivelConjuro(c)
      : 9;
    const levels = [...new Set(
      sourceSpells.filter(s => s.level > 0 && s.level <= maxLvlAccesible).map(s => s.level)
    )].sort((a,b)=>a-b);

    const subLabel = isKnownCasterCtx
      ? 'Toca ★ para agregar/quitar de conocidos'
      : 'Toca para preparar/despreparar';

    let htmlIzq = `
    <div class="section-hd" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
      <span>Todos los Conjuros</span>
      <span style="font-size:10px;color:var(--text-dim);font-family:'Crimson Pro',serif;font-style:italic;text-transform:none;letter-spacing:0;">${subLabel}</span>
    </div>
    <input type="text" class="spell-search-input" id="spellSearchInput"
           placeholder="🔍 Buscar conjuro..." value="${_spellSearch.replace(/"/g,'&quot;')}"
           oninput="App.setSpellSearch(this.value)">
    <div class="sf-bar">
      <button class="sf-chip${tag==='all'?' active':''}" data-tag="all" onclick="App.setSpellFilter('all')">Todos</button>
      ${isKnownCasterCtx ? `<button class="sf-chip${tag==='known'?' active':''}" data-tag="known" onclick="App.setSpellFilter('known')">Conocidos</button>` : `<button class="sf-chip${tag==='prep'?' active':''}" data-tag="prep" onclick="App.setSpellFilter('prep')">Preparados</button>`}
      <button class="sf-chip${tag==='conc'?' active':''}" data-tag="conc" onclick="App.setSpellFilter('conc')">Conc</button>
      <button class="sf-chip${tag==='bonus'?' active':''}" data-tag="bonus" onclick="App.setSpellFilter('bonus')">Bonus</button>
      ${(c.spells || []).some(s => s.mi || s.dw) ? `<button class="sf-chip${tag==='mi'?' active':''}" data-tag="mi" onclick="App.setSpellFilter('mi')">○ Extra</button>` : ''}
      ${levels.map(l => `<button class="sf-chip sf-lvl${tag==='lvl'&&level===l?' active':''}" data-tag="lvl" data-level="${l}" onclick="App.setSpellFilter('lvl',${l})">Nvl ${l}</button>`).join('')}
    </div>`;

    // Apply filter
    let spells = sourceSpells;
    if (tag === 'known')  spells = spells.filter(s => knownIds.has(s.id));
    else if (tag === 'prep')   spells = spells.filter(s => s.level === 0 || s.domain || s.mi || prepared.includes(s.id));
    else if (tag === 'conc')   spells = spells.filter(s => s.concentration);
    else if (tag === 'bonus')  spells = spells.filter(s => s.bonus);
    // Los de Magic Initiate se pierden entre los de la clase: con 66 conjuros
    // en la lista, el de nivel 1 quedaba en la posición 17.
    else if (tag === 'mi')     spells = spells.filter(s => s.mi || s.dw);
    else if (tag === 'lvl')    spells = spells.filter(s => s.level === level);

    // Buscador: con 45+ conjuros, encontrar uno requería scrollear 13 pantallas.
    // Busca en nombre y descripción (ej. "radiante" trae todo lo que hace ese daño).
    if (_spellSearch.trim()) {
      const q = _spellSearch.trim().toLowerCase();
      spells = spells.filter(s =>
        `${s.name} ${s.desc || ''} ${s.damage || ''}`.toLowerCase().includes(q)
      );
    }

    const byLevel = {};
    spells.forEach(s => {
      if (!byLevel[s.level]) byLevel[s.level] = [];
      byLevel[s.level].push(s);
    });

    if (spells.length === 0) {
      htmlIzq += `<div style="padding:20px 0;color:var(--text-dim);font-style:italic;font-size:13px;">Sin conjuros con ese filtro.</div>`;
    } else {
      // Para el título de cantrips: mostrar conteo real vs máximo
      const maxC   = Characters.getCantripsKnown(c);
      const totalC = (c.spells || []).filter(s => s.level === 0).length;
      const freeSubC  = (c.spells || []).filter(s => s.level === 0 && s.cantrip_subclass).length;
      const freeRaceC = (c.spells || []).filter(s => s.level === 0 && s.cantrip_racial).length;
      const freeC  = freeSubC + freeRaceC;
      const paidC  = totalC - freeC;
      const freeLabel = [freeSubC > 0 ? `+${freeSubC} subclase` : '', freeRaceC > 0 ? `+${freeRaceC} gratis` : ''].filter(Boolean).join(', ');
      const cantripLabel = maxC !== null
        ? `Cantrips — ${paidC}/${maxC}${freeLabel ? ` (${freeLabel})` : ''}`
        : `Cantrips — ${totalC}`;

      Object.keys(byLevel).sort((a,b) => +a - +b).forEach(lv => {
        const label = +lv === 0 ? cantripLabel : `Nivel ${lv}`;
        htmlIzq += `<div class="spell-group-title">${label}</div>`;
        byLevel[lv].forEach(sp => {
          const isCantrip  = sp.level === 0;
          // Buscar versión del hechizo en char.spells (puede tener cantrip_racial/subclass).
          // Por id o por nombre: el catálogo usa ids distintos para el mismo conjuro.
          const knownVersion = findCharSpell(sp);
          // Las marcas del personaje mandan sobre las del catálogo: un conjuro de
          // dominio (ej. Sanctuary para Dominio de la Paz) figura como normal en
          // el catálogo de clase, y sin esto no se veía marcado en la lista.
          const isDomain   = (knownVersion && knownVersion.domain) || sp.domain;
          const isMI       = (knownVersion && knownVersion.mi) || sp.mi;
          const isKnown    = knownIds.has(sp.id) || !!knownVersion;
          const isPrepared = prepared.includes(sp.id)
                          || (knownVersion && prepared.includes(knownVersion.id))
                          || isDomain || isMI || isCantrip;
          // Tags (◆ dominio, † MI, conc...) desde la versión del personaje si
          // existe: el catálogo no sabe que es de dominio para esta subclase.
          const tags = _buildTagsHTML(knownVersion || sp);
          // Los botones deben actuar sobre el id que tiene el personaje, no el
          // del catálogo: si no, quitar/preparar no encuentra su conjuro.
          const actionId = (knownVersion && knownVersion.id) || sp.id;
          let checkClass, checkClick, checkCursor, checkTitle;
          if (isCantrip) {
            const isFree = (knownVersion && (knownVersion.cantrip_subclass || knownVersion.cantrip_racial))
                        || sp.cantrip_subclass || sp.cantrip_racial;
            checkClass  = isFree ? 'domain' : (isKnown ? 'cantrip' : '');
            checkClick  = isFree ? '' : (isKnown
              ? `onclick="App.removeKnownSpell('${actionId}')"`
              : `onclick="App.addKnownSpell('${actionId}')"`);
            checkCursor = isFree ? '' : 'cursor:pointer;';
            checkTitle  = isFree ? 'Cantrip gratuito (raza/subclase)' : (isKnown ? 'Quitar cantrip' : 'Agregar cantrip');
          } else if (isDomain || isMI) {
            checkClass  = 'domain';
            checkClick  = '';
            checkCursor = '';
            checkTitle  = '';
          } else if (isKnownCasterCtx) {
            // Known caster: ★ marcado si está en conocidos, click = toggle agregar/quitar
            checkClass  = isKnown ? 'known-always' : '';
            checkClick  = isKnown
              ? `onclick="App.removeKnownSpell('${actionId}')"`
              : `onclick="App.addKnownSpell('${actionId}')"`;
            checkCursor = 'cursor:pointer;';
            checkTitle  = isKnown ? 'Quitar de conocidos' : 'Agregar a conocidos';
          } else {
            checkClass  = isPrepared ? 'checked' : '';
            checkClick  = `onclick="App.toggleSpellPrepared('${actionId}')"`;
            checkCursor = 'cursor:pointer;';
            checkTitle  = isPrepared ? 'Despreparar' : 'Preparar';
          }

          htmlIzq += `
          <div class="spell-card">
            <div class="spell-checkbox ${checkClass}" id="spchk-${actionId}" ${checkClick} style="${checkCursor}" title="${checkTitle}"></div>
            <div class="spell-info" onclick="App.openSpellDetail('${actionId}')" style="cursor:pointer;">
              <div class="spell-top">
                <span class="spell-lvl">${sp.level === 0 ? 'C' : sp.level}</span>
                <span class="spell-name">${_nombreConjuro(knownVersion || sp)}</span>${tags}
              </div>
              <div class="spell-desc">${fmtDesc(sp.desc)}</div>
            </div>
          </div>`;
        });
      });
    }

    document.getElementById('col-conjuros-izq').innerHTML = htmlIzq;
  }

  function _renderConjurosTab() {
    const c = _char;
    const cfg = Characters.CLASES_CONFIG[c.clase];

    // Empty state para clases sin magia (Bárbaro, Guerrero base, Pícaro base, Monje)
    // Con conjuros propios (linaje de elfo, Arcane Trickster…) sí se muestran
    if ((!cfg || cfg.slotTable === null) && !(c.spells || []).length) {
      const noMagicMsg = {
        'Bárbaro':  'El Bárbaro no tiene magia. Sus recursos (Rage, etc.) aparecen en el tab Combate.',
        'Guerrero': 'El Guerrero base no tiene conjuros. Si eres Eldritch Knight, agrega la subclase en Habilidades para desbloquear magia.',
        'Pícaro':   'El Pícaro base no tiene conjuros. Si eres Arcane Trickster, agrega la subclase en Habilidades para desbloquear magia.',
        'Monje':    'El Monje no usa slots de conjuro. Sus puntos de Ki aparecen en el tab Combate.',
      };
      const msg = noMagicMsg[c.clase] || `${c.clase} no tiene conjuros en este nivel.`;
      const emptyHtml = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 20px;gap:12px;color:var(--text-dim);text-align:center;">
          <div style="font-size:36px;opacity:0.4;">⚔️</div>
          <div style="font-family:'Cinzel',serif;font-size:13px;letter-spacing:2px;text-transform:uppercase;color:var(--text-mid);">Sin magia arcana</div>
          <div style="font-size:13px;line-height:1.5;max-width:280px;">${msg}</div>
        </div>`;
      document.getElementById('col-conjuros-izq').innerHTML = emptyHtml;
      document.getElementById('col-conjuros-der').innerHTML = '';
      return;
    }

    const isKnown   = Characters.isKnownCaster(c);
    const prepared  = c.preparedToday || [];
    const spellsMax = Characters.getPreparedMax(c);   // para known: spellsKnown[nivel-1]; para prepare: mod+nivel

    // Para known casters: contamos cuántos conjuros nv1+ tiene actualmente vs cuántos puede conocer
    const knownCount    = isKnown
      ? (c.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi).length
      : null;
    // preparedCount: para known casters mostramos conocidos/máximo; para prepare: preparados/máximo
    const preparedCount = isKnown ? knownCount
      : (c.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi && prepared.includes(s.id)).length;
    const knownOver     = isKnown && knownCount > spellsMax;

    // Cantrips: los de subclase o raza no cuentan contra el límite
    const cantripsKnown = Characters.getCantripsKnown(c);
    const allCantrips   = (c.spells || []).filter(s => s.level === 0);
    const freeCantrips  = allCantrips.filter(s => s.cantrip_subclass || s.cantrip_racial);
    const paidCantrips  = allCantrips.filter(s => !s.cantrip_subclass && !s.cantrip_racial);
    const cantripsCount = paidCantrips.length;

    // Aviso para half-casters en nivel 1 (sin slots aún)
    const totalSlots = Object.values(c.spellSlots || {}).reduce((s, v) => s + (v.max || 0), 0);
    const _noSlotsYet = totalSlots === 0 && cfg && cfg.slotTable === 'half' && c.nivel < 2;

    _renderConjurosIzq();

    // Columna derecha: etiqueta adaptada por tipo de caster
    const headerLabel    = isKnown ? 'Conjuros conocidos' : 'Preparados hoy';
    const headerSubLabel = isKnown
      ? `<span style="font-size:10px;color:var(--text-dim);display:block;margin-top:2px;">Todos siempre disponibles</span>`
      : '';

    let htmlDer = `
    <div class="spells-prepared-header">
      <span class="prepared-label">${headerLabel}${headerSubLabel}</span>
      <span class="prepared-count" id="preparedCount" style="${knownOver ? 'color:#e07070;' : ''}">${preparedCount}</span>
      <span class="prepared-max"> / ${spellsMax}${knownOver ? ' <span style="font-size:10px;color:#e07070;">⚠ excede</span>' : ''}</span>
      ${isKnown ? `<button onclick="App.clearAllKnownSpells()" style="margin-left:auto;font-size:10px;padding:3px 8px;background:var(--surface2);border:1px solid var(--border);border-radius:4px;color:var(--text-dim);cursor:pointer;" title="Limpiar todos los conjuros conocidos">🗑 Limpiar</button>` : ''}
    </div>`;

    // Cantrips conocidos — sección con contador y lista de cantrips
    if (cantripsKnown !== null || (cfg && cfg.slotTable !== null)) {
      const over = cantripsKnown !== null && cantripsCount > cantripsKnown;
      const freeSubCantrips  = freeCantrips.filter(s => s.cantrip_subclass);
      const freeRaceCantrips = freeCantrips.filter(s => s.cantrip_racial);
      const freeLbl = [freeSubCantrips.length > 0 ? `+${freeSubCantrips.length} subclase` : '', freeRaceCantrips.length > 0 ? `+${freeRaceCantrips.length} gratis` : ''].filter(Boolean).join(', ');
      const countText = cantripsKnown !== null
        ? `${cantripsCount} / ${cantripsKnown}${freeLbl ? ` (${freeLbl})` : ''}`
        : `${allCantrips.length}`;
      htmlDer += `
    <div style="padding:6px 0 4px;border-bottom:1px solid var(--border);margin-bottom:6px;">
      <span style="font-size:12px;color:var(--text-dim);">
        Cantrips: <strong style="color:${over ? '#e07070' : 'var(--text)'}">${countText}</strong>
        ${over ? '<span style="color:#e07070;margin-left:4px;">⚠ excede el máximo</span>' : ''}
      </span>
    </div>`;
      // Listar cantrips como mini-cards
      if (allCantrips.length > 0) {
        allCantrips.forEach(sp => {
          const isRacial  = sp.cantrip_racial;
          const isSubcls  = sp.cantrip_subclass;
          const isFree    = isRacial || isSubcls;
          const badgeHtml = isRacial
            ? `<span style="font-size:10px;background:rgba(80,160,220,0.2);color:var(--gratis,#60a8d8);border:1px solid rgba(80,160,220,0.35);border-radius:3px;padding:1px 4px;margin-left:4px;">🔒 gratis</span>`
            : isSubcls
              ? `<span style="font-size:10px;background:rgba(201,151,58,0.2);color:var(--gold);border:1px solid var(--gold-dim);border-radius:3px;padding:1px 4px;margin-left:4px;">◆ subclase</span>`
              : '';
          const toggleBtn = !isFree
            ? `<button onclick="App.toggleCantripRacial('${sp.id}')" style="font-size:10px;padding:1px 5px;background:rgba(80,160,220,0.12);border:1px solid rgba(80,160,220,0.3);border-radius:3px;color:var(--gratis,#60a8d8);cursor:pointer;white-space:nowrap;" title="Marcar como cantrip gratuito de raza o feat de origen (no cuenta al límite)">+ gratis</button>`
            : isRacial
              ? `<button onclick="App.toggleCantripRacial('${sp.id}')" style="font-size:10px;padding:1px 5px;background:rgba(80,160,220,0.2);border:1px solid rgba(80,160,220,0.4);border-radius:3px;color:var(--gratis,#60a8d8);cursor:pointer;" title="Quitar marca de gratuito">✕ gratis</button>`
              : '';
          htmlDer += `
          <div class="spell-card" style="padding:4px 6px;margin-bottom:3px;">
            <div class="spell-checkbox ${isFree ? 'domain' : 'cantrip'}" ${!isFree ? `onclick="App.removeKnownSpell('${sp.id}')" style="cursor:pointer;" title="Quitar cantrip"` : 'title="Cantrip gratuito"'}></div>
            <div class="spell-info" style="flex:1;min-width:0;">
              <div class="spell-top" style="flex-wrap:wrap;gap:3px;">
                <span class="spell-lvl">C</span>
                <span class="spell-name" style="font-size:12px;">${sp.name}</span>
                ${badgeHtml}
                <span style="margin-left:auto;">${toggleBtn}</span>
              </div>
            </div>
          </div>`;
        });
      }
      htmlDer += `<div style="margin-bottom:8px;"></div>`;
    }

    const domainLabel = (c.spells || []).some(s => s.linaje && s.level > 0) ? 'Siempre preparados' : {
      'Clérigo': 'Dominio — siempre preparados',
      'Paladín': 'Juramento — siempre preparados',
      'Explorador': 'Siempre preparados',
    }[c.clase] || 'Subclase — siempre preparados';
    htmlDer += `<div class="section-hd">${domainLabel}</div>`;

    const domainSpells = (c.spells || []).filter(s => s.domain && s.level > 0);
    domainSpells.forEach(sp => {
      htmlDer += `
      <div class="spell-card">
        <div class="spell-checkbox domain"></div>
        <div class="spell-info" onclick="App.openSpellDetail('${sp.id}')" style="cursor:pointer;">
          <div class="spell-top">
            <span class="spell-lvl">${sp.level}</span>
            <span class="spell-name">${_nombreConjuro(sp)}</span>${_buildTagsHTML(sp)}
          </div>
          <div class="spell-desc">${sp.desc}</div>
        </div>
      </div>`;
    });

    if (isKnown) {
      // Known casters: lista de todos los conjuros nv1+ conocidos, siempre activos
      // El checkbox ★ actúa como "quitar de conocidos" al hacer click
      const knownList = (c.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi);
      const sectionTitle = knownOver
        ? `Conjuros conocidos <span style="color:#e07070;font-size:11px;font-family:sans-serif;font-weight:400;">— tienes ${knownCount}, máximo ${spellsMax} · click ★ para quitar</span>`
        : `Conjuros conocidos <span style="font-size:11px;color:var(--text-dim);font-family:sans-serif;font-weight:400;">— click ★ para quitar</span>`;
      htmlDer += `<div class="section-hd" style="margin-top:14px;">${sectionTitle}</div>`;
      if (knownList.length === 0) {
        htmlDer += `<div style="font-size:13px;color:var(--text-dim);font-style:italic;padding:8px 0;">Aún no tienes conjuros. Agrupalos desde la lista de la izquierda.</div>`;
      } else {
        knownList.forEach(sp => {
          htmlDer += `
          <div class="spell-card">
            <div class="spell-checkbox known-always" onclick="App.removeKnownSpell('${sp.id}')" style="cursor:pointer;" title="Quitar de conocidos"></div>
            <div class="spell-info" onclick="App.openSpellDetail('${sp.id}')" style="cursor:pointer;">
              <div class="spell-top">
                <span class="spell-lvl">${sp.level}</span>
                <span class="spell-name">${_nombreConjuro(sp)}</span>${_buildTagsHTML(sp)}
              </div>
              <div class="spell-desc">${fmtDesc(sp.desc)}</div>
            </div>
          </div>`;
        });
      }
      const castStat  = c.spellcastingStat || 'car';
      const castMod   = Characters.calcMod(c.stats[castStat]);
      const profBonus = Characters.calcProfBonus(Characters.nivelTotal(c));
      const attackStr = (profBonus + castMod) >= 0 ? `+${profBonus + castMod}` : `${profBonus + castMod}`;
      htmlDer += `
      <div class="note-block" style="margin-top:12px;">
        <strong>Conocés:</strong> ${knownCount} / ${spellsMax} conjuros (tabla Nivel ${c.nivel})<br>
        <span style="font-size:11px;color:var(--text-dim);">CD: ${8 + profBonus + castMod} · Ataque: ${attackStr}</span>
      </div>`;
    } else {
      // Prepare casters: lista de preparados hoy
      htmlDer += `<div class="section-hd" style="margin-top:14px;">Preparados — canjeables en descanso largo</div>`;
      const preparedList = (c.spells || []).filter(s =>
        s.level > 0 && !s.domain && !s.mi && prepared.includes(s.id)
      );
      if (preparedList.length === 0) {
        htmlDer += `<div style="font-size:13px;color:var(--text-dim);font-style:italic;padding:8px 0;">Toca los conjuros de la izquierda para marcarlos como preparados.</div>`;
      } else {
        preparedList.forEach(sp => {
          htmlDer += `
          <div class="spell-card">
            <div class="spell-checkbox checked" onclick="App.toggleSpellPrepared('${sp.id}')" style="cursor:pointer;"></div>
            <div class="spell-info" onclick="App.openSpellDetail('${sp.id}')" style="cursor:pointer;">
              <div class="spell-top">
                <span class="spell-lvl">${sp.level}</span>
                <span class="spell-name">${_nombreConjuro(sp)}</span>${_buildTagsHTML(sp)}
              </div>
              <div class="spell-desc">${fmtDesc(sp.desc)}</div>
            </div>
          </div>`;
        });
      }

      if (_noSlotsYet) {
        htmlDer += `
        <div class="note-block" style="margin-top:12px;border-color:rgba(201,151,58,0.4);background:rgba(201,151,58,0.07);">
          <strong style="color:var(--gold);">⚠ Nivel 1 — sin slots aún</strong><br>
          <span style="font-size:11px;color:var(--text-mid);">
            ${c.clase === 'Explorador' ? 'El Explorador' : 'El Paladín'} es un <em>half-caster</em>:
            obtiene sus primeros slots de conjuro al <strong>nivel 2</strong>.
          </span>
        </div>`;
      } else {
        const castStat     = c.spellcastingStat || 'sab';
        const castStatName = (Characters.STAT_NAMES[castStat] || castStat.toUpperCase());
        const castMod      = Characters.calcMod(c.stats[castStat]);
        htmlDer += `
        <div class="note-block" style="margin-top:12px;">
          <strong>Máx preparados:</strong> ${spellsMax} = ${castStatName} mod (${castMod >= 0 ? '+' : ''}${castMod}) + Nvl (${c.nivel})
        </div>`;
      }
    }

    document.getElementById('col-conjuros-der').innerHTML = htmlDer;
  }

  /* ══════════════════════════════════════════════════════
     TAB EQUIPO
  ══════════════════════════════════════════════════════ */

  // Colores por categoría de ítem
  const ITEM_CAT_COLORS = {
    // Armas
    'Weapon':                   { bg: 'rgba(200,100,60,0.15)',  color: '#d08050', border: 'rgba(200,100,60,0.3)' },
    'Weapon - simple melee':    { bg: 'rgba(200,100,60,0.15)',  color: '#d08050', border: 'rgba(200,100,60,0.3)' },
    'Weapon - martial melee':   { bg: 'rgba(200,60,60,0.15)',   color: '#d05050', border: 'rgba(200,60,60,0.3)' },
    'Weapon - simple ranged':   { bg: 'rgba(180,120,60,0.15)',  color: '#c89050', border: 'rgba(180,120,60,0.3)' },
    'Weapon - martial ranged':  { bg: 'rgba(160,80,40,0.15)',   color: '#c07040', border: 'rgba(160,80,40,0.3)' },
    'Ammo':                     { bg: 'rgba(200,80,80,0.12)',   color: '#d06060', border: 'rgba(200,80,80,0.3)' },
    // Consumibles
    'Potion':                   { bg: 'rgba(80,200,120,0.15)',  color: '#60c878', border: 'rgba(80,200,120,0.3)' },
    'Poison':                   { bg: 'rgba(100,180,60,0.15)',  color: '#80c040', border: 'rgba(100,180,60,0.3)' },
    'Food':                     { bg: 'rgba(200,160,80,0.15)',  color: '#c8a050', border: 'rgba(200,160,80,0.3)' },
    'Spell scroll':              { bg: 'rgba(100,140,220,0.15)', color: '#7090d8', border: 'rgba(100,140,220,0.3)' },
    // Equipo
    'Adventuring gear':         { bg: 'rgba(120,160,210,0.15)', color: '#7aa0d2', border: 'rgba(120,160,210,0.3)' },
    'Tool':                     { bg: 'rgba(140,140,100,0.15)', color: '#a8a870', border: 'rgba(140,140,100,0.3)' },
    'Apparel':                  { bg: 'rgba(180,120,180,0.15)', color: '#c080c0', border: 'rgba(180,120,180,0.3)' },
    'Equipment':                { bg: 'rgba(160,120,200,0.15)', color: '#a078c8', border: 'rgba(160,120,200,0.3)' },
    // Otros
    'Valuable':                 { bg: 'rgba(201,151,58,0.15)',  color: 'var(--gold)', border: 'var(--gold-dim)' },
    'Magic item':               { bg: 'rgba(160,80,220,0.15)',  color: '#b060e0', border: 'rgba(160,80,220,0.3)' },
    'Ítem mágico':              { bg: 'rgba(160,80,220,0.15)',  color: '#b060e0', border: 'rgba(160,80,220,0.3)' },
    'Part':                     { bg: 'rgba(140,120,100,0.15)', color: '#9a8870', border: 'rgba(140,120,100,0.3)' },
    'Other':                    { bg: 'rgba(160,160,160,0.12)', color: '#aaa',    border: 'rgba(160,160,160,0.3)' },
  };

  const ITEM_CAT_LABELS = {
    'Weapon': 'Arma', 'Weapon - simple melee': 'Arma simple', 'Weapon - martial melee': 'Arma marcial',
    'Weapon - simple ranged': 'Arma distancia', 'Weapon - martial ranged': 'Arma marcial dist.',
    'Ammo': 'Munición', 'Potion': 'Poción', 'Poison': 'Veneno', 'Food': 'Comida',
    'Spell scroll': 'Pergamino', 'Adventuring gear': 'Equipo avent.', 'Tool': 'Herramienta',
    'Apparel': 'Indumentaria', 'Equipment': 'Equipamiento', 'Valuable': 'Valioso',
    'Magic item': 'Ítem mágico', 'Ítem mágico': 'Ítem mágico', 'Part': 'Material', 'Other': 'Otro',
  };

  function _itemCatBadge(cat) {
    const c = ITEM_CAT_COLORS[cat] || ITEM_CAT_COLORS['Other'];
    const label = ITEM_CAT_LABELS[cat] || cat;
    return `<span class="item-cat-badge" style="background:${c.bg};color:${c.color};border-color:${c.border};">${label}</span>`;
  }

  // Categorías consideradas "ítem mágico equipable" desde la mochila (muestran botón Equipar)
  const _MAGIC_ITEM_CATS = new Set(['Magic item', 'Ítem mágico']);

  // ── Sistema de slots de equipo ──────────────────────────────────────────
  // Categorías de cuerpo del DMG (un ítem mágico por categoría a la vez,
  // salvo Anillo que permite 2 por regla estándar de D&D). El bonus real
  // depende siempre del ítem, no del slot — son solo organización visual.
  const EQUIP_SLOTS = [
    { key: 'mainHand', label: 'Mano principal',      icon: '⚔️', kinds: ['weapon'],           full: false },
    { key: 'offHand',  label: 'Mano secundaria',     icon: '🛡',  kinds: ['shield','weapon'],  full: false },
    { key: 'armor',    label: 'Armadura de cuerpo',  icon: '🧥', kinds: ['armor'],            full: true  },
    { key: 'head',     label: 'Cabeza',              icon: '🪖', kinds: ['wondrous'],         full: false },
    { key: 'eyes',     label: 'Ojos',                icon: '👁',  kinds: ['wondrous'],         full: false },
    { key: 'neck',     label: 'Amuleto / Cuello',    icon: '📿', kinds: ['wondrous'],         full: false },
    { key: 'cloak',    label: 'Capa / Espalda',      icon: '🧣', kinds: ['wondrous'],         full: false },
    { key: 'hands',    label: 'Manos',               icon: '🧤', kinds: ['wondrous'],         full: false },
    { key: 'belt',     label: 'Cintura',             icon: '🎗',  kinds: ['wondrous'],         full: false },
    { key: 'feet',     label: 'Pies',                icon: '👢', kinds: ['wondrous'],         full: false },
    { key: 'ring',     label: 'Anillo',              icon: '💍', kinds: ['wondrous'],         full: false },
    { key: 'misc',     label: 'Misceláneo mágico',   icon: '✨', kinds: ['wondrous'],         full: true  },
  ];
  const ATTUNABLE_SLOTS = new Set(['head', 'eyes', 'neck', 'cloak', 'hands', 'belt', 'feet', 'ring', 'misc']);
  const WONDROUS_SLOTS = ['head', 'eyes', 'neck', 'cloak', 'hands', 'belt', 'feet', 'ring', 'misc'];

  function _emptyEquipment() {
    return { mainHand: null, offHand: null, armor: null, head: null, eyes: null, neck: null, cloak: null, hands: null, belt: null, feet: null, ring: null, misc: null };
  }

  function _ensureEquipment(c) {
    if (!c.equipment) c.equipment = _emptyEquipment();
    if (!c.statBuffs) c.statBuffs = { ca: [], attack: [], save: [], spellDc: [] };
    return c.equipment;
  }

  function _buffChipsHTML(buffs, onRemove) {
    if (!Array.isArray(buffs) || buffs.length === 0) return '';
    return `<div class="buff-chips">` + buffs.map(b => `
      <span class="buff-chip" title="${(b.source||'').replace(/"/g,'&quot;')}">
        ${b.label != null ? b.label : ((b.value>=0?'+':'')+b.value)}
        <button class="buff-chip-x" onclick="${onRemove(b.id)}">✕</button>
      </span>`).join('') + `</div>`;
  }

  function _slotItemLine(item) {
    if (!item) return '';
    if (item.kind === 'weapon') {
      const bits = [];
      if (item.die && item.die !== '—') bits.push(item.die);
      if (item.bonus) bits.push(item.bonus);
      return bits.join(' · ');
    }
    if (item.kind === 'shield') {
      return `+${item.shield_bonus != null ? item.shield_bonus : 2} CA`;
    }
    if (item.kind === 'armor') {
      return `CA base ${item.base_ca}${item.add_dex ? ' + DES' : ''}`;
    }
    // wondrous: mostrar bonuses no-cero, y si no hay ninguno, las notas libres
    // del ítem (ej. "1CD y 1 SATK") — antes se guardaban pero nunca se pintaban.
    const parts = [];
    if (item.bonuses) {
      Object.entries(item.bonuses).forEach(([k,v]) => {
        if (v) parts.push(`${v>0?'+':''}${v} ${({ ac:'CA', save:'salvaciones', attack:'ataque', damage:'daño', cd:'CD', spellAtk:'ataque conj.' })[k] || k.toUpperCase()}`);
      });
    }
    if (parts.length === 0 && item.notes) return item.notes;
    return parts.join(' · ');
  }

  function _renderEquipSlot(slotDef, item) {
    const isEmpty = !item;
    const fullClass = slotDef.full ? ' equip-slot--full' : '';
    if (isEmpty) {
      return `
      <div class="equip-slot equip-slot--empty${fullClass}" onclick="App.openEquipPicker('${slotDef.key}')">
        <div class="equip-slot-icon">${slotDef.icon}</div>
        <div class="equip-slot-role">${slotDef.label}</div>
        <div class="equip-slot-cta">+ Equipar</div>
      </div>`;
    }
    const attunable = ATTUNABLE_SLOTS.has(slotDef.key);
    let attuneBadge = '';
    if (attunable) {
      if (item.requiresAttunement) {
        attuneBadge = `<button class="equip-attune-badge${item.attuned ? ' equip-attune-badge--on' : ''}"
          onclick="event.stopPropagation();App.toggleAttunement('${slotDef.key}')"
          title="${item.attuned ? 'Sintonizado — tocar para quitar' : 'Necesita sintonía — tocar para sintonizar'}">
          ${item.attuned ? '✦ atunado' : '◇ necesita sintonía'}
        </button>`;
      }
    }
    const line = _slotItemLine(item);
    return `
    <div class="equip-slot equip-slot--filled${fullClass}" onclick="App.openSlotOptions('${slotDef.key}')">
      <button class="equip-slot-add-buff" onclick="event.stopPropagation();App.openBuffModal('slot','${slotDef.key}')" title="Agregar buff">+</button>
      <div class="equip-slot-icon">${slotDef.icon}</div>
      <div class="equip-slot-body">
        <div class="equip-slot-role">${slotDef.label}</div>
        <div class="equip-slot-name">${item.name}</div>
        ${line ? `<div class="equip-slot-line">${line}</div>` : ''}
        ${(m => m ? `<div class="equip-slot-line">🏹 ${m.item ? `${m.item.name} (${m.current})` : `Sin ${m.tipo.label.toLowerCase()}: toca para elegir el ítem`}</div>` : '')(item.kind === 'weapon' && _ammoDeSlot(_char, slotDef.key))}
        ${attuneBadge}
        ${_buffChipsHTML(item.buffs, id => `event.stopPropagation();App.removeSlotBuff('${slotDef.key}','${id}')`)}
      </div>
    </div>`;
  }

  function _renderAttunementBar(equipment) {
    const count = Characters.calcAttunementCount(equipment, _char && _char.consumables);
    const max = Characters.ATTUNEMENT_MAX;
    const dots = Array.from({length: max}, (_,i) =>
      `<span class="attune-dot${i < count ? ' attune-dot--on' : ''}"></span>`).join('');
    return `
    <div class="attunement-bar">
      <span class="attunement-bar-label">Sintonía</span>
      <span class="attunement-bar-dots">${dots}</span>
      <span class="attunement-bar-count">${count}/${max}</span>
    </div>`;
  }

  function _statChipBreakdown(parts) {
    return parts.filter(Boolean).join(' ');
  }

  function _renderStatChips(c) {
    const eq = c.equipment || {};
    const ca = Characters.calcCA(c);
    const atqArma = Characters.calcWeaponAttackBonus(c);
    const cd = Characters.calcCD(c);

    // Desglose CA
    const armor = eq.armor;
    const offHand = eq.offHand;
    const caBreakdownParts = [];
    if (armor) caBreakdownParts.push(`${armor.base_ca} ${armor.name || 'armadura'}`);
    else caBreakdownParts.push('10 base');
    if (armor && armor.add_dex) caBreakdownParts.push(`+DES`);
    if (offHand && offHand.kind === 'shield') caBreakdownParts.push(`+${offHand.shield_bonus||2} escudo`);
    const caItemBuffs = (armor && (armor.buffs||[]).length) || (offHand && (offHand.buffs||[]).length);
    if (caItemBuffs) caBreakdownParts.push('+buffs ítem');
    if ((c.statBuffs && c.statBuffs.ca || []).length) caBreakdownParts.push('+buff');
    if ((c.bonuses && c.bonuses.ca)) caBreakdownParts.push(`+${c.bonuses.ca} manual`);

    const atqBreakdown = atqArma !== null
      ? `${eq.mainHand.name}${(eq.mainHand.buffs||[]).length ? ' +buffs' : ''}`
      : 'Sin arma equipada';

    const cdBreakdown = cd !== null
      ? `${c.spellcastingStat ? c.spellcastingStat.toUpperCase() : ''} + prof${(c.statBuffs && c.statBuffs.spellDc || []).length ? ' +buff' : ''}`
      : 'Sin conjuros';

    const chip = (key, icon, label, value, breakdown, buffs) => `
      <div class="stat-chip-eq">
        <button class="stat-chip-add-buff" onclick="App.openBuffModal('stat','${key}')" title="Agregar buff">+</button>
        <div class="stat-chip-icon">${icon}</div>
        <div class="stat-chip-value">${value}</div>
        <div class="stat-chip-label">${label}</div>
        ${breakdown ? `<div class="stat-chip-breakdown">${breakdown}</div>` : ''}
        ${_buffChipsHTML(buffs, id => `App.removeStatBuff('${key}','${id}')`)}
      </div>`;

    return `
    <div class="stat-chips-eq-row">
      ${chip('ca', '🛡', 'CA Total', ca, _statChipBreakdown(caBreakdownParts), c.statBuffs && c.statBuffs.ca)}
      ${chip('attack', '⚔️', 'Ataque (arma)', atqArma !== null ? ((atqArma>=0?'+':'')+atqArma) : '—', atqBreakdown, c.statBuffs && c.statBuffs.attack)}
      ${chip('spellDc', '✨', 'CD Conjuro', cd !== null ? cd : '—', cdBreakdown, c.statBuffs && c.statBuffs.spellDc)}
    </div>`;
  }

  function _renderEquipoTab() {
    const c = _char;
    _ensureEquipment(c);
    const eq = c.equipment;

    let htmlIzq = `<div class="section-hd">🎒 Ítems</div>

    ${_renderAttunementBar(eq)}

    <div class="equip-slots-grid">
      ${EQUIP_SLOTS.map(s => _renderEquipSlot(s, eq[s.key])).join('')}
    </div>

    ${_renderStatChips(c)}
    `;

    // ── COLUMNA DERECHA: Mochila + Dinero ──
    let htmlDer = _renderMochilaHTML(c);
    htmlDer += `

    <!-- DINERO -->
    ${_renderCurrencyHTML(c)}`;

    document.getElementById('col-equipo-izq').innerHTML = htmlIzq;
    document.getElementById('col-equipo-der').innerHTML = htmlDer;
  }

  // Estado del filtro/búsqueda de mochila (no persiste, es de sesión de UI)
  let _bagSearch = '';
  let _bagCatFilter = '';

  function _renderMochilaHTML(c) {
    const items = c.consumables || [];
    const cats = Array.from(new Set(items.map(i => i.category || 'Other')));

    const q = _bagSearch.trim().toLowerCase();
    const filtered = items.filter((item, i) => {
      item.__idx = i;
      return true;
    }).filter(item => {
      if (_bagCatFilter && (item.category || 'Other') !== _bagCatFilter) return false;
      if (!q) return true;
      const hay = `${item.name} ${item.category||''} ${item.desc||''}`.toLowerCase();
      return hay.includes(q);
    });

    const filterChips = cats.map(cat => `
      <button class="bag-filter-chip${_bagCatFilter === cat ? ' bag-filter-chip--active' : ''}"
        onclick="App.setBagCatFilter('${cat.replace(/'/g,"\\'")}')">${ITEM_CAT_LABELS[cat] || cat}</button>
    `).join('');

    let rows = '';
    if (filtered.length === 0) {
      rows = `<div class="equip-empty">${items.length === 0 ? 'Mochila vacía.' : 'Sin resultados.'}</div>`;
    } else {
      filtered.forEach(item => {
        const i = item.__idx;
        const cat = item.category || 'Other';
        const hasCharges = !!item.charges;
        const isEmpty = item.qty === 0;
        const isContainer = !!item.container;
        const maxQty = item.maxQty || item.qty || 1;
        const emptyClass = isEmpty ? ' item-row--empty' : '';

        let qtyControls;
        if (hasCharges) {
          const cur = item.charges.current || 0;
          const max = item.charges.max || 1;
          const pips = Array.from({length: max}, (_,p) =>
            `<span class="charge-pip${p < cur ? ' charge-pip--on' : ''}"></span>`).join('');
          qtyControls = `
            <div class="charges-mini">
              <span class="charges-pips">${pips}</span>
              <span class="charges-label">${cur}/${max} cargas</span>
              <button class="qty-btn qty-btn--refill" onclick="App.refillCharges(${i})" title="Rellenar cargas">↻ Rellenar</button>
            </div>`;
        } else if (isContainer) {
          qtyControls = `<div class="qty-mini">
               <button class="qty-btn" onclick="App.adjustConsumable(${i},-1)">−</button>
               <span class="qty-val" id="cons-${i}">${item.qty}<span class="qty-max">/${maxQty}</span></span>
               <button class="qty-btn" onclick="App.adjustConsumable(${i},1)" ${item.qty >= maxQty ? 'disabled' : ''}>+</button>
               <button class="qty-btn qty-btn--refill" onclick="App.refillContainer(${i})" title="Rellenar">↺</button>
             </div>`;
        } else {
          qtyControls = `<div class="qty-mini">
               <button class="qty-btn" onclick="App.adjustConsumable(${i},-1)">−</button>
               <span class="qty-val" id="cons-${i}">×${item.qty}</span>
               <button class="qty-btn" onclick="App.adjustConsumable(${i},1)">+</button>
             </div>`;
        }

        rows += `
        <div class="item-row${emptyClass}" id="item-row-${i}">
          <div class="item-row-left">
            <span class="item-name">${item.name}</span>
            <div class="item-row-meta">${_itemCatBadge(cat)}${item.requiresAttunement ? `<button class="equip-attune-badge${item.attuned ? ' equip-attune-badge--on' : ''}"
                onclick="event.stopPropagation();App.toggleAttunementBag(${i})" title="${item.attuned ? 'Sintonizado — tocar para quitar' : 'Necesita sintonía — tocar para sintonizar'}">${item.attuned ? '✦ sintonizado' : '◇ necesita sintonía'}</button>` : ''}${item.desc ? `<span class="item-desc">${item.desc}</span>` : ''}</div>
          </div>
          <div class="item-row-right">
            ${qtyControls}
            <div class="item-actions">
              ${_tipoEquipable(item) ? `<button class="btn-sm" onclick="App.openEquipPicker(null, ${i})" title="Equipar">Equipar</button>` : ''}
              <button class="item-edit" onclick="App.openEditItem(${i})" title="Editar">✎</button>
              <button class="item-del" onclick="App.deleteConsumable(${i})">✕</button>
            </div>
          </div>
        </div>`;
      });
    }

    return `
    <div class="equip-section">
      <div class="rc-header">
        <span class="rc-name">🎒 Mochila</span>
        <button class="btn-sm" onclick="App.openAddItem('bag')">+ Ítem</button>
      </div>
      <input type="text" class="bag-search-input" placeholder="Buscar por nombre o categoría..."
        value="${_bagSearch.replace(/"/g,'&quot;')}" oninput="App.setBagSearch(this.value)">
      ${cats.length > 0 ? `<div class="bag-filter-row">
        <button class="bag-filter-chip${!_bagCatFilter ? ' bag-filter-chip--active' : ''}" onclick="App.setBagCatFilter('')">Todos</button>
        ${filterChips}
      </div>` : ''}
      <div class="bag-items-list">${rows}</div>
    </div>`;
  }

  function setBagSearch(val) {
    _bagSearch = val;
    _renderEquipoTab();
    // Reponer foco y cursor tras el re-render (innerHTML destruye el input)
    const input = document.querySelector('.bag-search-input');
    if (input) { input.focus(); input.setSelectionRange(val.length, val.length); }
  }

  function setBagCatFilter(cat) {
    _bagCatFilter = cat;
    _renderEquipoTab();
  }

  // Todas las denominaciones — GP como unidad de referencia total
  const _COIN_ORDER = ['pp','gp','ep','sp','cp'];
  const _COIN_META  = {
    pp: { color:'#c8b8ff', name:'Platino',  rate:'1 pp = 10 gp' },
    gp: { color:'#c9973a', name:'Oro',      rate:'Unidad base'   },
    ep: { color:'#4ab8c4', name:'Electrum', rate:'2 ep = 1 gp'  },
    sp: { color:'#b0b0b0', name:'Plata',    rate:'10 sp = 1 gp' },
    cp: { color:'#cd7f32', name:'Cobre',    rate:'100 cp = 1 gp'},
  };

  function _totalInGP(cur) {
    return ((cur.pp||0)*10 + (cur.gp||0) + (cur.ep||0)/2 + (cur.sp||0)/10 + (cur.cp||0)/100);
  }

  function _renderCurrencyHTML(c) {
    const cur = c.currency || {};
    const totalGP = _totalInGP(cur);
    const totalStr = Number.isInteger(totalGP) ? totalGP.toLocaleString() : totalGP.toFixed(2);

    const coins = _COIN_ORDER.map(coin => {
      const m   = _COIN_META[coin];
      const val = cur[coin] || 0;
      return `
      <div class="currency-card" style="border-color:${m.color}33;">
        <div class="currency-card-top" style="background:${m.color}18;">
          <span class="currency-card-amount" style="color:var(--moneda-${coin},${m.color});">${val}</span>
          <span class="currency-card-name" style="color:var(--moneda-${coin},${m.color});">${m.name}</span>
          <span class="currency-card-rate">${m.rate}</span>
        </div>
        <div class="currency-card-btns">
          <input type="number" class="currency-card-input" placeholder="+/−" id="coinInput_${coin}"
                 onkeydown="if(event.key==='Enter'){App.addCoin('${coin}',0,this);}" onclick="this.select()">
          <button class="currency-btn-add" onclick="App.addCoin('${coin}',1,document.getElementById('coinInput_${coin}'))">+</button>
          <button class="currency-btn-sub" onclick="App.addCoin('${coin}',-1,document.getElementById('coinInput_${coin}'))">−</button>
        </div>
      </div>`;
    }).join('');

    return `
    <div class="equip-section">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <span class="rc-name">💰 Dinero</span>
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-size:11px;color:var(--text-dim);">Total: <strong style="color:var(--gold);">${totalStr} gp</strong></span>
          <button class="btn-sm" onclick="App.consolidateCurrency()" title="Convierte todo a Oro">⇅ Todo a GP</button>
        </div>
      </div>
      <div class="currency-cards-grid">${coins}</div>
    </div>`;
  }

  // sign=0 → leer el signo del valor del input (+5 suma, -5 resta, 5 usa sign externo)
  // sign=1 → forzar suma  (botón +)
  // sign=-1 → forzar resta (botón −)
  function addCoin(coin, sign, inputEl) {
    const raw = parseInt(inputEl?.value);
    if (isNaN(raw) || raw === 0) return;
    let delta;
    if (sign === 0) {
      // Enter: el signo lo da el valor mismo (+5 → +5, -5 → -5, 5 → +5)
      delta = raw;
    } else {
      // Botón + o −: usa el valor absoluto y aplica el signo del botón
      delta = sign * Math.abs(raw);
    }
    _char.currency[coin] = Math.max(0, (_char.currency[coin] || 0) + delta);
    if (inputEl) inputEl.value = '';
    _saveChar();
    _renderEquipoTab();
  }

  function consolidateCurrency() {
    const cur = _char.currency || {};
    // Todo a CP → redistribuir en gp/sp/cp (sin PP ni EP)
    let totalCP = (cur.pp||0)*1000 + (cur.gp||0)*100 + (cur.ep||0)*50 + (cur.sp||0)*10 + (cur.cp||0);
    const gp = Math.floor(totalCP / 100); totalCP -= gp * 100;
    const sp = Math.floor(totalCP / 10);  totalCP -= sp * 10;
    const cp = totalCP;
    _char.currency = { pp:0, gp, ep:0, sp, cp };
    _saveChar();
    _renderEquipoTab();
  }

  /* ══════════════════════════════════════════════════════
     TAB HABILIDADES
  ══════════════════════════════════════════════════════ */

  // Sidebar fijo: Stats + Saving Throws + Skills. Vive fuera de las tabs y se
  // renderiza una sola vez por personaje (no en cada switchTab) — ver
  // App.init/reloadChar/switchChar. Mismos componentes visuales de siempre
  // (stat-block, save-row con ★, skill-row con ★/✦) para no perder la estética.
  function _renderStatsSidebar() {
    const c = _char;
    if (!c) return;
    // En modo clásico, Stats/Saves/Skills viven dentro de la tab Habilidades
    // (col-hab-izq) como antes. En modo sidebar: Stats van en la franja
    // horizontal (statsStripBar, ancho del área derecha, debajo de las tabs);
    // Skills y Saves se quedan en el sidebar fijo (statsSidebar), Skills primero.
    const isClassic = document.documentElement.getAttribute('data-layout') === 'classic';
    const el = document.getElementById(isClassic ? 'col-hab-izq' : 'statsSidebar');
    const stripEl = document.getElementById('statsStripBar');
    if (!el) return;

    const STATS = ['for','des','con','int','sab','car'];
    const STAT_LABELS = { for:'FUE',des:'DES',con:'CON',int:'INT',sab:'SAB',car:'CAR' };

    let statsHtml = `
    <div class="section-hd" style="display:flex;justify-content:space-between;align-items:center;">
      <span>${isClassic ? '🎲 Habilidades' : '🎲 Estadísticas'}</span>
      <button class="btn-edit-stats" onclick="App.openEditStats()" title="Editar estadísticas">✎ Editar</button>
    </div>
    <div class="stats-grid">`;

    STATS.forEach(stat => {
      const val = c.stats[stat];
      const mod = Characters.calcMod(val);
      statsHtml += `
      <div class="stat-block" onclick="App.editStat('${stat}')">
        <div class="stat-block-name">${STAT_LABELS[stat]}</div>
        <div class="stat-block-val" id="statVal-${stat}">${val}</div>
        <div class="stat-block-mod"><span class="sbm-p">(</span>${mod >= 0 ? '+' : ''}${mod}<span class="sbm-p">)</span></div>
        ${_r20Btn('stat', stat, 'Copiar prueba de característica para Roll20')}
      </div>`;
    });

    statsHtml += `</div>`;

    let html = '';
    if (!isClassic && stripEl) {
      stripEl.innerHTML = statsHtml; // franja horizontal, fuera del sidebar
    } else {
      html += statsHtml; // modo clásico: todo junto en la misma columna
    }

    // Skills primero — mismo ★/✦ de siempre para distinguir proficiencia/expertise
    html += `
    <div class="section-hd">Skills</div>
    <div class="skills-list">`;

    Characters.SKILLS_DEF.forEach(skill => {
      const val = Characters.calcSkill(c, skill.id);
      const hasProf = c.skillProfs && c.skillProfs.includes(skill.id);
      const hasExp  = c.skillExpertise && c.skillExpertise.includes(skill.id);
      const bonusSkill = (c.bonuses && c.bonuses.skills && c.bonuses.skills[skill.id]) || 0;
      const btnClass = hasExp ? 'expertise' : hasProf ? 'active' : '';
      const valClass = hasExp ? 'expertise' : hasProf ? 'prof' : '';
      const title    = hasExp ? 'Expertise (doble prof) — click para quitar' : hasProf ? 'Proficiente — click para Expertise' : 'Sin prof — click para agregar';
      html += `
      <div class="skill-row">
        <div class="skill-prof-btn ${btnClass}" onclick="App.toggleSkillProf('${skill.id}')" title="${title}"></div>
        <span class="skill-name">${skill.name}</span>
        <span class="skill-stat">(${STAT_LABELS[skill.stat]})</span>
        ${_r20Btn('skill', skill.id)}
        <span class="skill-val ${valClass}">${val >= 0 ? '+' : ''}${val}</span>
        <input type="number" class="bonus-input-sm" value="${bonusSkill}"
               onchange="App.setBonus('skills.${skill.id}', this.value)" onclick="this.select()"
               title="Bonus extra a ${skill.name}">
      </div>`;
    });

    html += `</div>`;

    // Saving Throws — después de Skills
    const bonusSavesAll = (c.bonuses && c.bonuses.savesAll) || 0;
    html += `
    <div class="equip-section" style="margin-top:12px;">
      <div class="rc-header" style="margin-bottom:4px;">
        <span class="rc-name">Saving Throws</span>
        <div class="bonus-row" style="gap:4px;">
          <span class="bonus-label" style="font-size:10px;">+global</span>
          <input type="number" class="bonus-input" value="${bonusSavesAll}"
                 onchange="App.setBonus('savesAll', this.value)" onclick="this.select()"
                 title="Bonus a todos los saves">
        </div>
      </div>
      <div class="saves-grid">`;

    STATS.forEach(stat => {
      const save = Characters.calcSave(c, stat);
      const hasProf = c.savingThrows && c.savingThrows.includes(stat);
      const bonusStat = (c.bonuses && c.bonuses.saves && c.bonuses.saves[stat]) || 0;
      html += `
      <div class="save-row">
        <button class="save-prof-toggle ${hasProf ? 'active' : ''}"
          onclick="App.toggleSavingThrow('${stat}')" title="${hasProf ? 'Quitar' : 'Agregar'} proficiencia">★</button>
        <span class="save-name">${STAT_LABELS[stat]}</span>
        <span class="save-val ${hasProf ? 'prof' : ''}">${save >= 0 ? '+' : ''}${save}</span>
        ${_r20Btn('save', stat, 'Copiar salvación para Roll20')}
        <input type="number" class="bonus-input-sm" value="${bonusStat}"
               onchange="App.setBonus('saves.${stat}', this.value)" onclick="this.select()"
               title="Bonus extra ${STAT_LABELS[stat]}">
      </div>`;
    });

    html += `</div></div>`;

    // Condiciones y Agotamiento — después de Skills y Saving Throws, siempre
    // visibles sin importar la tab activa (antes vivían solo dentro de Combate).
    html += `<div style="margin-top:12px;">${_buildConditionsHTML(c)}</div>`;
    html += `<div style="margin-top:12px;">${_buildExhaustionHTML(c)}</div>`;

    el.innerHTML = html;
    // Limpiar los contenedores del otro modo para que no quede contenido viejo
    // cacheado si el usuario alterna entre layout clásico y sidebar.
    const other = document.getElementById(isClassic ? 'statsSidebar' : 'col-hab-izq');
    if (other) other.innerHTML = '';
    if (isClassic && stripEl) stripEl.innerHTML = '';
  }

  function _renderHabilidadesTab() {
    const c = _char;
    const prof = Characters.calcProfBonus(Characters.nivelTotal(c));

    const STAT_LABELS = { for:'FUE',des:'DES',con:'CON',int:'INT',sab:'SAB',car:'CAR' };

    // Única columna: Passives, Proficiency, Rasgos Raciales, Elecciones, XP.
    // Stats/Saves/Skills viven en el sidebar fijo (_renderStatsSidebar).
    let htmlDer = _renderFeatsHTML(c);

    // Info de personaje + XP al final
    const percPasiva = Characters.calcPercPasiva(c);
    const nvTotal = Characters.nivelTotal(c);
    const nextLevelXP = Characters.getNextLevelXP(nvTotal);
    const currentLevelXP = Characters.getXPForLevel(c.nivel);
    const xpPct = nextLevelXP
      ? Math.min(100, ((c.xp - currentLevelXP) / (nextLevelXP - currentLevelXP)) * 100)
      : 100;

    htmlDer += `
    <!-- INFO PASIVA (Percepción pasiva quedó en el header, siempre visible) -->
    <div class="equip-section" style="margin-top:14px;">
      <div class="rc-name" style="margin-bottom:6px;">Info de Personaje</div>
      <div class="passive-row">
        <span class="passive-label">Velocidad</span>
        <input type="number" class="speed-input" value="${Math.round(c.velocidad * 0.3)}" min="0" step="1.5"
               onchange="App.setVelocidad(Math.round(parseInt(this.value)/0.3))"> m
      </div>
      <div class="passive-row" style="flex-direction:column;align-items:flex-start;gap:4px;">
        <span class="passive-label">Resistencias</span>
        <div class="resistances-list" id="resList">`;

    const resArr = c.resistances && c.resistances.length ? c.resistances : [];
    if (resArr.length === 0) {
      htmlDer += `<span style="font-size:11px;color:var(--text-dim);font-style:italic;">Ninguna</span>`;
    } else {
      resArr.forEach((r, i) => {
        htmlDer += `<span class="resistance-tag">${_esc(r)}<button class="tag-x" onclick="App.removeResistance(${i})" title="Quitar">×</button></span>`;
      });
    }

    htmlDer += `</div>
        <input type="text" class="tag-input" placeholder="+ Agregar resistencia (Enter)"
               onkeydown="if(event.key==='Enter'){App.addResistance(this);}">
      </div>
      <div class="passive-row" style="flex-direction:column;align-items:flex-start;gap:4px;margin-top:8px;">
        <span class="passive-label">Idiomas</span>
        <div class="resistances-list" id="langList">`;

    const langArr = c.languages && c.languages.length ? c.languages : [];
    if (langArr.length === 0) {
      htmlDer += `<span style="font-size:11px;color:var(--text-dim);font-style:italic;">Ninguno</span>`;
    } else {
      langArr.forEach((l, i) => {
        htmlDer += `<span class="resistance-tag lang-tag">${_esc(l)}<button class="tag-x" onclick="App.removeLanguage(${i})" title="Quitar">×</button></span>`;
      });
    }

    htmlDer += `</div>
        <input type="text" class="tag-input" placeholder="+ Agregar idioma (Enter)"
               onkeydown="if(event.key==='Enter'){App.addLanguage(this);}">
      </div>
    </div>

    <!-- PROFICIENCY BONUS -->
    <div class="equip-section">
      <div class="passive-row">
        <span class="passive-label">Proficiency Bonus</span>
        <span class="passive-val">+${prof}</span>
      </div>
      <div class="passive-row">
        <span class="passive-label">Nivel</span>
        <span class="passive-val">${c.nivel}</span>
      </div>
      ${c.raza ? `
      <div class="passive-row">
        <span class="passive-label">Raza</span>
        <span class="passive-val" style="font-size:12px;">${c.raza}${c.subraza ? ' · ' + c.subraza : ''}</span>
      </div>` : ''}
      ${c.trasfondo ? `
      <div class="passive-row">
        <span class="passive-label">Trasfondo</span>
        <span class="passive-val" style="font-size:12px;">${c.trasfondo}</span>
      </div>` : ''}
      ${c.deity ? `
      <div class="passive-row">
        <span class="passive-label">Deidad</span>
        <span class="passive-val" style="font-size:12px;">${c.deity}</span>
      </div>` : ''}
      <div class="passive-row" style="flex-direction:column;align-items:flex-start;gap:4px;">
        <div style="display:flex;justify-content:space-between;width:100%;align-items:center;">
          <span class="passive-label">Clase${(c.classes||[]).length > 1 ? 's' : ''}</span>
          <button class="btn-edit-stats" style="font-size:10px;padding:2px 6px;" onclick="App.openSubclaseModal()" title="Elegir subclase">Subclase</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;">
          ${(c.classes && c.classes.length ? c.classes : [{ name: c.clase, level: c.nivel, subclass: c.subclase || '' }])
            .map((cl, i) => `<span class="char-class-chip${i===0?' primary':''}">${cl.name} ${cl.level}${cl.subclass ? ' · ' + cl.subclass : ''}</span>`)
            .join('')}
        </div>
      </div>
      <div class="passive-row">
        <span class="passive-label">Iniciativa</span>
        <div style="display:flex;align-items:center;gap:4px;">
          ${_r20Btn('init', '', 'Copiar iniciativa para Roll20 (entra al turno)')}
          ${(() => {
            const initBonus = (c.bonuses && c.bonuses.init) || 0;
            const initBase  = Characters.calcMod(c.stats.des);
            const initTotal = Characters.calcInit(c);
            const fmt = v => (v >= 0 ? '+' : '') + v;
            return `
              <span class="passive-val">${fmt(initBase)}</span>
              <span style="color:var(--text-dim);font-size:13px;">+</span>
              <input type="number" class="bonus-input-sm" value="${initBonus}"
                     onchange="App.setBonus('init', this.value)" onclick="this.select()" title="Bonus extra a iniciativa">
              ${initBonus ? `<span style="color:var(--text-dim);font-size:13px;">=</span><span class="passive-val" style="color:var(--con-bonus,#c49bff);">${fmt(initTotal)}</span>` : ''}`;
          })()}
        </div>
      </div>
      <div class="passive-row">
        <span class="passive-label">CD de Conjuros</span>
        <div style="display:flex;align-items:center;gap:4px;">
          ${(() => {
            const cdBonus = (c.bonuses && c.bonuses.cd) || 0;
            const cdTotal = Characters.calcCD(c);
            const cdBase  = cdTotal !== null ? cdTotal - cdBonus : null;
            if (cdBase === null) return `<span class="passive-val">—</span><input type="number" class="bonus-input-sm" value="${cdBonus}" onchange="App.setBonus('cd', this.value)" onclick="this.select()">`;
            return `
              <span class="passive-val">${cdBase}</span>
              <span style="color:var(--text-dim);font-size:13px;">+</span>
              <input type="number" class="bonus-input-sm" value="${cdBonus}"
                     onchange="App.setBonus('cd', this.value)" onclick="this.select()" title="Bonus extra al CD (ítems, rasgos…)">
              ${cdBonus ? `<span style="color:var(--text-dim);font-size:13px;">=</span><span class="passive-val" style="color:var(--con-bonus,#c49bff);">${cdTotal}</span>` : ''}`;
          })()}
        </div>
      </div>
      <div class="passive-row">
        <span class="passive-label">Bonus Ataque Mágico</span>
        <div style="display:flex;align-items:center;gap:4px;">
          ${(() => {
            const atkBonus = (c.bonuses && c.bonuses.ataque) || 0;
            const atkTotal = Characters.calcAtaqueBonus(c);
            const atkBase  = atkTotal !== null ? atkTotal - atkBonus : null;
            const fmt = v => (v >= 0 ? '+' : '') + v;
            if (atkBase === null) return `<span class="passive-val">—</span><input type="number" class="bonus-input-sm" value="${atkBonus}" onchange="App.setBonus('ataque', this.value)" onclick="this.select()">`;
            return `
              <span class="passive-val">${fmt(atkBase)}</span>
              <span style="color:var(--text-dim);font-size:13px;">+</span>
              <input type="number" class="bonus-input-sm" value="${atkBonus}"
                     onchange="App.setBonus('ataque', this.value)" onclick="this.select()" title="Bonus arma mágica">
              ${atkBonus ? `<span style="color:var(--text-dim);font-size:13px;">=</span><span class="passive-val" style="color:var(--con-bonus,#c49bff);">${fmt(atkTotal)}</span>` : ''}`;
          })()}
        </div>
      </div>
    </div>

    <!-- RASGOS RACIALES -->
    ${_renderRacialTraitsHTML(c)}

    <!-- ELECCIONES DE NIVEL -->
    ${_renderChoicesHistoryHTML(c)}

    <!-- XP TRACKER (o progresión por hito: sube cuando el DM lo dice, sin XP) -->
    <div class="xp-block">
      <div class="rc-header xp-hd">
        <span class="rc-name">${c.progresion === 'hito' ? 'Progresión por hito' : 'Experiencia (XP)'}</span>
        <span class="xp-modo" role="group" aria-label="Cómo sube de nivel">
          <button class="${c.progresion === 'hito' ? '' : 'on'}" onclick="App.setProgresion('xp')">XP</button>
          <button class="${c.progresion === 'hito' ? 'on' : ''}" onclick="App.setProgresion('hito')">Hito</button>
        </span>
      </div>
      ${c.progresion === 'hito' ? `<div class="xp-info xp-hito">Subes de nivel cuando el DM lo indique; no se lleva XP.</div>` : `
      <div class="xp-row">
        <div class="xp-add-row">
          <span class="xp-total-val">${(c.xp||0).toLocaleString()}</span>
          <span class="xp-plus-sep">+</span>
          <input type="number" class="bonus-input-sm xp-add-input" id="xpAddInput"
                 placeholder="XP ganada" min="0"
                 onkeydown="if(event.key==='Enter'){App.addXP(this);}"
                 onclick="this.select()">
          <button class="xp-add-btn" onclick="App.addXP(document.getElementById('xpAddInput'))">Sumar</button>
        </div>
        <div class="xp-info">
          ${nextLevelXP
            ? (c.xp >= nextLevelXP
                // Ya alcanza para subir: mostrar el sobrante en vez de "Faltan 0",
                // que se leía como si la XP extra se hubiera perdido.
                ? `<strong style="color:var(--gold-light);">¡Podés subir a nivel ${nvTotal+1}!</strong>${c.xp > nextLevelXP ? `<br><span style="color:var(--text-dim);">+${(c.xp - nextLevelXP).toLocaleString()} XP de sobra</span>` : ''}`
                : `<strong style="color:var(--text);">Nivel ${nvTotal}</strong> → Nivel ${nvTotal+1}<br>Faltan <strong style="color:var(--gold-light);">${(nextLevelXP - c.xp).toLocaleString()}</strong> XP`)
            : `<strong style="color:var(--gold-light);">¡Nivel máximo alcanzado!</strong>`
          }
        </div>
      </div>
      <div class="xp-bar">
        <div class="xp-bar-fill" style="width:${xpPct}%"></div>
      </div>`}
      ${Characters.nivelTotal(c) < 20 ? `<button class="levelup-btn" onclick="App.openLevelUp()">✦ Subir de Nivel</button>` : ''}
    </div>`;

    document.getElementById('col-hab-der').innerHTML = htmlDer;
  }

  // ── Primal Companion rendering ──────────────────────────────────────────────

  /* ── Rasgos que necesitan seguimiento (HU-25, 26, 27) ────────────────
     Los dados son físicos, así que la app nunca sabe si un ataque
     impactó: todo lo que se marca acá lo marca el jugador.            */
  function _especialDeBestia(c, beast, companion) {
    if (beast.id === 'land')  return _bloqueCharge(companion);
    if (beast.id === 'sea')   return _bloqueGrapple(c, companion);
    if (beast.id === 'sky')   return _bloqueFlyby(beast);
    return '';
  }

  // Land · Charge: recordatorio de la condición, no de posición.
  function _bloqueCharge(companion) {
    const listo = companion.chargeReady === true;
    return `
      <div class="beast-special ${listo ? 'activo' : ''}">
        <button class="bs-toggle ${listo ? 'on' : ''}" onclick="App.toggleCharge()">
          ${listo ? '⚡ CHARGE LISTO' : 'Se movió 6 m (20 ft) en línea recta'}
        </button>
        ${listo ? `<div class="bs-note">Si Beast's Strike impacta: +1d6 del mismo tipo y Derribado si es Grande o menor (sin salvación).</div>` : ''}
      </div>`;
  }

  // Sea · Grapple: quién está apresado y con qué CD escapa.
  function _bloqueGrapple(c, companion) {
    const objetivo = companion.grappling;
    const cd = Characters.calcCD(c);
    if (!objetivo) {
      return `
        <div class="beast-special">
          <button class="bs-toggle" onclick="App.registrarGrapple()">Registrar presa</button>
          <div class="bs-note">Beast's Strike agarra al impactar (sin límite de tamaño). Escape CD ${cd}.</div>
        </div>`;
    }
    return `
      <div class="beast-special activo">
        <div class="bs-grapple">
          <span class="bs-target">🩸 Agarrado: <b>${objetivo.replace(/</g,'&lt;')}</b></span>
          <span class="bs-dc">Escape CD ${cd}</span>
        </div>
        <div class="bs-actions">
          <button class="bs-mini" onclick="App.registrarGrapple()">Cambiar</button>
          <button class="bs-mini" onclick="App.liberarGrapple()">Liberar</button>
        </div>
      </div>`;
  }

  // Sky · Flyby: no tiene estado, solo hay que recordarlo.
  function _bloqueFlyby(beast) {
    const t = (beast.traits || []).find(x => x.name === 'Flyby');
    return `
      <div class="beast-special">
        <button class="bs-toggle badge" onclick="App.verRasgoBestia('Flyby')">🪽 FLYBY</button>
        <div class="bs-note">${t ? t.desc : ''}</div>
      </div>`;
  }

  /* ── Hunter's Mark: objetivo marcado (HU-28) ──────────────────────
     Registrar a quién marcaste permite que Bestial Fury y otras features
     sepan de qué criatura hablan. El nombre es opcional. */
  function _bloqueMarkTarget(c) {
    if (!_esHuntersMark(c)) return '';
    const objetivo = c.markTarget;
    const nv = getRangerLevel(c);
    return `
      <div class="mark-target ${objetivo ? 'activo' : ''}">
        <span class="mt-lbl">🎯 Hunter's Mark</span>
        ${objetivo
          ? `<span class="mt-name">${objetivo.replace(/</g,'&lt;')}</span>
             <button class="mt-btn" onclick="App.marcarObjetivo()">Cambiar</button>`
          : `<button class="mt-btn" onclick="App.marcarObjetivo()">¿A quién marcaste?</button>`}
        ${nv >= 13 ? '<span class="mt-rh">Relentless Hunter: el daño no rompe la concentración</span>' : ''}
      </div>`;
  }

  /* ── Emboldening Bond · criaturas vinculadas (Peace Domain) ──────────────
     El dominio vincula hasta PB criaturas por 10 min; cada una puede sumar
     1d4 a un ataque, prueba o salvación, máximo una vez por turno. Sin
     registro de a quiénes vinculaste, Protective Bond es injugable.
     Se guarda en c.bonded = [{ id, nombre, d4Usado }]. */
  function _esPeaceDomain(c) {
    if (!c) return false;
    const subs = _subclasesDe(c);
    return subs.some(([nombre]) => /paz|peace/i.test(nombre || ''));
  }

  function _maxVinculos(c) {
    // Usos = Bono de Competencia (Tasha's).
    return Characters.calcProfBonus ? Characters.calcProfBonus(Characters.nivelTotal(c)) : 3;
  }

  function _bonded(c) {
    if (!Array.isArray(c.bonded)) c.bonded = [];
    return c.bonded;
  }

  function _bloqueVinculos(c) {
    if (!_esPeaceDomain(c)) return '';
    const lista = _bonded(c);
    const max = _maxVinculos(c);
    const bond = (c.resources || []).find(r => r.id === 'bond');
    const usosRestantes = bond ? bond.current : null;
    const nv = (_subclasesDe(c).find(([n]) => /paz|peace/i.test(n || '')) || [])[1] || 0;

    const chips = lista.map(b => `
      <div class="bond-chip ${b.d4Usado ? 'usado' : ''}">
        <button class="bond-d4" onclick="App.toggleD4Vinculo('${b.id}')"
          title="${b.d4Usado ? 'Ya usó su d4 este turno' : 'Marcar que usó su 1d4'}">${b.d4Usado ? '✓' : 'd4'}</button>
        <span class="bond-name">${(b.nombre || '').replace(/</g, '&lt;')}</span>
        <button class="bond-x" onclick="App.quitarVinculo('${b.id}')" title="Quitar del vínculo">✕</button>
      </div>`).join('');

    return `
      <div class="bond-block ${lista.length ? 'activo' : ''}">
        <div class="bond-hd">
          <span class="bond-lbl">🤝 Emboldening Bond</span>
          <span class="bond-count">${lista.length}/${max}${usosRestantes != null ? ` · ${usosRestantes} usos` : ''}</span>
        </div>
        ${lista.length ? `<div class="bond-chips">${chips}</div>` : '<div class="bond-empty">Nadie vinculado</div>'}
        <div class="bond-actions">
          ${lista.length < max ? `<button class="bond-btn" onclick="App.agregarVinculo()">+ Vincular</button>` : ''}
          ${lista.length ? `<button class="bond-btn ghost" onclick="App.romperVinculos()">Romper vínculo</button>` : ''}
        </div>
        ${lista.length ? `<div class="bond-hint">1d4 a ataque, prueba o salvación · 1 vez por turno cada uno · a 9 m entre sí</div>` : ''}
        ${nv >= 6 && lista.length ? `<div class="bond-hint prot">Protective Bond: una vinculada puede gastar su reacción para teleportarse junto a otra y recibir el daño en su lugar</div>` : ''}
      </div>`;
  }

  async function agregarVinculo() {
    if (!_char) return;
    const lista = _bonded(_char);
    if (lista.length >= _maxVinculos(_char)) return;
    const v = await _pedir('¿A quién vinculaste?', '', { ayuda: 'Nombre corto' });
    if (v === null) return;
    const nombre = v.trim().slice(0, 30);
    if (!nombre) return;
    // El uso del rasgo se gasta al crear el vínculo, no por cada criatura:
    // una sola activación vincula a todas. Solo se descuenta al pasar de
    // cero vinculadas a la primera.
    if (lista.length === 0) {
      const bond = (_char.resources || []).find(r => r.id === 'bond');
      if (bond && bond.current > 0) bond.current -= 1;
    }
    lista.push({ id: 'b' + Date.now().toString(36), nombre, d4Usado: false });
    _saveChar();
    _renderCombateDer();
    _refreshResourceDots('bond');
  }

  function quitarVinculo(id) {
    if (!_char) return;
    _char.bonded = _bonded(_char).filter(b => b.id !== id);
    _saveChar();
    _renderCombateDer();
  }

  function toggleD4Vinculo(id) {
    if (!_char) return;
    const b = _bonded(_char).find(x => x.id === id);
    if (!b) return;
    b.d4Usado = !b.d4Usado;
    _saveChar(true);
    _renderCombateDer();
  }

  function romperVinculos() {
    if (!_char) return;
    _char.bonded = [];
    _saveChar();
    _renderCombateDer();
    showToast('Vínculo roto');
  }

  function usarBonusHM() {
    if (!_char) return;
    const t = _turnoDe(_char);
    t.beast.hmBonusUsado = true;
    _saveChar(true);
    _renderCombateDer();
  }

  async function marcarObjetivo() {
    if (!_char) return;
    const v = await _pedir('¿A quién marcaste?', _char.markTarget || '', { ayuda: 'Nombre corto, opcional' });
    if (v === null) return;
    const nombre = v.trim().slice(0, 40);
    if (nombre) _char.markTarget = nombre;
    else delete _char.markTarget;
    _saveChar();
    _renderCombateDer();
  }

  function toggleCharge() {
    if (!_char || !_char.companion) return;
    _char.companion.chargeReady = !_char.companion.chargeReady;
    _saveChar(true);
    _renderCombateDer();
  }

  async function registrarGrapple() {
    if (!_char || !_char.companion) return;
    const actual = _char.companion.grappling || '';
    const v = await _pedir('¿A quién apresó?', actual, { ayuda: 'Nombre corto' });
    if (v === null) return;
    const nombre = v.trim().slice(0, 40);
    if (nombre) _char.companion.grappling = nombre;
    else delete _char.companion.grappling;
    _saveChar();
    _renderCombateDer();
  }

  function liberarGrapple() {
    if (!_char || !_char.companion) return;
    delete _char.companion.grappling;
    _saveChar();
    _renderCombateDer();
    showToast('Presa liberada');
  }

  function verRasgoBestia(nombre) {
    const b = _char && _char.companion && Characters.PRIMAL_COMPANION_BEASTS[_char.companion.beast];
    const t = b && (b.traits || []).find(x => x.name === nombre);
    if (!t) return;
    _abrirDetalleSimple(`🐾 ${t.name}`, '', t.desc);
  }

  /* Selector de maestrías: se agrupan por propiedad para que se entienda
     qué gana con cada arma, no solo el nombre del arma. */
  function openMasteryPicker() {
    if (!_char) return;
    let ov = document.getElementById('masteryOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'masteryOverlay';
      ov.className = 'modal-overlay';
      ov.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      ov.onclick = (e) => { if (e.target === ov) closeMasteryPicker(); };
      document.body.appendChild(ov);
    }
    _renderMasteryPicker();
    ov.style.display = 'flex';
  }

  function _renderMasteryPicker() {
    const ov = document.getElementById('masteryOverlay');
    if (!ov || !_char) return;
    const max = Characters.getWeaponMasteryCount(_char);
    const elegidas = Array.isArray(_char.weaponMasteries) ? _char.weaponMasteries : [];
    const opciones = Characters.getWeaponMasteryOptions();

    // Agrupar por propiedad de maestría
    const grupos = {};
    opciones.forEach(o => { (grupos[o.mastery] = grupos[o.mastery] || []).push(o); });

    const cuerpo = Object.keys(grupos).sort().map(prop => {
      const m = Characters.WEAPON_MASTERIES[prop] || {};
      const armas = grupos[prop].map(w => {
        const sel = elegidas.includes(w.id);
        const lleno = !sel && elegidas.length >= max;
        return `<button class="mp-weapon ${sel ? 'selected' : ''} ${lleno ? 'disabled' : ''}"
                  onclick="App.toggleMastery('${w.id}')">${w.name}<span class="mp-die">${w.die}</span></button>`;
      }).join('');
      return `<div class="mp-group">
        <div class="mp-group-hd">
          <span class="mp-prop">${prop}</span>
          <span class="mp-short">${m.short || ''}</span>
        </div>
        <div class="mp-desc">${m.desc || ''}</div>
        <div class="mp-weapons">${armas}</div>
      </div>`;
    }).join('');

    ov.innerHTML = `
      <div class="modal" style="max-width:560px;width:100%;">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>⚔️ Maestrías de arma <span class="mp-count${elegidas.length < max ? ' warn' : ''}">${elegidas.length}/${max}</span></span>
          <span class="ref-close" onclick="App.closeMasteryPicker()">✕</span>
        </div>
        <div class="modal-body" style="max-height:66vh;overflow-y:auto;">
          <div class="mp-intro">Elegí ${max} arma${max === 1 ? '' : 's'}: al atacar con ellas podés usar su propiedad de maestría.</div>
          ${cuerpo}
        </div>
        <div class="modal-footer">
          <button class="ref-ok-btn" onclick="App.closeMasteryPicker()">Listo</button>
        </div>
      </div>`;
  }

  function closeMasteryPicker() {
    const ov = document.getElementById('masteryOverlay');
    if (ov) ov.style.display = 'none';
    _renderCombateIzq();
  }

  function toggleMastery(weaponId) {
    if (!_char) return;
    if (!Array.isArray(_char.weaponMasteries)) _char.weaponMasteries = [];
    const max = Characters.getWeaponMasteryCount(_char);
    const i = _char.weaponMasteries.indexOf(weaponId);
    if (i >= 0) {
      _char.weaponMasteries.splice(i, 1);
    } else {
      if (_char.weaponMasteries.length >= max) {
        showToast(`Máximo ${max} maestrías`);
        return;
      }
      _char.weaponMasteries.push(weaponId);
    }
    _saveChar();
    _renderMasteryPicker();
  }

  // Detalle de una propiedad, al tocar un chip
  // Modal de detalle reutilizable: maestrías de arma y rasgos de bestia.
  function _abrirDetalleSimple(titulo, corto, largo) {
    const m = { name: titulo, short: corto, desc: largo };
    _pintarDetalle(m);
  }

  function openMasteryDetail(prop) {
    const m = Characters.WEAPON_MASTERIES[prop];
    if (!m) return;
    _pintarDetalle(m);
  }

  function _pintarDetalle(m) {
    let ov = document.getElementById('masteryDetailOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'masteryDetailOverlay';
      ov.className = 'modal-overlay';
      ov.style.cssText = 'display:flex;align-items:center;z-index:1200;';
      ov.onclick = (e) => { if (e.target === ov) closeMasteryDetail(); };
      document.body.appendChild(ov);
    }
    ov.innerHTML = `
      <div class="modal" style="max-width:400px;width:100%;">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>⚔️ ${m.name}</span>
          <span class="ref-close" onclick="App.closeMasteryDetail()">✕</span>
        </div>
        <div class="modal-body">
          ${m.short ? `<div class="md-short">${m.short}</div>` : ''}
          <div class="md-desc">${m.desc}</div>
        </div>
        <div class="modal-footer">
          <button class="ref-ok-btn" onclick="App.closeMasteryDetail()">Listo</button>
        </div>
      </div>`;
    ov.style.display = 'flex';
  }

  function closeMasteryDetail() {
    const ov = document.getElementById('masteryDetailOverlay');
    if (ov) ov.style.display = 'none';
  }

  /* ══════════════════════════════════════════════════════════════════
     ECONOMÍA DE ACCIONES (HU-20, HU-45)

     Lleva qué usaste de tu turno: acción, acción adicional, reacción y
     ataques. Es estado EFÍMERO — vive en el personaje para sobrevivir a
     un refresco accidental, pero se reinicia con "Nuevo turno", nunca
     con un descanso.

     No cuenta rondas a propósito: en mesa se olvida pasarlas, así que un
     contador de rondas mentiría. Solo representa el turno actual.
  ══════════════════════════════════════════════════════════════════ */

  // Cuántos ataques da la acción de Ataque a este nivel.
  function _ataquesDelTurno(c) {
    if (!c) return 1;
    // Unleash Incarnation (Echo Knight): cada uso suma un ataque desde el eco este turno
    return _ataquesBase(c) + ((c.turn && c.turn.ataquesEco) || 0);
  }
  function _ataquesBase(c) {
    const feats = (c.features || []).map(f => (f.name || '').toLowerCase());
    // Extra Attack: la mayoría de clases da 2; Guerrero escala a 3 y 4.
    if (!feats.some(n => /extra attack|ataque extra/.test(n))) return 1;
    const nivelGuerrero = (Array.isArray(c.classes) && c.classes.length)
      ? (c.classes.find(x => x && x.name === 'Guerrero') || {}).level || 0
      : (c.clase === 'Guerrero' ? (c.nivel || 0) : 0);
    if (nivelGuerrero >= 20) return 4;
    if (nivelGuerrero >= 11) return 3;
    return 2;
  }

  /* Maestría activa de un arma equipada: solo si el personaje la eligió.
     El ítem puede tener nombre propio ("Maza +1"), así que se busca por id
     o por coincidencia con el nombre del arma base. */
  // Grabado de Pergamino según el tipo de arma; '' = grabado genérico.
  function _grabadoArma(item) {
    const n = `${item.id || ''} ${item.name || ''}`;
    if (/bow|crossbow|arco|ballesta/i.test(n)) return 'arco';
    if (/axe|hacha|pick|pico/i.test(n)) return 'hacha';
    if (/mace|maza|hammer|martillo|maul|club|garrote|morningstar|lucero|flail|mangual/i.test(n)) return 'maza';
    if (/dagger|daga|sickle|hoz/i.test(n)) return 'daga';
    if (/spear|lanza|javelin|jabalina|pike|pica|glaive|guja|trident|tridente|halberd|alabarda|staff|baston|bastón/i.test(n)) return 'lanza';
    if (/sword|espada|scimitar|cimitarra|rapier|estoque|blade|brand|avenger|stealer|sharpness|flametongue/i.test(n)) return 'espada';
    return '';
  }

  function _maestriaDe(c, item) {
    const elegidas = Array.isArray(c && c.weaponMasteries) ? c.weaponMasteries : [];
    if (!elegidas.length || !item) return null;
    const nombre = (item.name || '').toLowerCase();
    const w = Characters.getWeaponMasteryOptions().find(o => elegidas.includes(o.id) &&
      (item.id === o.id || nombre === o.name.toLowerCase() || nombre.includes(o.name.toLowerCase())));
    return w ? w.mastery : null;
  }

  function _maestriaArma(c, item) {
    if (!c || !item) return null;
    const elegida = _maestriaDe(c, item);
    if (elegida) return elegida;
    const sinElegir = !(Array.isArray(c.weaponMasteries) && c.weaponMasteries.length);
    const tiene = (c.features || []).some(f => /^weapon-mastery/.test(f.id || ''));
    return sinElegir && tiene && item.mastery && Characters.WEAPON_MASTERIES[item.mastery] ? item.mastery : null;
  }

  /* Qué gasta del turno atacar con el arma de `slot` (HU-21):
     - Mano principal: uno de los ataques de la acción de Ataque.
     - Mano secundaria (extra de Light): la Acción adicional, salvo que una
       de las dos armas tenga Nick, que lo mete en la acción de Ataque.
     Devuelve el aviso si ya no quedaba, o '' si se pudo gastar. */
  function _costoAtaque(c, slot) {
    const t = _turnoDe(c);
    if (slot === 'offHand') {
      const eq = c.equipment || {};
      const nick = [eq.mainHand, eq.offHand].some(it => _maestriaDe(c, it) === 'Nick');
      if (nick) return '';
      return t.bonus ? 'Ya usaste tu Acción adicional este turno (el ataque extra de Light la usa).' : '';
    }
    const max = _ataquesDelTurno(c);
    return (t.attacksUsed || 0) >= max
      ? `Ya hiciste ${max === 1 ? 'tu ataque' : `tus ${max} ataques`} de la acción de Ataque este turno.`
      : '';
  }

  function _gastarAtaque(c, slot) {
    const t = _turnoDe(c);
    if (slot === 'offHand') {
      const eq = c.equipment || {};
      const nick = [eq.mainHand, eq.offHand].some(it => _maestriaDe(c, it) === 'Nick');
      if (nick) t.action = true; else t.bonus = true;
    } else {
      t.attacksUsed = Math.min(_ataquesDelTurno(c), (t.attacksUsed || 0) + 1);
      t.action = true;
    }
  }

  /* Usar un recurso marca lo que pide su activación (HU-44): Stonecunning
     la Acción adicional, Channel Divinity la Acción… Solo en combate, y
     no bloquea: si ya estaba usado, avisa. */
  function _gastarActivacionRecurso(r) {
    if (!_combatActive || !r) return;
    const act = Characters.getActivation(r);
    const campo = { action: 'action', bonusAction: 'bonus', reaction: 'reaction' }[act];
    if (!campo) return;
    const t = _turnoDe(_char);
    const etiqueta = Characters.ACTIVATION_LABEL[act];
    if (t[campo]) showToast(`⚠ Ya habías usado tu ${etiqueta} este turno`);
    else showToast(`${etiqueta} marcada`);
    t[campo] = true;
    _renderTurnTracker();
  }

  function _turnoDe(c) {
    if (!c.turn || typeof c.turn !== 'object') {
      c.turn = { action: false, bonus: false, reaction: false, movement: false };
    }
    if (typeof c.turn.attacksUsed !== 'number') c.turn.attacksUsed = 0;
    // La bestia tiene su propia economía: lo que gasta el Ranger para
    // comandarla es distinto de lo que la bestia ejecuta (HU-23).
    if (!c.turn.beast || typeof c.turn.beast !== 'object') {
      c.turn.beast = { action: false, bonus: false, reaction: false };
    }
    return c.turn;
  }

  function toggleRecursoBestia(campo) {
    if (!_char) return;
    const t = _turnoDe(_char);
    t.beast[campo] = !t.beast[campo];
    _saveChar(true);
    _renderCombateDer();
  }

  /* Comandar a la bestia. En 2024 hay dos formas y consumen cosas
     distintas del Ranger, pero ambas habilitan su acción. */
  function comandarBestia(via) {
    if (!_char) return;
    const t = _turnoDe(_char);
    if (via === 'bonus') {
      if (t.bonus) {
        _confirmChoice(
          '⚠ Economía de acciones',
          'Ya usaste tu Acción adicional este turno.\n\nSi te quedan ataques, podés comandarla sacrificando uno.',
          'Comandar igual', 'Cancelar',
          () => { t.bonus = true; t.beast.action = true; _saveChar(true); _renderCombateDer(); }
        );
        return;
      }
      t.bonus = true;
    } else if (via === 'attack') {
      const max = _ataquesDelTurno(_char);
      if ((t.attacksUsed || 0) >= max) {
        showToast('No te quedan ataques para sacrificar');
        return;
      }
      t.attacksUsed = (t.attacksUsed || 0) + 1;
      t.action = true;   // sacrificar un ataque implica la acción de Ataque
    }
    t.beast.action = true;
    _saveChar(true);
    _renderCombateDer();
    showToast(via === 'bonus' ? 'Comandada con Acción adicional' : 'Comandada sacrificando un ataque');
  }

  /* Marca un recurso del turno como usado. `forzar` lo aplica aunque ya
     estuviera usado — sirve cuando el DM permite algo fuera de lo normal.
     Devuelve true si se aplicó. */
  function usarRecursoTurno(tipo, forzar) {
    if (!_char) return false;
    const t = _turnoDe(_char);
    const campo = { action: 'action', bonusAction: 'bonus', reaction: 'reaction' }[tipo];
    if (!campo) return false;
    if (t[campo] && !forzar) return false;   // ya usado
    t[campo] = true;
    _saveChar(true);
    _renderTurnTracker();
    return true;
  }

  function toggleRecursoTurno(campo) {
    if (!_char) return;
    const t = _turnoDe(_char);
    t[campo] = !t[campo];
    if (!t[campo] && t.espacio && t.espacio.campo === campo) delete t.espacio;   // devolver la acción deshace el aviso
    _saveChar(true);
    _renderTurnTracker();
    _renderCombateDer();
  }

  // Cómo se ven los conjuros en Combate (Configuración): queda guardado en el personaje
  function setVistaConjuros(v) {
    if (!_char) return;
    if (v === 'auto') delete _char.vistaConjuros; else _char.vistaConjuros = v;
    _saveChar(true);
    _renderCombateDer();
  }

  function usarAtaque(n) {
    if (!_char) return;
    const t = _turnoDe(_char);
    const max = _ataquesDelTurno(_char);
    t.attacksUsed = Math.max(0, Math.min(max, (t.attacksUsed || 0) + (n || 1)));
    // Usar un ataque implica haber tomado la acción de Ataque.
    if (t.attacksUsed > 0) t.action = true;
    _saveChar(true);
    _renderTurnTracker();
    _renderCombateDer();
  }

  /* Nuevo turno: reinicia SOLO lo del turno. Nunca toca HP, slots, usos
     de Hunter's Mark ni condiciones — eso es de los descansos. */
  // Sneak Attack: una vez por turno. Se borra con el nuevo turno.
  function marcarFurtivo(usado) {
    if (!_char) return;
    _turnoDe(_char).furtivo = !!usado;
    _saveChar(true);
    _renderTurnTracker();
    _renderCombateDer();
  }

  function nuevoTurno() {
    if (!_char) return;
    // Resistencia de Blessing of the Raven Queen: sigue durante los turnos de los demás y
    // se va al cerrar tu turno siguiente (no hay evento de "inicio de turno")
    if (_char.resistTodo && ++_char.resistTodo.fines >= 2) delete _char.resistTodo;
    _char.turn = { action: false, bonus: false, reaction: false, movement: false, attacksUsed: 0,
                   beast: { action: false, bonus: false, reaction: false, hmBonusUsado: false } };
    // Banderas por turno de otras features (Charge, Bestial Fury…).
    if (_char.companion) delete _char.companion.chargeReady;
    // Cada criatura vinculada vuelve a tener su 1d4 disponible.
    (Array.isArray(_char.bonded) ? _char.bonded : []).forEach(b => { b.d4Usado = false; });
    _saveChar(true);
    _renderTurnTracker();
    _renderCombateDer();
    showToast('Nuevo turno');
  }

  function _renderTurnTracker() {
    const cont = document.getElementById('turnTracker');
    if (!cont || !_char) return;
    /* Solo durante combate: fuera de él ocupa espacio sin aportar, porque
       la economía de acciones solo importa cuando hay turnos. */
    if (!_combatActive) { cont.innerHTML = ''; return; }
    const t = _turnoDe(_char);
    const maxAtq = _ataquesDelTurno(_char);

    const pastilla = (campo, etiqueta) => `
      <button class="tt-chip ${t[campo] ? 'usado' : ''}"
              onclick="App.toggleRecursoTurno('${campo}')"
              title="${t[campo] ? 'Usado — tocá para devolver' : 'Disponible — tocá para marcar'}">
        <span class="tt-dot"></span>${etiqueta}
      </button>`;

    const puntos = maxAtq > 1
      ? `<div class="tt-attacks">
           <span class="tt-atk-lbl">Ataques</span>
           ${Array.from({ length: maxAtq }, (_, i) =>
             `<span class="tt-atk-dot ${i < (t.attacksUsed || 0) ? 'usado' : ''}"></span>`).join('')}
           <button class="tt-atk-btn" onclick="App.usarAtaque(1)" ${(t.attacksUsed || 0) >= maxAtq ? 'disabled' : ''}>−1</button>
           <button class="tt-atk-btn" onclick="App.usarAtaque(-1)" ${!(t.attacksUsed || 0) ? 'disabled' : ''}>+1</button>
         </div>`
      : '';

    cont.innerHTML = `
      <div class="tt-row">
        ${pastilla('action', 'Acción')}
        ${pastilla('bonus', 'Adicional')}
        ${pastilla('reaction', 'Reacción')}
        <button class="tt-new" onclick="App.nuevoTurno()">↻ Nuevo turno</button>
      </div>
      ${puntos}`;
  }

  /* ── Maestrías de arma (PHB 2024) ──────────────────────────────────
     Cada arma tiene su propiedad fija; el personaje elige con cuáles
     puede usarla. La cantidad depende de clase y nivel.                */
  function _renderMasteriesHTML(c) {
    const max = Characters.getWeaponMasteryCount(c);
    if (!max) return '';   // clase sin maestrías

    const elegidas = Array.isArray(c.weaponMasteries) ? c.weaponMasteries : [];
    const opciones = Characters.getWeaponMasteryOptions();
    const porId = new Map(opciones.map(o => [o.id, o]));

    const chips = elegidas.map(id => {
      const w = porId.get(id);
      if (!w) return '';
      const m = Characters.WEAPON_MASTERIES[w.mastery] || {};
      return `<button class="mastery-chip" onclick="App.openMasteryDetail('${w.mastery}')"
                title="${(m.short || '').replace(/"/g,'&quot;')}">
                <span class="mc-weapon">${w.name}</span>
                <span class="mc-prop">${w.mastery}</span>
              </button>`;
    }).join('');

    const faltan = max - elegidas.length;
    return `
    <div class="equip-section mastery-section" style="margin-top:12px;">
      <div class="rc-header" style="margin-bottom:6px;">
        <span class="rc-name">⚔️ Maestrías de arma</span>
        <span class="mastery-count${faltan > 0 ? ' warn' : ''}">${elegidas.length}/${max}</span>
      </div>
      ${chips ? `<div class="mastery-chips">${chips}</div>` : ''}
      ${faltan > 0 ? `<div class="mastery-hint">Te ${faltan === 1 ? 'falta' : 'faltan'} ${faltan} por elegir.</div>` : ''}
      <button class="mastery-edit-btn" onclick="App.openMasteryPicker()">
        ${elegidas.length ? 'Cambiar armas' : 'Elegir armas'}
      </button>
    </div>`;
  }

  /* ── Helpers del Primal Companion ────────────────────────────────────
     La bestia escala con el nivel de EXPLORADOR, no con el nivel total del
     personaje: un Guerrero 1 / Explorador 5 tiene una bestia de Explorador 5.
     El Bono de Competencia, en cambio, sí usa el nivel total (regla general
     de multiclase).                                                        */
  function getRangerLevel(c) {
    if (!c) return 0;
    if (Array.isArray(c.classes) && c.classes.length) {
      const r = c.classes.find(x => x && x.name === 'Explorador');
      if (r) return r.level || 0;
      // Tiene classes[] pero ninguna es Explorador: no hay nivel de Ranger.
      return 0;
    }
    return c.nivel || 0;
  }

  /* Beast Master puede estar en c.subclase (monoclase) o dentro de classes[]
     (multiclase), así que se mira en ambos lados. Se exige ADEMÁS tener
     niveles de Explorador: la subclase es exclusiva del Ranger, y sin esta
     condición un personaje con datos inconsistentes mostraría el compañero
     sin ser Ranger. */
  function esBeastMaster(c) {
    if (!c) return false;
    if (getRangerLevel(c) <= 0) return false;
    if (Array.isArray(c.classes) && c.classes.length) {
      // En multiclase la subclase debe estar en la entrada de Explorador.
      return c.classes.some(x => x && x.name === 'Explorador' && x.subclass === 'Beast Master');
    }
    return c.clase === 'Explorador' && c.subclase === 'Beast Master';
  }

  function _renderCompanionHTML(c) {
    const nivelRanger = getRangerLevel(c);      // la bestia escala con esto
    const pb    = Characters.calcProfBonus(Characters.nivelTotal(c));  // PB: nivel total (multiclase)
    const wisMod = Characters.calcMod(c.stats.sab);

    const companion = c.companion || {};
    const beastId   = companion.beast || null;
    const summoned  = companion.summoned !== false && beastId !== null; // true por defecto si hay bestia
    const beasts    = Characters.PRIMAL_COMPANION_BEASTS;

    // Selector de bestia (3 chips) — siempre visible
    let beastChips = Object.values(beasts).map(b => `
      <button class="companion-beast-chip ${beastId === b.id && summoned ? 'active' : ''}"
        onclick="App.setCompanionBeast('${b.id}')" title="${b.description}">
        ${b.emoji} ${b.name.replace('Beast of the ', '')}
      </button>`).join('');
    // Regla de mesa de Torvald: recordatorio del costo bajo los chips
    if ((c.features || []).some(f => f.id === 'rm-cambio-bestia'))
      beastChips += `<div class="companion-regla">${_reglaCambioBestiaTxt}</div>`;

    // Sin bestia elegida o desconjurada → solo chips
    if (!beastId || !summoned) {
      return `
      <div class="equip-section companion-section" style="margin-top:10px;">
        <div class="rc-header" style="margin-bottom:8px;">
          <span class="rc-name">🐾 Primal Companion</span>
          <span style="font-size:10px;color:var(--text-dim);">${!beastId ? 'Elige tu bestia' : 'Desconjurada'}</span>
        </div>
        <div class="companion-beast-chips">${beastChips}</div>
      </div>`;
    }

    const beast = beasts[beastId];
    // PHB 2024: la bestia escala con SABIDURÍA del Ranger, no con su Bono de
    // Competencia (eso era Tasha's 2020). CA = 13 + mod SAB, y el daño suma
    // mod SAB. El ataque usa el modificador de ataque de conjuro (PB + SAB).
    const ac    = 13 + wisMod;
    const maxHp = beast.calcMaxHP(nivelRanger);
    const curHp = companion.hp != null ? companion.hp : maxHp;
    const hitBonus = wisMod + pb;
    const hitStr   = (hitBonus >= 0 ? '+' : '') + hitBonus;

    // Stats bar
    const STAT_LABELS = { for:'FUE', des:'DES', con:'CON', int:'INT', sab:'SAB', car:'CAR' };
    const statsHTML = Object.entries(beast.stats).map(([k, v]) => {
      const mod = Characters.calcMod(v);
      return `<div class="companion-stat">
        <div class="companion-stat-name">${STAT_LABELS[k]}</div>
        <div class="companion-stat-val">${v}</div>
        <div class="companion-stat-mod">${mod>=0?'+':''}${mod}</div>
      </div>`;
    }).join('');

    // Attacks — dmgFuerza se define acá porque la línea de ataque lo usa.
    const dmgFuerza = companion.forceDamage === true;
    const attacksHTML = beast.attacks.map(a => `
      <div class="companion-attack">
        <span class="companion-atk-name">${a.name}</span>
        <span class="companion-atk-bonus">${hitStr}</span>
        <span class="companion-atk-dmg">${a.damageDie}+${a.damageBonus + wisMod} ${dmgFuerza ? 'fuerza' : a.damageType.replace(/\s*\(.*\)$/, '')}${nivelRanger >= 11 ? ' ×2' : ''}</span>
      </div>`).join('');

    // Traits
    const traitsHTML = beast.traits.map(t => `
      <div class="companion-trait">
        <span class="companion-trait-name">${t.name}.</span>
        <span class="companion-trait-desc">${t.desc}</span>
      </div>`).join('');

    // HP bar percentage
    const hpPct  = Math.max(0, Math.min(100, (curHp / maxHp) * 100));
    const hpColor = hpPct > 60 ? 'var(--hp-bar-ok,#4caf50)' : hpPct > 25 ? 'var(--hp-bar-mid,#f0c040)' : 'var(--hp-bar-crit,#e05c2a)';

    /* Extras que desbloquean los niveles de subclase. Solo informativo:
       recuerdan qué puede hacer la bestia, sin tirar nada. */
    let extrasNivelHTML = '';
    if (nivelRanger >= 7) {
      extrasNivelHTML += `
      <div class="companion-extra-row">
        <span class="companion-extra-lbl">Nv7 · con su Acción Adicional:</span>
        <span class="companion-extra-chip">Dash</span>
        <span class="companion-extra-chip">Disengage</span>
        <span class="companion-extra-chip">Dodge</span>
        <span class="companion-extra-chip">Help</span>
        <button class="companion-extra-toggle ${dmgFuerza ? 'active' : ''}"
                onclick="App.toggleCompanionForceDamage()"
                title="Exceptional Training: puede cambiar su daño a fuerza">
          Daño: ${dmgFuerza ? 'fuerza' : 'normal'}
        </button>
      </div>`;
    }
    if (nivelRanger >= 11) {
      /* Bestial Fury (HU-30/31): dos ataques, y la primera vez por turno
         que la bestia golpea al objetivo marcado suma el daño de
         Hunter's Mark como fuerza. La app no sabe si impactó — lo marca
         el jugador. */
      const hmActiva = _esHuntersMark(c);
      const yaAplicado = (c.turn && c.turn.beast && c.turn.beast.hmBonusUsado) === true;
      const objetivo = c.markTarget;
      extrasNivelHTML += `
      <div class="companion-extra-row">
        <span class="companion-extra-lbl">Nv11 · Bestial Fury:</span>
        <span class="companion-extra-chip strong">Beast's Strike ×2</span>
      </div>`;
      if (hmActiva && _combatActive) {
        extrasNivelHTML += yaAplicado
          ? `<div class="bf-hm usado">✓ Bonus de Hunter's Mark ya usado este turno</div>`
          : `<div class="bf-hm">
               <span>+1d6 fuerza al primer golpe${objetivo ? ` contra ${objetivo.replace(/</g,'&lt;')}` : ''}</span>
               <button class="bf-btn" onclick="App.usarBonusHM()">Impactó — aplicar</button>
             </div>`;
      }
    }

    const caida = curHp <= 0;
    const companionTurn = (_char.turn && _char.turn.beast) || { action: false, bonus: false, reaction: false };
    return `
    <div class="equip-section companion-section${caida ? ' companion-down' : ''}" style="margin-top:14px;">
      <div class="rc-header" style="margin-bottom:6px;">
        <span class="rc-name">🐾 Primal Companion</span>
        ${caida ? '<span class="companion-down-tag">Caída</span>' : ''}
      </div>
      ${caida ? `<div class="companion-revive-row">
        <span class="companion-revive-txt">Tu bestia cayó.</span>
        <button class="companion-revive-btn" onclick="App.openCompanionRevive()">Restaurar (gasta slot)</button>
      </div>` : ''}

      <!-- Beast selector chips — toca la activa para desconjurar, otra para cambiar -->
      <div class="companion-beast-chips" style="margin-bottom:8px;">${beastChips}</div>

      <!-- Header: nombre y animal son editables (se guardan en companion) -->
      <div class="companion-header">
        <div class="companion-title">
          <span class="companion-emoji" data-bestia="${beastId || ''}" aria-hidden="true">${beast.emoji}</span>
          <div style="flex:1;min-width:0;">
            <input class="companion-name-input" value="${(companion.name || '').replace(/"/g,'&quot;')}"
                   placeholder="${beast.name}" maxlength="40"
                   onchange="App.setCompanionField('name', this.value)"
                   onclick="this.select()">
            <div class="companion-meta">
              <input class="companion-kind-input" value="${(companion.kind || '').replace(/"/g,'&quot;')}"
                     placeholder="¿qué animal?" maxlength="30"
                     onchange="App.setCompanionField('kind', this.value)"
                     onclick="this.select()">
              <span>${beast.size} ${beast.type} · ${fmtDist(beast.speed)}</span>
            </div>
            <div class="companion-senses">${beast.senses} · CD de salvación ${Characters.calcCD(c)}</div>
          </div>
        </div>
        <div class="companion-ac-badge" title="CA = 13 + tu modificador de Sabiduría (PHB 2024)">
          <div class="companion-ac-val">${ac}</div>
          <div class="companion-ac-lbl">CA</div>
          <div class="companion-ac-det">13 + SAB ${wisMod >= 0 ? '+' : ''}${wisMod}</div>
        </div>
      </div>

      <!-- HP tracker -->
      <div class="companion-hp-row">
        <span class="companion-hp-label">HP</span>
        <input type="number" class="companion-hp-input" value="${curHp}" min="0" max="${maxHp}"
               onchange="App.setCompanionHP(parseInt(this.value)||0)"
               onclick="this.select()">
        <span class="companion-hp-sep">/</span>
        <span class="companion-hp-max">${maxHp}</span>
        <button class="companion-hp-btn" onclick="App.setCompanionHP(${maxHp})" title="Curar al máximo">♥</button>
        <button class="companion-hp-btn" onclick="App.setCompanionHP(0)" title="Derribar">☠</button>
      </div>
      <!-- Ajuste rápido, como el tracker del PJ pero en pasos fijos -->
      <div class="companion-hp-adj">
        ${[-10,-5,-1,1,5,10].map(n => `<button class="companion-adj-btn ${n<0?'dmg':'heal'}"
          onclick="App.adjustCompanionHP(${n})">${n>0?'+':''}${n}</button>`).join('')}
      </div>
      <div class="companion-hp-bar">
        <div class="companion-hp-fill" style="width:${hpPct}%;background:${hpColor};"></div>
      </div>

      <!-- Stats -->
      <div class="companion-stats">${statsHTML}</div>

      <!-- Economía de acciones de la bestia (HU-23): lo que gasta el
           Ranger para comandarla es distinto de lo que ella ejecuta. -->
      ${_combatActive ? `
      <div class="beast-economy">
        <div class="be-row">
          <span class="be-lbl">La bestia:</span>
          ${['action:Acción', 'bonus:Adicional', 'reaction:Reacción'].map(par => {
            const [campo, etiqueta] = par.split(':');
            // La acción adicional de la bestia solo existe desde nivel 7.
            if (campo === 'bonus' && nivelRanger < 7) return '';
            const usado = (companionTurn[campo] === true);
            return `<button class="be-chip ${usado ? 'usado' : ''}"
                      onclick="App.toggleRecursoBestia('${campo}')">
                      <span class="be-dot"></span>${etiqueta}</button>`;
          }).join('')}
        </div>
        ${!companionTurn.action ? `
        <div class="be-row">
          <span class="be-lbl">Comandar:</span>
          <button class="be-cmd" onclick="App.comandarBestia('bonus')">Acción adicional</button>
          <button class="be-cmd" onclick="App.comandarBestia('attack')">Sacrificar ataque</button>
        </div>
        <div class="be-default">Si no la comandás, solo Esquiva.</div>`
        : `<div class="be-ready">✓ Comandada — puede usar Beast's Strike</div>`}
      </div>` : ''}

      ${_combatActive ? _especialDeBestia(c, beast, companion) : ''}

      <!-- Ataques -->
      <div class="companion-attacks-header">Ataques · Bono de golpe ${hitStr} (SAB+PB)</div>
      <div class="companion-attacks">${attacksHTML}</div>
      ${extrasNivelHTML}

      <!-- Rasgos -->
      <div class="companion-traits">${traitsHTML}</div>

      <!-- Notas del nivel: la bestia escala con el nivel de EXPLORADOR -->
      <div class="companion-level-note">
        Explorador Nv ${nivelRanger} · PB +${pb}${nivelRanger >= 7 ? ' · Entrenamiento excepcional' : ''}${nivelRanger >= 11 ? ' · Doble ataque' : ''}
      </div>
    </div>`;
  }

  const _reglaCambioBestiaTxt = '<b>Regla de mesa:</b> al terminar un descanso largo cambias de bestia gratis. En cualquier otro momento te cuesta 1 espacio de conjuro, 1 minuto y 1 nivel de Agotamiento.';

  function setCompanionBeast(beastId) {
    if (!_char) return;
    const beast   = Characters.PRIMAL_COMPANION_BEASTS[beastId];
    if (!beast) return;
    const companion = _char.companion || {};
    const currently = companion.beast;
    const summoned  = companion.summoned !== false && currently !== null;

    /* Se conserva el resto del objeto (name, kind, forceDamage): antes se
       reconstruía desde cero y el jugador perdía el nombre que le puso.
       El HP usa el nivel de EXPLORADOR, no el total del personaje. */
    if (currently === beastId && summoned) {
      // Tap on active beast → desconjurar (collapse to chips only)
      _char.companion = { ...companion, beast: beastId, summoned: false };
    } else {
      // Tap on inactive or different beast → conjurar
      const maxHp = beast.calcMaxHP(getRangerLevel(_char));
      const hp = (currently === beastId && companion.hp != null) ? companion.hp : maxHp;
      const base = { ...companion, beast: beastId, hp, summoned: true };
      // Al cambiar de bestia se limpia el estado de caída de la anterior.
      if (currently !== beastId) delete base.deathAt;
      _char.companion = base;
    }
    _saveChar();
    _renderCombateDer();
  }

  function clearCompanionBeast() {
    if (!_char) return;
    _char.companion = { beast: null, hp: 0 };
    _saveChar();
    _renderCombateDer();
  }

  // Nombre y tipo de animal los pone el jugador; si los deja vacíos se usa
  // el nombre del bloque como fallback.
  function setCompanionField(campo, valor) {
    if (!_char || !_char.companion) return;
    const v = String(valor || '').trim().slice(0, 40);
    if (v) _char.companion[campo] = v;
    else delete _char.companion[campo];
    _saveChar();
    _renderCombateDer();
  }

  // Marca cómo comandaste a la bestia. Solo afecta el tracker del turno.
  function useCompanionOrder(modo) {
    if (!_char) return;
    if (modo === 'bonus') {
      if (!_char.turn) _char.turn = {};
      _char.turn.bonus = true;
      _saveChar();
      _renderCombateTab();
      showToast('Acción Adicional usada — la bestia ataca');
    } else {
      showToast('Sacrificás uno de tus ataques para que ataque la bestia');
    }
  }

  function toggleCompanionForceDamage() {
    if (!_char || !_char.companion) return;
    _char.companion.forceDamage = !_char.companion.forceDamage;
    _saveChar();
    _renderCombateDer();
  }

  function adjustCompanionHP(delta) {
    if (!_char || !_char.companion) return;
    const cur = _char.companion.hp;
    const beast = Characters.PRIMAL_COMPANION_BEASTS[_char.companion.beast];
    const max = beast ? beast.calcMaxHP(getRangerLevel(_char)) : 0;
    setCompanionHP((cur != null ? cur : max) + delta);
  }

  function setCompanionHP(val) {
    if (!_char || !_char.companion) return;
    const beast  = Characters.PRIMAL_COMPANION_BEASTS[_char.companion.beast];
    const maxHp  = beast ? beast.calcMaxHP(getRangerLevel(_char)) : 0;
    const antes = _char.companion.hp;
    _char.companion.hp = Math.max(0, Math.min(maxHp, val));
    // Se anota cuándo cayó para poder avisar si pasó más de 1 hora (en 2024
    // revivirla cuesta un slot y se hace fuera de combate).
    if (_char.companion.hp === 0 && antes !== 0) _char.companion.deathAt = Date.now();
    if (_char.companion.hp > 0) delete _char.companion.deathAt;
    _saveChar();
    _renderCombateDer();
  }

  /* ── Restaurar el compañero caído gastando un espacio de conjuro ──── */
  function openCompanionRevive() {
    if (!_char || !_char.companion) return;
    const disponibles = [];
    for (let i = 1; i <= 9; i++) {
      const sl = _char.spellSlots && _char.spellSlots[i];
      if (sl && sl.max > 0 && sl.current > 0) disponibles.push({ nivel: i, ...sl });
    }
    let overlay = document.getElementById('compReviveOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'compReviveOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.onclick = (e) => { if (e.target === overlay) closeCompanionRevive(); };
      document.body.appendChild(overlay);
    }

    const deathAt = _char.companion.deathAt;
    const horas = deathAt ? (Date.now() - deathAt) / 3600000 : 0;
    const aviso = (deathAt && horas >= 1)
      ? `<div class="comp-revive-warn">Cayó hace ${horas < 24 ? Math.floor(horas) + ' h' : Math.floor(horas/24) + ' días'}.
         Revivirla requiere gastar 1 hora con el cuerpo de la bestia.</div>`
      : '';

    const cuerpo = disponibles.length
      ? `<div class="comp-revive-slots">${disponibles.map(sl =>
          `<button class="comp-revive-slot" onclick="App.reviveCompanion(${sl.nivel})">
             <span class="crs-lvl">Nivel ${sl.nivel}</span>
             <span class="crs-left">${sl.current}/${sl.max}</span>
           </button>`).join('')}</div>`
      : `<div class="comp-revive-empty">No te quedan espacios de conjuro.</div>`;

    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;width:100%;">
        <div class="modal-header" style="display:flex;align-items:center;justify-content:space-between;">
          <span>🐾 Restaurar compañero</span>
          <span class="ref-close" onclick="App.closeCompanionRevive()">✕</span>
        </div>
        <div class="modal-body">
          ${aviso}
          <div class="comp-revive-note">Gastá un espacio de conjuro para que vuelva con todos sus HP.</div>
          ${cuerpo}
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function closeCompanionRevive() {
    const o = document.getElementById('compReviveOverlay');
    if (o) o.style.display = 'none';
  }

  function reviveCompanion(nivelSlot) {
    if (!_char || !_char.companion) return;
    const sl = _char.spellSlots && _char.spellSlots[nivelSlot];
    if (!sl || sl.current <= 0) { showToast('Ese espacio ya está gastado'); return; }
    const beast = Characters.PRIMAL_COMPANION_BEASTS[_char.companion.beast];
    if (!beast) return;
    sl.current -= 1;
    const max = beast.calcMaxHP(getRangerLevel(_char));
    _char.companion.hp = max;
    delete _char.companion.deathAt;
    _saveChar();
    closeCompanionRevive();
    _renderCombateTab();
    _logCombat(`🐾 Compañero restaurado (slot ${nivelSlot}) · ${max} HP`, 'resource');
    showToast(`🐾 Compañero restaurado con ${max} HP`);
  }

  function _renderChoicesHistoryHTML(c) {
    const claseCfg = [...Characters.eleccionesEspecie(c), ...(Characters.CHOICES_CONFIG[c.clase] || [])];
    const existing = c.choices || {};

    // Filtrar choices que ya fueron respondidas (excluir spellPick / cantripPick que son hechizos)
    const done = claseCfg.filter(ch => {
      if (!existing[ch.id]) return false;
      if (ch.type === 'spellPick' || ch.type === 'cantripPick') return false;
      return true;
    });

    // También incluir spellPicks del sistema de known casters (claves spellPick-N)
    // No las listamos aquí — solo ASI, pick1, pickSkills, pickMultiple

    if (done.length === 0) return '';

    const STAT_LABELS = { for:'FUE', des:'DES', con:'CON', int:'INT', sab:'SAB', car:'CAR' };

    const rows = done.map(ch => {
      const val = existing[ch.id];
      let displayVal = '';

      if (ch.type === 'asi') {
        if (val.mode === 'feat') {
          const featDef = Characters.GENERAL_FEATS && Characters.GENERAL_FEATS.find(f => f.id === val.featId);
          displayVal = `🎓 Feat: ${featDef ? featDef.name : val.featId}`;
        } else if (val.mode === 'single') {
          displayVal = `+2 ${STAT_LABELS[val.stat] || val.stat}`;
        } else if (val.mode === 'split') {
          displayVal = `+1 ${STAT_LABELS[val.stat1] || val.stat1} / +1 ${STAT_LABELS[val.stat2] || val.stat2}`;
        }
      } else if (ch.type === 'pick1' || ch.type === 'pickMultiple') {
        // val puede ser string (pick1) o array (pickMultiple)
        const ids = Array.isArray(val) ? val : [val];
        const opts = ch.options || [];
        const names = ids.map(id => {
          const opt = opts.find(o => o.id === id || o.name === id);
          return opt ? opt.name : id;
        });
        displayVal = names.join(', ');
        // Para subclase: mostrar el nombre directamente si appliesSubclass
        if (ch.appliesSubclass) displayVal = c.subclase || displayVal;
      } else if (ch.type === 'pickLanguages') {
        displayVal = [].concat(val).join(', ');
      } else if (ch.type === 'pickSkills') {
        const skillNames = (Array.isArray(val) ? val : [val]).map(id => {
          const sk = Characters.SKILLS_DEF && Characters.SKILLS_DEF.find(s => s.id === id);
          return sk ? sk.name : id;
        });
        displayVal = skillNames.join(', ');
      }

      // Label legible del nivel
      const lvlLabel = ch.level ? `Nv${ch.level}` : '';
      const typeLabel = ch.type === 'asi' ? 'ASI' : ch.type === 'pick1' || ch.type === 'pickMultiple' ? 'Elección' : ch.type === 'pickLanguages' ? 'Idiomas' : 'Skills';

      return `
      <div class="choice-history-row">
        <div class="choice-history-info">
          <span class="choice-history-label">${ch.label}</span>
          <span class="choice-history-meta">${lvlLabel}${lvlLabel && typeLabel ? ' · ' : ''}${typeLabel}</span>
          <span class="choice-history-val">${displayVal}</span>
        </div>
        <button class="choice-history-btn" onclick="App.reopenChoice('${ch.id}')" title="Cambiar esta elección">Cambiar</button>
      </div>`;
    }).join('');

    return `
    <div class="equip-section" style="margin-top:12px;">
      <div class="rc-header" style="margin-bottom:6px;">
        <span class="rc-name">📋 Elecciones de Nivel</span>
      </div>
      ${rows}
    </div>`;
  }

  /* ── Feats del personaje, con lo que hace cada uno ──────────────────────
     Elegidos en una Mejora, del trasfondo, cargados como rasgo y el estilo de
     combate (en 2024 también es un feat). Se ve el resumen; al tocar, el detalle. */
  function _featsDelPersonaje(c) {
    const lista = [];
    const pon = (nombre, origen, d) => lista.push({ nombre, origen, desc: d.desc || '', full: d.fullDesc || '' });
    (c.features || []).forEach(f => {
      const d = Characters.fichaFeat(f.name);
      if (d || /^(Feat|Dote) ·/.test(f.source || '')) pon(f.name, f.source || '', d || f);
    });
    const bg = Characters.TRASFONDOS_CONFIG && Characters.TRASFONDOS_CONFIG[c.trasfondo];
    const dBg = bg && bg.feat && Characters.fichaFeat(bg.feat);
    if (dBg && !lista.some(x => Characters.fichaFeat(x.nombre) === dBg)) pon(bg.feat, `Trasfondo · ${c.trasfondo}`, dBg);
    const opciones = Object.values(Characters.CHOICES_CONFIG || {}).flat().flatMap(ch => (ch && ch.options) || []);
    Object.entries(c.choices || {}).forEach(([k, v]) => {
      const o = /^fighting-style/.test(k) && typeof v === 'string' && opciones.find(x => x.id === v);
      if (o) pon(o.name, 'Estilo de combate', o);
    });
    return lista;
  }

  function _renderFeatsHTML(c) {
    const lista = _featsDelPersonaje(c);
    if (!lista.length) return '';
    // El detalle repite nombre y requisito en la cabecera: aquí solo van los beneficios
    const detalle = t => t.split('\n').filter(l => l.startsWith('•')).map(l => {
      const m = l.slice(1).trim().match(/^([^:.]{3,45}): (.*)$/);
      return `<li>${m ? `<b>${_esc(m[1])}.</b> ${_esc(m[2].charAt(0).toUpperCase() + m[2].slice(1))}` : _esc(l.slice(1).trim())}</li>`;
    }).join('') || `<li>${_esc(t)}</li>`;
    return `
    <div class="equip-section feats-lista" style="margin-top:14px;">
      <div class="rc-name" style="margin-bottom:6px;">Feats</div>
      ${lista.map(f => {
        const cab = `<span class="feats-nombre">${_nmEs(f.nombre)}</span><span class="feats-origen">${_esc(f.origen)}</span><span class="feats-desc">${fmtDesc(_esc(f.desc))}</span>`;
        return f.full
          ? `<details class="feats-item"><summary>${cab}</summary><ul>${fmtDesc(detalle(f.full))}</ul></details>`
          : `<div class="feats-item">${cab}</div>`;
      }).join('')}
    </div>`;
  }

  function _renderRacialTraitsHTML(c) {
    if (!c.raza) return '';

    const razaCfg = Characters.RAZAS_CONFIG[c.raza];

    // Raza Custom o desconocida → textarea editable
    if (!razaCfg || c.raza === 'Custom') {
      return `
      <div class="equip-section" style="margin-top:14px;">
        <div class="rc-header" style="margin-bottom:6px;">
          <span class="rc-name">🧬 Rasgos Raciales — ${c.raza || 'Custom'}</span>
        </div>
        <textarea class="notes-area" style="min-height:80px;font-size:12px;"
          placeholder="Describí los rasgos especiales de tu raza…"
          oninput="App.setSpeciesTraits(this.value)">${c.speciesTraits || ''}</textarea>
      </div>`;
    }

    // Construir lista de traits: raza base + subraza
    const traits = [];

    // Darkvision como rasgo
    const dv = (c.subraza && razaCfg.subraces)
      ? (() => { const s = razaCfg.subraces.find(sr => sr.name === c.subraza); return (s && s.darkvision) || razaCfg.darkvision || 0; })()
      : razaCfg.darkvision || 0;
    if (dv > 0) {
      traits.push({ name: 'Visión en Penumbra', source: c.raza, desc: fmtDesc(`Puedes ver en penumbra hasta ${dv} m como si fuera luz tenue, y en oscuridad total como si fuera penumbra.`) });
    }

    // Traits base de la raza
    (razaCfg.traits || []).forEach(t => {
      const [name, ...rest] = t.split(' — ');
      traits.push({ name: name.trim(), source: c.raza, desc: rest.join(' — ').trim() });
    });

    // Traits de subraza
    if (c.subraza && razaCfg.subraces) {
      const sub = razaCfg.subraces.find(sr => sr.name === c.subraza);
      if (sub && sub.traits) {
        sub.traits.forEach(t => {
          const [name, ...rest] = t.split(' — ');
          traits.push({ name: name.trim(), source: c.subraza, desc: rest.join(' — ').trim() });
        });
      }
    }

    if (traits.length === 0) return '';

    const razaEmoji = razaCfg.emoji || '🧬';
    const subLabel = c.subraza ? ` · ${c.subraza}` : '';

    return `
    <div class="equip-section" style="margin-top:14px;">
      <div class="rc-name" style="margin-bottom:8px;">${razaEmoji} ${c.raza}${subLabel}</div>
      ${traits.map(t => `
        <div style="margin-bottom:10px;padding:8px 10px;background:var(--surface2,rgba(255,255,255,0.04));border-radius:8px;border-left:3px solid var(--accent2,#7eb8c9);">
          <div style="font-weight:700;font-size:13px;margin-bottom:2px;">${t.name}</div>
          <div style="font-size:10px;color:var(--text-dim);margin-bottom:4px;">${t.source}</div>
          ${t.desc ? `<div style="font-size:12px;line-height:1.5;color:var(--text-muted,var(--text));">${fmtDesc(t.desc)}</div>` : ''}
        </div>
      `).join('')}
    </div>`;
  }

  /* ══════════════════════════════════════════════════════
     HP
  ══════════════════════════════════════════════════════ */

  function setHP(val) {
    if (!_char) return;
    const prev = _char.hp.current;
    _char.hp.current = Math.max(0, Math.min(_char.hp.max, val || 0));
    _saveChar(true);
    _updateHPDisplay();
    _updateCombatHUD();
    if ((prev === 0) !== (_char.hp.current === 0)) _renderCombateIzq();
  }

  function setHPMax(val) {
    if (!_char || isNaN(val) || val < 1) return;
    _char.hp.max = val;
    _char.hp.current = Math.min(_char.hp.current, val);
    _saveChar(true);
    _updateHPDisplay();
    showToast(`HP máximo → ${val}`);
  }

  function adjustHP(delta) {
    if (!_char) return;
    if (delta < 0 && _char.resistTodo) {
      const antes = -delta;
      delta = -Math.floor(antes / 2);
      setTimeout(() => showToast(`Resistencia (${_char.resistTodo ? _char.resistTodo.fuente : 'Raven Queen'}): ${antes} → ${-delta}`), 50);
    }

    // Sync temp HP from input in case user typed but didn't blur
    const tempInput = document.getElementById('tempHPInput');
    if (tempInput) {
      const inputVal = parseInt(tempInput.value) || 0;
      if (inputVal !== _char.hp.temp) _char.hp.temp = Math.max(0, inputVal);
    }

    // HP temp absorben daño primero
    if (delta < 0 && _char.hp.temp > 0) {
      const absorbed = Math.min(_char.hp.temp, Math.abs(delta));
      _char.hp.temp -= absorbed;
      delta += absorbed;
      if (delta === 0) {
        showToast(`HP Temp absorbió ${absorbed} daño`);
        _saveChar(true);
        _updateHPDisplay();
        _updateTempHPDisplay();
        _updateCombatHUD();
        return;
      }
    }

    // Chequeo de concentración
    if (delta < 0) _checkConcAlert(Math.abs(delta));

    const prev = _char.hp.current;
    _char.hp.current = Math.max(0, Math.min(_char.hp.max, _char.hp.current + delta));
    _saveChar(true);
    _updateHPDisplay();
    _updateTempHPDisplay();
    _updateCombatHUD();
    _flashHP(delta < 0 ? 'dmg' : 'heal');

    // Combat log
    if (delta !== 0) {
      const actual = _char.hp.current - prev;
      if (actual < 0) _logCombat(`Recibió ${Math.abs(actual)} daño → ${_char.hp.current} HP`, 'dmg', { amount: Math.abs(actual) });
      else if (actual > 0) _logCombat(`Curado ${actual} HP → ${_char.hp.current} HP`, 'heal', { amount: actual });
    }


    // Al recuperar HP desde 0 → limpiar death saves
    if (prev === 0 && _char.hp.current > 0) {
      _char.deathSaves = { successes: 0, failures: 0 };
    }
    if ((prev === 0) !== (_char.hp.current === 0)) _renderCombateIzq();
  }

  function applyFreeHP() {
    const input = document.getElementById('hdrHPFree');
    if (!input) return;
    const val = parseInt(input.value);
    if (isNaN(val)) return;
    adjustHP(val);
    input.value = '';
    input.blur();
  }

  function applyFreeHPAs(sign) {
    const input = document.getElementById('hdrHPFree');
    if (!input) return;
    const val = parseInt(input.value);
    if (isNaN(val) || val <= 0) return;
    adjustHP(sign * val);
    input.value = '';
    input.blur();
  }

  function healFull() {
    if (!_char) return;
    _char.hp.current = _char.hp.max;
    _saveChar();
    _updateHPDisplay();
    showToast('HP al máximo ✦');
  }

  function setTempHP(val) {
    if (!_char) return;
    const newVal = Math.max(0, val || 0);
    _char.hp.temp = newVal;
    _saveChar();
    _updateTempHPDisplay();
    if (newVal > 0) showToast(`HP Temporales: ${newVal}`);
  }

  function adjustTempHP(delta) {
    if (!_char) return;
    const newVal = Math.max(0, (_char.hp.temp || 0) + delta);
    _char.hp.temp = newVal;
    _saveChar();
    _updateTempHPDisplay();
  }

  async function promptTempHP() {
    const val = await _pedir('PG temporales', '', { numero: true, ayuda: `Ahora tienes ${_char.hp.temp || 0}. No se suman: queda el mayor.` });
    if (val === null) return;
    const n = parseInt(val);
    if (!isNaN(n)) setTempHP(n);
  }

  function _updateTempHPDisplay() {
    const input = document.getElementById('tempHPInput');
    if (input && _char) input.value = _char.hp.temp;
    _updateHPDisplay();
  }

  /* ══════════════════════════════════════════════════════
     COMBAT HUD — barra fija siempre visible
  ══════════════════════════════════════════════════════ */

  function _updateCombatHUD() {
    const hud = document.getElementById('combatHUD');
    if (!hud || !_char) return;

    const { current, max, temp } = _char.hp;
    const pct = max > 0 ? Math.min(100, (current / max) * 100) : 0;
    const hpColor = pct <= 0 ? 'var(--hp-crit,#ff4040)' : pct <= 25 ? 'var(--hp-crit,#e05050)' : pct <= 50 ? 'var(--hp-mid,#e08050)' : 'var(--green-light)';
    const barColor = pct > 50 ? 'var(--green)' : pct > 25 ? 'var(--hp-bar-mid,#a0802a)' : 'var(--hp-bar-crit,#8a3a3a)';

    // Concentration
    const concSpell = _char.concentration
      ? (_char.spells || []).find(s => s.id === _char.concentration)
      : null;
    const concName = concSpell ? concSpell.name.replace(/\s*[◆†●○]/g,'') : null;

    // Key resources (first 2 non-zero resources)
    const keyResources = (_char.resources || []).filter(r => r.max > 0).slice(0, 2);

    // Slots — first non-exhausted level
    let firstSlot = null;
    for (let i = 1; i <= 9; i++) {
      const s = _char.spellSlots && _char.spellSlots[i];
      if (s && s.max > 0) { firstSlot = { level: i, ...s }; break; }
    }

    hud.innerHTML = `
      <div class="hud-hp" id="hudHP">
        <span class="hud-hp-num" style="color:${hpColor}">${current}</span>
        <span class="hud-hp-sep">/</span>
        <span class="hud-hp-max">${max}</span>
        ${temp > 0 ? `<span class="hud-hp-temp">+${temp}</span>` : ''}
        <div class="hud-hp-bar"><div class="hud-hp-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
      </div>
      <div class="hud-divider"></div>
      <div class="hud-conc ${concName ? 'active' : ''}">
        ${concName
          ? (() => {
              const rounds = _concRoundsActive();
              const roundsTag = rounds ? `<span class="hud-conc-rounds">R${rounds}</span>` : '';
              return `<span class="hud-conc-dot"></span><span class="hud-conc-name">${concName}</span>${roundsTag}
                      <button class="hud-conc-break" onclick="App.setConc(null)" title="Romper concentración">✕</button>`;
            })()
          : `<span class="hud-conc-none">Sin conc</span>`
        }
      </div>
      <div class="hud-divider"></div>
      <div class="hud-resources">
        ${keyResources.map(r =>
          `<div class="hud-res"><span class="hud-res-name">${r.name.split(' ')[0]}</span><span class="hud-res-val ${r.current === 0 ? 'empty' : ''}">${r.current}/${r.max}</span></div>`
        ).join('')}
        ${firstSlot ? `<div class="hud-res"><span class="hud-res-name">Nvl${firstSlot.level}</span><span class="hud-res-val ${firstSlot.current === 0 ? 'empty' : ''}">${firstSlot.current}/${firstSlot.max}</span></div>` : ''}
      </div>
      ${_combatActive ? `
      <div class="hud-divider"></div>
      <div class="hud-round">
        <span class="hud-round-label">Ronda</span>
        <span class="hud-round-num">${_combatRound}</span>
      </div>` : ''}`;
  }

  /* ══════════════════════════════════════════════════════
     HP SWIPE + CHIPS
  ══════════════════════════════════════════════════════ */

  function _setupHPSwipe() {
    const el = document.getElementById('hdrHP');
    if (!el) return;

    let startX = 0, startY = 0, moved = false;

    el.addEventListener('touchstart', e => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      moved = false;
    }, { passive: true });

    el.addEventListener('touchmove', e => {
      moved = true;
    }, { passive: true });

    el.addEventListener('touchend', e => {
      if (!moved) return;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = Math.abs(e.changedTouches[0].clientY - startY);
      if (Math.abs(dx) < 40 || dy > 60) return;

      const val = parseInt(document.getElementById('hdrHPFree').value);
      if (!val || val <= 0) { showToast('Ingresa un valor primero'); return; }

      if (dx < 0) {
        // Swipe left = daño
        adjustHP(-val);
        document.getElementById('hdrHPFree').value = '';
        _flashHP('dmg');
      } else {
        // Swipe right = curación
        adjustHP(val);
        document.getElementById('hdrHPFree').value = '';
        _flashHP('heal');
      }
    });
  }

  function _flashHP(type) {
    const el = document.getElementById('hdrHP');
    if (!el) return;
    el.classList.remove('hp-flash-dmg', 'hp-flash-heal');
    // Force reflow
    void el.offsetWidth;
    el.classList.add(type === 'dmg' ? 'hp-flash-dmg' : 'hp-flash-heal');
    setTimeout(() => el.classList.remove('hp-flash-dmg', 'hp-flash-heal'), 600);
  }

  /* ══════════════════════════════════════════════════════
     ROUND & TURN TRACKER
  ══════════════════════════════════════════════════════ */

  function startCombat() {
    _combatRound = 1;
    _combatTurn  = 1;
    _combatActive = true;
    // Agregar PJ al tracker si no está ya
    if (!_combatants.find(x => x.isPlayer)) {
      _combatants.push({
        id: 'player', name: _char.name || 'PJ',
        init: null, ac: Characters.calcCA(_char),
        isPlayer: true, status: 'ok', conditions: [],
      });
      _sortCombatants();
      _activeTurnId = _combatants[0]?.id ?? null;
    }
    _updateRoundDisplay();
    _updateCombatHUD();
    _renderCombateDer();
    _logCombat('⚔ Combate iniciado', 'info');

    // Toast con resumen de recursos disponibles
    const readyParts = [];
    (_char.resources || []).filter(r => r.max > 0).forEach(r => {
      const pct = r.current / r.max;
      const color = pct === 1 ? 'var(--gold)' : pct === 0 ? 'var(--red-light)' : 'var(--text-mid)';
      const icon  = pct === 1 ? '✓' : pct === 0 ? '✗' : `${r.current}/${r.max}`;
      readyParts.push(`<span style="color:${color}">${icon} ${r.name}</span>`);
    });
    if (_char.subclase === 'Echo Knight') {
      const echoColor = _char.echoActive ? 'rgba(160,120,240,0.9)' : 'var(--text-mid)';
      readyParts.unshift(`<span style="color:${echoColor}">👻 Echo ${_char.echoActive ? 'activo' : 'listo'}</span>`);
    }
    const resourceSummary = readyParts.length
      ? `<br><span style="opacity:0.7;font-size:10px;">${readyParts.join(' &nbsp;·&nbsp; ')}</span>`
      : '';
    showToast(`⚔ Combate iniciado — Ronda 1${resourceSummary}`, 'combat', 5000);
  }

  function nextCombatTurn() {
    if (!_combatActive) { startCombat(); return; }
    _combatTurn++;
    _advanceInitTurn();
    _updateRoundDisplay();
    _updateCombatHUD();
    endTurn();
  }

  function nextCombatRound() {
    if (!_combatActive) { startCombat(); return; }
    _combatRound++;
    _combatTurn = 1;
    _updateRoundDisplay();
    _updateCombatHUD();
    _updateConcBlock();
    endTurn();
    // Avisar si la concentración está por vencer
    if (_char && _char.concentration) {
      const sp = (_char.spells || []).find(s => s.id === _char.concentration);
      const maxRounds = _spellDurationToRounds(sp);
      const rounds = _concRoundsActive();
      if (maxRounds && rounds) {
        const left = maxRounds - rounds + 1;
        if (left === 0) showToast(`◇ ${sp ? sp.name : 'Concentración'} terminó (${maxRounds} rondas)`, 'warn');
        else if (left <= 2) showToast(`⚠ ${sp ? sp.name : 'Conc'} — quedan ${left} ronda${left > 1 ? 's' : ''}`, 'warn');
        else showToast(`Ronda ${_combatRound} · ◆ R${rounds}`);
      } else {
        showToast(`Ronda ${_combatRound} · ◆ R${rounds || '?'}`);
      }
    } else {
      showToast(`Ronda ${_combatRound}`);
    }
  }

  function resetCombat() {
    if (_char && _char.resistTodo) { delete _char.resistTodo; _saveChar(true); }
    _combatRound = 0;
    _combatTurn  = 0;
    _combatActive = false;
    _enemies = [];
    _combatants = [];
    _activeTurnId = null;
    if (_combatPanelOpen) toggleCombatPanel();
    _updateRoundDisplay();
    _updateCombatHUD();
    _renderCombateDer();
    showToast('Combate terminado');
  }

  /* ── Enemy Tracker ── */
  function addEnemy() {
    const nameEl = document.getElementById('enemyNameInput');
    const acEl   = document.getElementById('enemyACInput');
    const name = nameEl.value.trim() || `Enemigo ${_enemies.length + 1}`;
    const ac   = parseInt(acEl.value) || 0;
    _enemies.push({ id: ++_enemyIdSeq, name, ac, status: 'ok' });
    nameEl.value = '';
    acEl.value   = '';
    nameEl.focus();
    _renderEnemyTracker();
  }

  function moveEnemy(id, dir) {
    const idx = _enemies.findIndex(x => x.id === id);
    if (idx < 0) return;
    const swapIdx = idx + dir;
    if (swapIdx < 0 || swapIdx >= _enemies.length) return;
    [_enemies[idx], _enemies[swapIdx]] = [_enemies[swapIdx], _enemies[idx]];
    _renderEnemyTracker();
  }

  function toggleEnemyBleeding(id) {
    const e = _enemies.find(x => x.id === id);
    if (!e) return;
    e.status = e.status === 'bleeding' ? 'ok' : 'bleeding';
    _renderEnemyTracker();
  }

  function removeEnemy(id) {
    _enemies = _enemies.filter(x => x.id !== id);
    _renderEnemyTracker();
  }

  function editEnemyAC(id) {
    const e = _enemies.find(x => x.id === id);
    if (!e) return;
    const el = document.getElementById(`et-ac-${id}`);
    if (!el) return;
    el.outerHTML = `<input type="number" id="et-ac-edit-${id}" class="et-ac-edit" value="${e.ac}" min="0" max="40"
      onblur="App._saveEnemyAC(${id})" onkeydown="if(event.key==='Enter'||event.key==='Escape') this.blur()" style="width:46px;">`;
    setTimeout(() => { const i = document.getElementById(`et-ac-edit-${id}`); if(i){i.focus();i.select();} }, 20);
  }

  function _saveEnemyAC(id) {
    const e = _enemies.find(x => x.id === id);
    const input = document.getElementById(`et-ac-edit-${id}`);
    if (!e || !input) return;
    e.ac = Math.max(0, parseInt(input.value) || 0);
    _renderEnemyTracker();
  }

  // ── Initiative Tracker ───────────────────────────────────────────────────

  function _sortCombatants() {
    // Orden ascendente: 1 = primero, 2 = segundo, etc.
    // Combatientes sin orden (init=0 o null) van al final
    _combatants.sort((a, b) => {
      const oa = a.init ?? -99;
      const ob = b.init ?? -99;
      return ob - oa; // mayor iniciativa primero (D&D estándar)
    });
  }

  function _advanceInitTurn() {
    if (!_combatants.length) return;
    const alive = _combatants.filter(x => x.status !== 'dead');
    if (!alive.length) return;
    const idx = alive.findIndex(x => x.id === _activeTurnId);
    const next = alive[(idx + 1) % alive.length];
    _activeTurnId = next.id;
    _renderInitTracker();
    // Si volvemos al primero → nueva ronda
    if (idx >= alive.length - 1) {
      // La nueva ronda ya la maneja nextCombatRound o el propio ciclo
    }
  }

  function _renderInitTracker() {
    const container = document.getElementById('initTracker');
    if (!container) return;

    let html = '';

    // Lista de combatientes
    _combatants.forEach((c) => {
      const isActive    = c.id === _activeTurnId && _combatActive;
      const isDead      = c.status === 'dead';
      const isBlood     = c.status === 'bloodied';
      const statusClass = isDead ? ' it-dead' : isBlood ? ' it-bloodied' : '';
      const activeClass = isActive ? ' it-active' : '';
      const statusIcon  = isDead ? '☠' : isBlood ? '🩸' : '⚪';

      html += `
      <div class="it-row${statusClass}${activeClass}" id="it-row-${c.id}"
           draggable="true"
           ondragstart="App._itDragStart(event,'${c.id}')"
           ondragover="App._itDragOver(event)"
           ondrop="App._itDrop(event,'${c.id}')"
           ondragend="App._itDragEnd()">
        <div class="it-row-main">
          ${isActive ? '<span class="it-turn-arrow">▶</span>' : '<span class="it-turn-spacer"></span>'}
          <span class="it-drag-handle">⠿</span>
          <input type="number" class="it-inline-num${c.init === null ? ' it-init-missing' : ''}" value="${c.init ?? ''}" min="1" max="99"
                 placeholder="?" title="${c.init === null ? 'Sin iniciativa — ingresa un número' : 'Orden de turno'}"
                 onchange="App.setCombatantInit('${c.id}',this.value)"
                 onclick="this.select()">
          <span class="it-name ${c.isPlayer ? 'it-player' : ''}">${c.name}</span>
          <input type="number" class="it-inline-num it-inline-ca" value="${c.ac || ''}" min="0" max="40"
                 placeholder="CA" title="Clase de Armadura"
                 onchange="App.setCombatantAC('${c.id}',this.value)"
                 onclick="this.select()">
          <div class="it-actions">
            <button class="it-status-btn" onclick="App.cycleCombatantStatus('${c.id}')" title="Estado">${statusIcon}</button>
            <button class="it-del-btn" onclick="App.removeCombatant('${c.id}')">✕</button>
          </div>
        </div>
      </div>`;
    });

    // Fila para agregar — al final
    html += `
    <div class="it-add-row">
      <input type="text"   id="itNameInput"  class="it-input"        placeholder="Nombre enemigo"  maxlength="24"
             onkeydown="if(event.key==='Enter')App.addCombatant()">
      <button class="it-add-btn" onclick="App.addCombatant()" title="Agregar">+</button>
    </div>`;

    container.innerHTML = html;
  }

  const _COND_ICON = {
    'Envenenado':'🤢','Cegado':'🙈','Asustado':'😨','Paralizado':'⚡',
    'Restringido':'🕸','Aturdido':'💫','Derribado':'⬇','Invisible':'👻',
    'Encantado':'💜','Agotado':'😴','Incapacitado':'🚫','Sordo':'🔇',
    'Petrificado':'🗿','Agarrado':'🤝',
  };

  function addCombatant() {
    const name = document.getElementById('itNameInput')?.value.trim() || `Enemigo ${_combatants.length + 1}`;
    const id   = 'c' + (++_combatantSeq);
    _combatants.push({ id, name, init: null, ac: 0, isPlayer: false, status: 'ok', conditions: [] });
    _sortCombatants();
    if (!_activeTurnId && _combatants.length) _activeTurnId = _combatants[0].id;
    // Limpiar inputs
    ['itNameInput'].forEach(id => {
      const el = document.getElementById(id); if (el) el.value = '';
    });
    document.getElementById('itNameInput')?.focus();
    _renderInitTracker();
  }

  function removeCombatant(id) {
    _combatants = _combatants.filter(x => x.id !== id);
    if (_activeTurnId === id) _activeTurnId = _combatants[0]?.id ?? null;
    _renderInitTracker();
  }

  function cycleCombatantStatus(id) {
    const c = _combatants.find(x => x.id === id);
    if (!c) return;
    const cycle = { ok: 'bloodied', bloodied: 'dead', dead: 'ok' };
    c.status = cycle[c.status] || 'ok';
    _renderInitTracker();
  }

  function editCombatantInit(id) { /* legacy — ahora se edita inline */ }

  function setCombatantInit(id, val) {
    const c = _combatants.find(x => x.id === id);
    if (!c) return;
    const n = parseInt(val);
    c.init = isNaN(n) ? null : Math.max(1, n);
    _sortCombatants();
    _renderInitTracker();
  }

  function setCombatantAC(id, val) {
    const c = _combatants.find(x => x.id === id);
    if (!c) return;
    const n = parseInt(val);
    c.ac = isNaN(n) ? 0 : Math.max(0, n);
    _renderInitTracker();
  }

  async function editCombatantHP(id) {
    const c = _combatants.find(x => x.id === id);
    if (!c) return;
    const val = await _pedir(`PG de ${c.name}`, c.hp ?? '', { numero: true });
    if (val === null) return;
    const n = parseInt(val);
    if (!isNaN(n)) {
      c.hp = Math.max(0, n);
      if (!c.maxHp) c.maxHp = n;
      if (c.hp === 0) c.status = 'dead';
      else if (c.maxHp && c.hp <= c.maxHp / 2) c.status = 'bloodied';
      else c.status = 'ok';
      _renderInitTracker();
    }
  }

  // Avanzar turno al combatiente del tracker (click en flecha)
  function setActiveTurn(id) {
    _activeTurnId = id;
    _renderInitTracker();
  }

  // Drag & drop del tracker
  let _itDragId = null;
  function _itDragStart(e, id) {
    _itDragId = id;
    e.currentTarget.classList.add('it-dragging');
    e.dataTransfer.effectAllowed = 'move';
  }
  function _itDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    e.currentTarget.classList.add('it-drag-over');
  }
  function _itDrop(e, targetId) {
    e.preventDefault();
    if (!_itDragId || _itDragId === targetId) return;
    const from = _combatants.findIndex(x => x.id === _itDragId);
    const to   = _combatants.findIndex(x => x.id === targetId);
    if (from < 0 || to < 0) return;
    const [moved] = _combatants.splice(from, 1);
    _combatants.splice(to, 0, moved);
    _itDragId = null;
    _renderInitTracker();
  }
  function _itDragEnd() {
    _itDragId = null;
    document.querySelectorAll('.it-row').forEach(r => r.classList.remove('it-dragging','it-drag-over'));
  }

  // Legacy — mantener compatibilidad con funciones antiguas que pueden llamarse
  function addEnemy() { addCombatant(); }
  function removeEnemy(id) { removeCombatant(id); }
  function toggleEnemyBleeding(id) { cycleCombatantStatus(id); }
  function editEnemyAC(id) { editCombatantInit(id); }
  function _saveEnemyAC(id) {}
  function moveEnemy() {}
  let _etDragId = null;
  function _etDragStart() {} function _etDragOver() {} function _etDrop() {} function _etDragEnd() {}

  /* El ⚔️ flotante solo existe en combate: fuera de él tapaba la lectura.
     Se inicia desde el botón del encabezado, que en combate muestra la
     ronda y abre el panel. */
  function _syncBotonesCombate() {
    const fab = document.getElementById('combatFab');
    if (fab) fab.style.display = _combatActive ? '' : 'none';
    const btn = document.getElementById('hdrCombatBtn');
    if (btn) {
      btn.textContent = _combatActive ? `⚔️ Ronda ${_combatRound}` : '⚔️ Combate';
      btn.title = _combatActive ? 'Abrir panel de combate' : 'Iniciar combate';
      btn.classList.toggle('activo', _combatActive);
    }
  }

  function botonCombate() {
    if (!_combatActive) startCombat();
    if (!_combatPanelOpen) toggleCombatPanel();
  }

  function _updateRoundDisplay() {
    _syncBotonesCombate();
    const el = document.getElementById('roundDisplay');
    if (!el) return;
    if (!_combatActive) {
      el.innerHTML = `<button class="round-start-btn" onclick="App.startCombat()">⚔️ Iniciar combate</button>`;
    } else {
      el.innerHTML = `
        <div class="round-tracker">
          <div class="round-info">
            <span class="round-label">Ronda</span>
            <span class="round-num">${_combatRound}</span>
            <span class="round-label" style="margin-left:10px;">Turno</span>
            <span class="round-num" style="color:var(--text-mid);">${_combatTurn}</span>
          </div>
          <div class="round-btns">
            <button class="round-btn" onclick="App.nextCombatTurn()" title="Siguiente turno (fin del tuyo)">Siguiente turno</button>
            <button class="round-btn gold" onclick="App.nextCombatRound()" title="Nueva ronda">+ Ronda</button>
            <button class="round-btn danger" onclick="App.resetCombat()">Fin</button>
          </div>
        </div>`;
    }
  }

  /* ══════════════════════════════════════════════════════
     TURN TRACKER
  ══════════════════════════════════════════════════════ */

  function toggleTurn(action) {
    if (!_char) return;
    _char.turn[action] = !_char.turn[action];
    if (!_char.turn[action] && _char.turn.espacio && _char.turn.espacio.campo === action) delete _char.turn.espacio;
    _saveChar();
    const btn = document.getElementById('turn' + action.charAt(0).toUpperCase() + action.slice(1));
    if (btn) {
      btn.classList.toggle('used', _char.turn[action]);
    }
  }

  function endTurn() {
    if (!_char) return;
    _char.turn = { action: false, bonus: false, reaction: false, movement: false };
    _saveChar();
    ['Action','Bonus','Reaction','Movement'].forEach(a => {
      const btn = document.getElementById('turn' + a);
      if (btn) btn.classList.remove('used');
    });
    if (_combatActive) showToast(`↺ Turno ${_combatTurn} terminado`);
    else showToast('Turno reiniciado');
  }

  /* ══════════════════════════════════════════════════════
     CONCENTRACIÓN
  ══════════════════════════════════════════════════════ */

  function _concRoundsActive() {
    if (!_char.concentration || !_char.concentrationRound || !_combatActive) return null;
    return Math.max(0, _combatRound - _char.concentrationRound) + 1;
  }

  // ¿La concentración actual es Hunter's Mark? Lo usan el target tracker
  // y Relentless Hunter.
  function _esHuntersMark(c, spellId) {
    const id = spellId !== undefined ? spellId : (c && c.concentration);
    if (!id) return false;
    const sp = ((c && c.spells) || []).find(x => x.id === id);
    return /hunter'?s mark/i.test((sp && sp.name) || id);
  }

  function setConc(spellId) {
    if (!_char) return;
    if (spellId) {
      const sp = (_char.spells || []).find(s => s.id === spellId);
      _logCombat(`◆ Concentración: ${sp ? sp.name : spellId}`, 'cond');
      _char.concentrationRound = _combatActive ? _combatRound : 0;
    } else if (_char.concentration) {
      _logCombat('◇ Concentración rota', 'cond');
      _char.concentrationRound = 0;
    }
    // El objetivo marcado vive mientras dure la concentración.
    if (!spellId || !_esHuntersMark(_char, spellId)) delete _char.markTarget;
    _char.concentration = spellId;
    _saveChar();
    // Re-render completo del bloque (más simple y correcto)
    const concBtns = document.getElementById('concBtns');
    if (concBtns) concBtns.innerHTML = _buildConcBtns(_char);
    // Update concentration block styling and HUD
    _updateConcBlock();
    _updateCombatHUD();
    _updateHeaderStatus();
  }

  function _updateConcBlock() {
    if (!_char) return;
    const block = document.querySelector('.conc-block');
    if (!block) return;
    block.classList.toggle('conc-active', !!_char.concentration);

    const label = block.querySelector('.conc-label');
    if (label) {
      if (_char.concentration) {
        const rounds = _concRoundsActive();
        const sp = (_char.spells || []).find(s => s.id === _char.concentration);
        // Intentar parsear duración máxima del hechizo (ej: "1 minuto" = 10 rondas)
        const maxRounds = _spellDurationToRounds(sp);
        const roundsLeft = maxRounds ? maxRounds - (rounds || 0) + 1 : null;
        let labelText = '◆ Concentración activa';
        if (rounds) {
          labelText += `  ·  R${rounds}`;
          if (maxRounds) {
            labelText += `/${maxRounds}`;
            if (roundsLeft <= 2) labelText += ' ⚠';
          }
        }
        label.textContent = labelText;
      } else {
        label.textContent = 'Concentración';
      }
    }
  }

  function _spellDurationToRounds(sp) {
    if (!sp || !sp.duration) return null;
    // Acepta las formas cortas de los datos ('1 min', 'Conc. 1 h', '10 min'):
    // antes solo '1 minuto'/'1 hora' y el contador de rondas casi nunca arrancaba.
    const d = sp.duration.toLowerCase();
    const m = d.match(/(\d+)\s*(rondas?|rounds?|min(?:utos?|utes?)?|h(?:oras?|ours?)?)\b/);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    if (/^r/.test(m[2])) return n;
    if (/^min/.test(m[2])) return n * 10;
    // Más de 1 hora no se cuenta en rondas (no tiene sentido en combate).
    return n <= 1 ? n * 600 : null;
  }

  /* ══════════════════════════════════════════════════════
     MODAL DE REFERENCIA DE ACCIÓN (ataque arma / hechizo)
     openActionRefModal(kind, data) — kind: 'attack' | 'save' | 'utility'
  ══════════════════════════════════════════════════════ */

  // Estadísticas de save reconocibles en el texto de un hechizo (desc/fullDesc).
  // Heurística simple de texto — si no aparece ninguna, se omite el dato en vez de adivinar.
  const _SAVE_STAT_WORDS = [
    { re: /save\s+sab|save\s+wis|sab\b.*save|wisdom saving/i, label: 'SAB' },
    { re: /save\s+des|save\s+dex|dexterity saving/i, label: 'DES' },
    { re: /save\s+con|constitution saving/i, label: 'CON' },
    { re: /save\s+for|save\s+str|strength saving/i, label: 'FOR' },
    { re: /save\s+int|intelligence saving/i, label: 'INT' },
    { re: /save\s+car|save\s+cha|charisma saving/i, label: 'CAR' },
  ];

  function _inferSaveStat(sp) {
    const text = `${sp.desc || ''} ${sp.fullDesc || ''}`;
    for (const s of _SAVE_STAT_WORDS) {
      if (s.re.test(text)) return s.label;
    }
    return null;
  }

  // Decide el tipo de popup de referencia para un hechizo según los datos disponibles.
  // Sin campo explícito attackType en los datos — se infiere de texto (desc/fullDesc).
  // Por defecto ('utility') si no hay señal confiable de ataque o save.
  function _inferSpellRefKind(sp) {
    const text = `${sp.desc || ''} ${sp.fullDesc || ''}`;
    if (/ataque de conjuro/i.test(text)) return 'attack';
    if (/\bsave\b/i.test(text)) return 'save';
    return 'utility';
  }

  // Separa daño condicional en casos independientes para mostrarlos como chips
  // distintos. Ej: "1d8 necrótico (2d12 si ya tiene daño)" → dos casos, cada
  // uno con su fórmula y su condición. Si no hay paréntesis con condición,
  // devuelve un solo caso con el string tal cual.
  function _splitConditionalDamage(dmg) {
    if (!dmg) return [];
    const m = dmg.match(/^(.+?)\s*\((\d+d\d+[^)]*)\)\s*$/);
    if (!m) return [{ formula: dmg.trim(), cond: null }];

    const base = m[1].trim();
    const inner = m[2].trim();
    // Dentro del paréntesis: "2d12 si ya tiene daño" → fórmula + condición
    const im = inner.match(/^(\d+d\d+(?:\s*\+\s*\d+)?)\s*(.*)$/);
    if (!im) return [{ formula: dmg.trim(), cond: null }];

    return [
      { formula: base, cond: 'caso normal' },
      { formula: im[1].trim(), cond: im[2].trim() || 'caso alternativo' },
    ];
  }

  /* Potent Spellcasting (Blessed Strikes 2024, nv7 de Clérigo): suma el mod.
     de SAB al daño de los trucos de Clérigo. Devuelve el bono o 0. Los trucos
     de Magic Initiate (†) son de otra lista y no cuentan. */
  function _bonoPotente(sp) {
    const c = _char;
    if (!c || !sp || sp.level !== 0 || sp.mi) return 0;
    const bs = c.choices && c.choices['blessed-strikes'];
    if ((bs && (bs.id || bs)) !== 'bs-potent-spellcasting') return 0;
    const cl = Array.isArray(c.classes) && c.classes.length
      ? (c.classes.find(x => x.name === 'Clérigo') || {}).level || 0
      : (c.clase === 'Clérigo' ? c.nivel : 0);
    return cl >= 7 ? Characters.calcMod(c.stats.sab) : 0;
  }

  /* Los trucos de daño suben de dados con el nivel del personaje: ×2 en nv5,
     ×3 en nv11, ×4 en nv17. Solo si el texto es daño (trae tipo de daño): así
     Guidance o Resistance (1d4) no escalan. Shillelagh y Eldritch Blast escalan
     distinto (dado mayor / más rayos) y quedan fuera. */
  const _TIPO_DAÑO = /(radiante|necrótico|fuego|frío|rayo|relámpago|trueno|ácido|veneno|psíquico|fuerza|perforante|cortante|contundente)/i;
  const _TRUCOS_SIN_ESCALA = /^(shillelagh|eldritch-blast|booming-blade|green-flame)/;
  function _escalarTruco(sp, txt) {
    if (!txt || !sp || sp.level !== 0 || _TRUCOS_SIN_ESCALA.test(sp.id || '') || !_TIPO_DAÑO.test(txt)) return txt;
    const nv = (_char && _char.nivel) || 1;
    const k = nv >= 17 ? 4 : nv >= 11 ? 3 : nv >= 5 ? 2 : 1;
    return k === 1 ? txt : String(txt).replace(/(\d+)d(\d+)/g, (m, n, d) => `${n * k}d${d}`);
  }
  // Daño de un truco ya escalado y con Potent Spellcasting si corresponde.
  const _dañoTruco = (sp, txt) => _sumarADados(_escalarTruco(sp, txt), _TIPO_DAÑO.test(txt || '') ? _bonoPotente(sp) : 0);

  // "1d8 necrótico (1d12 si…)" + 4 → "1d8+4 necrótico (1d12+4 si…)"
  function _sumarADados(txt, n) {
    if (!txt || !n) return txt;
    return String(txt).replace(/(\d+d\d+)(?:\s*\+\s*(\d+))?/g, (m, d, fijo) => `${d}+${(parseInt(fijo) || 0) + n}`);
  }

  function _spellRefData(sp) {
    const kind = _inferSpellRefKind(sp);
    // Bonuses pasivos de la tabla curada que aplican al daño de conjuros
    const passiveBonuses = Characters.getPassiveDamageBonuses(_char, 'spell');
    // El popup responde una sola pregunta: "¿qué dados tiro?". Alcance, casteo
    // y duración NO se repiten acá — ya están en la tarjeta del conjuro.
    if (kind === 'attack') {
      const atkBonus = Characters.calcAtaqueBonus(Characters.charParaConjuro(_char, sp));
      return {
        kind, title: sp.name, icon: '✨', passiveBonuses,
        attackFormula: atkBonus != null ? `d20+${atkBonus}` : null,
        damage: _dañoTruco(sp, sp.damage) || null,
        meta: [], note: null,
      };
    }
    if (kind === 'save') {
      return {
        kind, title: sp.name, icon: '✨', passiveBonuses,
        cd: Characters.calcCD(Characters.charParaConjuro(_char, sp)),
        saveStat: _inferSaveStat(sp),
        damage: _dañoTruco(sp, sp.damage) || null,
        meta: [], note: null,
      };
    }
    // utility: mostrar solo la fórmula de dados, no el desc completo (eso ya
    // está en la tarjeta). Si el conjuro no tira dados, no hay chip que mostrar.
    return {
      kind, title: sp.name, icon: '✨',
      // Prioridad: el efecto anunciable completo ("hasta 3 criaturas +1d4 a
      // ataques y saves") es más útil en mesa que la fórmula suelta ("1d4").
      effect: sp.damage || _extractEffect(sp.desc) || _extractDiceFormula(sp.desc),
      meta: [], note: null,
    };
  }

  // Extrae solo la fórmula de dados de un texto libre (ej. de un desc largo
  // saca "2d4+4"). Devuelve null si el texto no tiene ninguna tirada.
  function _extractDiceFormula(text) {
    if (!text) return null;
    const m = text.match(/\d+d\d+(?:\s*\+\s*\w+)?/i);
    return m ? m[0].replace(/\s+/g, '') : null;
  }

  // Segmentos del desc que son metadata (ya visible en la tarjeta) o comentario
  // táctico — se descartan para dejar solo el efecto que se anuncia en voz alta.
  const _DESC_META = /^(acción|accion|bonus action|acción de bonus|reacción|toque|uno mismo|auto|ritual|conc|concentración|sin concentración|instant|\d+\s*(m|ft|min|h|ronda|turno)s?|hasta \d+\s*(min|h)|nivel \d|\d+\s*(min|h))/i;
  const _DESC_TACTICO = /(ideal|excelente|imprescindible|tu (buff|hechizo)|usar con|lanzar al inicio|muy útil|clave para|prioridad|siempre tener|peor que|inferior|escala|situacional|necesario)/i;

  // Efecto anunciable: "+5 HP máximos y +5 HP actuales" en vez del desc entero.
  // Los desc del proyecto usan "·" como separador de segmentos.
  function _extractEffect(desc) {
    if (!desc) return null;
    const partes = desc.split('·').map(s => s.trim()).filter(Boolean);
    const utiles = partes.filter(p => !_DESC_META.test(p) && !_DESC_TACTICO.test(p));
    if (!utiles.length) return null;
    // En mesa el dado es lo primero que se anuncia: cualquier segmento con
    // fórmula (2d4+4 HP) gana sobre el resto, aunque sea corto. Sin esto el
    // filtro de "3 palabras o más" descartaba justo el dato más importante
    // (Healing Word perdía "2d4+4 HP" y dejaba solo la nota táctica).
    const conDados = utiles.filter(p => /\d+d\d+/.test(p));
    if (conDados.length) {
      const txtDados = conDados.join(' · ');
      return txtDados.length > 80 ? conDados[0] : txtDados;
    }
    // Descartar fragmentos sueltos sin información accionable (ej. "ilimitado",
    // "save WIS" a secas): un chip de una sola palabra no aporta nada.
    const sustanciales = utiles.filter(p => p.split(/\s+/).length >= 3);
    const finales = sustanciales.length ? sustanciales : utiles;
    const txt = finales.join(' · ');
    return txt.length > 80 ? finales[0] : txt;
  }

  // Un chip por cada caso de daño. Con daño condicional (ej. Toll the Dead)
  // salen dos chips, cada uno rotulado con su condición.
  function _damageChipsHTML(dmg) {
    const cases = _splitConditionalDamage(dmg);
    if (!cases.length) return '';
    if (cases.length === 1) {
      return `<div class="ref-formula-chip"><div class="f">${cases[0].formula}</div><div class="l">Daño</div></div>`;
    }
    return cases.map(c =>
      `<div class="ref-formula-chip"><div class="f">${c.formula}</div><div class="l">${c.cond}</div></div>`
    ).join('');
  }

  // Chips de bonuses pasivos automáticos (Blessed Strikes, Radiant Strikes...).
  // Vienen SOLO de la tabla curada Characters.PASSIVE_DAMAGE_FEATURES — nunca
  // se infieren parseando descripciones.
  function _passiveBonusChipsHTML(bonuses) {
    if (!bonuses || !bonuses.length) return '';
    return `<div class="ref-formula-row">` + bonuses.map(b =>
      `<div class="ref-formula-chip ref-formula-chip--bonus">
         <div class="f">+${b.dice} ${b.damageType}</div>
         <div class="l">${b.label}${b.note ? ` · ${b.note}` : ''}</div>
       </div>`
    ).join('') + `</div>`;
  }

  /* ── Bloque destacado "lo que anuncio en voz alta" ──────────────────
     Une CD y daño en UNA sola unidad visual para poder decir de corrido
     "save de Sabiduría contra 17, 2d12 necróticos" sin buscar en el modal.
     Devuelve '' si el hechizo no tiene nada mecánico que anunciar. */
  function _castAnnounceHTML(sp) {
    const data = _spellRefData(sp);
    let inner = '';

    if (data.kind === 'attack') {
      const chips = [];
      if (data.attackFormula) {
        chips.push(`<div class="ref-formula-chip"><div class="f">${data.attackFormula}</div><div class="l">Tirada de ataque</div></div>`);
      }
      if (data.damage) chips.push(_damageChipsHTML(data.damage));
      if (chips.length) inner += `<div class="ref-formula-row">${chips.join('')}</div>`;
    } else if (data.kind === 'save') {
      // CD arriba y daño pegado abajo: se leen juntos, sin nada en medio.
      if (data.cd != null) {
        inner += `<div class="ref-dc-chip sdm-dc-chip"><div class="dc-f">CD ${data.cd}</div>${data.saveStat ? `<div class="dc-l">Save de ${data.saveStat}</div>` : ''}</div>`;
      }
      if (data.damage) inner += `<div class="ref-formula-row">${_damageChipsHTML(data.damage)}</div>`;
    } else if (data.effect) {
      inner += `<div class="ref-formula-row"><div class="ref-formula-chip"><div class="f ref-effect-txt">${data.effect}</div><div class="l">Efecto</div></div></div>`;
    }

    if (!inner) return '';
    // Bonuses pasivos solo cuando la acción realmente causa daño.
    if (data.damage) inner += _passiveBonusChipsHTML(data.passiveBonuses);
    return `<div class="sdm-announce">${inner}</div>`;
  }

  /* ── Roll20 (solo escritorio) ─────────────────────────────────────────
     La app no tira dados: arma el comando para pegar en el chat de Roll20,
     que es quien tira. Plantilla "default", que existe en cualquier partida
     sin importar la hoja que use el DM. */
  const _STAT_NOMBRE = { for:'Fuerza', des:'Destreza', con:'Constitución', int:'Inteligencia', sab:'Sabiduría', car:'Carisma' };
  const _r20Limpio = t => String(t == null ? '' : t).replace(/[{}]{2,}/g, '').replace(/\s+/g, ' ').trim();
  const _r20Bono = n => (n >= 0 ? '+' : '') + n;

  // "1d8+4 de fuerza" → { expr: '1d8+4', resto: 'de fuerza' }; sin dados → null
  function _r20Dados(txt) {
    const m = String(txt || '').match(/^\s*((?:\d*d\d+|\d+)(?:\s*[+\-]\s*(?:\d*d\d+|\d+))*)\s*(.*)$/i);
    if (!m || !/d\d/i.test(m[1])) return null;
    return { expr: m[1].replace(/\s+/g, ''), resto: m[2].trim() };
  }

  // Lo copiado sale en español (la app sigue en inglés): ver roll20_es.js.
  const _es = {
    nombre: n => (window.Roll20Es ? Roll20Es.nombre(n) : n),
    texto: t => (window.Roll20Es ? Roll20Es.texto(t) : t),
  };

  function _r20Plantilla(titulo, filas) {
    const nombre = _char && _char.name ? Characters.partirNombre(_char.name).nombres : '';
    const t = _es.nombre(titulo);
    return `&{template:default} {{name=${_r20Limpio(nombre ? nombre + ': ' + t : t)}}} ` +
      filas.filter(Boolean).map(([k, v]) => `{{${_r20Limpio(_es.nombre(k))}=${_r20Limpio(_es.texto(v))}}}`).join(' ');
  }

  // Filas de daño: una por caso ("caso normal" / "si ya tiene daño").
  function _r20FilasDaño(dmg) {
    return _splitConditionalDamage(dmg).map(c => {
      const d = _r20Dados(c.formula);
      const val = d ? `[[${d.expr}]]${d.resto ? ' ' + d.resto : ''}` : c.formula;
      return [c.cond ? `Daño (${c.cond})` : 'Daño', val];
    });
  }

  function _r20FilasPasivos(bonuses) {
    return (bonuses || []).map(b => [b.label, `+[[${b.dice}]] ${b.damageType}${b.note ? ' (' + b.note + ')' : ''}`]);
  }

  function _r20Tirada(titulo, bono) {
    return _r20Plantilla(titulo, [['Tirada', `[[1d20${_r20Bono(bono)}]]`]]);
  }

  function _r20Conjuro(sp) {
    const data = _spellRefData(sp);
    const nombre = sp.name.replace(/\s*[◆†○]/g, '');
    const filas = [];
    if (data.kind === 'attack' && data.attackFormula) filas.push(['Ataque', `[[1${data.attackFormula}]]`]);
    if (data.kind === 'save' && data.cd != null) filas.push(['Salvación', `CD ${data.cd}${data.saveStat ? ' de ' + data.saveStat : ''}`]);
    if (data.damage) filas.push(..._r20FilasDaño(data.damage), ..._r20FilasPasivos(data.passiveBonuses));
    if (data.effect) {
      const d = _r20Dados(data.effect);
      filas.push(['Efecto', d ? `[[${d.expr}]]${d.resto ? ' ' + d.resto : ''}` : data.effect]);
      // Dados dentro del texto (Hunter's Mark: "+1d6 cuando la golpeás"): tirada aparte.
      const enTexto = !d && _extractDiceFormula(data.effect);
      if (enTexto) filas.push(['Dados', `[[${enTexto}]]`]);
    }
    if (!filas.length) filas.push(['Efecto', (sp.desc || '').slice(0, 200)]);
    return _r20Plantilla(nombre, filas);
  }

  function _r20Descripcion(titulo, partes) {
    return [_es.nombre(titulo), ...partes.filter(Boolean).map(_es.texto)].join('\n');
  }

  async function _copiarTexto(txt, aviso) {
    try {
      await navigator.clipboard.writeText(txt);
      showToast(aviso || '📋 Copiado: pegalo en el chat de Roll20', 'success', 2500);
    } catch (e) {
      showToast('No se pudo copiar al portapapeles', 'error', 3000);
    }
  }

  // Botón chico que aparece al pasar el mouse por la fila (solo escritorio).
  const _r20Btn = (tipo, id, titulo) =>
    `<button class="r20-btn solo-desktop" onclick="event.stopPropagation();App.copiarRoll20('${tipo}','${id}')" title="${titulo || 'Copiar tirada para Roll20'}">R20</button>`;

  let _r20Ref = null;       // comando del popup de referencia abierto (armas)
  let _rasgoAbierto = null; // rasgo del modal de detalle abierto

  function copiarRoll20(tipo, id) {
    if (!_char) return;
    const c = _char;
    let txt = null, aviso;
    if (tipo === 'skill') {
      const sk = Characters.SKILLS_DEF.find(x => x.id === id);
      if (sk) txt = _r20Tirada(sk.name, Characters.calcSkill(c, id));
    } else if (tipo === 'save') {
      txt = _r20Tirada(`Salvación de ${_STAT_NOMBRE[id] || id}`, Characters.calcSave(c, id));
    } else if (tipo === 'stat') {
      txt = _r20Tirada(`Prueba de ${_STAT_NOMBRE[id] || id}`, Characters.calcMod(c.stats[id]));
    } else if (tipo === 'init') {
      txt = _r20Plantilla('Iniciativa', [['Tirada', `[[1d20${_r20Bono(Characters.calcInit(c))} &{tracker}]]`]]);
    } else if (tipo === 'ref') {
      txt = _r20Ref;
    } else if (tipo === 'conjuro') {
      const sp = (c.spells || []).find(x => x.id === id);
      if (sp) txt = _r20Conjuro(sp);
    } else if (tipo === 'conjuro-desc') {
      const sp = (c.spells || []).find(x => x.id === id);
      if (sp) {
        const nivel = sp.level === 0 ? 'Truco' : `Nivel ${sp.level}`;
        txt = _r20Descripcion(`${sp.name.replace(/\s*[◆†○]/g, '')} (${nivel})`, [
          [sp.castTime, fmtDistGrid(sp.range), sp.duration, (Characters.componentes(sp) || {}).texto].filter(Boolean).join(' · '),
          fmtDesc(sp.fullDesc || sp.desc || ''),
          sp.upcast ? `A mayor nivel: ${sp.upcast}` : '',
        ]);
        aviso = '📋 Descripción copiada';
      }
    } else if (tipo === 'rasgo') {
      const f = (c.features || []).find(x => x.id === (id || _rasgoAbierto));
      if (f) {
        txt = _r20Descripcion(f.name, [
          [f.action, f.range ? fmtDist(f.range) : '', f.recharge ? '↺ ' + f.recharge : ''].filter(Boolean).join(' · '),
          fmtDesc(f.fullDesc || f.desc || ''),
        ]);
        aviso = '📋 Descripción copiada';
      }
    }
    if (txt) _copiarTexto(txt, aviso);
  }

  // needsConfirm: true cuando el popup precede a un lanzamiento real (el slot
  // se descuenta al confirmar). false = solo referencia (ej. atacar con arma).
  function openActionRefModal(kind, data, needsConfirm) {
    const titleEl = document.getElementById('refTitle');
    const bodyEl = document.getElementById('refBody');
    const footEl = document.getElementById('refFooter');
    if (!titleEl || !bodyEl) return;

    if (footEl) {
      footEl.innerHTML = needsConfirm
        ? `<button class="btn-secondary" onclick="App.cancelPendingCast()">Cancelar</button>
           <button class="ref-ok-btn" onclick="App.confirmPendingCast()">Lanzar</button>`
        : `<button class="ref-ok-btn" onclick="App.closeActionRefModal()">Entendido</button>`;
      _r20Ref = data.r20 || null;
      if (_r20Ref) footEl.innerHTML = `<button class="btn-secondary solo-desktop" onclick="App.copiarRoll20('ref')" title="Copiar ataque y daño para el chat de Roll20">📋 Copiar para Roll20</button>` + footEl.innerHTML;
    }

    titleEl.innerHTML = `<span>${data.icon || '✨'}</span><span>${data.title || ''}</span>`;

    let body = '';

    if (kind === 'attack') {
      body += `<div class="ref-formula-row">`;
      if (data.attackFormula) {
        body += `<div class="ref-formula-chip"><div class="f">${data.attackFormula}</div><div class="l">Tirada de ataque</div></div>`;
      }
      if (data.damage) {
        body += _damageChipsHTML(data.damage);
      }
      body += `</div>`;
    } else if (kind === 'save') {
      if (data.cd != null) {
        body += `<div class="ref-dc-chip"><div class="dc-f">CD ${data.cd}</div>${data.saveStat ? `<div class="dc-l">Save de ${data.saveStat}</div>` : ''}</div>`;
      }
      if (data.damage) {
        body += `<div class="ref-formula-row">${_damageChipsHTML(data.damage)}</div>`;
      }
    } else if (kind === 'utility') {
      if (data.effect) {
        body += `<div class="ref-formula-row"><div class="ref-formula-chip"><div class="f ref-effect-txt">${data.effect}</div><div class="l">Efecto</div></div></div>`;
      } else {
        body += `<div class="ref-no-dice">Sin tiradas de dados</div>`;
      }
    }

    // Bonuses pasivos automáticos — solo si la acción realmente causa daño.
    if (data.damage) {
      body += _passiveBonusChipsHTML(data.passiveBonuses);
    }

    if (data.meta && data.meta.length) {
      body += `<div class="ref-meta-row">${data.meta.map(m => `<span><b>${m.label}:</b> ${m.val}</span>`).join('')}</div>`;
    }

    if (data.note) {
      body += `<div class="ref-note">${data.note}</div>`;
    }

    bodyEl.innerHTML = body;

    document.getElementById('refActionModal').classList.add('show');
  }

  function closeActionRefModal() {
    const modal = document.getElementById('refActionModal');
    if (modal) modal.classList.remove('show');
  }

  // Card de "Atacar" con arma equipada — abre el popup de referencia con la
  // fórmula de ataque/daño calculada del arma real (equipment.mainHand/offHand).
  /* ── Munición (HU-40) ──────────────────────────────────────────────────
     Cuántas quedan es la cantidad del ítem en la mochila (Ítems), que es
     donde se agregan o quitan. En c.ammo[key].spent se cuenta lo disparado
     desde el último combate para recuperar la mitad (PHB 2024). */
  function _ensureAmmo(c) {
    if (!c.ammo) c.ammo = {};
    return c.ammo;
  }

  function _ammoDeSlot(c, slot) {
    const item = c.equipment && c.equipment[slot];
    const tipo = Characters.getAmmoType && Characters.getAmmoType(item);
    if (!tipo) return null;
    const enMochila = Characters.getAmmoItem(c, tipo, item);
    const spent = ((c.ammo || {})[tipo.key] || {}).spent || 0;
    return { tipo, item: enMochila && enMochila.item, current: enMochila ? (parseInt(enMochila.item.qty) || 0) : null, spent };
  }

  function _gastarMunicion(c, m) {
    m.item.qty = Math.max(0, (parseInt(m.item.qty) || 0) - 1);
    const a = _ensureAmmo(c);
    a[m.tipo.key] = { spent: ((a[m.tipo.key] || {}).spent || 0) + 1 };
  }

  // El ítem de munición de ese tipo: el asignado a un arma equipada, o por nombre.
  function _ammoItemPorKey(c, key) {
    const arma = ['mainHand', 'offHand'].map(sl => c.equipment && c.equipment[sl])
      .find(w => w && w.municion && (Characters.getAmmoType(w) || {}).key === key);
    return Characters.getAmmoItem(c, { key }, arma);
  }

  // Circle of the Land: el terreno se elige tras cada descanso largo y cambia
  // los conjuros siempre preparados (los del terreno anterior se quitan).
  function setLandType(tipo) {
    if (!_char) return;
    if (Characters.TERRENOS_TIERRA[tipo]) _char.landType = tipo; else delete _char.landType;
    _syncCharData(_char);
    _saveChar();
    _renderHeader();
    _renderActiveTab();
    const t = Characters.TERRENOS_TIERRA[tipo];
    showToast(t ? `Terreno: ${t.nombre}` : 'Sin terreno');
  }

  /* ── Wild Shape (Druida 2024) ─────────────────────────────────────────
     c.wildShape = { conocidas: [id de bestia…], activa: id|null }. En 2024
     conservas tus PG: la forma solo da CA, velocidad, FUE/DES/CON y ataques,
     y al transformarte ganas PG temporales = nivel de Druida. */
  function _nivelDruida(c) {
    if (Array.isArray(c.classes) && c.classes.length) return (c.classes.find(x => x && x.name === 'Druida') || {}).level || 0;
    return c.clase === 'Druida' ? (c.nivel || 1) : 0;
  }
  function _wildShape(c) {
    if (!c.wildShape) c.wildShape = { conocidas: [], activa: null };
    return c.wildShape;
  }

  function wildShapeConocida(id) {
    if (!_char) return;
    const ws = _wildShape(_char);
    const max = Characters.formasConocidasWildShape(_nivelDruida(_char));
    if (ws.conocidas.includes(id)) ws.conocidas = ws.conocidas.filter(x => x !== id);
    else if (ws.conocidas.length >= max) { showToast(`Ya conoces ${max} formas: quita una primero`); return; }
    else ws.conocidas.push(id);
    _saveChar();
  }

  function wildShapeTransformar(id) {
    if (!_char) return;
    const r = (_char.resources || []).find(x => x.id === 'wild-shape');
    const b = Characters.BESTIAS_WILD_SHAPE.find(x => x.id === id);
    if (!r || !b) return;
    if (r.current <= 0) { showToast('Sin usos de Wild Shape · vuelven con un descanso'); return; }
    adjustResource('wild-shape', -1);
    _wildShape(_char).activa = id;
    const temp = _nivelDruida(_char);
    if ((_char.hp.temp || 0) < temp) _char.hp.temp = temp;
    _saveChar();
    _renderHeader();
    _updateTempHPDisplay();
    showToast(`🐾 ${b.nombre} · +${temp} PG temporales`);
  }

  function wildShapeTerminar() {
    if (!_char) return;
    const ws = _wildShape(_char);
    if (!ws.activa) return;
    ws.activa = null;
    // Terminarla a voluntad es una acción adicional
    if (_combatActive) { const t = _turnoDe(_char); t.bonus = true; _renderTurnTracker(); }
    _saveChar();
    _renderHeader();
    showToast('Vuelves a tu forma');
  }

  // Wild Companion: Find Familiar pagado con el espacio más bajo que quede
  function gastarEspacioMasBajo() {
    if (!_char) return null;
    for (let lv = 1; lv <= 9; lv++) {
      const sl = _char.spellSlots && _char.spellSlots[lv];
      if (sl && sl.current > 0) { sl.current -= 1; _saveChar(); showToast(`Espacio de nivel ${lv} gastado`); return lv; }
    }
    showToast('No te quedan espacios');
    return null;
  }

  // Ítems → arma → Munición: qué ítem de la mochila gasta al disparar.
  function setMunicionArma(slotKey, valor) {
    const w = _char && _char.equipment && _char.equipment[slotKey];
    if (!w) return;
    if (valor) w.municion = valor; else delete w.municion;
    _saveChar();
    _renderEquipoTab();
    if (_activeTab === 'combate') _renderCombateTab();
  }

  // Devuelve a la mochila la mitad de lo disparado (redondeo abajo).
  function _devolverMunicion(c, key) {
    const a = (c.ammo || {})[key];
    const enMochila = _ammoItemPorKey(c, key);
    if (!a || !a.spent) return 0;
    const n = Math.floor(a.spent / 2);
    if (enMochila) enMochila.item.qty = (parseInt(enMochila.item.qty) || 0) + n;
    a.spent = 0;
    return n;
  }

  function recuperarMunicion(key) {
    if (!_char) return;
    const n = _devolverMunicion(_char, key);
    _saveChar();
    _renderCombateTab();
    showToast(n > 0 ? `Recuperadas ${n}` : 'Nada que recuperar');
  }

  function _bloqueMunicion(c, slot) {
    const m = _ammoDeSlot(c, slot);
    if (!m) return '';
    const k = m.tipo.key;
    return `
      <div class="ammo-row ${m.current === 0 ? 'ammo-empty' : ''}">
        <span class="ammo-label">🏹 ${m.tipo.label}: ${m.current == null ? 'no hay en Ítems' : m.current}</span>
        ${m.spent > 0 ? `<button class="ammo-recover" title="Recuperas la mitad de lo disparado"
          onclick="event.stopPropagation();App.recuperarMunicion('${k}')">↺ ${Math.floor(m.spent / 2)}</button>` : ''}
      </div>`;
  }

  /* Suma lo que se puede sumar de una fórmula de daño: "1d10+4 + 2" → "1d10+6",
     "1d8+3 + 1d8" → "2d8+3". Lo que lleva tipo de daño ("1d6 fuego") queda aparte. */
  function sumarDaño(formula) {
    const partes = String(formula || '').replace(/\s+/g, ' ').match(/[+-]?[^+-]+/g) || [];
    const dados = {}, otros = [];
    let fijo = 0;
    partes.forEach(p => {
      const t = p.replace(/\s+/g, '');
      let m;
      if ((m = t.match(/^([+-]?)(\d+)$/))) fijo += (m[1] === '-' ? -1 : 1) * parseInt(m[2], 10);
      else if ((m = t.match(/^\+?(\d+)d(\d+)$/i))) dados[m[2]] = (dados[m[2]] || 0) + parseInt(m[1], 10);
      else if (p.trim()) otros.push(p.trim().replace(/^\+\s*/, ''));
    });
    const caras = Object.keys(dados).sort((a, b) => b - a);
    if (!caras.length) return String(formula || '');
    const base = caras.map(k => `${dados[k]}d${k}`).join('+') + (fijo > 0 ? `+${fijo}` : fijo < 0 ? `${fijo}` : '');
    return [base, ...otros].join(' + ');
  }

  function attackWithWeapon(slot, forzar) {
    if (!_char) return;
    const w = _char.equipment && _char.equipment[slot];
    if (!w || w.kind !== 'weapon') return;

    // En combate, cada ataque se descuenta del turno. Si ya no quedaba, se
    // pregunta antes de gastar munición (el DM puede permitirlo).
    if (_combatActive) {
      const aviso = _costoAtaque(_char, slot);
      if (aviso && !forzar) {
        _confirmChoice('⚠ Economía de acciones', `${aviso}\n\n¿Atacar igual?`,
          'Atacar igual', 'Cancelar', () => attackWithWeapon(slot, true));
        return;
      }
      _gastarAtaque(_char, slot);
      _saveChar(true);
      _renderTurnTracker();
    }

    // Munición: se descuenta una pieza por disparo; si no queda, se avisa
    // pero no se bloquea (puede tener flechas sueltas sin registrar).
    const _mun = _ammoDeSlot(_char, slot);
    if (_mun && _mun.item) {
      if (_mun.current > 0) { _gastarMunicion(_char, _mun); _saveChar(); _renderCombateTab(); }
      else showToast(`Sin ${_mun.tipo.label.toLowerCase()}`);
    }

    // Ataque y daño de ESTA arma con tus características (antes la mano
    // secundaria usaba los números de la principal y el daño no sumaba mod).
    const arma = Characters.calcArma(_char, slot);
    const atkBonus = arma ? arma.ataque : null;
    const dmgFormula = arma ? sumarDaño(arma.daño + (arma.extra ? ` + ${arma.extra}` : '')) : (w.die || '?');
    const notasArma = arma && arma.notas.length ? arma.notas.join(' · ') : '';

    // Cada bono con su etiqueta: Roll20 la muestra al pasar el mouse por el
    // resultado, y la fila "Suma" deja a la vista de dónde sale cada número.
    const _r20Partes = des => (des || []).map(x => `${_r20Bono(x.v)}[${_es.nombre(x.l)}]`).join('');
    const _r20Texto = des => (des || []).map(x => `${_es.nombre(x.l)} ${_r20Bono(x.v)}`).join(' · ');
    const r20 = _r20Plantilla(w.name, [
      atkBonus != null ? ['Ataque', arma ? `[[1d20${_r20Partes(arma.desgloseAtaque)}]]` : `[[1d20${_r20Bono(atkBonus)}]]`] : null,
      arma && arma.desgloseAtaque.length ? ['Suma al ataque', _r20Texto(arma.desgloseAtaque)] : null,
      ...(arma ? [(() => {
        const d = _r20Dados(arma.dado);
        return ['Daño', d ? `[[${d.expr}${_r20Partes(arma.desgloseDaño)}]]${d.resto ? ' ' + d.resto : ''}` : arma.daño];
      })()] : _r20FilasDaño(w.die || '')),
      arma && arma.desgloseDaño.length ? ['Suma al daño', _r20Texto(arma.desgloseDaño)] : null,
      arma && arma.extra ? (() => { const d = _r20Dados(arma.extra); return ['Extra', d ? `+[[${d.expr}]] ${d.resto}` : arma.extra]; })() : null,
      ..._r20FilasPasivos(Characters.getPassiveDamageBonuses(_char, 'weapon')),
      (() => { const n = arma ? arma.notas.filter(x => !/^\+2 (Archery|Dueling)$/.test(x)) : []; return n.length ? ['Notas', n.join(' · ')] : null; })(),
    ]);

    openActionRefModal('attack', {
      kind: 'attack',
      r20,
      title: w.name,
      icon: '⚔️',
      passiveBonuses: Characters.getPassiveDamageBonuses(_char, 'weapon'),
      attackFormula: atkBonus != null ? `d20${atkBonus >= 0 ? '+' : ''}${atkBonus}` : null,
      damage: dmgFormula,
      // Sin meta redundante: el popup es solo "qué dados tiro". Las notas del
      // arma sí van, porque son propiedades mecánicas que no están en otro lado.
      meta: [],
      note: [notasArma, w.notes].filter(Boolean).join('\n') || null,
    });
  }

  /* ══════════════════════════════════════════════════════
     CAST SPELL (Epic 1)
  ══════════════════════════════════════════════════════ */

  // Cast pendiente de confirmar desde el popup de referencia.
  let _pendingCast = null;

  /* Opciones de lanzamiento de un hechizo — única fuente de verdad de las
     reglas de slots, consumida por el modal unificado de detalle.
     Devuelve { free, slots, sinSlot } donde:
       · free  = puede lanzarse sin gastar slot (truco, o Magic Initiate †)
       · slots = niveles de slot ofrecibles, solo los que tienen carga
     OJO — domain y mi NO son lo mismo:
       · domain (◆): siempre preparado (no ocupa tu límite de preparados) pero
         SÍ gasta slot al lanzarlo, como cualquier hechizo normal.
       · mi (†): Magic Initiate, se lanza 1×/descanso largo SIN gastar slot. */
  const _usoGratis = sp => sp.usoGratis && (_char.resources || []).find(r => r.id === sp.usoGratis && r.current > 0);
  function _castOptions(sp) {
    if (sp.level === 0) return { free: true, slots: [], sinSlot: false };

    const slots = [];
    for (let i = sp.level; i <= 9; i++) {
      const slot = _char.spellSlots[i];
      if (slot && slot.current > 0) slots.push(i);
    }
    // Cualquier conjuro se puede lanzar con un espacio más alto (aunque no
    // mejore): sin espacios de su nivel sigue disponible si quedan superiores.
    // Linaje: gratis solo mientras le quede el uso del descanso largo
    const free = !!sp.mi || !!_usoGratis(sp);
    return { free, slots, sinSlot: free };
  }

  // Punto de entrada desde las tarjetas de conjuro: el modal de detalle es
  // ahora la única pantalla de lanzamiento (elegir slot y lanzar ocurren ahí).
  // Evita que el aviso de conflicto se repita al reintentar tras confirmar.
  let _conflictoConfirmado = false;

  /* `via`: recurso del turno que gasta, si no es el de su tiempo de
     lanzamiento. Hoy solo 'reaction' (War Caster: conjuro de 1 Acción en
     lugar del ataque de oportunidad). */
  function castSpell(spellId, slotLevel, via) {
    if (!_char) return;
    const sp = (_char.spells || []).find(s => s.id === spellId);
    if (!sp) return;

    // Sin nivel explícito → abrir el modal unificado para que el usuario elija.
    if (slotLevel === undefined) {
      openSpellDetail(spellId);
      return;
    }

    /* Avisos antes de gastar nada, juntos en una sola pregunta. Ninguno bloquea: el DM puede
       permitirlo, o el jugador puede estar corrigiendo un registro anterior.
       · Concentración (HU-38): uno nuevo rompe el anterior.
       · Economía de acciones (HU-32): ese recurso del turno ya se usó.
       · Un espacio por turno (PHB 2024): en un turno solo se gasta un espacio de conjuro. */
    if (!_conflictoConfirmado) {
      const avisos = [];
      if (sp.concentration && _char.concentration && _char.concentration !== sp.id) {
        const prev = (_char.spells || []).find(x => x.id === _char.concentration);
        const prevNombre = prev ? prev.name.replace(/\s*[◆○●]\s*$/, '') : _char.concentration;
        avisos.push(['◆ Ya estás concentrado', `Lanzar ${sp.name} va a romper tu concentración en ${prevNombre}.`, `Lanzar y romper ${prevNombre}`]);
      }
      const act = via || Characters.getActivation(sp), t = _turnoDe(_char);
      if ({ action: t.action, bonusAction: t.bonus, reaction: t.reaction }[act]) {
        avisos.push(['⚠ Economía de acciones', `Ya usaste tu ${Characters.ACTIVATION_LABEL[act] || act} este turno.\n\n¿Lanzar ${sp.name} igual?`, 'Lanzar igual']);
      }
      if (slotLevel > 0 && _combatActive && t.espacio && via !== 'other') {
        avisos.push(['⚠ Un espacio por turno', `Ya gastaste un espacio este turno con ${t.espacio.n}. ${act === 'reaction'
          ? 'Si es el turno de otra criatura, puedes lanzarlo; en el tuyo, no.' : 'En un turno solo puedes gastar uno; un truco sí puedes.'}\n\n¿Lanzar ${sp.name} igual?`, 'Lanzar igual']);
      }
      if (avisos.length) {
        const uno = avisos.length === 1;
        _confirmChoice(uno ? avisos[0][0] : '⚠ Antes de lanzar',
          uno ? avisos[0][1] : avisos.map(x => '• ' + x[1].split('\n')[0]).join('\n') + `\n\n¿Lanzar ${sp.name} igual?`,
          uno ? avisos[0][2] : 'Lanzar igual', 'Cancelar',
          () => { _conflictoConfirmado = true; castSpell(spellId, slotLevel, via); _conflictoConfirmado = false; });
        return;
      }
    }

    // Con nivel explícito (truco/MI = 0): validar sin consumir todavía. El
    // gasto se confirma en confirmPendingCast() para poder cancelar.
    if (slotLevel > 0) {
      const slot = _char.spellSlots[slotLevel];
      if (!slot || slot.current <= 0) {
        showToast(`Sin slots de nivel ${slotLevel}`);
        return;
      }
    }
    _pendingCast = { spellId: sp.id, slotLevel, via };
    confirmPendingCast();
  }

  // Cierra la superficie desde la que se lanzó. Hoy el lanzamiento vive en el
  // modal de detalle; el de referencia sigue abriéndose para atacar con arma.
  function _closeCastSurfaces() {
    if (_spellDetailOpen) closeSpellDetail();
    closeActionRefModal();
  }

  const limpioNombre = n => String(n || '').replace(/\s*[◆†○●]\s*$/, '');

  // Confirma el lanzamiento: recién acá se descuenta el slot.
  function confirmPendingCast() {
    if (!_pendingCast) { _closeCastSurfaces(); return; }
    const { spellId, slotLevel, via } = _pendingCast;
    _pendingCast = null;
    _closeCastSurfaces();

    const sp = (_char.spells || []).find(s => s.id === spellId);
    if (!sp) return;

    if (slotLevel > 0) {
      const slot = _char.spellSlots[slotLevel];
      if (!slot || slot.current <= 0) {
        showToast(`Sin slots de nivel ${slotLevel}`);
        return;
      }
      slot.current -= 1;
      // Una reacción no se anota: casi siempre ocurre en el turno de otra criatura
      const act = via || Characters.getActivation(sp);
      if (_combatActive && (act === 'action' || act === 'bonusAction')) _turnoDe(_char).espacio = { n: limpioNombre(sp.name), campo: act === 'action' ? 'action' : 'bonus' };
    } else if (sp.level > 0 && via !== 'other') { // 'other' = como ritual: no gasta el uso
      const uso = _usoGratis(sp);
      if (uso) { uso.current -= 1; _refreshResourceDots(uso.id); }
    }
    _finalizeCast(sp, slotLevel, via);
    if (slotLevel > 0) _refreshSlotDots(slotLevel);
  }

  function cancelPendingCast() {
    _pendingCast = null;
    _closeCastSurfaces();
  }

  function _finalizeCast(sp, slotLevel, via) {
    _saveChar(true);

    // Auto-concentration
    if (sp.concentration) {
      if (_char.concentration && _char.concentration !== sp.id) {
        const prev = (_char.spells || []).find(s => s.id === _char.concentration);
        const prevName = prev ? prev.name : _char.concentration;
        showToast(`◆ ${sp.name} activo (rompe ${prevName})`);
      } else {
        showToast(`◆ ${sp.name} lanzado${slotLevel > 0 ? ` · slot ${slotLevel}` : ''}`);
      }
      setConc(sp.id);
    } else {
      showToast(`✨ ${sp.name}${slotLevel > 0 ? ` · slot ${slotLevel}` : ''}`);
    }

    // Log to diary
    const slotNote = slotLevel > 0 ? ` (slot ${slotLevel})` : '';
    const concNote = sp.concentration ? ' [Concentración]' : '';
    const parts = [sp.name];
    if (slotLevel > 0) parts.push(`slot ${slotLevel}`);
    if (sp.concentration) parts.push('Conc');
    const logLine = parts.join(' · ');
    _logCombat(`✨ ${logLine}`, 'spell', { name: sp.name, slot: slotLevel || 0 });

    // Consumir el recurso de turno que corresponda al tiempo de lanzamiento.
    const _act = via || Characters.getActivation(sp);
    if (_act === 'action' || _act === 'bonusAction' || _act === 'reaction') {
      usarRecursoTurno(_act, true);
    }

    // Refresh right column to show updated slot dots
    _renderCombateDer();
  }

  function _checkConcAlert(damage) {
    if (!_char || !_char.concentration) return;

    /* Relentless Hunter (Explorador nv13): el daño no puede romper tu
       concentración en Hunter's Mark. Solo aplica a ese conjuro: con
       cualquier otro, el aviso normal sigue. */
    if (_esHuntersMark(_char) && getRangerLevel(_char) >= 13) {
      showToast('Relentless Hunter — el daño no rompe Hunter\'s Mark');
      return;
    }

    const spell = (_char.spells || []).find(s => s.id === _char.concentration);
    const name = spell ? spell.name : _char.concentration;
    const dc = Math.max(10, Math.floor(damage / 2));
    document.getElementById('concAlertText').textContent =
      `Recibiste ${damage} daño. Tienes ${name} activo.`;
    const sv = Characters.salvacionConcentracion(_char, spell);
    document.getElementById('concAlertDC').textContent = `Save CON DC ${dc} · ${_textoSaveConc(sv)}`;
    const alert = document.getElementById('concAlert');
    alert.classList.add('show');
    clearTimeout(_concAlertTimer);
    _concAlertTimer = setTimeout(() => alert.classList.remove('show'), 8000);
  }

  // "tira +7 (CON +2 · Conjuration Adept +5) con ventaja"
  function _textoSaveConc(sv) {
    const det = sv.partes.length > 1 ? ` (${Characters.textoDesglose(sv.partes)})` : '';
    return `tira ${sv.total >= 0 ? '+' : ''}${sv.total}${det}${sv.ventaja ? ' con ventaja' : ''}`;
  }

  function closeConcAlert() {
    document.getElementById('concAlert').classList.remove('show');
  }

  /* ══════════════════════════════════════════════════════
     TIRADAS DE MUERTE
  ══════════════════════════════════════════════════════ */

  function toggleDeathSave(type, index) {
    if (!_char) return;
    if (!_char.deathSaves) _char.deathSaves = { successes: 0, failures: 0 };
    const current = _char.deathSaves[type === 'success' ? 'successes' : 'failures'];
    // Si toco uno que ya está lleno (index < current) lo borro, si está vacío lo lleno
    if (index < current) {
      _char.deathSaves[type === 'success' ? 'successes' : 'failures'] = index;
    } else {
      _char.deathSaves[type === 'success' ? 'successes' : 'failures'] = index + 1;
    }
    _saveChar();
    _renderCombateIzq();
  }

  function resetDeathSaves() {
    if (!_char) return;
    _char.deathSaves = { successes: 0, failures: 0 };
    _saveChar();
    _renderCombateIzq();
    showToast('Tiradas de muerte reseteadas');
  }

  /* ══════════════════════════════════════════════════════
     RECURSOS
  ══════════════════════════════════════════════════════ */

  // sinTurno: el uso lo paga otro rasgo (Land's Aid gasta Wild Shape pero es una
  // Acción), así que no se marca la activación propia del recurso.
  function adjustResource(id, delta, sinTurno) {
    if (!_char) return;
    const r = _char.resources.find(r => r.id === id);
    if (!r) return;
    const antes = r.current;
    r.current = Math.max(0, Math.min(r.max, r.current + delta));
    if (r.current < antes && !sinTurno) _gastarActivacionRecurso(r);
    _saveChar(true);
    _refreshResourceDots(id);
  }

  function toggleResourceDot(id, dotIndex) {
    if (!_char) return;
    const r = _char.resources.find(r => r.id === id);
    if (!r) return;
    const antes = r.current;
    if (dotIndex === r.current - 1) {
      r.current = dotIndex;
    } else {
      r.current = dotIndex + 1;
    }
    if (r.current < antes) _gastarActivacionRecurso(r);
    _saveChar(true);
    _refreshResourceDots(id);
  }

  function _refreshResourceDots(id) {
    const r = _char.resources.find(r => r.id === id);
    if (!r) return;
    const container = document.getElementById(`rc-dots-${id}`);
    if (!container) return;
    container.querySelectorAll('.slot-dot').forEach((dot, d) => {
      dot.classList.toggle('used', d >= r.current);
    });
  }

  function adjustSlot(level, delta) {
    if (!_char) return;
    const slot = _char.spellSlots[level];
    if (!slot) return;
    slot.current = Math.max(0, Math.min(slot.max, slot.current + delta));
    _saveChar(true);
    _refreshSlotDots(level);
  }

  function toggleSlotDot(level, dotIndex) {
    if (!_char) return;
    const slot = _char.spellSlots[level];
    if (!slot) return;
    const prev = slot.current;
    if (dotIndex === slot.current - 1) {
      slot.current = dotIndex;
    } else {
      slot.current = dotIndex + 1;
    }
    _saveChar(true);
    _refreshSlotDots(level);
    if (slot.current < prev) _logCombat(`Slot Nvl ${level} gastado manualmente (${slot.current}/${slot.max})`, 'spell');
    else if (slot.current > prev) _logCombat(`Slot Nvl ${level} recuperado (${slot.current}/${slot.max})`, 'info');
  }

  function _refreshSlotDots(level) {
    const slot = _char.spellSlots[level];
    if (!slot) return;
    const container = document.getElementById(`slot-dots-${level}`);
    if (!container) return;
    const dots = container.querySelectorAll('.slot-dot');
    dots.forEach((dot, d) => {
      dot.classList.toggle('used', d >= slot.current);
    });
  }

  function adjustHitDice(delta) {
    if (!_char) return;
    _char.hitDice.current = Math.max(0, Math.min(_char.hitDice.max, _char.hitDice.current + delta));
    _saveChar(true);
    _refreshHitDiceDots();
  }

  function toggleHitDieDot(dotIndex) {
    if (!_char) return;
    if (dotIndex === _char.hitDice.current - 1) {
      _char.hitDice.current = dotIndex;
    } else {
      _char.hitDice.current = dotIndex + 1;
    }
    _saveChar(true);
    _refreshHitDiceDots();
  }

  function _refreshHitDiceDots() {
    const container = document.getElementById('hd-dots');
    if (!container || !_char) return;
    container.querySelectorAll('.slot-dot').forEach((dot, d) => {
      dot.classList.toggle('used', d >= _char.hitDice.current);
    });
  }

  function openCustomResource() {
    document.getElementById('crName').value = '';
    document.getElementById('crMax').value = '3';
    document.getElementById('crNote').value = '';
    document.getElementById('customResourceModal').classList.add('show');
  }

  function closeCustomResource() {
    document.getElementById('customResourceModal').classList.remove('show');
  }

  function saveCustomResource() {
    const name = document.getElementById('crName').value.trim();
    const max  = parseInt(document.getElementById('crMax').value) || 1;
    const recharge = document.getElementById('crRecharge').value;
    const note = document.getElementById('crNote').value.trim();
    if (!name) { showToast('Ingresa un nombre'); return; }

    const id = 'custom-' + Date.now();
    _char.resources.push({ id, name, current: max, max, recharge, note });
    _saveChar();
    closeCustomResource();
    _renderCombateTab();
    showToast(`Recurso "${name}" agregado`);
  }

  function deleteResource(id) {
    if (!_char) return;
    _char.resources = _char.resources.filter(r => r.id !== id);
    _saveChar();
    _renderCombateTab();
    showToast('Recurso eliminado');
  }

  /* ══════════════════════════════════════════════════════
     CONDICIONES
  ══════════════════════════════════════════════════════ */

  function adjustExhaustion(delta) {
    if (!_char) return;
    const prev = _char.exhaustion || 0;
    const next = Math.max(0, Math.min(6, prev + delta));
    if (next === prev) return;
    _char.exhaustion = next;
    _saveChar(true);
    const labels = ['sin agotamiento','nivel 1','nivel 2','nivel 3','nivel 4','nivel 5','☠ nivel 6 — muerte'];
    _logCombat(delta > 0
      ? `⚠ Agotamiento aumenta a ${labels[next]}`
      : `✦ Agotamiento reduce a ${labels[next]}`, 'cond');
    _renderStatsSidebar(); // Agotamiento vive en el sidebar fijo, no en Combate
    _updateHeaderStatus();
  }

  function setExhaustion(level) {
    if (!_char) return;
    _char.exhaustion = Math.max(0, Math.min(6, level));
    _saveChar(true);
    _renderStatsSidebar();
    _updateHeaderStatus();
  }

  function toggleCondition(id) {
    if (!_char) return;
    const idx = _char.conditions.indexOf(id);
    if (idx >= 0) {
      _char.conditions.splice(idx, 1);
      _logCombat(`Condición quitada: ${id}`, 'cond');
    } else {
      _char.conditions.push(id);
      _logCombat(`⚠ Condición: ${id}`, 'cond');
    }
    _saveChar(true);
    _renderStatsSidebar(); // Condiciones vive en el sidebar fijo, no en Combate
    _updateHeaderStatus();
  }

  function clearConditions() {
    if (!_char) return;
    _char.conditions = [];
    _saveChar();
    _renderStatsSidebar();
    _updateHeaderStatus();
    showToast('Condiciones limpiadas');
  }

  /* ══════════════════════════════════════════════════════
     INSPIRACIÓN
  ══════════════════════════════════════════════════════ */

  function toggleInspiration() {
    if (!_char) return;
    _char.inspiration = !_char.inspiration;
    _saveChar();
    const block = document.querySelector('.inspiration-block');
    if (block) {
      block.classList.toggle('active', _char.inspiration);
      const icon = block.querySelector('.insp-icon');
      if (icon) icon.textContent = _char.inspiration ? '⭐' : '☆';
    }
    const inspBtn = document.getElementById('hdrInspBtn');
    if (inspBtn) inspBtn.classList.toggle('active', _char.inspiration);
    showToast(_char.inspiration ? '⭐ Inspiración activada' : 'Inspiración usada');
  }

  /* ══════════════════════════════════════════════════════
     CONJUROS PREPARADOS
  ══════════════════════════════════════════════════════ */

  function toggleSpellPrepared(id) {
    if (!_char) return;
    let spell = (_char.spells || []).find(s => s.id === id);

    // Si el spell viene del catálogo pero no está en char.spells aún,
    // lo agregamos automáticamente (prepare casters eligen de la lista completa)
    if (!spell) {
      const catalog = Characters.catalogoDe(_char);
      const fromCatalog = catalog.find(s => s.id === id);
      if (fromCatalog && fromCatalog.level > 0) {
        if (!_char.spells) _char.spells = [];
        _char.spells.push({ ...fromCatalog });
        spell = _char.spells[_char.spells.length - 1];
      }
    }

    if (!spell || spell.level === 0 || spell.domain || spell.mi) return;

    const prepared = _char.preparedToday || [];
    const idx = prepared.indexOf(id);
    const preparedMax = Characters.getPreparedMax(_char);
    const preparedCount = prepared.filter(pid => {
      const s = _char.spells.find(sp => sp.id === pid);
      return s && !s.domain && !s.mi;
    }).length;

    if (idx >= 0) {
      _char.preparedToday = prepared.filter(p => p !== id);
    } else {
      if (preparedCount >= preparedMax) {
        showToast(`Máximo ${preparedMax} conjuros preparados`);
        return;
      }
      _char.preparedToday = [...prepared, id];
    }

    _saveChar();

    // Repintar la pestaña completa: el checkbox de la izquierda, el contador y
    // la lista de preparados de la derecha tienen que quedar en el mismo estado.
    // Antes solo se tocaba el checkbox por id, y cuando el id de la tarjeta (del
    // catálogo) no coincidía con el de la ficha, el dato cambiaba pero el visual
    // se quedaba marcado.
    _renderConjurosTab();
  }

  // Quita un conjuro/cantrip de la lista de conocidos
  function removeKnownSpell(id) {
    if (!_char) return;
    const spell = (_char.spells || []).find(s => s.id === id);
    if (!spell || spell.domain || spell.mi || spell.cantrip_subclass || spell.cantrip_racial) return;
    // Confirmar si excede el máximo (para que sea fácil limpiar)
    _char.spells = _char.spells.filter(s => s.id !== id);
    // También limpiar de preparedToday por si acaso
    if (_char.preparedToday) _char.preparedToday = _char.preparedToday.filter(p => p !== id);
    _saveChar();
    _renderConjurosIzq();
    _renderConjurosTab();
    showToast(`${spell.name} quitado de conjuros conocidos`);
  }

  // Limpia todos los conjuros conocidos nv1+ (con confirmación)
  function clearAllKnownSpells() {
    if (!_char) return;
    const count = (_char.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi).length;
    if (count === 0) { showToast('No tienes conjuros conocidos para limpiar.'); return; }
    _confirm(
      `¿Seguro que querés limpiar los ${count} conjuros conocidos? Los cantrips y conjuros de dominio/MI no se borran.`,
      () => {
        _char.spells = (_char.spells || []).filter(s => s.level === 0 || s.domain || s.mi);
        if (_char.preparedToday) _char.preparedToday = [];
        _saveChar();
        // Forzar sync inmediato a la nube para que no vuelvan al recargar
        if (window.Cloud && Cloud.isLoggedIn()) Cloud.saveNow(_char);
        _renderConjurosIzq();
        _renderConjurosTab();
        showToast('Conjuros conocidos limpiados.');
      }
    );
  }

  // Agrega un conjuro/cantrip a la lista de "conocidos"
  function addKnownSpell(id) {
    if (!_char) return;
    const catalog = Characters.catalogoDe(_char);
    const spell = catalog.find(s => s.id === id);
    if (!spell) return;
    if (!_char.spells) _char.spells = [];
    if (_char.spells.find(s => s.id === id)) return;

    if (spell.level === 0) {
      // Cantrip: verificar límite (no cuentan raciales/subclase)
      const maxC = Characters.getCantripsKnown(_char);
      if (maxC !== null) {
        const paidC = (_char.spells || []).filter(s => s.level === 0 && !s.cantrip_subclass && !s.cantrip_racial).length;
        if (paidC >= maxC) {
          showToast(`Máximo ${maxC} cantrips. Quitá uno primero.`);
          return;
        }
      }
    } else {
      // Conjuro nv1+: verificar límite de conocidos
      const maxKnown = Characters.getPreparedMax(_char);
      const currentKnown = (_char.spells || []).filter(s => s.level > 0 && !s.domain && !s.mi).length;
      if (currentKnown >= maxKnown) {
        showToast(`Máximo ${maxKnown} conjuros conocidos. Quita uno primero.`);
        return;
      }
    }
    _char.spells.push(spell);
    _saveChar();
    _renderConjurosIzq();
    _renderConjurosTab();
    showToast(`${spell.name} agregado`);
  }

  // Marca/desmarca un cantrip como "de raza" (gratuito, no cuenta contra el límite)
  function toggleCantripRacial(id) {
    if (!_char) return;
    const spell = (_char.spells || []).find(s => s.id === id);
    if (!spell || spell.level !== 0 || spell.cantrip_subclass) return; // no tocar subclase
    spell.cantrip_racial = !spell.cantrip_racial;
    Characters.syncMagiaEspecie(_char); // alto elfo: el nuevo reemplaza al anterior
    _saveChar();
    if (window.Cloud && Cloud.isLoggedIn()) Cloud.saveNow(_char);
    _renderConjurosIzq();
    _renderConjurosTab();
    showToast(spell.cantrip_racial ? `${spell.name} marcado como cantrip de raza (no cuenta contra el límite).` : `${spell.name} ya no es de raza.`);
  }

  /* ══════════════════════════════════════════════════════
     EQUIPO
  ══════════════════════════════════════════════════════ */

  /* ── Modal Agregar/Editar Arma (reusado para mainHand/offHand) ── */

  let _awmSlot = 'mainHand'; // slot destino al guardar

  function _awmClearSearch() {
    const el = document.getElementById('awmSearch');
    const sg = document.getElementById('awmSuggestions');
    if (el) el.value = '';
    if (sg) { sg.innerHTML = ''; sg.style.display = 'none'; }
  }

  function _awmFill(w) {
    document.getElementById('awmName').value     = w.name      || '';
    document.getElementById('awmDie').value      = w.die       || '1d6';
    document.getElementById('awmBonus').value    = w.bonus     || '';
    document.getElementById('awmType').value     = w.type      || 'melee';
    document.getElementById('awmStatUsed').value = w.statUsed  || 'str';
    document.getElementById('awmMastery').value  = w.mastery   || '';
    document.getElementById('awmExtraDie').value = w.extraDie  || '';
    document.getElementById('awmExtraType').value= w.extraType || '';
    document.getElementById('awmDesc').value     = w.notes     || (w.properties ? w.properties.join(', ') : '');
  }

  // slot: 'mainHand' o 'offHand'. Abre el modal para crear un arma nueva en ese slot.
  /* Vista previa del arma que se está cargando, con las características del
     personaje: así se ve el resultado real y no se escribe a mano un "bono al
     golpe" total que después se sumaría dos veces. */
  function _awmPreview() {
    const el = document.getElementById('awmPreview');
    if (!el || !_char) return;
    const val = id => (document.getElementById(id) || {}).value || '';
    const bonusRaw = val('awmBonus').trim();
    const w = {
      kind: 'weapon', name: val('awmName').trim(), id: '',
      die: val('awmDie').trim() || '1d6',
      bonus: bonusRaw ? (/^[+-]/.test(bonusRaw) ? bonusRaw : '+' + bonusRaw) : '',
      type: val('awmType') || 'melee', statUsed: val('awmStatUsed') || 'str',
      extraDie: val('awmExtraDie').trim(), extraType: val('awmExtraType').trim(),
      bonuses: { ac:0, attack:0, damage:0, save:0 }, buffs: [],
    };
    // Si el nombre está en el catálogo, sus propiedades (Versatile, Two-Handed…)
    // cuentan para los estilos de combate.
    const base = (Characters.WEAPONS_DB || []).find(x => x.name.toLowerCase() === w.name.toLowerCase());
    if (base) w.id = base.id;
    const temp = { ..._char, equipment: { ...(_char.equipment || {}), [_awmSlot]: w } };
    const a = Characters.calcArma(temp, _awmSlot);
    if (!a) { el.innerHTML = ''; return; }
    const statLbl = { for: 'FUE', des: 'DES' }[a.statKey] || a.statKey.toUpperCase();
    const sg = n => (n >= 0 ? '+' : '') + n;
    el.innerHTML = `
      <div class="awm-prev-main">Con tu ficha: <strong>${sg(a.ataque)}</strong> al golpe · <strong>${a.daño}</strong>${a.extra ? ` + ${a.extra}` : ''}</div>
      <div class="awm-prev-det">${statLbl} ${sg(a.mod)} · competencia ${sg(a.prof)}${a.magico ? ` · mágica ${sg(a.magico)}` : ''}${a.notas.length ? ' · ' + a.notas.join(' · ') : ''}</div>`;
  }

  // Se engancha una vez: cualquier cambio en el formulario recalcula.
  let _awmPreviewListo = false;
  function _awmEngancharPreview() {
    if (_awmPreviewListo) return;
    const modal = document.getElementById('addWeaponModal');
    if (!modal) return;
    modal.addEventListener('input', _awmPreview);
    modal.addEventListener('change', _awmPreview);
    _awmPreviewListo = true;
  }

  function openAddWeapon(slot) {
    _awmSlot = slot || 'mainHand';
    document.getElementById('awmModalTitle').textContent = '+ Agregar Arma';
    _awmFill({ die:'1d6', type:'melee', statUsed:'str' });
    _awmClearSearch();
    document.getElementById('addWeaponModal').classList.add('show');
    _awmEngancharPreview();
    _awmPreview();
    setTimeout(() => document.getElementById('awmSearch')?.focus(), 80);
  }

  // Edita el arma que ya está equipada en el slot dado.
  function openEditWeapon(slot) {
    const w = _char.equipment && _char.equipment[slot];
    if (!w) return;
    _awmSlot = slot;
    document.getElementById('awmModalTitle').textContent = '✎ Editar Arma';
    _awmFill(w);
    _awmClearSearch();
    document.getElementById('addWeaponModal').classList.add('show');
    _awmEngancharPreview();
    _awmPreview();
  }

  function closeAddWeapon() {
    _awmDesdeMochila = null;
    document.getElementById('awmSuggestions').style.display = 'none';
    document.getElementById('addWeaponModal').classList.remove('show');
  }

  // Buscador autocomplete
  let _awmSugIdx = -1;
  let _awmHits = [];

  function awmSearch(q) {
    const sg = document.getElementById('awmSuggestions');
    _awmSugIdx = -1;
    if (!q || q.length < 2) { sg.style.display = 'none'; _awmHits = []; return; }
    const lq = q.toLowerCase();
    _awmHits = (Characters.WEAPONS_DB || [])
      .filter(w => w.name.toLowerCase().includes(lq))
      .slice(0, 8);
    if (!_awmHits.length) { sg.style.display = 'none'; return; }
    sg.innerHTML = _awmHits.map((w,i) =>
      `<div class="awm-sug-item" data-idx="${i}" onmousedown="App.awmPick(${i})" ontouchstart="App.awmPick(${i})">
        <span class="awm-sug-name">${w.name}</span>
        <span class="awm-sug-meta">${w.die} · ${w.type==='melee'?'Melé':'Distancia'}${w.mastery?' · '+w.mastery:''}${w.extraDie?' · +'+w.extraDie+' '+w.extraType:''}</span>
       </div>`
    ).join('');
    sg.style.display = 'block';
  }

  function awmPick(i) {
    if (!_awmHits[i]) return;
    _awmFill(_awmHits[i]);
    _awmHits = [];
    _awmClearSearch();
    _awmPreview();
    document.getElementById('awmName').focus();
  }

  function awmSearchKey(e) {
    const sg = document.getElementById('awmSuggestions');
    if (sg.style.display === 'none') return;
    const items = sg.querySelectorAll('.awm-sug-item');
    if (e.key === 'ArrowDown') { _awmSugIdx = Math.min(_awmSugIdx+1, items.length-1); }
    else if (e.key === 'ArrowUp') { _awmSugIdx = Math.max(_awmSugIdx-1, 0); }
    else if (e.key === 'Enter' && _awmSugIdx >= 0) { e.preventDefault(); awmPick(_awmSugIdx); return; }
    else if (e.key === 'Escape') { sg.style.display = 'none'; return; }
    items.forEach((el,i) => el.classList.toggle('awm-sug-active', i === _awmSugIdx));
  }

  function saveAddWeapon() {
    const name = document.getElementById('awmName').value.trim();
    if (!name) return;
    const die       = document.getElementById('awmDie').value.trim()       || '1d6';
    const bonusRaw  = document.getElementById('awmBonus').value.trim();
    const bonus     = bonusRaw ? (bonusRaw.startsWith('+') || bonusRaw.startsWith('-') ? bonusRaw : '+' + bonusRaw) : '';
    const type      = document.getElementById('awmType').value     || 'melee';
    const statUsed  = document.getElementById('awmStatUsed').value || 'str';
    const mastery   = document.getElementById('awmMastery').value  || '';
    const extraDie  = document.getElementById('awmExtraDie').value.trim();
    const extraType = document.getElementById('awmExtraType').value.trim();
    const notes     = document.getElementById('awmDesc').value.trim();
    _ensureEquipment(_char);
    // Viniendo de la mochila es OTRA arma: la que estaba puesta se guarda
    // en la mochila en vez de heredarle sus bonos.
    const desdeMochila = _awmDesdeMochila;
    if (desdeMochila != null) {
      _quitarUnoDeMochila(desdeMochila);
      _awmDesdeMochila = null;
      if (_char.equipment[_awmSlot]) _moverSlotAMochila(_awmSlot);
    }
    const existing = _char.equipment[_awmSlot];
    const bonuses = (existing && existing.bonuses) || { ac:0, attack:0, damage:0, save:0 };
    const buffs   = (existing && existing.buffs) || [];
    const id      = (existing && existing.id) || ('w-' + Date.now());
    _char.equipment[_awmSlot] = { id, name, kind:'weapon', die, bonus, type, statUsed, mastery, extraDie, extraType, notes, bonuses, buffs };
    _saveChar();
    closeAddWeapon();
    _renderEquipoTab();
    _renderHeader();
  }

  /* ── Picker de equipar (elegir qué ítem de la mochila ocupa un slot, o crear nuevo) ── */

  let _equipPickerSlot = null;
  let _equipPickerBagIdx = null; // si viene desde "Equipar" en la mochila

  /* ── Equipar desde la mochila ────────────────────────────────────────
     Antes, "+ Equipar" en un slot vacío solo permitía CREAR un ítem, y el
     botón "Equipar" de la mochila existía solo para ítems mágicos. Además
     desequipar guardaba solo el nombre: se perdían daño, bonos, buffs, CA
     y sintonía. Ahora el ítem desequipado viaja entero en `equipped` y se
     puede volver a poner tal cual. */
  const _SLOTS_POR_TIPO = {
    weapon:   ['mainHand', 'offHand'],
    shield:   ['offHand'],
    armor:    ['armor'],
    wondrous: WONDROUS_SLOTS,
  };

  // Qué tipo de equipo es un ítem de la mochila, o null si no se equipa.
  function _tipoEquipable(item) {
    if (!item) return null;
    if (item.equipped && item.equipped.kind) return item.equipped.kind;
    const cat = item.category || '';
    const nombre = item.name || '';
    if (/escudo|shield/i.test(nombre)) return 'shield';
    if (/^Weapon/.test(cat)) return 'weapon';
    if (_MAGIC_ITEM_CATS.has(cat)) return 'wondrous';
    if (cat === 'Apparel' && /armadura|armor|cota|coraza|malla|placas|escamas|cuero|pieles|acolchada|camisote|laminada/i.test(nombre)) return 'armor';
    return null;
  }

  function _compatibleConSlot(item, slotKey) {
    const tipo = _tipoEquipable(item);
    return !!tipo && (_SLOTS_POR_TIPO[tipo] || []).includes(slotKey);
  }

  function _quitarUnoDeMochila(idx) {
    const bag = _char.consumables || [];
    const it = bag[idx];
    if (!it) return;
    if ((it.qty || 1) > 1) it.qty -= 1;
    else bag.splice(idx, 1);
  }

  // Pasa lo que ocupa el slot a la mochila, con todos sus datos.
  function _moverSlotAMochila(slotKey) {
    const item = _char.equipment && _char.equipment[slotKey];
    if (!item) return null;
    if (!_char.consumables) _char.consumables = [];
    const catByKind = { weapon: 'Weapon - martial melee', shield: 'Equipment', armor: 'Apparel', wondrous: 'Ítem mágico' };
    const { attuned, ...resto } = item;   // al quitarlo se pierde la sintonía (regla)
    _char.consumables.push({
      id: 'i-' + Date.now(), name: item.name, qty: 1,
      category: catByKind[item.kind] || 'Other',
      desc: _slotItemLine(item) || item.notes || '',
      equipped: { ...resto, attuned: false },
    });
    _char.equipment[slotKey] = null;
    return item;
  }

  function _refrescarEquipo() {
    _saveChar();
    _renderEquipoTab();
    _renderHeader();
    _renderStatsSidebar();   // salvaciones con los bonos del objeto
    if (_activeTab === 'combate') _renderCombateTab();
  }

  /* Equipa el ítem `bagIdx` de la mochila en `slotKey`. Si el slot está
     ocupado se intercambian. Sin datos guardados (ítem que nunca estuvo
     equipado), se completan en el formulario de siempre. */
  function _equiparDeMochila(bagIdx, slotKey) {
    const item = (_char.consumables || [])[bagIdx];
    if (!item) return;
    _ensureEquipment(_char);
    const tipo = _tipoEquipable(item);

    if (item.equipped) {
      const restaurado = { ...item.equipped, id: item.equipped.id || ('eq-' + Date.now()) };
      _quitarUnoDeMochila(bagIdx);
      const previo = _char.equipment[slotKey] ? _moverSlotAMochila(slotKey) : null;
      _char.equipment[slotKey] = restaurado;
      _refrescarEquipo();
      showToast(previo ? `${restaurado.name} equipado · ${previo.name} → mochila` : `${restaurado.name} equipado`);
      return;
    }

    // Las ramas directas intercambian aquí; las que abren un formulario lo
    // hacen al guardar, para que cancelar no deje el slot vacío.
    if (tipo === 'shield') {
      _quitarUnoDeMochila(bagIdx);
      if (_char.equipment[slotKey]) _moverSlotAMochila(slotKey);
      _char.equipment[slotKey] = { id: 'shield-' + Date.now(), name: item.name || 'Escudo', kind: 'shield', shield_bonus: 2,
        bonuses: { ac:0, attack:0, damage:0, save:0 }, buffs: [] };
      _refrescarEquipo();
      showToast(`${item.name} equipado`);
      return;
    }
    if (tipo === 'weapon') {
      // Si el nombre calza exacto con el catálogo, se equipa directo.
      const base = Characters.armaBase({ name: (item.name || '').trim() }); // también en español: "Espada corta"
      if (base) {
        _quitarUnoDeMochila(bagIdx);
        if (_char.equipment[slotKey]) _moverSlotAMochila(slotKey);
        _char.equipment[slotKey] = { id: 'w-' + Date.now(), name: item.name, kind: 'weapon', die: base.die, bonus: '',
          type: base.type, statUsed: base.statUsed === 'choice' ? 'dex' : base.statUsed, mastery: base.mastery || '',
          extraDie: '', extraType: '', notes: item.desc || '', bonuses: { ac:0, attack:0, damage:0, save:0 }, buffs: [] };
        _refrescarEquipo();
        showToast(`${item.name} equipado`);
        return;
      }
      _awmDesdeMochila = bagIdx;
      openAddWeapon(slotKey);
      document.getElementById('awmName').value = item.name || '';
      document.getElementById('awmDesc').value = item.desc || '';
      return;
    }
    if (tipo === 'armor') {
      _armorDesdeMochila = bagIdx;
      openArmorPicker();
      return;
    }
    // Ítem mágico: formulario de accesorio con el nombre ya puesto.
    _pickSlotForBagItem(slotKey, bagIdx);
  }

  let _awmDesdeMochila = null;    // ítem de mochila que se completa en el modal de arma
  let _armorDesdeMochila = null;  // ídem en el selector de armadura

  function openEquipPicker(slotKey, bagIdx) {
    _equipPickerSlot = slotKey;
    _equipPickerBagIdx = (bagIdx !== undefined) ? bagIdx : null;

    // Desde la mochila: elegir slot entre los compatibles.
    if (slotKey === null && bagIdx !== undefined) {
      _openSlotChooserModal(bagIdx);
      return;
    }

    const slotDef = EQUIP_SLOTS.find(s => s.key === slotKey);
    if (!slotDef) return;

    // Slot vacío: si hay algo compatible en la mochila, se ofrece primero.
    const enMochila = (_char.consumables || [])
      .map((it, i) => ({ it, i }))
      .filter(x => _compatibleConSlot(x.it, slotKey));
    if (enMochila.length) {
      _openBagPickerModal(slotDef, enMochila);
      return;
    }
    _crearParaSlot(slotKey);
  }

  // El flujo de siempre: crear un ítem nuevo para el slot.
  function _crearParaSlot(slotKey) {
    const ov = document.getElementById('bagPickerOverlay');
    if (ov) ov.style.display = 'none';
    if (slotKey === 'mainHand') { openAddWeapon(slotKey); return; }
    if (slotKey === 'offHand')  { _openOffHandChooserModal(); return; }
    if (slotKey === 'armor')    { openArmorPicker(); return; }
    _openWondrousModal(slotKey);
  }

  function _openBagPickerModal(slotDef, enMochila) {
    let overlay = document.getElementById('bagPickerOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'bagPickerOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.onclick = (e) => { if (e.target === overlay) overlay.style.display = 'none'; };
      document.body.appendChild(overlay);
    }
    const filas = enMochila.map(({ it, i }) => {
      const detalle = it.equipped ? _slotItemLine(it.equipped) : (it.desc || '');
      return `<button class="bag-pick-row" onclick="App._pickFromBag(${i},'${slotDef.key}')">
        <span class="bag-pick-name">${it.name}${(it.qty || 1) > 1 ? ` <span class="bag-pick-qty">×${it.qty}</span>` : ''}</span>
        ${detalle ? `<span class="bag-pick-meta">${detalle}</span>` : ''}
      </button>`;
    }).join('');
    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;width:100%;">
        <div class="modal-header">${slotDef.icon} ${slotDef.label}</div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:6px;">
          <div class="modal-mini-label">De tu mochila</div>
          ${filas}
          <button class="bag-pick-row bag-pick-new" onclick="App._crearParaSlot('${slotDef.key}')">＋ Crear nuevo</button>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" onclick="document.getElementById('bagPickerOverlay').style.display='none'">Cancelar</button>
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function _pickFromBag(bagIdx, slotKey) {
    const ov = document.getElementById('bagPickerOverlay');
    if (ov) ov.style.display = 'none';
    _equiparDeMochila(bagIdx, slotKey);
  }

  // Mini modal genérico reusado para wondrous items (ring/neck/misc) y para
  // convertir un ítem mágico de mochila en un ítem equipado.
  function _wondrousOverlay() {
    let overlay = document.getElementById('wondrousModalOverlay');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'wondrousModalOverlay';
    overlay.className = 'modal-overlay';
    overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;width:100%;">
        <div class="modal-header"><span id="wondrousModalTitle"></span></div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
          <div>
            <label class="modal-mini-label">Nombre</label>
            <input id="wondrousNameInput" type="text" placeholder="Ej: Anillo de Protección" class="modal-mini-input">
          </div>
          <div>
            <label class="modal-mini-label">Notas <span style="font-weight:400;text-transform:none;">(opcional)</span></label>
            <input id="wondrousNotesInput" type="text" placeholder="Ej: +1 CA y Saving Throws" class="modal-mini-input">
          </div>
          <label class="modal-mini-check">
            <input id="wondrousAttuneCheck" type="checkbox"> Requiere sintonía
          </label>
          <div>
            <label class="modal-mini-label">Bonos <span style="font-weight:400;text-transform:none;">(se suman solos mientras esté equipado y sintonizado si lo requiere)</span></label>
            <div class="wnd-bonos">
              ${[['ac','CA'],['save','Salvaciones'],['attack','Ataque (armas)'],['damage','Daño (armas)'],['cd','CD conjuros'],['spellAtk','Ataque conjuros']].map(([k, l]) =>
                `<label><span>${l}</span><input id="wndBono-${k}" type="number" step="1" class="modal-mini-input" placeholder="0"></label>`).join('')}
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" onclick="App._closeWondrousModal()">Cancelar</button>
          <button id="wondrousSaveBtn" class="btn-primary" onclick="App._saveWondrousModal()">Guardar</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    return overlay;
  }

  const _WND_BONOS = ['ac', 'save', 'attack', 'damage', 'cd', 'spellAtk'];
  let _bolsaSintonizada = false;

  function _openWondrousModal(slotKey) {
    const overlay = _wondrousOverlay();
    const item = (_char.equipment && _char.equipment[slotKey]) || {};
    document.getElementById('wondrousModalTitle').textContent = item.name ? '✎ Editar ítem' : '✦ Nuevo ítem';
    document.getElementById('wondrousNameInput').value = item.name || '';
    document.getElementById('wondrousNotesInput').value = item.notes || '';
    document.getElementById('wondrousAttuneCheck').checked = !!item.requiresAttunement;
    _WND_BONOS.forEach(k => { const v = Number(item.bonuses && item.bonuses[k]) || 0; document.getElementById('wndBono-' + k).value = v || ''; });
    overlay.dataset.slot = slotKey;
    overlay.dataset.bagIdx = '';
    overlay.style.display = 'flex';
    setTimeout(() => document.getElementById('wondrousNameInput').focus(), 50);
  }

  // Convierte un ítem de mochila (categoría mágica) en un ítem equipado.
  // Con 9 categorías de cuerpo posibles (DMG), no se auto-elige: se muestra
  // un selector para que el jugador diga a qué slot va (capa, botas, etc.).
  function _openSlotChooserModal(bagIdx) {
    const item = (_char.consumables || [])[bagIdx];
    if (!item) return;
    const compatibles = _SLOTS_POR_TIPO[_tipoEquipable(item)] || WONDROUS_SLOTS;
    // Armadura o escudo tienen un único lugar posible: no hay nada que elegir.
    if (compatibles.length === 1) { _equiparDeMochila(bagIdx, compatibles[0]); return; }
    let overlay = document.getElementById('slotChooserOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'slotChooserOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      document.body.appendChild(overlay);
    }
    const btns = compatibles.map(key => {
      const def = EQUIP_SLOTS.find(s => s.key === key);
      const occupied = !!(_char.equipment && _char.equipment[key]);
      return `<button class="btn-secondary slot-chooser-btn" onclick="document.getElementById('slotChooserOverlay').style.display='none';App._equiparDeMochila(${bagIdx},'${key}')">
        ${def.icon} ${def.label}${occupied ? ` <span class="slot-chooser-occupied">(cambia por ${_char.equipment[key].name})</span>` : ''}
      </button>`;
    }).join('');
    overlay.innerHTML = `
      <div class="modal" style="max-width:360px;width:100%;">
        <div class="modal-header">✦ ¿Dónde equipar "${item.name}"?</div>
        <div class="modal-body slot-chooser-grid">${btns}</div>
        <div class="modal-footer">
          <button class="btn-secondary" onclick="document.getElementById('slotChooserOverlay').style.display='none'">Cancelar</button>
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function _pickSlotForBagItem(slotKey, bagIdx) {
    const overlay = document.getElementById('slotChooserOverlay');
    if (overlay) overlay.style.display = 'none';
    const item = (_char.consumables || [])[bagIdx];
    if (!item) return;
    const wOverlay = _wondrousOverlay();
    document.getElementById('wondrousModalTitle').textContent = `✦ Equipar "${item.name}"`;
    document.getElementById('wondrousNameInput').value = item.name || '';
    document.getElementById('wondrousNotesInput').value = item.desc || '';
    document.getElementById('wondrousAttuneCheck').checked = !!item.requiresAttunement;
    _WND_BONOS.forEach(k => { document.getElementById('wndBono-' + k).value = ''; });
    wOverlay.dataset.slot = slotKey;
    wOverlay.dataset.bagIdx = String(bagIdx);
    wOverlay.style.display = 'flex';
    setTimeout(() => document.getElementById('wondrousNameInput').focus(), 50);
  }

  function _closeWondrousModal() {
    const overlay = document.getElementById('wondrousModalOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function _saveWondrousModal() {
    const overlay = document.getElementById('wondrousModalOverlay');
    const slotKey = overlay?.dataset.slot;
    if (!slotKey) return;
    const name = (document.getElementById('wondrousNameInput')?.value || '').trim();
    if (!name) { showToast('El nombre es obligatorio'); return; }
    const notes = (document.getElementById('wondrousNotesInput')?.value || '').trim();
    const requiresAttunement = !!document.getElementById('wondrousAttuneCheck')?.checked;

    _ensureEquipment(_char);
    const bagIdxRaw = overlay.dataset.bagIdx;
    const desdeMochila = bagIdxRaw !== '' && !isNaN(parseInt(bagIdxRaw));
    if (desdeMochila) {
      _bolsaSintonizada = !!((_char.consumables || [])[parseInt(bagIdxRaw)] || {}).attuned;
      _quitarUnoDeMochila(parseInt(bagIdxRaw));
      if (_char.equipment[slotKey]) _moverSlotAMochila(slotKey);
    }
    const existing = _char.equipment[slotKey];
    const bonuses = { ...((existing && existing.bonuses) || { ac:0, attack:0, damage:0, save:0 }) };
    _WND_BONOS.forEach(k => { bonuses[k] = parseInt(document.getElementById('wndBono-' + k)?.value) || 0; });
    const buffs   = (existing && existing.buffs) || [];
    const deBolsa = desdeMochila ? _bolsaSintonizada : false;
    const attuned = existing ? !!existing.attuned : deBolsa;
    _char.equipment[slotKey] = {
      id: (existing && existing.id) || ('wnd-' + Date.now()),
      name, kind:'wondrous', requiresAttunement, attuned, notes, bonuses, buffs,
    };


    overlay.dataset.bagIdx = '';
    _saveChar();
    _closeWondrousModal();
    _renderEquipoTab();
    _renderHeader();
    _renderStatsSidebar();
  }

  // Elegir arma liviana o escudo para offHand
  function _openOffHandChooserModal() {
    _confirmChoice(
      'Mano secundaria',
      '¿Qué querés equipar?',
      '🛡 Escudo',
      '⚔️ Arma',
      () => {
        _ensureEquipment(_char);
        const existing = _char.equipment.offHand;
        _char.equipment.offHand = {
          id: (existing && existing.id) || ('shield-' + Date.now()),
          name: 'Escudo', kind:'shield', shield_bonus: 2,
          bonuses: (existing && existing.bonuses) || { ac:0, attack:0, damage:0, save:0 },
          buffs: (existing && existing.buffs) || [],
        };
        _saveChar();
        _renderEquipoTab();
        _renderHeader();
      },
      () => openAddWeapon('offHand')
    );
  }

  /* ── Opciones de slot lleno: editar / desequipar / eliminar ── */

  function openSlotOptions(slotKey) {
    const item = _char.equipment && _char.equipment[slotKey];
    if (!item) return;
    const slotDef = EQUIP_SLOTS.find(s => s.key === slotKey);
    let overlay = document.getElementById('slotOptionsOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'slotOptionsOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
      <div class="modal" style="max-width:320px;width:100%;">
        <div class="modal-header">${item.name}</div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:8px;">
          ${_selectorMunicion(item, slotKey)}
          <button class="btn-secondary" style="width:100%;" onclick="App._slotOptEdit('${slotKey}')">✎ Editar</button>
          <button class="btn-secondary" style="width:100%;" onclick="App._slotOptUnequip('${slotKey}')">↩ Desequipar (a mochila)</button>
          <button class="btn-secondary" style="width:100%;color:var(--danger,#d05050);" onclick="App._slotOptDelete('${slotKey}')">✕ Eliminar</button>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" onclick="App._closeSlotOptions()">Cerrar</button>
        </div>
      </div>`;
    overlay.style.display = 'flex';
  }

  function _selectorMunicion(w, slotKey) {
    const tipo = w.kind === 'weapon' && Characters.getAmmoType(w);
    if (!tipo) return '';
    const esc = t => String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    // Primero lo catalogado como Munición; el resto aparte por si el carcaj quedó en otra categoría.
    const opcion = it => { const v = it.id || it.name;
      return `<option value="${esc(v)}" ${w.municion === v ? 'selected' : ''}>${esc(it.name)} (${parseInt(it.qty) || 0})</option>`; };
    const items = (_char.consumables || []).filter(it => it && it.name);
    const mun = items.filter(it => it.category === 'Ammo'), otros = items.filter(it => it.category !== 'Ammo');
    const opciones = (mun.length ? `<optgroup label="Munición">${mun.map(opcion).join('')}</optgroup>` : '')
      + (otros.length ? `<optgroup label="${mun.length ? 'Otros ítems' : 'Ítems (ninguno catalogado como Munición)'}">${otros.map(opcion).join('')}</optgroup>` : '');
    return `<label class="modal-mini-label">🏹 ${tipo.label}: qué ítem gasta al atacar</label>
      <select class="form-input" style="width:100%;" onchange="App.setMunicionArma('${slotKey}', this.value)">
        <option value="">Automático (ítem llamado ${tipo.label})</option>${opciones}</select>`;
  }

  function _closeSlotOptions() {
    const overlay = document.getElementById('slotOptionsOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function _slotOptEdit(slotKey) {
    _closeSlotOptions();
    const item = _char.equipment[slotKey];
    if (!item) return;
    if (item.kind === 'weapon') openEditWeapon(slotKey);
    else if (item.kind === 'armor') openArmorPicker();
    else if (item.kind === 'shield') _openOffHandChooserModal();
    else _openWondrousModal(slotKey);
  }

  function _slotOptUnequip(slotKey) {
    _closeSlotOptions();
    const item = _moverSlotAMochila(slotKey);
    if (!item) return;
    _refrescarEquipo();
    showToast(`${item.name} → mochila`);
  }

  function _slotOptDelete(slotKey) {
    _closeSlotOptions();
    const item = _char.equipment[slotKey];
    if (!item) return;
    _confirm(`¿Eliminar "${item.name}"?`, () => {
      _char.equipment[slotKey] = null;
      _saveChar();
      _renderEquipoTab();
      _renderHeader();
    });
  }

  // Sintonía de un objeto que no se equipa (va en la mochila): cuenta para el máximo de 3
  function toggleAttunementBag(idx) {
    const item = (_char.consumables || [])[idx];
    if (!item || !item.requiresAttunement) return;
    if (!item.attuned && Characters.calcAttunementCount(_char.equipment, _char.consumables) >= Characters.ATTUNEMENT_MAX) {
      showToast(`Ya tienes ${Characters.ATTUNEMENT_MAX} objetos sintonizados (máximo)`, 'error');
      return;
    }
    item.attuned = !item.attuned;
    _saveChar();
    _renderEquipoTab();
    _renderHeader();
    showToast(item.attuned ? `✦ ${item.name} sintonizado` : `${item.name} sin sintonía`);
  }

  /* ── Attunement (derivado: contar atunados en equipment) ── */

  function toggleAttunement(slotKey) {
    const item = _char.equipment && _char.equipment[slotKey];
    if (!item || !item.requiresAttunement) return;
    if (!item.attuned) {
      const count = Characters.calcAttunementCount(_char.equipment, _char.consumables);
      if (count >= Characters.ATTUNEMENT_MAX) {
        showToast(`Ya tenés ${Characters.ATTUNEMENT_MAX} ítems sintonizados (máximo)`, 'error');
        return;
      }
      item.attuned = true;
    } else {
      item.attuned = false;
    }
    _saveChar();
    _renderEquipoTab();
    _renderHeader();
    if (_activeTab === 'combate') _renderCombateTab();
  }

  /* ── Buffs puntuales (por slot o por stat-chip general) ── */

  // scope: 'slot' | 'stat'. key: nombre del slot (mainHand, armor...) o del stat (ca, attack, spellDc)
  function openBuffModal(scope, key) {
    let overlay = document.getElementById('buffModalOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'buffModalOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:center;z-index:1100;';
      overlay.innerHTML = `
        <div class="modal" style="max-width:340px;width:100%;">
          <div class="modal-header">+ Agregar buff</div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
            <div>
              <label class="modal-mini-label">Etiqueta</label>
              <input id="buffLabelInput" type="text" placeholder="Ej: +1d8 fuego" class="modal-mini-input">
            </div>
            <div>
              <label class="modal-mini-label">Valor numérico <span style="font-weight:400;text-transform:none;">(para el cálculo total)</span></label>
              <input id="buffValueInput" type="number" placeholder="1" class="modal-mini-input">
            </div>
            <div>
              <label class="modal-mini-label">Fuente <span style="font-weight:400;text-transform:none;">(opcional)</span></label>
              <input id="buffSourceInput" type="text" placeholder="Ej: Bendición del DM (8h)" class="modal-mini-input">
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" onclick="App._closeBuffModal()">Cancelar</button>
            <button class="btn-primary" onclick="App._saveBuffModal()">Agregar</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
    }
    overlay.dataset.scope = scope;
    overlay.dataset.key = key;
    document.getElementById('buffLabelInput').value = '';
    document.getElementById('buffValueInput').value = '';
    document.getElementById('buffSourceInput').value = '';
    overlay.style.display = 'flex';
    setTimeout(() => document.getElementById('buffLabelInput').focus(), 50);
  }

  function _closeBuffModal() {
    const overlay = document.getElementById('buffModalOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function _saveBuffModal() {
    const overlay = document.getElementById('buffModalOverlay');
    const scope = overlay?.dataset.scope;
    const key = overlay?.dataset.key;
    const label = (document.getElementById('buffLabelInput')?.value || '').trim();
    const value = parseFloat(document.getElementById('buffValueInput')?.value) || 0;
    const source = (document.getElementById('buffSourceInput')?.value || '').trim();
    if (!label) { showToast('La etiqueta es obligatoria'); return; }
    const buff = { id: 'buff-' + Date.now(), label, value, source };

    if (scope === 'slot') {
      const item = _char.equipment && _char.equipment[key];
      if (!item) return;
      if (!Array.isArray(item.buffs)) item.buffs = [];
      // stat implícito según el slot: armadura/escudo → ac; arma → attack; wondrous → ac genérico
      buff.stat = item.kind === 'weapon' ? 'attack' : 'ac';
      item.buffs.push(buff);
    } else if (scope === 'stat') {
      if (!_char.statBuffs) _char.statBuffs = { ca: [], attack: [], save: [], spellDc: [] };
      const map = { ca: 'ca', attack: 'attack', spellDc: 'spellDc' };
      const listKey = map[key] || 'ca';
      if (!Array.isArray(_char.statBuffs[listKey])) _char.statBuffs[listKey] = [];
      _char.statBuffs[listKey].push(buff);
    }

    _saveChar();
    _closeBuffModal();
    _renderEquipoTab();
    _renderHeader();
    if (_activeTab === 'combate') _renderCombateTab();
  }

  function removeSlotBuff(slotKey, buffId) {
    const item = _char.equipment && _char.equipment[slotKey];
    if (!item || !Array.isArray(item.buffs)) return;
    item.buffs = item.buffs.filter(b => b.id !== buffId);
    _saveChar();
    _renderEquipoTab();
    _renderHeader();
    if (_activeTab === 'combate') _renderCombateTab();
  }

  function removeStatBuff(statKey, buffId) {
    if (!_char.statBuffs) return;
    const map = { ca: 'ca', attack: 'attack', spellDc: 'spellDc' };
    const listKey = map[statKey] || statKey;
    if (!Array.isArray(_char.statBuffs[listKey])) return;
    _char.statBuffs[listKey] = _char.statBuffs[listKey].filter(b => b.id !== buffId);
    _saveChar();
    _renderEquipoTab();
    _renderHeader();
    if (_activeTab === 'combate') _renderCombateTab();
  }

  /* ── Mochila (Agregar/Editar ítem, con soporte de cargas) ── */

  let _addItemSlot = 'bag';
  let _editItemIdx = null;  // null = crear nuevo, number = editar existente

  function _setContainerBtn(val) {
    const input = document.getElementById('aimContainer');
    const btn   = document.getElementById('aimContainerBtn');
    const icon  = document.getElementById('aimContainerIcon');
    if (input) input.value = val ? '1' : '0';
    if (btn)  btn.style.borderColor  = val ? 'var(--gold)' : 'var(--border)';
    if (btn)  btn.style.background   = val ? 'rgba(201,151,58,0.12)' : 'var(--bg2)';
    if (btn)  btn.style.color        = val ? 'var(--gold-light)' : 'var(--text-dim)';
    if (icon) icon.textContent       = val ? '☑' : '☐';
  }

  function toggleContainerBtn() {
    const input = document.getElementById('aimContainer');
    _setContainerBtn(input?.value !== '1');
  }

  function _setChargesFields(hasCharges, current, max) {
    const row = document.getElementById('aimChargesRow');
    const has = document.getElementById('aimHasCharges');
    const cur = document.getElementById('aimChargesCurrent');
    const mx  = document.getElementById('aimChargesMax');
    if (has) has.checked = hasCharges;
    if (row) row.style.display = hasCharges ? 'flex' : 'none';
    if (cur) cur.value = current != null ? current : 1;
    if (mx)  mx.value  = max != null ? max : 1;
  }

  function toggleChargesFields() {
    const has = document.getElementById('aimHasCharges');
    _setChargesFields(!!has?.checked, null, null);
  }

  function openEditItem(idx) {
    const item = (_char.consumables || [])[idx];
    if (!item) return;
    _editItemIdx = idx;
    _addItemSlot = 'bag';
    document.getElementById('aimName').value = item.name || '';
    document.getElementById('aimDesc').value = item.desc || '';
    document.getElementById('aimQty').value  = item.qty !== undefined ? item.qty : 1;
    document.getElementById('aimCategory').value = item.category || 'Other';
    document.getElementById('aimAttune').checked = !!item.requiresAttunement;
    _setContainerBtn(!!item.container);
    _setChargesFields(!!item.charges, item.charges && item.charges.current, item.charges && item.charges.max);
    const titleEl = document.getElementById('addItemModalTitle');
    if (titleEl) titleEl.textContent = '✎ Editar ítem';
    const saveBtn = document.getElementById('aimSaveBtn');
    if (saveBtn) saveBtn.textContent = 'Guardar';
    const qtyField = document.getElementById('aimQtyField');
    if (qtyField) qtyField.style.display = '';
    const containerRow = document.getElementById('aimContainerRow');
    if (containerRow) containerRow.style.display = '';
    document.getElementById('addItemModal').classList.add('show');
  }

  function openAddItem(slot) {
    _editItemIdx = null;
    _addItemSlot = slot || 'bag';
    document.getElementById('aimName').value = '';
    document.getElementById('aimDesc').value = '';
    document.getElementById('aimAttune').checked = false;
    _setContainerBtn(false);
    _setChargesFields(false, 1, 1);
    document.getElementById('addItemModal').classList.add('show');
    const titleEl = document.getElementById('addItemModalTitle');
    if (titleEl) titleEl.textContent = '+ Agregar a mochila';
    const saveBtn = document.getElementById('aimSaveBtn');
    if (saveBtn) saveBtn.textContent = 'Agregar';
    document.getElementById('aimCategory').value = 'Other';
    const qtyField = document.getElementById('aimQtyField');
    if (qtyField) qtyField.style.display = '';
    const containerRow = document.getElementById('aimContainerRow');
    if (containerRow) containerRow.style.display = '';
    document.getElementById('aimQty').value = '1';
    setTimeout(() => document.getElementById('aimName')?.focus(), 80);
  }

  function closeAddItem() {
    document.getElementById('addItemModal').classList.remove('show');
  }

  function saveAddItem() {
    const name = document.getElementById('aimName').value.trim();
    if (!name) return;
    const qtyRaw = parseInt(document.getElementById('aimQty').value);
    const qty  = isNaN(qtyRaw) ? 1 : qtyRaw;
    const category = document.getElementById('aimCategory').value;
    const desc = document.getElementById('aimDesc').value.trim();
    if (!_char.consumables) _char.consumables = [];

    const isContainer = document.getElementById('aimContainer')?.value === '1';
    const hasCharges = !!document.getElementById('aimHasCharges')?.checked;
    const requiereSinton = !!document.getElementById('aimAttune')?.checked;
    let charges;
    if (hasCharges) {
      const cur = parseInt(document.getElementById('aimChargesCurrent')?.value);
      const max = parseInt(document.getElementById('aimChargesMax')?.value);
      charges = { current: isNaN(cur) ? 1 : cur, max: isNaN(max) ? 1 : max };
    }

    if (_editItemIdx !== null) {
      const item = _char.consumables[_editItemIdx];
      if (item) {
        item.name = name;
        item.desc = desc;
        item.qty  = qty;
        item.category  = category;
        item.container = isContainer || undefined;
        if (isContainer) item.maxQty = qty > 0 ? qty : (item.maxQty || 1);
        if (hasCharges) item.charges = charges; else delete item.charges;
        if (requiereSinton) item.requiresAttunement = true; else { delete item.requiresAttunement; delete item.attuned; }
      }
    } else {
      const newItem = { id:'i-'+Date.now(), name, qty, category, desc,
        container: isContainer || undefined, maxQty: isContainer ? qty : undefined };
      if (hasCharges) newItem.charges = charges;
      if (requiereSinton) { newItem.requiresAttunement = true; newItem.attuned = false; }
      _char.consumables.push(newItem);
    }

    _saveChar();
    closeAddItem();
    _renderEquipoTab();
  }

  function adjustConsumable(idx, delta) {
    const item = _char.consumables[idx];
    if (!item) return;
    const maxQty = item.container ? (item.maxQty || item.qty || 1) : Infinity;
    item.qty = Math.min(maxQty, Math.max(0, item.qty + delta));
    _saveChar();
    _renderEquipoTab();
  }

  function refillContainer(idx) {
    const item = _char.consumables[idx];
    if (!item) return;
    item.qty = item.maxQty || 1;
    _saveChar();
    _renderEquipoTab();
    showToast(`${item.name} rellenado`);
  }

  function refillCharges(idx) {
    const item = _char.consumables[idx];
    if (!item || !item.charges) return;
    item.charges.current = item.charges.max;
    _saveChar();
    _renderEquipoTab();
    showToast(`${item.name} recargado`);
  }

  function deleteConsumable(idx) {
    const name = _char.consumables[idx]?.name || 'este ítem';
    _confirm(`¿Eliminar "${name}"?`, () => {
      _char.consumables.splice(idx, 1);
      _saveChar();
      _renderEquipoTab();
    });
  }

  function addConsumable() { openAddItem(); }

  function setCurrency(coin, val) {
    _char.currency[coin] = Math.max(0, val);
    _saveChar();
  }

  function setSpeciesTraits(val) {
    _char.speciesTraits = val;
    _saveChar();
  }

  /* ── Resistencias e Idiomas (tags editables) ── */
  function addResistance(input) {
    const val = (input.value || '').trim();
    if (!val) return;
    if (!Array.isArray(_char.resistances)) _char.resistances = [];
    if (!_char.resistances.some(r => r.toLowerCase() === val.toLowerCase())) {
      _char.resistances.push(val);
      _saveChar();
    }
    input.value = '';
    _renderHabilidadesTab();
  }
  function removeResistance(idx) {
    if (!Array.isArray(_char.resistances)) return;
    _char.resistances.splice(idx, 1);
    _saveChar();
    _renderHabilidadesTab();
  }
  function addLanguage(input) {
    const val = (input.value || '').trim();
    if (!val) return;
    if (!Array.isArray(_char.languages)) _char.languages = [];
    if (!_char.languages.some(l => l.toLowerCase() === val.toLowerCase())) {
      _char.languages.push(val);
      _saveChar();
    }
    input.value = '';
    _renderHabilidadesTab();
  }
  function removeLanguage(idx) {
    if (!Array.isArray(_char.languages)) return;
    _char.languages.splice(idx, 1);
    _saveChar();
    _renderHabilidadesTab();
  }

  /* ══════════════════════════════════════════════════════
     BONUSES MANUALES
  ══════════════════════════════════════════════════════ */

  // setBonus('ca', 1) / setBonus('savesAll', 1) / setBonus('saves.sab', 1) / setBonus('skills.perspicacia', 1)
  function setBonus(key, val) {
    if (!_char) return;
    if (!_char.bonuses) _char.bonuses = { ca:0, savesAll:0, saves:{}, skills:{}, init:0, hpMax:0, ataque:0, cd:0 };
    const n = parseInt(val);
    if (isNaN(n)) return;
    if (key.includes('.')) {
      const [group, sub] = key.split('.');
      if (!_char.bonuses[group]) _char.bonuses[group] = {};
      _char.bonuses[group][sub] = n;
    } else {
      _char.bonuses[key] = n;
    }
    _saveChar();
    _renderHeader();
    if (_activeTab === 'habilidades') _renderHabilidadesTab();
    if (_activeTab === 'combate') _renderCombateTab();
    if (_activeTab === 'equipo') _renderEquipoTab();
  }

  /* ── ARMOR PICKER (ahora escribe en equipment.armor) ── */

  function openArmorPicker() {
    const catalog = Characters.ARMOR_CATALOG;
    _ensureEquipment(_char);
    const current = _char.equipment.armor || {};
    const groups  = { light: 'aprLight', medium: 'aprMedium', heavy: 'aprHeavy', none: 'aprOther', custom: 'aprOther' };

    Object.values(groups).forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });

    catalog.forEach(a => {
      const containerId = groups[a.type] || 'aprOther';
      const container   = document.getElementById(containerId);
      if (!container) return;

      const isSelected = current.name === a.name;
      const caLabel    = a.add_dex
        ? `CA ${a.base_ca} + DES${a.max_dex != null ? ` (máx +${a.max_dex})` : ''}`
        : `CA ${a.base_ca} fijo`;
      const noteLabel  = a.stealth_dis ? '⚠ Desventaja sigilo' : '';

      const chip = document.createElement('button');
      chip.className = `armor-picker-chip${isSelected ? ' selected' : ''}`;
      chip.type = 'button';
      chip.innerHTML = `
        <span class="apc-name">${a.emoji} ${a.name}</span>
        <span class="apc-ca">${caLabel}</span>
        ${noteLabel ? `<span class="apc-note">${noteLabel}</span>` : ''}`;
      chip.onclick = () => selectArmorType(a.id);
      container.appendChild(chip);
    });

    document.getElementById('armorPickerModal').classList.add('show');
  }

  function closeArmorPicker() {
    _armorDesdeMochila = null;
    document.getElementById('armorPickerModal').classList.remove('show');
  }

  function selectArmorType(armorId) {
    if (!_char) return;
    const a = Characters.ARMOR_CATALOG.find(x => x.id === armorId);
    if (!a) return;

    if (armorId === 'custom') {
      // Para custom, solo cerrar y dejar que el usuario edite el Bonus CA manual
      closeArmorPicker();
      showToast('Usa "Bonus CA" para ajustar tu CA personalizada');
      return;
    }

    _ensureEquipment(_char);
    const desdeMochila = armorId !== 'none' ? _armorDesdeMochila : null;
    _armorDesdeMochila = null;
    if (desdeMochila != null) {
      _quitarUnoDeMochila(desdeMochila);
      if (_char.equipment.armor) _moverSlotAMochila('armor');
    }
    const existing = _char.equipment.armor;
    const bonuses = (existing && existing.bonuses) || { ac:0, attack:0, damage:0, save:0 };
    const buffs   = (existing && existing.buffs) || [];
    const id      = (existing && existing.id) || ('armor-' + Date.now());

    if (armorId === 'none') {
      _char.equipment.armor = null;
    } else {
      _char.equipment.armor = { id, name: a.name, kind:'armor', base_ca: a.base_ca, add_dex: a.add_dex, bonuses, buffs };
    }

    _saveChar();
    closeArmorPicker();
    _renderHeader();
    _renderEquipoTab();
    if (_activeTab === 'combate') _renderCombateTab();
    showToast(armorId === 'none' ? `✓ Armadura quitada · CA ${Characters.calcCA(_char)}` : `✓ ${a.name} equipada · CA ${Characters.calcCA(_char)}`);
  }

  /* ══════════════════════════════════════════════════════
     CANTRIP PICKER
  ══════════════════════════════════════════════════════ */

  function openCantripPicker() {
    if (!_char) return;
    const modal = document.getElementById('cantripPickerModal');
    if (!modal) return;
    _renderCantripPickerBody();
    modal.style.display = 'flex';
  }

  function closeCantripPicker() {
    const modal = document.getElementById('cantripPickerModal');
    if (modal) modal.style.display = 'none';
  }

  function _renderCantripPickerBody() {
    const c       = _char;
    const body    = document.getElementById('cantripPickerBody');
    const cfg     = Characters.CLASES_CONFIG[c.clase];
    const maxKnown= Characters.getCantripsKnown(c);  // null = sin límite fijo

    // Catálogo: todos los cantrips de la clase (level === 0) más los que ya tiene el personaje
    const catalog = Characters.catalogoDe(c).filter(s => s.level === 0);
    // Cantrips que ya tiene guardados
    const existing= (c.spells || []).filter(s => s.level === 0);
    // Unir: catálogo + los que el personaje ya tiene y no están en el catálogo
    const allOptions = [...catalog];
    existing.forEach(e => {
      if (!allOptions.find(o => o.id === e.id)) allOptions.push(e);
    });

    const existingIds      = new Set(existing.map(s => s.id));
    const freeIds          = new Set(existing.filter(s => s.cantrip_subclass).map(s => s.id));
    const paidCount        = existing.filter(s => !s.cantrip_subclass).length;

    const limitNote = maxKnown !== null
      ? `<div style="font-size:12px;color:var(--text-dim);margin-bottom:12px;">
          Puedes conocer <strong style="color:var(--text);">${maxKnown}</strong> cantrips según tu nivel.
          ${freeIds.size > 0 ? `Los de subclase (🎁) son <em>adicionales</em> y no cuentan.` : ''}
         </div>`
      : `<div style="font-size:12px;color:var(--text-dim);margin-bottom:12px;">Sin límite fijo. Marcá los que querés usar.</div>`;

    const optionsHTML = allOptions.map(opt => {
      const isChecked = existingIds.has(opt.id);
      const isFree    = freeIds.has(opt.id);
      return `
      <label class="choice-option${isChecked ? ' selected' : ''}${isFree ? ' cantrip-free' : ''}" style="gap:10px;">
        <input type="checkbox" name="cantripPick" value="${opt.id}"
               ${isChecked ? 'checked' : ''}
               ${isFree ? 'disabled checked' : ''}
               onchange="App._onCantripCheck(this, ${maxKnown !== null ? maxKnown : 999})">
        <div class="choice-opt-content" style="flex:1;">
          <div style="display:flex;align-items:center;gap:6px;">
            <strong>${opt.name}</strong>
            ${isFree ? '<span style="font-size:10px;color:var(--gold);background:rgba(201,151,58,0.15);padding:1px 6px;border-radius:10px;">🎁 subclase</span>' : ''}
          </div>
          <span class="choice-opt-desc">${opt.desc || ''}</span>
        </div>
      </label>`;
    }).join('');

    body.innerHTML = limitNote + `<div class="choice-options-list">${optionsHTML}</div>`;
  }

  function _onCantripCheck(checkbox, max) {
    if (max >= 999) return; // sin límite
    // Contar checked no-disabled (= cantrips pagados, no los de subclase)
    const checked = document.querySelectorAll('[name="cantripPick"]:checked:not(:disabled)');
    if (checked.length > max) {
      checkbox.checked = false;
      checkbox.closest('.choice-option')?.classList.remove('selected');
      showToast(`Máximo ${max} cantrips para tu nivel`);
      return;
    }
    checkbox.closest('.choice-option')?.classList.toggle('selected', checkbox.checked);
  }

  function saveCantripPicker() {
    if (!_char) return;
    const c = _char;

    // IDs seleccionados (non-disabled = los pagados)
    const selectedPaid = new Set(
      Array.from(document.querySelectorAll('[name="cantripPick"]:checked:not(:disabled)')).map(el => el.value)
    );
    // IDs de subclase (siempre se mantienen)
    const freeIds = new Set((c.spells || []).filter(s => s.level === 0 && s.cantrip_subclass).map(s => s.id));

    // Construir nueva lista de cantrips:
    //   - Cantrips de subclase: siempre incluidos tal cual
    //   - Cantrips pagados: solo los seleccionados
    const keepFree    = (c.spells || []).filter(s => s.level === 0 && freeIds.has(s.id));
    const catalog     = Characters.catalogoDe(c).filter(s => s.level === 0);
    const existingPaid= (c.spells || []).filter(s => s.level === 0 && !freeIds.has(s.id));

    // Para cada ID seleccionado: buscar en spells existentes (preserva cambios manuales),
    // si no existe buscarlo en catálogo, y si tampoco existe mantener el existente tal cual.
    const newPaid = [];
    selectedPaid.forEach(id => {
      const existing = existingPaid.find(s => s.id === id);
      if (existing) { newPaid.push(existing); return; }
      const fromCatalog = catalog.find(s => s.id === id);
      if (fromCatalog) { newPaid.push({ ...fromCatalog }); return; }
    });

    // Reemplazar solo los cantrips; mantener todos los demás (level > 0)
    c.spells = [
      ...keepFree,
      ...newPaid,
      ...(c.spells || []).filter(s => s.level > 0),
    ];

    _saveChar();
    closeCantripPicker();
    _renderConjurosIzq();
    _renderConjurosTab();
    showToast(`Cantrips guardados (${newPaid.length + keepFree.length} total)`);
  }

  /* ══════════════════════════════════════════════════════
     HABILIDADES
  ══════════════════════════════════════════════════════ */

  function editStat(statKey) { openEditStats(); }

  function openEditStats() {
    const c = _char;
    const STATS = ['for','des','con','int','sab','car'];

    STATS.forEach(s => {
      const el = document.getElementById(`es-stat-${s}`);
      if (el) el.value = c.stats[s];
    });
    document.getElementById('es-nivel').value     = c.nivel;
    document.getElementById('es-hp-max').value    = c.hp.max;
    document.getElementById('es-name').value      = c.name      || '';
    document.getElementById('es-trasfondo').value = c.trasfondo || '';
    document.getElementById('es-deity').value     = c.deity     || '';

    document.getElementById('editStatsModal').classList.add('show');
  }

  function saveEditStats() {
    const STATS = ['for','des','con','int','sab','car'];
    let changed = false;
    const conAntes = _char.stats.con;
    const hpMaxAntes = _char.hp.max;

    STATS.forEach(s => {
      const el = document.getElementById(`es-stat-${s}`);
      if (!el) return;
      const n = Math.max(1, Math.min(30, parseInt(el.value) || 10));
      if (_char.stats[s] !== n) { _char.stats[s] = n; changed = true; }
    });
    Characters.actualizarNumerosLursey(_char);

    const nivel     = Math.max(1, Math.min(20, parseInt(document.getElementById('es-nivel').value) || _char.nivel));
    const hpMax     = Math.max(1, parseInt(document.getElementById('es-hp-max').value) || _char.hp.max);
    const name      = document.getElementById('es-name').value.trim()      || _char.name;
    const trasfondo = document.getElementById('es-trasfondo').value.trim();
    const deity     = document.getElementById('es-deity').value.trim();

    // Subir el nivel desde acá pasa por applyLevelUp (más abajo): antes solo cambiaba
    // el número y se perdían los PG (dado, CON y especie), espacios y Mejora.
    const nivelAntes = _char.nivel;
    if (nivel < nivelAntes)           { _char.nivel      = nivel;      changed = true; }
    if (_char.hp.max !== hpMax)       { _char.hp.max     = hpMax;
                                        if (_char.hp.current > hpMax) _char.hp.current = hpMax;
                                        changed = true; }
    if (_char.name      !== name)      { _char.name      = name;      changed = true; }
    if (_char.trasfondo !== trasfondo) { _char.trasfondo = trasfondo; changed = true; }
    if (_char.deity     !== deity)     { _char.deity     = deity;     changed = true; }

    document.getElementById('editStatsModal').classList.remove('show');

    // CON retroactiva: solo si en el mismo guardado no escribiste el HP a
    // mano (en ese caso manda tu número).
    let ajusteCON = 0;
    if (_char.stats.con !== conAntes && hpMax === hpMaxAntes) {
      ajusteCON = Characters.ajustarHPPorCON(_char, conAntes);
    }
    let pgNivel = 0;
    if (nivel > nivelAntes) {
      // Valor fijo del dado; si escribiste el HP a mano, manda tu número.
      if (hpMax === hpMaxAntes) pgNivel = Characters.pgFijosPorSubir(_char, nivel);
      Characters.applyLevelUp(_char, nivel, pgNivel);
      changed = true;
    }

    if (changed) {
      // Re-sincronizar recursos de subclase que dependen de stats (ej. Echo Knight CON mod)
      for (const [_sn, _slv] of _subclasesDe(_char)) {
        const sub = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[_sn];
        if (sub && typeof sub.resources === 'function') {
          const updatedResrcs = sub.resources(_slv || 1, _char);
          updatedResrcs.forEach(newR => {
            const existing = (_char.resources || []).find(r => r.id === newR.id);
            if (existing) {
              const gained = newR.max - existing.max;
              existing.max = newR.max;
              if (gained > 0) existing.current = Math.min(existing.current + gained, newR.max);
              else if (existing.current > newR.max) existing.current = newR.max;
              if (newR.note) existing.note = newR.note;
            }
          });
        }
      }
      _saveChar();
      _renderHeader();
      // La franja de stats y las skills/saves viven en el sidebar: sin esto
      // el popup guardaba pero la pantalla seguía mostrando los valores viejos.
      _renderStatsSidebar();
      _renderActiveTab();
      showToast(ajusteCON
        ? `✓ CON ${conAntes} → ${_char.stats.con}: ${ajusteCON > 0 ? '+' : ''}${ajusteCON} HP máx (${_char.nivel} niveles)`
        : pgNivel ? `✓ Nivel ${nivel}: +${pgNivel} HP máx (dado fijo + CON + especie)`
        : '✓ Personaje actualizado');
      // Las elecciones de los niveles ganados (Mejora, subclase…), igual que "Subir de Nivel"
      if (nivel > nivelAntes) {
        const pend = Characters.getPendingChoices(_char, nivel, nivelAntes);
        if (pend.length) openChoicesQueue(pend, () => { _renderHeader(); _renderActiveTab(); });
      }
    }
  }

  function closeEditStats() {
    document.getElementById('editStatsModal').classList.remove('show');
  }

  function toggleSkillProf(skillId) {
    if (!_char.skillProfs)      _char.skillProfs      = [];
    if (!_char.skillExpertise)  _char.skillExpertise  = [];

    const hasProf = _char.skillProfs.includes(skillId);
    const hasExp  = _char.skillExpertise.includes(skillId);

    if (hasExp) {
      // expertise → ninguno
      _char.skillExpertise = _char.skillExpertise.filter(id => id !== skillId);
      _char.skillProfs     = _char.skillProfs.filter(id => id !== skillId);
    } else if (hasProf) {
      // prof → expertise
      _char.skillExpertise.push(skillId);
    } else {
      // ninguno → prof
      _char.skillProfs.push(skillId);
    }
    _saveChar();
    _renderHabilidadesTab();
  }

  function toggleSavingThrow(stat) {
    if (!_char.savingThrows) _char.savingThrows = [];
    const idx = _char.savingThrows.indexOf(stat);
    if (idx >= 0) _char.savingThrows.splice(idx, 1);
    else _char.savingThrows.push(stat);
    _saveChar();
    // Las salvaciones se ven en la columna lateral: antes solo se redibujaba
    // la pestaña Habilidades y la ★ parecía no responder.
    _renderStatsSidebar();
    _renderHabilidadesTab();
  }

  function setVelocidad(val) {
    _char.velocidad = val;
    _saveChar();
  }

  /* ══════════════════════════════════════════════════════
     SUBCLASE MODAL
  ══════════════════════════════════════════════════════ */

  function openSubclaseModal() {
    if (!_char) return;
    const clase = _char.clase;
    // Obtener subclases disponibles para esta clase
    const allSubs = Characters.SUBCLASES_CONFIG || {};
    const available = Object.keys(allSubs).filter(k => allSubs[k].clase === clase);

    if (available.length === 0) {
      showToast('No hay subclases registradas para ' + clase);
      return;
    }

    const current = _char.subclase || '';
    const hasBM = current === 'Battle Master';

    // Construir HTML del modal
    let chipsHTML = available.map(name => `
      <button class="subclase-chip ${name === current ? 'selected' : ''}"
              onclick="App._selectSubclaseChip(this, '${name.replace(/'/g, "\\'")}')">${name}</button>
    `).join('');

    // Battle Master maneuvers section (mostrar si ya es BM o si se seleccionó BM)
    const bmSub = allSubs['Battle Master'];
    const allManeuvers = bmSub ? bmSub.maneuvers : [];
    const selectedManeuvers = _char.maneuvers || [];
    const nivel = _char.nivel || 1;
    const maxManeuvers = nivel >= 15 ? 6 : nivel >= 10 ? 5 : nivel >= 7 ? 4 : 3;

    let maneuversHTML = '';
    if (allManeuvers.length > 0) {
      maneuversHTML = `
      <div id="bmManeuversSection" style="display:${current === 'Battle Master' ? 'block' : 'none'};margin-top:14px;">
        <div class="form-label" style="margin-bottom:6px;">Maniobras elegidas (máx ${maxManeuvers} a nivel ${nivel})</div>
        <div class="maneuvers-grid">
          ${allManeuvers.map(m => `
            <label class="maneuver-option ${selectedManeuvers.includes(m.id) ? 'selected' : ''}">
              <input type="checkbox" value="${m.id}" ${selectedManeuvers.includes(m.id) ? 'checked' : ''}
                     onchange="App._toggleManeuver(this, ${maxManeuvers})" style="display:none;">
              <strong>${m.name}</strong>
              <span class="maneuver-desc">${fmtDesc(m.desc)}</span>
            </label>
          `).join('')}
        </div>
      </div>`;
    }

    const overlay = document.getElementById('subclaseModalOverlay');
    if (!overlay) {
      // Crear el modal dinámicamente si no existe
      const div = document.createElement('div');
      div.id = 'subclaseModalOverlay';
      div.className = 'modal-overlay';
      div.style.cssText = 'display:flex;align-items:flex-start;overflow-y:auto;';
      div.innerHTML = `
        <div class="modal" style="max-height:90vh;overflow-y:auto;">
          <div class="modal-header">
            <span id="subclaseModalTitle">Subclase de ${clase}</span>
          </div>
          <div class="modal-body" id="subclaseModalBody"></div>
          <div class="modal-footer">
            <button class="btn-secondary" onclick="App.closeSubclaseModal()">Cancelar</button>
            <button class="btn-primary" onclick="App.saveSubclase()">Aplicar</button>
          </div>
        </div>`;
      document.body.appendChild(div);
    }

    const titleEl = document.getElementById('subclaseModalTitle');
    const bodyEl  = document.getElementById('subclaseModalBody');
    if (titleEl) titleEl.textContent = `Subclase de ${clase}`;
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div class="form-label" style="margin-bottom:8px;">Elige tu subclase:</div>
        <div class="subclase-chips">${chipsHTML}</div>
        ${maneuversHTML}
      `;
    }

    // Guardar la selección actual temporalmente
    window._pendingSubclase = current;

    document.getElementById('subclaseModalOverlay').style.display = 'flex';
  }

  function _selectSubclaseChip(el, name) {
    document.querySelectorAll('.subclase-chip').forEach(c => c.classList.remove('selected'));
    el.classList.add('selected');
    window._pendingSubclase = name;
    // Mostrar/ocultar sección de maniobras BM
    const bmSection = document.getElementById('bmManeuversSection');
    if (bmSection) {
      bmSection.style.display = name === 'Battle Master' ? 'block' : 'none';
    }
  }

  function _toggleManeuver(checkbox, maxCount) {
    const label = checkbox.closest('.maneuver-option');
    if (checkbox.checked) {
      // Contar cuántas están seleccionadas
      const checked = document.querySelectorAll('.maneuver-option input[type=checkbox]:checked');
      if (checked.length > maxCount) {
        checkbox.checked = false;
        showToast(`Máximo ${maxCount} maniobras a este nivel`);
        return;
      }
      label && label.classList.add('selected');
    } else {
      label && label.classList.remove('selected');
    }
  }

  function saveSubclase() {
    const newSubclase = window._pendingSubclase;
    if (!newSubclase || !_char) {
      closeSubclaseModal();
      return;
    }

    // Aplicar subclase
    Characters.applySubclase(_char, newSubclase);

    // Para Battle Master: guardar maniobras elegidas
    if (newSubclase === 'Battle Master') {
      const checked = document.querySelectorAll('#bmManeuversSection input[type=checkbox]:checked');
      _char.maneuvers = Array.from(checked).map(cb => cb.value);
    }

    _saveChar();
    closeSubclaseModal();

    // Refrescar UI — renderizar tab activo
    _renderHabilidadesTab();
    if (_activeTab === 'combate') _renderCombateTab();

    showToast(`Subclase "${newSubclase}" aplicada`);
  }

  function closeSubclaseModal() {
    const overlay = document.getElementById('subclaseModalOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  /* ══════════════════════════════════════════════════════
     SISTEMA DE ELECCIONES GENÉRICO
     Maneja: pick1, asi, pickSkills
  ══════════════════════════════════════════════════════ */

  // Cola de elecciones pendientes
  let _choiceQueue = [];
  let _choiceQueueCallback = null;
  // Snapshot del personaje antes de revertir una elección (para restaurar si el usuario omite)
  let _reopenSnapshot = null;

  // Punto de entrada: recibe lista de choices pendientes y un callback final
  function openChoicesQueue(pendingChoices, onComplete) {
    _choiceQueue = [...pendingChoices];
    _choiceQueueCallback = onComplete || null;
    // Si no viene de reopenChoice (snapshot null), asegurarse de no restaurar nada
    // reopenChoice lo setea antes de llamar a openChoicesQueue
    _processNextChoice();
  }

  function _processNextChoice() {
    if (_choiceQueue.length === 0) {
      // Cola vacía — ejecutar callback
      if (_choiceQueueCallback) _choiceQueueCallback();
      _choiceQueueCallback = null;
      return;
    }
    const choice = _choiceQueue.shift();
    _openChoiceModal(choice);
  }

  function _openChoiceModal(choice) {
    // Crear overlay si no existe
    let overlay = document.getElementById('choiceModalOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'choiceModalOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:flex-start;overflow-y:auto;z-index:1100;';
      overlay.innerHTML = `
        <div class="modal" style="max-height:90vh;overflow-y:auto;min-width:320px;">
          <div class="modal-header">
            <span id="choiceModalTitle"></span>
          </div>
          <div class="modal-body" id="choiceModalBody"></div>
          <div class="modal-footer">
            <button class="btn-secondary" id="choiceSkipBtn" onclick="App._skipChoice()">Omitir</button>
            <button class="btn-primary" id="choiceSaveBtn" onclick="App._saveChoice()">Confirmar</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
    }

    const titleEl = document.getElementById('choiceModalTitle');
    const bodyEl  = document.getElementById('choiceModalBody');
    window._currentChoice = choice;

    titleEl.textContent = choice.label;

    if (choice.type === 'pick1') {
      _renderPick1(bodyEl, choice);
    } else if (choice.type === 'asi') {
      _renderASI(bodyEl, choice);
    } else if (choice.type === 'pickSkills') {
      _renderPickSkills(bodyEl, choice);
    } else if (choice.type === 'pickLanguages') {
      _renderPickLanguages(bodyEl, choice);
    } else if (choice.type === 'pickMultiple') {
      _renderPickMultiple(bodyEl, choice);
    } else if (choice.type === 'spellPick') {
      _renderSpellPick(bodyEl, choice, false);
    } else if (choice.type === 'cantripPick') {
      _renderSpellPick(bodyEl, choice, true);
    }

    overlay.style.display = 'flex';
  }

  function _renderPick1(bodyEl, choice) {
    const current = _char && _char.choices && _char.choices[choice.id];
    bodyEl.innerHTML = `
      <p class="choice-prompt">${choice.prompt || 'Elegí una opción:'}</p>
      <div class="choice-options-list">
        ${choice.options.map(opt => `
          <label class="choice-option ${current === opt.id ? 'selected' : ''}">
            <input type="radio" name="pick1" value="${opt.id}"
                   ${current === opt.id ? 'checked' : ''}
                   onchange="App._onPick1Change(this)">
            <div class="choice-opt-content">
              <strong>${opt.name}</strong>
              ${opt.desc ? `<span class="choice-opt-desc">${opt.desc}</span>` : ''}
            </div>
          </label>
        `).join('')}
      </div>`;
  }

  function _renderASI(bodyEl, choice) {
    const STAT_LABELS = { for:'FUE', des:'DES', con:'CON', int:'INT', sab:'SAB', car:'CAR' };
    const stats = _char ? _char.stats : { for:10, des:10, con:10, int:10, sab:10, car:10 };

    // Feats agrupados por categoría
    const feats    = Characters.GENERAL_FEATS || [];
    const cats     = [...new Set(feats.map(f => f.category))];
    const featHTML = cats.map(cat => {
      const list = feats.filter(f => f.category === cat);
      return `
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text-dim);margin:10px 0 4px;">${cat}</div>
        ${list.map(f => {
          // Casi todos los feats de 2024 dan +1 a una característica. Si
          // ofrece varias, el jugador elige cuál; si es una sola, se
          // muestra para que sepa qué va a subir.
          const asi = Array.isArray(f.asi) ? f.asi : [];
          let asiHTML = '';
          if (asi.length === 1) {
            asiHTML = `<span class="feat-asi-fixed">+1 ${STAT_LABELS[asi[0]]}</span>`;
          } else if (asi.length > 1) {
            asiHTML = `<div class="feat-asi-pick" id="asiPick-${f.id}">
              <span class="feat-asi-lbl">+1 a:</span>
              ${asi.map(st => `<button type="button" class="feat-asi-btn"
                data-feat="${f.id}" data-stat="${st}"
                onclick="event.preventDefault();event.stopPropagation();App._pickFeatASI('${f.id}','${st}')">${STAT_LABELS[st]}</button>`).join('')}
            </div>`;
          }
          return `
          <label class="choice-option feat-pick-option${f.obsoleto2014 ? ' feat-obsoleto' : ''}">
            <input type="radio" name="asiFeat" value="${f.id}" onchange="App._onASIFeatChange(this)">
            <div class="choice-opt-content">
              <strong>${_nmEs(f.name)}</strong>${asiHTML && asi.length === 1 ? ' ' + asiHTML : ''}
              ${f.obsoleto2014 ? '<span style="font-size:10px;color:var(--red-light,#e05c2a);display:block;">No existe en el PHB 2024</span>' : ''}
              ${f.libro ? `<span style="font-size:10px;color:var(--gold-dim);display:block;">${f.libro}</span>` : ''}
              ${f.prereq ? `<span style="font-size:10px;color:var(--gold-dim);display:block;">Req: ${f.prereq}</span>` : ''}
              <span class="choice-opt-desc">${f.desc}</span>
              ${asi.length > 1 ? asiHTML : ''}
            </div>
          </label>`;
        }).join('')}`;
    }).join('');

    bodyEl.innerHTML = `
      <p class="choice-prompt">Ganás +2 a un atributo, +1/+1 a dos, o tomas un <strong>Feat</strong>.<br>
      <span style="font-size:11px;color:var(--text-dim);">Máximo 20 por atributo.</span></p>
      <div class="asi-mode-toggle">
        <button class="asi-mode-btn active" id="asiMode-single" onclick="App._setASIMode('single')">+2 a uno</button>
        <button class="asi-mode-btn" id="asiMode-split"  onclick="App._setASIMode('split')">+1 / +1</button>
        <button class="asi-mode-btn" id="asiMode-feat"   onclick="App._setASIMode('feat')">🎓 Feat</button>
      </div>

      <div id="asiSingleSection">
        <div class="choice-options-list asi-grid">
          ${Object.keys(STAT_LABELS).map(s => {
            const cur  = stats[s] || 10;
            const next = Math.min(20, cur + 2);
            const atMax = cur >= 20;
            const gain  = next - cur;
            const note  = atMax ? '✓ ya en 20' : `${cur} → ${next}${gain < 2 ? ' (máx)' : ''}`;
            return `
            <label class="choice-option asi-option${atMax ? ' disabled' : ''}">
              <input type="radio" name="asiSingle" value="${s}"
                     ${atMax ? 'disabled' : ''}
                     onchange="App._onASISingleChange(this)">
              <div class="choice-opt-content">
                <strong>${STAT_LABELS[s]}</strong>
                <span class="choice-opt-desc" style="${atMax ? 'color:var(--text-dim)' : ''}">${note}</span>
              </div>
            </label>`;
          }).join('')}
        </div>
      </div>

      <div id="asiSplitSection" style="display:none;">
        <p style="font-size:12px;color:var(--text-dim);margin-bottom:8px;">Elegí dos atributos distintos:</p>
        <div class="choice-options-list asi-grid" id="asiSplitGrid">
          ${Object.keys(STAT_LABELS).map(s => {
            const cur  = stats[s] || 10;
            const next = Math.min(20, cur + 1);
            const atMax = cur >= 20;
            const note  = atMax ? '✓ ya en 20' : `${cur} → ${next}`;
            return `
            <label class="choice-option asi-option${atMax ? ' disabled' : ''}">
              <input type="checkbox" name="asiSplit" value="${s}"
                     ${atMax ? 'disabled' : ''}
                     onchange="App._onASISplitChange(this)">
              <div class="choice-opt-content">
                <strong>${STAT_LABELS[s]}</strong>
                <span class="choice-opt-desc" style="${atMax ? 'color:var(--text-dim)' : ''}">${note}</span>
              </div>
            </label>`;
          }).join('')}
        </div>
      </div>

      <div id="asiFeatSection" style="display:none;">
        <p style="font-size:12px;color:var(--text-dim);margin-bottom:6px;">Elegí un feat — aparecerá en tu pestaña Habilidades:</p>
        <div class="choice-options-list" style="max-height:280px;overflow-y:auto;">
          ${featHTML}
        </div>
      </div>`;

    window._asiMode = 'single';
  }

  function _renderPickSkills(bodyEl, choice) {
    const count = choice.count || 2;
    const alreadyExpert = (_char && _char.skillExpertise) || [];
    const profs = (_char && _char.skillProfs) || [];

    /* Expertise solo puede ir a una habilidad en la que YA seas competente
       (PHB 2024). Antes se listaban las 18 y se podía elegir una sin
       competencia, dejando la ficha en un estado imposible. */
    const elegibles = Characters.SKILLS_DEF.filter(sk => profs.includes(sk.id));

    if (!elegibles.length) {
      bodyEl.innerHTML = `
        <p class="choice-prompt">${choice.prompt || 'Elegí habilidades'}</p>
        <div class="choice-empty">Todavía no tenés competencia en ninguna habilidad.
        Elegí primero tus competencias de clase y trasfondo.</div>`;
      return;
    }

    const disponibles = elegibles.filter(sk => !alreadyExpert.includes(sk.id));
    bodyEl.innerHTML = `
      <p class="choice-prompt">${choice.prompt || `Elegí ${count} skills:`} (elegí ${count})</p>
      <p class="choice-subprompt">Solo las habilidades en las que ya sos competente.</p>
      <div class="choice-options-list">
        ${elegibles.map(sk => {
          const isExpert = alreadyExpert.includes(sk.id);
          return `
          <label class="choice-option ${isExpert ? 'disabled' : ''}">
            <input type="checkbox" name="pickSkill" value="${sk.id}"
                   ${isExpert ? 'disabled checked' : ''}
                   onchange="App._onPickSkillChange(this, ${count})">
            <div class="choice-opt-content">
              <strong>${sk.name}</strong>
              ${isExpert ? '<span class="choice-opt-desc">Ya tenés Expertise</span>' : ''}
            </div>
          </label>`;
        }).join('')}
      </div>
      ${disponibles.length < count
        ? `<div class="choice-warn">Solo te quedan ${disponibles.length} habilidad${disponibles.length === 1 ? '' : 'es'} elegible${disponibles.length === 1 ? '' : 's'}.</div>`
        : ''}`;
  }

  /* Idiomas (Deft Explorer y futuras features que los den). Solo muestra
     los que el personaje NO conoce, para no permitir duplicados. */
  function _renderPickLanguages(bodyEl, choice) {
    const count = choice.count || 1;
    const conocidos = (_char && Array.isArray(_char.languages))
      ? _char.languages.filter(l => !/elecci[óo]n|adicional/i.test(l))
      : [];
    const todos = Characters.getAllLanguages();
    const disponibles = todos.filter(l => !conocidos.includes(l));

    bodyEl.innerHTML = `
      <p class="choice-prompt">${choice.prompt || `Elegí ${count} idiomas`}</p>
      ${conocidos.length ? `<p class="choice-subprompt">Ya conocés: ${conocidos.join(', ')}</p>` : ''}
      <div class="choice-options-list">
        ${disponibles.map(l => `
          <label class="choice-option">
            <input type="checkbox" name="pickLang" value="${l.replace(/"/g, '&quot;')}"
                   onchange="App._onPickLangChange(this, ${count})">
            <div class="choice-opt-content"><strong>${l}</strong></div>
          </label>`).join('')}
      </div>`;
  }

  function _onPickLangChange(cb, max) {
    const checked = document.querySelectorAll('[name="pickLang"]:checked');
    if (checked.length > max) { cb.checked = false; showToast(`Máximo ${max} idiomas`); return; }
    cb.closest('.choice-option').classList.toggle('selected', cb.checked);
  }

  function _renderPickMultiple(bodyEl, choice) {
    const count   = choice.count || 1;
    const options = choice.options || [];
    // Collect already chosen in previous pickMultiple rounds for this class
    const alreadyChosen = new Set();
    if (_char && _char.choices) {
      Object.entries(_char.choices).forEach(([cid, val]) => {
        if (cid !== choice.id && cid.startsWith(choice.id.replace(/-\d+$/, '-')) && Array.isArray(val)) {
          val.forEach(v => alreadyChosen.add(v));
        }
      });
    }
    bodyEl.innerHTML = `
      <p class="choice-prompt">${choice.prompt || `Elegí ${count} opciones:`} (elegí ${count})</p>
      <div class="choice-options-list">
        ${options.map(opt => {
          const taken = alreadyChosen.has(opt.id);
          return `
          <label class="choice-option ${taken ? 'disabled' : ''}">
            <input type="checkbox" name="pickMultiple" value="${opt.id}"
                   ${taken ? 'disabled checked' : ''}
                   onchange="App._onPickMultipleChange(this, ${count})">
            <div class="choice-opt-content">
              <strong>${opt.name}</strong>
              <span class="choice-opt-desc">${opt.desc || ''}</span>
            </div>
          </label>`;
        }).join('')}
      </div>`;
  }

  // ── Renderer: elegir hechizo / cantrip para known casters ──────────────────
  function _renderSpellPick(bodyEl, choice, cantripOnly) {
    const clase = choice.clase || (_char && _char.clase);
    const catalog = (Characters.CLASE_SPELLS && Characters.CLASE_SPELLS[clase]) || [];
    const maxLvl  = cantripOnly ? 0 : (choice.maxSpellLevel || 9);
    const minLvl  = cantripOnly ? 0 : (choice.minSpellLevel || 1);

    // Filtrar: solo hechizos del nivel correcto que el personaje NO tiene ya
    const ownedIds = new Set((_char && _char.spells || []).map(s => s.id));
    // Por nombre también: Hechicero y Brujo comparten conjuros con ids distintos
    const _nom = s => (s.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const ownedNames = new Set((_char && _char.spells || []).map(_nom));
    const available = catalog.filter(s => {
      if (s.level < minLvl || s.level > maxLvl) return false;
      if (ownedIds.has(s.id) || ownedNames.has(_nom(s))) return false;
      return true;
    });

    // Agrupar por nivel
    const byLevel = {};
    available.forEach(s => {
      const k = s.level === 0 ? 'cantrip' : `Nivel ${s.level}`;
      if (!byLevel[k]) byLevel[k] = [];
      byLevel[k].push(s);
    });

    // Filtro de búsqueda y lista
    bodyEl.innerHTML = `
      <p class="choice-prompt">${choice.prompt || 'Elegí un hechizo:'}</p>
      <input type="text" id="spellPickSearch" placeholder="Buscar hechizo…"
             oninput="App._filterSpellPickList(this.value)"
             style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--surface2);color:var(--text);margin-bottom:10px;font-size:13px;">
      <div id="spellPickList" class="choice-options-list" style="max-height:55vh;overflow-y:auto;">
        ${available.length === 0
          ? `<p style="color:var(--text-dim);text-align:center;padding:20px 0;">No hay hechizos disponibles</p>`
          : available.map(s => `
            <label class="choice-option spell-pick-option" data-spell-name="${s.name.toLowerCase()}" data-spell-id="${s.id}">
              <input type="radio" name="spellPickRadio" value="${s.id}" onchange="App._onSpellPickChange(this)">
              <div class="choice-opt-content">
                <div style="display:flex;align-items:baseline;gap:6px;">
                  <strong>${s.name}</strong>
                  <span style="font-size:10px;color:var(--gold);background:rgba(201,168,76,0.12);padding:1px 6px;border-radius:10px;">${s.level === 0 ? 'Cantrip' : `Nv ${s.level}`}</span>
                  ${s.concentration ? `<span style="font-size:10px;color:var(--text-dim);">Conc.</span>` : ''}
                </div>
                <span class="choice-opt-desc" style="font-size:11px;">${[s.castTime, fmtDist(s.range), s.duration, (Characters.componentes(s) || {}).texto].filter(Boolean).join(' · ')}</span>
                <span class="choice-opt-desc" style="font-size:11px;margin-top:2px;">${s.desc}</span>
              </div>
            </label>`).join('')}
      </div>`;
    // Guardar lista completa para filtrado
    window._spellPickAll = available;
  }

  function _filterSpellPickList(query) {
    const q = (query || '').toLowerCase().trim();
    document.querySelectorAll('#spellPickList .spell-pick-option').forEach(el => {
      const name = el.dataset.spellName || '';
      el.style.display = (!q || name.includes(q)) ? '' : 'none';
    });
  }

  function _onSpellPickChange(radio) {
    document.querySelectorAll('#choiceModalBody .choice-option').forEach(el => el.classList.remove('selected'));
    radio.closest('.choice-option').classList.add('selected');
  }

  function _onPick1Change(radio) {
    document.querySelectorAll('#choiceModalBody .choice-option').forEach(el => el.classList.remove('selected'));
    radio.closest('.choice-option').classList.add('selected');
  }

  function _setASIMode(mode) {
    window._asiMode = mode;
    document.getElementById('asiMode-single')?.classList.toggle('active', mode === 'single');
    document.getElementById('asiMode-split')?.classList.toggle('active',  mode === 'split');
    document.getElementById('asiMode-feat')?.classList.toggle('active',   mode === 'feat');
    const single = document.getElementById('asiSingleSection');
    const split  = document.getElementById('asiSplitSection');
    const feat   = document.getElementById('asiFeatSection');
    if (single) single.style.display = mode === 'single' ? 'block' : 'none';
    if (split)  split.style.display  = mode === 'split'  ? 'block' : 'none';
    if (feat)   feat.style.display   = mode === 'feat'   ? 'block' : 'none';
    // Deselect all
    document.querySelectorAll('[name="asiSingle"],[name="asiSplit"],[name="asiFeat"]').forEach(i => {
      i.checked = false;
      i.closest('.choice-option')?.classList.remove('selected');
    });
  }

  // Característica elegida para el +1 del feat, cuando ofrece varias.
  let _featASIStat = null;

  function _pickFeatASI(featId, stat) {
    // Seleccionar también el feat, para no obligar a dos toques. Va antes de
    // fijar la característica: _onASIFeatChange la borra al cambiar de feat, y
    // tocar "FUE" directo dejaba el feat elegido pero sin el +1.
    const radio = document.querySelector(`[name="asiFeat"][value="${featId}"]`);
    if (radio && !radio.checked) { radio.checked = true; _onASIFeatChange(radio); }
    _featASIStat = stat;
    document.querySelectorAll(`#asiPick-${featId} .feat-asi-btn`).forEach(b =>
      b.classList.toggle('active', b.dataset.stat === stat));
  }

  function _onASIFeatChange(radio) {
    document.querySelectorAll('#asiFeatSection .choice-option').forEach(el => el.classList.remove('selected'));
    radio.closest('.choice-option').classList.add('selected');
    // Al cambiar de feat se olvida la característica del anterior.
    const f = (Characters.GENERAL_FEATS || []).find(x => x.id === radio.value);
    const asi = (f && Array.isArray(f.asi)) ? f.asi : [];
    _featASIStat = (asi.length === 1) ? asi[0] : null;
    document.querySelectorAll('.feat-asi-btn.active').forEach(b => b.classList.remove('active'));
  }

  function _onASISingleChange(radio) {
    document.querySelectorAll('#asiSingleSection .choice-option').forEach(el => el.classList.remove('selected'));
    radio.closest('.choice-option').classList.add('selected');
  }

  function _onASISplitChange(checkbox) {
    const checked = document.querySelectorAll('[name="asiSplit"]:checked');
    if (checked.length > 2) {
      checkbox.checked = false;
      showToast('Solo puedes elegir 2 atributos');
      return;
    }
    checkbox.closest('.choice-option').classList.toggle('selected', checkbox.checked);
  }

  function _onPickSkillChange(checkbox, max) {
    const checked = document.querySelectorAll('[name="pickSkill"]:checked:not(:disabled)');
    if (checked.length > max) {
      checkbox.checked = false;
      showToast(`Solo puedes elegir ${max} skills`);
      return;
    }
    checkbox.closest('.choice-option').classList.toggle('selected', checkbox.checked);
  }

  function _onPickMultipleChange(checkbox, max) {
    const checked = document.querySelectorAll('[name="pickMultiple"]:checked:not(:disabled)');
    if (checked.length > max) {
      checkbox.checked = false;
      showToast(`Solo puedes elegir ${max} opciones`);
      return;
    }
    checkbox.closest('.choice-option').classList.toggle('selected', checkbox.checked);
  }

  function _saveChoice() {
    const choice = window._currentChoice;
    if (!choice || !_char) { _processNextChoice(); return; }

    let value = null;

    if (choice.type === 'pick1') {
      const radio = document.querySelector('[name="pick1"]:checked');
      if (!radio) { showToast('Elegí una opción'); return; }
      value = radio.value;
    } else if (choice.type === 'asi') {
      const mode = window._asiMode || 'single';
      if (mode === 'single') {
        const radio = document.querySelector('[name="asiSingle"]:checked');
        if (!radio) { showToast('Elegí un atributo'); return; }
        value = { mode:'single', stat: radio.value };
      } else if (mode === 'split') {
        const checks = Array.from(document.querySelectorAll('[name="asiSplit"]:checked'));
        if (checks.length !== 2) { showToast('Elegí exactamente 2 atributos'); return; }
        value = { mode:'split', stat1: checks[0].value, stat2: checks[1].value };
      } else if (mode === 'feat') {
        const radio = document.querySelector('[name="asiFeat"]:checked');
        if (!radio) { showToast('Elegí un feat'); return; }
        const featDef = (Characters.GENERAL_FEATS || []).find(f => f.id === radio.value);
        const asiOpts = (featDef && Array.isArray(featDef.asi)) ? featDef.asi : [];
        if (asiOpts.length > 1 && !_featASIStat) {
          showToast('Elegí a qué característica va el +1');
          return;
        }
        value = { mode:'feat', featId: radio.value };
        if (asiOpts.length) value.asiStat = _featASIStat || asiOpts[0];
      }
    } else if (choice.type === 'pickLanguages') {
      const checks = Array.from(document.querySelectorAll('[name="pickLang"]:checked'));
      const count = choice.count || 1;
      if (checks.length !== count) { showToast(`Elegí exactamente ${count} idiomas`); return; }
      value = checks.map(c => c.value);
    } else if (choice.type === 'pickSkills') {
      const checks = Array.from(document.querySelectorAll('[name="pickSkill"]:checked:not(:disabled)'));
      const count = choice.count || 2;
      if (checks.length !== count) { showToast(`Elegí exactamente ${count} skills`); return; }
      value = checks.map(c => c.value);
    } else if (choice.type === 'pickMultiple') {
      const checks = Array.from(document.querySelectorAll('[name="pickMultiple"]:checked:not(:disabled)'));
      const count = choice.count || 1;
      if (checks.length !== count) { showToast(`Elegí exactamente ${count} opción${count > 1 ? 'es' : ''}`); return; }
      value = checks.map(c => c.value);
    } else if (choice.type === 'spellPick' || choice.type === 'cantripPick') {
      const radio = document.querySelector('[name="spellPickRadio"]:checked');
      if (!radio) { showToast('Elegí un hechizo'); return; }
      // Encontrar el objeto completo del hechizo en el catálogo
      const catalog = (Characters.CLASE_SPELLS && Characters.CLASE_SPELLS[choice.clase || _char.clase]) || [];
      const spellObj = catalog.find(s => s.id === radio.value);
      if (!spellObj) { showToast('Hechizo no encontrado'); return; }
      value = { ...spellObj };
    }

    if (value !== null) {
      Characters.applyChoice(_char, choice.id, value);
      // Una subclase puede traer magia (Arcane Trickster): su lista entra ya, sin recargar
      if (choice.appliesSubclass && _char.id !== 'lursey-brumaclara') {
        _syncCharData(_char); _syncSpellCatalog(_char);
        _choiceQueue.unshift(...Characters.trucosPendientesAT(_char).filter(x => !_choiceQueue.some(q => q.id === x.id)));
      }
      // La dote del humano puede traer Skilled, y cada habilidad elegida sale de las listas que siguen
      if (/^(humano-|skilled-)/.test(choice.id)) {
        const esOrigen = x => /^(humano-|skilled-)/.test(x.id);
        _choiceQueue = [...Characters.eleccionesEspecie(_char).filter(x => esOrigen(x) && !_char.choices[x.id]), ..._choiceQueue.filter(x => !esOrigen(x))];
      }
      if (_char._ultimoAjusteHP) {
        const d = _char._ultimoAjusteHP;
        delete _char._ultimoAjusteHP;
        showToast(`CON sube: ${d > 0 ? '+' : ''}${d} HP máx (todos tus niveles)`);
        _renderHeader();
      }
      _saveChar();
    }

    // Cerrar modal y procesar la siguiente elección
    document.getElementById('choiceModalOverlay').style.display = 'none';
    _processNextChoice();
  }

  function _skipChoice() {
    document.getElementById('choiceModalOverlay').style.display = 'none';
    // Si el usuario omite después de un "Cambiar", restaurar el estado previo
    if (_reopenSnapshot) {
      // Restaurar stats, choices, features, resources, subclase
      const snap = _reopenSnapshot;
      _reopenSnapshot = null;
      _char.stats     = JSON.parse(JSON.stringify(snap.stats));
      _char.choices   = JSON.parse(JSON.stringify(snap.choices));
      _char.features  = JSON.parse(JSON.stringify(snap.features));
      _char.resources = JSON.parse(JSON.stringify(snap.resources));
      _char.subclase  = snap.subclase;
      _char.skillProfs = JSON.parse(JSON.stringify(snap.skillProfs));
      _char.languages = [...snap.languages];
      if (snap.hp) _char.hp = JSON.parse(JSON.stringify(snap.hp));
      _saveChar();
      _renderCombateTab();
      _renderHabilidadesTab();
    }
    _processNextChoice();
  }

  // Abre una elección puntual (desde botón "Elegir" en feature card)
  function _promptChoice(choiceId) {
    if (!_char) return;
    const claseCfg = [...Characters.eleccionesEspecie(_char), ...(Characters.CHOICES_CONFIG[_char.clase] || [])];
    const choice = claseCfg.find(c => c.id === choiceId);
    if (!choice) return;
    openChoicesQueue([choice], () => {
      _renderCombateTab();
      _renderHabilidadesTab();
    });
  }

  // Reabre una elección ya tomada para cambiarla (revierte el efecto anterior primero)
  function reopenChoice(choiceId) {
    if (!_char) return;
    const claseCfg = [...Characters.eleccionesEspecie(_char), ...(Characters.CHOICES_CONFIG[_char.clase] || [])];
    const choice = claseCfg.find(c => c.id === choiceId);
    if (!choice) return;

    const prev = _char.choices && _char.choices[choiceId];

    // Guardar snapshot ANTES de revertir — para restaurar si el usuario omite
    _reopenSnapshot = {
      stats:     JSON.parse(JSON.stringify(_char.stats)),
      choices:   JSON.parse(JSON.stringify(_char.choices || {})),
      features:  JSON.parse(JSON.stringify(_char.features || [])),
      resources: JSON.parse(JSON.stringify(_char.resources || [])),
      subclase:  _char.subclase || '',
      skillProfs: JSON.parse(JSON.stringify(_char.skillProfs || [])),
      languages: JSON.parse(JSON.stringify(_char.languages || [])),
      hp:        JSON.parse(JSON.stringify(_char.hp || {})),
    };
    const conAntes = _char.stats && _char.stats.con;

    // Revertir el efecto anterior antes de reabrir
    if (prev) {
      if (choice.type === 'asi') {
        if (prev.mode === 'single' && prev.stat && _char.stats[prev.stat] !== undefined) {
          _char.stats[prev.stat] = Math.max(1, _char.stats[prev.stat] - 2);
        } else if (prev.mode === 'split') {
          if (prev.stat1 && _char.stats[prev.stat1] !== undefined) _char.stats[prev.stat1] = Math.max(1, _char.stats[prev.stat1] - 1);
          if (prev.stat2 && _char.stats[prev.stat2] !== undefined) _char.stats[prev.stat2] = Math.max(1, _char.stats[prev.stat2] - 1);
        } else if (prev.mode === 'feat' && prev.featId) {
          if (_char.features) {
            /* El feat dio +1 a una característica (asiAplicado): se resta. Antes
               solo se quitaba el rasgo y el +1 quedaba, así que cada cambio de
               feat inflaba la característica en 1. */
            // Elecciones guardadas antes de anotar asiAplicado: si traen asiStat, el +1 se aplicó.
            const st = prev.asiAplicado !== undefined ? prev.asiAplicado : prev.asiStat;
            if (st && _char.stats[st] != null) _char.stats[st] = Math.max(1, _char.stats[st] - 1);
            _char.features = _char.features.filter(f => f.id !== prev.featId && f.id !== prev.featId + '-' + choiceId);
          }
        }
        // Si bajó la CON, el HP máximo baja en todos los niveles (y vuelve a subir al elegir)
        Characters.ajustarHPPorCON(_char, conAntes);
      } else if (choice.type === 'pickLanguages') {
        _char.languages = (_char.languages || []).filter(l => ![].concat(prev).includes(l));
      } else if (choice.type === 'pickSkills' || choiceId === 'especie-sentidos' || /^(humano-habilidad|skilled-)/.test(choiceId)) {
        const ids = Array.isArray(prev) ? prev : [prev];
        if (_char.skillProfs) {
          _char.skillProfs = _char.skillProfs.filter(s => !ids.includes(s));
        }
      } else if (choiceId === 'humano-dote') {
        // Al cambiar Skilled por otra dote se van también sus 3 habilidades
        const sk = _char.choices['skilled-humano'];
        if (sk) { _char.skillProfs = (_char.skillProfs || []).filter(s => !sk.includes(s)); delete _char.choices['skilled-humano']; }
        _char.features = (_char.features || []).filter(f => !/^feat-.*-humano$/.test(f.id));
      } else if (choice.appliesSubclass) {
        const oldSub = _char.subclase;
        _char.subclase = '';
        if (oldSub && _char.features) {
          _char.features = _char.features.filter(f => !f.source || !f.source.toLowerCase().includes(oldSub.toLowerCase()));
        }
        if (_char.resources) {
          _char.resources = _char.resources.filter(r => {
            const subCfg = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[oldSub];
            if (!subCfg) return true;
            const subResIds = (subCfg.resources(_char.nivel, _char) || []).map(sr => sr.id);
            return !subResIds.includes(r.id);
          });
        }
      }

      // Borrar la elección guardada
      delete _char.choices[choiceId];
    }

    // Reabrir el modal — al confirmar, limpiar el snapshot
    openChoicesQueue([choice], () => {
      _reopenSnapshot = null; // elección confirmada, ya no hay que restaurar
      _renderCombateTab();
      _renderHabilidadesTab();
    });
  }

  function setXP(val) {
    const newXP = Math.max(0, val);
    _char.xp = newXP;
    _saveChar();
    // Verificar si subió de nivel
    const newLevel = Characters.getLevelFromXP(newXP);
    if (newLevel > Characters.nivelTotal(_char)) {
      showToast(`¡Puedes subir al nivel ${newLevel}! Usa "Subir de Nivel".`);
    }
    _renderHabilidadesTab();
  }

  // Cómo sube de nivel este personaje: 'xp' (por defecto) o 'hito' (milestone, sin XP)
  function setProgresion(modo) {
    if (!_char) return;
    if (modo === 'hito') _char.progresion = 'hito'; else delete _char.progresion;
    _saveChar();
    _renderHabilidadesTab();
    showToast(modo === 'hito' ? 'Progresión por hito: subes cuando lo diga el DM' : 'Progresión por XP');
  }

  function addXP(inputEl) {
    const gain = parseInt(inputEl.value) || 0;
    if (gain <= 0) return;
    inputEl.value = '';
    setXP((_char.xp || 0) + gain);
    showToast(`+${gain.toLocaleString()} XP`);
  }

  /* ══════════════════════════════════════════════════════
     DESCANSOS
  ══════════════════════════════════════════════════════ */

  function openShortRest() {
    const max = _char.hitDice.current;
    document.getElementById('srMaxDice').textContent = max > 0 ? max : '0 (sin dados)';
    document.getElementById('srDiceQty').max = max;
    document.getElementById('srDiceQty').value = Math.min(1, max);
    document.getElementById('srDiceResult').value = '';
    _srSetupCompanion();
    _updateShortRestPreview();
    document.getElementById('shortRestModal').classList.add('show');
  }

  function srAdjustQty(delta) {
    const input = document.getElementById('srDiceQty');
    const max = _char.hitDice.current;
    input.value = Math.max(0, Math.min(max, (parseInt(input.value) || 0) + delta));
    _updateShortRestPreview();
  }

  function closeShortRest() {
    document.getElementById('shortRestModal').classList.remove('show');
  }

  function _srSetupCompanion() {
    const step = document.getElementById('srCompanionStep');
    if (!step) return;
    const hd = Characters.getCompanionHitDice && Characters.getCompanionHitDice(_char);
    const comp = _char.companion;
    if (!hd || !comp || !comp.beast || !esBeastMaster(_char)) { step.style.display = 'none'; return; }
    const beast = Characters.PRIMAL_COMPANION_BEASTS[comp.beast];
    if (!beast) { step.style.display = 'none'; return; }

    const avail = Math.max(0, hd.max - (comp.hitDiceUsed || 0));
    const hpMax = beast.calcMaxHP(getRangerLevel(_char));
    const hpCur = comp.hp != null ? comp.hp : hpMax;
    const nombre = comp.name || beast.name || 'Compañero';

    step.style.display = (avail > 0 && hpCur < hpMax && hpCur > 0) ? '' : 'none';
    if (step.style.display === 'none') return;

    document.getElementById('srCompanionLabel').textContent = `${nombre} · ${hpCur}/${hpMax} HP`;
    document.getElementById('srCompanionHint').textContent =
      `Dados disponibles ${avail}/${hd.max} d${hd.die} · tíralos y anota la suma`;
    const qty = document.getElementById('srCompanionQty');
    qty.max = avail; qty.value = 0;
    document.getElementById('srCompanionResult').value = '';
  }

  function _srCompanionPlan() {
    const step = document.getElementById('srCompanionStep');
    if (!step || step.style.display === 'none') return null;
    const comp = _char.companion || {};
    const beast = Characters.PRIMAL_COMPANION_BEASTS[comp.beast];
    if (!beast) return null;
    const qty    = parseInt(document.getElementById('srCompanionQty').value) || 0;
    const result = parseInt(document.getElementById('srCompanionResult').value) || 0;
    const hpMax = beast.calcMaxHP(getRangerLevel(_char));
    const hpCur = comp.hp != null ? comp.hp : hpMax;
    return { qty, result, heal: Math.max(0, Math.min(result, hpMax - hpCur)), hpCur, hpMax };
  }

  function _updateShortRestPreview() {
    const qty = parseInt(document.getElementById('srDiceQty').value) || 0;
    const result = parseInt(document.getElementById('srDiceResult').value) || 0;
    const conMod = Characters.calcMod(_char.stats.con);
    const conBonus = conMod * qty;
    const heal = Math.max(0, result + conBonus);
    const die = `d${_char.hitDie || 8}`;

    // Update hint
    const hint = document.getElementById('srDiceHint');
    if (hint) hint.textContent = qty === 0 ? 'Sin dados — solo se recargan recursos.' : `Tira ${qty}${die} y suma los resultados`;

    // Build preview
    let previewHtml = '';
    if (qty === 0) {
      previewHtml = `<span style="color:var(--text-mid);">Se recargarán recursos de descanso corto. Sin curación.</span>`;
    } else {
      const conStr = conMod >= 0 ? `+${conMod}` : `${conMod}`;
      previewHtml = `
        <div class="sr-formula">
          <span class="sr-f-item"><span class="sr-f-label">Dados</span><span class="sr-f-val">${result || '?'}</span></span>
          <span class="sr-f-op">+</span>
          <span class="sr-f-item"><span class="sr-f-label">CON ${conStr} × ${qty}</span><span class="sr-f-val">${conBonus >= 0 ? '+' : ''}${conBonus}</span></span>
          <span class="sr-f-op">=</span>
          <span class="sr-f-item sr-f-total"><span class="sr-f-label">Curación</span><span class="sr-f-val">${result ? heal : '?'} HP</span></span>
        </div>`;
    }
    const cp = _srCompanionPlan();
    if (cp && cp.qty > 0) {
      const nombre = (_char.companion && _char.companion.name) || 'Compañero';
      previewHtml += `
        <div class="sr-formula" style="margin-top:8px;">
          <span class="sr-f-item"><span class="sr-f-label">🐾 ${nombre}</span><span class="sr-f-val">${cp.qty} dado${cp.qty > 1 ? 's' : ''}</span></span>
          <span class="sr-f-op">→</span>
          <span class="sr-f-item sr-f-total"><span class="sr-f-label">Curación</span><span class="sr-f-val">${cp.result ? '+' + cp.heal : '?'} HP</span></span>
        </div>`;
    }
    document.getElementById('srPreview').innerHTML = previewHtml;
  }

  function applyShortRest() {
    const qty = parseInt(document.getElementById('srDiceQty').value) || 0;
    const result = parseInt(document.getElementById('srDiceResult').value) || 0;
    const conMod = Characters.calcMod(_char.stats.con);
    const heal = Math.max(0, result + conMod * qty);

    // Recargar recursos de descanso corto (Rage, Ki, etc.). 'short1' es el
    // caso del Channel Divinity 2024: el descanso corto devuelve UN uso, no
    // todos — todos se recuperan solo con el descanso largo.
    (_char.resources || []).forEach(r => {
      if (r.recharge === 'short')  r.current = r.max;
      if (r.recharge === 'short1') r.current = Math.min(r.max, (r.current || 0) + 1);
    });

    // Brujo: Pact Magic — todos sus spell slots recargan en descanso corto
    const hasWarlock = (_char.classes || []).some(c => c.name === 'Brujo');
    if (hasWarlock) {
      const warlockLevel = ((_char.classes || []).find(c => c.name === 'Brujo') || {}).level || _char.nivel;
      const pactLevel    = Characters.WARLOCK_SLOT_LEVEL
        ? Characters.WARLOCK_SLOT_LEVEL[warlockLevel] || 1
        : (warlockLevel >= 9 ? 5 : warlockLevel >= 7 ? 4 : warlockLevel >= 5 ? 3 : warlockLevel >= 3 ? 2 : 1);
      const pactCount    = (Characters.WARLOCK_SLOTS || {})[warlockLevel]?.[0] || 0;
      if (_char.spellSlots && pactCount > 0) {
        const cur = _char.spellSlots[pactLevel] || { current: 0, max: pactCount };
        _char.spellSlots[pactLevel] = {
          current: Math.min(cur.max, cur.current + pactCount),
          max: cur.max,
        };
      }
    }

    // Consumir dados
    _char.hitDice.current = Math.max(0, _char.hitDice.current - qty);

    // Compañero: gastar sus dados de golpe (sin mod. CON, tope HP máx)
    const cp = _srCompanionPlan();
    let compHeal = 0;
    if (cp && cp.qty > 0) {
      const comp = _char.companion;
      comp.hitDiceUsed = (comp.hitDiceUsed || 0) + cp.qty;
      compHeal = cp.heal;
      if (compHeal > 0) comp.hp = Math.min(cp.hpMax, cp.hpCur + compHeal);
    }

    // Curar
    if (heal > 0) adjustHP(heal);

    // Reset turno
    _char.turn = { action: false, bonus: false, reaction: false, movement: false };
    // Emboldening Bond dura 10 min: cualquier descanso lo supera.
    if (Array.isArray(_char.bonded) && _char.bonded.length) _char.bonded = [];

    _saveChar(true);
    closeShortRest();
    _renderCombateTab();
    _updateCombatHUD();
    _logCombat(`↺ Descanso corto · +${heal} HP${compHeal > 0 ? ` · compañero +${compHeal} HP` : ''}`, 'rest');
    // Mensaje: listar qué recursos recargados (máx 2 nombres)
    const recharged = (_char.resources || [])
      .filter(r => (r.recharge === 'short' || r.recharge === 'short1') && r.max > 0)
      .map(r => r.name);
    const rechargeLabel = recharged.length
      ? ` · ${recharged.slice(0, 2).join(', ')} recargado${recharged.length > 1 ? 's' : ''}`
      : '';
    showToast(`Descanso corto · +${heal} HP${compHeal > 0 ? ` · 🐾 +${compHeal}` : ''}${rechargeLabel}`);
  }

  let _lrTerreno;
  function _esDruidaTierra(c) {
    const tierra = c.subclase === 'Circle of the Land' || (c.classes || []).some(x => x && x.subclass === 'Circle of the Land');
    return tierra && (c.nivel || 1) >= 3;
  }
  function lrElegirTerreno(k) {
    _lrTerreno = k;
    document.querySelectorAll('#lrSummary .lr-chip').forEach(b => b.classList.toggle('on', b.dataset.terreno === k));
  }

  // PHB 2024, Humano · Resourceful: Inspiración heroica al terminar cada descanso largo.
  function _lrInspiracionHumano(c) {
    return c.raza === 'Humano' && !c.inspiration;
  }

  // Qué puede cambiar de sus conjuros preparados al terminar el descanso (PHB 2024).
  function _lrCambioPreparados(c) {
    const clases = (c.classes && c.classes.length ? c.classes.map(x => x && x.name) : [c.clase]).filter(Boolean);
    const todo = clases.filter(n => ['Clérigo', 'Druida', 'Mago', 'Artífice'].includes(n));
    const uno = clases.filter(n => ['Explorador', 'Paladín'].includes(n));
    const partes = [];
    if (todo.length) partes.push(`puedes cambiar toda tu lista de conjuros preparados (${todo.join(', ')})`);
    if (uno.length) partes.push(`puedes cambiar 1 conjuro preparado por otro de ${uno.length > 1 ? 'esas clases' : 'tu clase'} (${uno.join(', ')})`);
    return partes.join(' · ');
  }

  function longRest() {
    // Build preview of what will be recovered
    const c = _char;
    const hpRecover = c.hp.max - c.hp.current;
    // PHB 2024: el descanso largo devuelve TODOS los dados de golpe (2014 devolvía la mitad)
    const hdNew = c.hitDice.max;

    // Slots that will be recovered
    const slotLines = [];
    for (let i = 1; i <= 9; i++) {
      const s = c.spellSlots[i];
      if (s && s.max > 0 && s.current < s.max) {
        slotLines.push(`Nvl ${i}: ${s.current}→${s.max}`);
      }
    }

    // Resources that will recover
    const resLines = c.resources
      .filter(r => r.current < r.max)
      .map(r => `${r.name}: ${r.current}→${r.max}`);

    let summaryHtml = '';
    if (c.hp.current <= 0)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">!</span><span>Con 0 PG no se puede empezar un descanso largo: necesitas al menos 1 PG (estabilizado recuperas 1 PG tras 1d4 horas).</span></div>`;
    if (hpRecover > 0)
      summaryHtml += `<div class="lr-row lr-hp"><span class="lr-icon">♥</span><span>HP <strong>${c.hp.current} → ${c.hp.max}</strong>${c.hp.temp > 0 ? ' · tmp eliminados' : ''}</span></div>`;
    else
      summaryHtml += `<div class="lr-row lr-ok"><span class="lr-icon">♥</span><span>HP ya en máximo <strong>${c.hp.max}</strong></span></div>`;

    summaryHtml += `<div class="lr-row"><span class="lr-icon">⬡</span><span>Dados de golpe <strong>${c.hitDice.current} → ${hdNew}</strong> / ${c.hitDice.max}</span></div>`;

    if (slotLines.length)
      summaryHtml += `<div class="lr-row lr-slots"><span class="lr-icon">✦</span><span>Slots: <strong>${slotLines.join(' · ')}</strong></span></div>`;
    else
      summaryHtml += `<div class="lr-row lr-ok"><span class="lr-icon">✦</span><span>Slots ya en máximo</span></div>`;

    if (resLines.length)
      summaryHtml += `<div class="lr-row"><span class="lr-icon">↺</span><span>${resLines.join(' · ')}</span></div>`;

    if (c.conditions && c.conditions.length)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">✕</span><span>Condiciones eliminadas</span></div>`;
    if (c.concentration)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">◆</span><span>Concentración rota</span></div>`;
    // Compañero del Beast Master: se cura al máximo con el descanso largo.
    if (c.companion && c.companion.beast && esBeastMaster(c)) {
      const _b = Characters.PRIMAL_COMPANION_BEASTS[c.companion.beast];
      if (_b) {
        const _max = _b.calcMaxHP(getRangerLevel(c));
        const _cur = c.companion.hp != null ? c.companion.hp : _max;
        const _nom = (c.companion.name || _b.name).replace(/</g,'&lt;');
        if (_cur <= 0)
          summaryHtml += `<div class="lr-row"><span class="lr-icon">🐾</span><span>${_nom} vuelve con <strong>${_max}</strong> PG: al terminar un descanso largo puedes invocar de nuevo a tu bestia primigenia</span></div>`;
        else if (_cur < _max)
          summaryHtml += `<div class="lr-row"><span class="lr-icon">🐾</span><span>${_nom} <strong>${_cur} → ${_max}</strong> HP</span></div>`;
      }
    }
    const _buffs = c.statBuffs || {};
    const _nBuffs = ['ca','attack','save','spellDc'].reduce((t,k) => t + ((_buffs[k]||[]).length), 0);
    if (_nBuffs)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">✕</span><span>${_nBuffs} buff${_nBuffs===1?'':'s'} temporal${_nBuffs===1?'':'es'} eliminado${_nBuffs===1?'':'s'}</span></div>`;
    if (c.exhaustion > 0) {
      const newEx = Math.max(0, c.exhaustion - 1);
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">😴</span><span>Agotamiento ${c.exhaustion} → ${newEx}</span></div>`;
    }

    if (c.echoActive)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">✕</span><span>El eco desaparece (dormir te deja Incapacitado)</span></div>`;
    if (c.resistTodo)
      summaryHtml += `<div class="lr-row lr-cond"><span class="lr-icon">✕</span><span>Se quita la resistencia a todo el daño</span></div>`;
    if (_lrInspiracionHumano(c))
      summaryHtml += `<div class="lr-row"><span class="lr-icon">★</span><span>Ganas <strong>Inspiración heroica</strong> (Humano: Resourceful)</span></div>`;
    const _prep = _lrCambioPreparados(c);
    if (_prep)
      summaryHtml += `<div class="lr-row lr-info"><span class="lr-icon">✎</span><span>Al despertar: ${_prep}</span></div>`;

    // Circle of the Land: el terreno se elige al terminar cada descanso largo.
    _lrTerreno = _esDruidaTierra(c) ? (c.landType || null) : undefined;
    if (_lrTerreno !== undefined)
      summaryHtml += `<div class="lr-row lr-terreno"><span class="lr-icon">⛰</span><span>Terreno para hoy
        <span class="lr-chips">${Object.entries(Characters.TERRENOS_TIERRA).map(([k, t]) =>
          `<button type="button" class="lr-chip ${_lrTerreno === k ? 'on' : ''}" data-terreno="${k}" onclick="App.lrElegirTerreno('${k}')">${t.nombre}</button>`).join('')}</span></span></div>`;

    document.getElementById('lrSummary').innerHTML = summaryHtml;
    document.getElementById('longRestModal').classList.add('show');
  }

  function closeLongRest() {
    document.getElementById('longRestModal').classList.remove('show');
  }

  function applyLongRest() {
    const c = _char;

    // Build result summary for log
    const hpBefore = c.hp.current;
    const hdBefore = c.hitDice.current;
    const slotsBefore = {};
    for (let i = 1; i <= 9; i++) {
      if (c.spellSlots[i] && c.spellSlots[i].max > 0) slotsBefore[i] = c.spellSlots[i].current;
    }

    // Apply rest
    (c.resources || []).forEach(r => { r.current = r.max; });
    for (let i = 1; i <= 9; i++) {
      if (c.spellSlots[i]) c.spellSlots[i].current = c.spellSlots[i].max;
    }
    c.hitDice.current = c.hitDice.max;   // PHB 2024: todos los dados de golpe
    c.hp.current = c.hp.max;
    c.hp.temp = 0;
    c.turn = { action: false, bonus: false, reaction: false, movement: false };
    c.concentration = null;
    delete c.markTarget;
    c.conditions = [];
    c.deathSaves = { successes: 0, failures: 0 };
    delete c.resistTodo;
    if (c.echoActive) c.echoActive = false;
    const ganaInsp = _lrInspiracionHumano(c);
    if (ganaInsp) c.inspiration = true;
    // Los buffs manuales (escudo, bendición, etc.) son temporales: sin esto
    // quedaban aplicados para siempre, inflando CA/ataque/CD.
    c.statBuffs = { ca: [], attack: [], save: [], spellDc: [] };
    // Descanso largo reduce exhaustion en 1 (PHB 2024)
    if (c.exhaustion > 0) c.exhaustion = Math.max(0, c.exhaustion - 1);

    // El compañero recupera todos sus HP y deja de estar caído.
    let compAntes = null, compMax = null;
    if (c.companion && c.companion.beast && esBeastMaster(c)) {
      const b = Characters.PRIMAL_COMPANION_BEASTS[c.companion.beast];
      if (b) {
        compMax  = b.calcMaxHP(getRangerLevel(c));
        compAntes = c.companion.hp != null ? c.companion.hp : compMax;
        c.companion.hp = compMax;
        c.companion.hitDiceUsed = 0;
        delete c.companion.deathAt;
      }
    }

    if (Array.isArray(c.bonded) && c.bonded.length) c.bonded = [];

    // Munición: al recoger el campo de batalla se recupera la mitad de lo
    // disparado que quedó pendiente desde el último combate.
    Object.keys(c.ammo || {}).forEach(key => _devolverMunicion(c, key));

    let terrenoNuevo = null;
    if (_lrTerreno && _lrTerreno !== c.landType && Characters.TERRENOS_TIERRA[_lrTerreno]) {
      c.landType = _lrTerreno;
      _syncCharData(c);
      terrenoNuevo = Characters.TERRENOS_TIERRA[_lrTerreno].nombre;
    }

    closeLongRest();
    _saveChar(true);
    _renderHeader();
    _renderCombateTab();
    _updateCombatHUD();
    _logCombat(`✦ Descanso largo · HP ${hpBefore}→${c.hp.max} · Slots recargados`, 'rest');
    if (compMax != null && compAntes !== compMax) {
      _logCombat(`🐾 Compañero ${compAntes}→${compMax} HP`, 'rest');
    }
    if (terrenoNuevo) _logCombat(`⛰ Terreno: ${terrenoNuevo}`, 'rest');
    if (ganaInsp) _logCombat('★ Inspiración heroica (Resourceful)', 'rest');
    const prepTxt = _lrCambioPreparados(c);
    showToast(`✦ Descanso largo — Todo recargado${terrenoNuevo ? ` · Terreno: ${terrenoNuevo}` : ''}${prepTxt ? ' · Puedes cambiar preparados' : ''}`);
  }

  /* ══════════════════════════════════════════════════════
     LEVEL UP
  ══════════════════════════════════════════════════════ */

  function openLevelUp() {
    if (Characters.nivelTotal(_char) >= 20) { showToast('Ya estás en nivel 20'); return; }
    // Multiclase: se elige qué clase sube. Parte en la principal.
    const cls = [{ name: _char.clase, level: _char.nivel }, ...Characters.clasesSecundarias(_char)];
    document.getElementById('luClase').innerHTML = cls.map(x => `<option value="${x.name}">${x.name} ${x.level}</option>`).join('');
    document.getElementById('luClaseCampo').style.display = cls.length > 1 ? '' : 'none';
    luElegirClase();
    document.getElementById('levelUpModal').classList.add('show');
  }

  // La clase que está subiendo: { name, level, subclass, principal }
  function _luClase() {
    const n = document.getElementById('luClase').value;
    const sec = Characters.clasesSecundarias(_char).find(x => x.name === n);
    return sec ? { ...sec, principal: false } : { name: _char.clase, level: _char.nivel, subclass: _char.subclase || '', principal: true };
  }

  function luElegirClase() {
    const cl = _luClase(), inp = document.getElementById('luNewLevel');
    inp.value = cl.level + 1;
    inp.min = cl.level + 1;
    inp.max = cl.level + 20 - Characters.nivelTotal(_char);
    document.getElementById('luNivelLabel').textContent = Characters.clasesSecundarias(_char).length ? `Nuevo nivel de ${cl.name}` : 'Nuevo Nivel';
    // El campo es el resultado del dado: la app suma la CON (y el bonus de especie) sola.
    // Prellenado con el valor fijo del dado.
    _luValorFijo();
    _updateLevelUpPreview();
  }

  // Prellena los PG con el valor fijo por cada nivel que sube
  function _luValorFijo() {
    const fijo = (Characters.getHPGainHelp(_char, _luClase().name) || { fixed: 5 }).fixed;
    document.getElementById('luHPGained').value = fijo * _luHPTotal().niveles;
  }

  function closeLevelUp() {
    document.getElementById('levelUpModal').classList.remove('show');
  }

  /* PG que se ganan al subir: lo que salió en el dado (o la suma de dados si
     sube varios niveles) + mod CON por nivel + bonus de especie por nivel (ej.
     Dwarven Toughness). Cada nivel da al menos 1 PG. */
  function _luHPTotal() {
    const cl = _luClase();
    const help = Characters.getHPGainHelp(_char, cl.name);
    const niveles = Math.max(1, (parseInt(document.getElementById('luNewLevel').value) || cl.level + 1) - cl.level);
    const dado = parseInt(document.getElementById('luHPGained').value) || 0;
    if (!help) return { total: dado, niveles, dado, help: null };
    const total = Math.max(niveles, dado + help.conMod * niveles) + help.raceBonus * niveles;
    return { total, niveles, dado, help };
  }

  function _renderHPGainHelp() {
    const el = document.getElementById('luHPHelp');
    const lbl = document.getElementById('luHPLabel');
    if (!el) return;
    const { total, niveles, dado, help } = _luHPTotal();
    if (!help) { el.innerHTML = ''; return; }
    const n = niveles > 1 ? niveles : '';
    if (lbl) lbl.textContent = niveles > 1 ? `Suma de los dados (${niveles}d${help.hitDie})` : `Resultado del dado (1d${help.hitDie})`;
    const inp = document.getElementById('luHPGained');
    if (inp) { inp.min = niveles; inp.max = help.hitDie * niveles; }
    const con = help.conMod * niveles, raza = help.raceBonus * niveles;
    el.innerHTML =
      `<b>${dado}</b> (dado) ${con >= 0 ? '+' : '−'} <b>${Math.abs(con)}</b> (CON${niveles > 1 ? ` ×${niveles}` : ''})${raza ? ` + <b>${raza}</b> (${_luClase().subclass !== 'Draconic Bloodline' ? 'especie' : help.raceBonus > 1 ? 'especie y subclase' : 'subclase'})` : ''} = <b>${total} PG</b>
       <span class="lu-hp-help-note">Escribe solo lo que salió en ${n ? `los ${n} dados` : 'el dado'}: la CON se suma sola. Valor fijo si no tiras: ${help.fixed}${niveles > 1 ? ' por nivel' : ''}. Si una dote suma PG por nivel, agrégalo aparte.</span>`;
  }

  function _updateLevelUpPreview() {
    const cl = _luClase();
    const newLevel = parseInt(document.getElementById('luNewLevel').value) || cl.level + 1;
    _renderHPGainHelp();
    const hpGained = _luHPTotal().total;
    const totalAntes = Characters.nivelTotal(_char), totalNuevo = totalAntes + newLevel - cl.level;
    const newProf = Characters.calcProfBonus(totalNuevo);
    const oldProf = Characters.calcProfBonus(totalAntes);
    // Slots y CD con la clase elegida ya en su nivel nuevo
    const previewClasses = (_char.classes && _char.classes.length
      ? _char.classes.map((x, i) => (cl.principal ? i === 0 : i > 0 && x.name === cl.name) ? { ...x, level: newLevel } : x)
      : [{ name: _char.clase, level: newLevel, subclass: '' }]);
    const newCD = _char.spellcastingStat ? Characters.calcCD({ ..._char, nivel: cl.principal ? newLevel : _char.nivel, classes: previewClasses }) : null;
    const newSlots = Characters.calcMulticlassSlots(previewClasses);
    const slotsStr = Object.entries(newSlots)
      .filter(([, v]) => v.max > 0)
      .map(([k, v]) => `Nvl${k}: ${v.max}`)
      .join(' · ');

    document.getElementById('luPreview').innerHTML =
      `${previewClasses.length > 1 ? cl.name : 'Nivel'}: <strong>${cl.level} → ${newLevel}</strong>${previewClasses.length > 1 ? ` · Nivel total: <strong>${totalAntes} → ${totalNuevo}</strong>` : ''}<br>
       Prof Bonus: <strong>+${oldProf} → +${newProf}</strong>
       ${newCD ? `· CD Conjuros: <strong>${newCD}</strong>` : ''}<br>
       HP: <strong>+${hpGained} (${_char.hp.max} → ${_char.hp.max + hpGained})</strong><br>
       Spell Slots: <strong>${slotsStr || 'Sin cambios'}</strong>`;
  }

  function applyLevelUp() {
    const newLevel = parseInt(document.getElementById('luNewLevel').value);
    const hpGained = _luHPTotal().total;
    const cl = _luClase();
    if (!(newLevel > cl.level)) { showToast('El nivel debe ser mayor al actual'); return; }
    const totalNuevo = Characters.nivelTotal(_char) + newLevel - cl.level;
    if (totalNuevo > 20) { showToast(`Nivel total ${totalNuevo}: el máximo es 20`); return; }

    const oldLevel = cl.level;

    // Snapshot ANTES de mutar: necesario para el diff numérico en Novedades.
    const beforeSnap = {
      level:      oldLevel,
      prof:       Characters.calcProfBonus(Characters.nivelTotal(_char)),
      cd:         _char.spellcastingStat ? Characters.calcCD(_char) : null,
      atk:        _char.spellcastingStat ? Characters.calcAtaqueBonus(_char) : null,
      slots:      Characters.calcMulticlassSlots(
                    (_char.classes && _char.classes.length)
                      ? _char.classes
                      : [{ name: _char.clase, level: oldLevel, subclass: _char.subclase || '' }]
                  ),
      preparedMax: Characters.getPreparedMaxAtLevel(_char, _char.nivel),
      hpMax:      _char.hp.max,
    };

    // La bestia del Beast Master: su máximo depende del nivel de Explorador.
    // Al subir gana la diferencia también en los PG actuales (como el personaje).
    const _bestiaDe = () => { const cp = _char.companion; return cp && cp.beast && Characters.PRIMAL_COMPANION_BEASTS ? Characters.PRIMAL_COMPANION_BEASTS[cp.beast] : null; };
    const _bAntes = _bestiaDe() ? _bestiaDe().calcMaxHP(getRangerLevel(_char)) : null;

    if (cl.principal) Characters.applyLevelUp(_char, newLevel, hpGained);
    else Characters.subirSecundaria(_char, cl.name, newLevel, hpGained);
    // Rasgos, recursos y conjuros de subclase del nivel nuevo, sin esperar a recargar
    if (_char.id !== 'lursey-brumaclara') { _syncCharData(_char); _refreshCharFeatures(_char); }

    if (_bAntes != null && _char.companion.hp != null) {
      const _bDespues = _bestiaDe().calcMaxHP(getRangerLevel(_char));
      if (_bDespues > _bAntes) _char.companion.hp = Math.min(_bDespues, _char.companion.hp + (_bDespues - _bAntes));
    }
    _saveChar();
    closeLevelUp();
    _renderHeader();
    _renderCombateTab();
    _renderHabilidadesTab();
    showToast(Characters.clasesSecundarias(_char).length ? `¡${cl.name} ${newLevel}! Nivel total ${totalNuevo} ✦` : `¡Nivel ${newLevel}! ✦`);

    // Calcular features nuevas (las que corresponden a niveles entre oldLevel+1 y newLevel)
    const newFeatures = _getNewFeaturesForLevel(cl.name, cl.subclass, oldLevel, newLevel);

    // Disparar elecciones pendientes, y al final mostrar novedades
    // Pasamos oldLevel explícitamente porque _char.nivel ya es newLevel en este punto
    // Las de las clases secundarias salen solas: getPendingChoices trae las que falten.
    const pending = Characters.getPendingChoices(_char, _char.nivel, cl.principal ? oldLevel : _char.nivel);
    const afterChoices = () => {
      _renderCombateTab();
      _renderHabilidadesTab();
      // Siempre mostramos Novedades: aunque no haya features nuevas, casi
      // siempre hay cambios numéricos (slots, preparados, prof, dados de golpe).
      _showLevelUpNews(newLevel, newFeatures, beforeSnap, cl.name);
    };
    if (pending.length > 0) {
      openChoicesQueue(pending, afterChoices);
    } else {
      afterChoices();
    }
  }

  // Devuelve las features que se ganan al pasar de oldLevel a newLevel
  function _getNewFeaturesForLevel(clase, subclase, oldLevel, newLevel) {
    const claseCfg = Characters.CLASE_FEATURES[clase];
    if (!claseCfg) return [];
    const allNew  = claseCfg.features(newLevel);
    const allOld  = claseCfg.features(oldLevel);
    const oldIds  = new Set(allOld.map(f => f.id));
    const classFeatures = allNew.filter(f => !oldIds.has(f.id));

    // Features de subclase también
    let subFeatures = [];
    const subCfg = Characters.SUBCLASES_CONFIG && Characters.SUBCLASES_CONFIG[subclase];
    if (subCfg && typeof subCfg.features === 'function') {
      const subOldIds = new Set(subCfg.features(oldLevel).map(f => f.id));
      subFeatures = subCfg.features(newLevel).filter(f => !subOldIds.has(f.id));
    }

    return [...classFeatures, ...subFeatures];
  }

  // Modal de novedades al subir de nivel.
  // `before` = snapshot pre-subida (ver applyLevelUp) para el diff numérico.
  function _showLevelUpNews(newLevel, features, before, clase) {
    let overlay = document.getElementById('levelUpNewsOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'levelUpNewsOverlay';
      overlay.className = 'modal-overlay';
      overlay.style.cssText = 'display:flex;align-items:flex-start;overflow-y:auto;z-index:1200;';
      overlay.innerHTML = `
        <div class="modal" style="max-width:480px;max-height:85vh;overflow-y:auto;">
          <div class="modal-header">
            <span id="levelUpNewsTitle"></span>
          </div>
          <div class="modal-body" id="levelUpNewsBody"></div>
          <div class="modal-footer">
            <button class="btn-primary" onclick="document.getElementById('levelUpNewsOverlay').style.display='none'">¡Entendido!</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
    }

    document.getElementById('levelUpNewsTitle').textContent = Characters.clasesSecundarias(_char).length ? `✦ ${clase} ${newLevel} (nivel total ${Characters.nivelTotal(_char)}) — Novedades` : `✦ Nivel ${newLevel} — Novedades`;

    const secHd = (t) => `<div style="font-family:'Cinzel',serif;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--gold-light);margin:16px 0 8px;">${t}</div>`;
    const row = (label, val) => `<div style="display:flex;justify-content:space-between;gap:12px;font-size:13px;padding:5px 0;border-bottom:1px solid var(--border);"><span style="color:var(--text-mid);">${label}</span><strong>${val}</strong></div>`;

    let html = '';

    // ── Features nuevas ──
    if (features.length) {
      html += secHd('Nuevas capacidades');
      html += features.map(f => `
        <div style="margin-bottom:10px;padding:10px 12px;background:var(--surface2,rgba(255,255,255,0.05));border-radius:8px;border-left:3px solid var(--accent,#c9a84c);">
          <div style="font-weight:700;font-size:14px;margin-bottom:4px;">${_nmEs(f.name)}</div>
          <div style="font-size:11px;color:var(--text-dim);margin-bottom:6px;">${f.source || ''}</div>
          <div style="font-size:13px;line-height:1.5;">${f.desc || ''}</div>
        </div>`).join('');
    }

    if (before) {
      // ── Slots de conjuro: solo los que cambiaron ──
      const afterSlots = Characters.calcMulticlassSlots(
        (_char.classes && _char.classes.length)
          ? _char.classes
          : [{ name: _char.clase, level: newLevel, subclass: _char.subclase || '' }]
      );
      const slotRows = [];
      for (let i = 1; i <= 9; i++) {
        const oldMax = (before.slots[i] && before.slots[i].max) || 0;
        const newMax = (afterSlots[i] && afterSlots[i].max) || 0;
        if (newMax !== oldMax) {
          slotRows.push(row(`Nivel ${i}`, `${oldMax} → ${newMax} slot${newMax === 1 ? '' : 's'}`));
        }
      }
      if (slotRows.length) html += secHd('Spell slots') + slotRows.join('');

      // ── Cambios numéricos generales ──
      const numRows = [];
      const newProf = Characters.calcProfBonus(Characters.nivelTotal(_char));
      if (newProf !== before.prof) numRows.push(row('Bonus de competencia', `+${before.prof} → +${newProf}`));

      if (_char.spellcastingStat) {
        const newCD = Characters.calcCD(_char);
        if (newCD !== before.cd) numRows.push(row('CD de conjuros', `${before.cd} → ${newCD}`));
        const newAtk = Characters.calcAtaqueBonus(_char);
        if (newAtk !== before.atk) numRows.push(row('Ataque de conjuro', `+${before.atk} → +${newAtk}`));

        // Preparados: solo para prepared casters (para known casters el label
        // correcto es "conjuros conocidos" y lo mostramos como tal).
        const newPrep = Characters.getPreparedMaxAtLevel(_char, _char.nivel);
        if (newPrep !== before.preparedMax) {
          // En 2024 el máximo sale de la tabla de la clase, no de nivel+mod,
          // así que ya no se muestra el desglose de la fórmula 2014.
          const isKnownSel = Characters.isKnownCaster(_char);
          numRows.push(row(
            isKnownSel ? 'Conjuros conocidos' : 'Hechizos preparados',
            `${before.preparedMax} → ${newPrep}`
          ));
        }
      }

      numRows.push(row('HP máximo', `${before.hpMax} → ${_char.hp.max}`));
      numRows.push(row('Dados de golpe', `${_char.hitDice.current}/${_char.hitDice.max} d${_char.hitDie}`));

      if (numRows.length) html += secHd('Cambios numéricos') + numRows.join('');
    }

    if (!html) html = `<div style="font-size:13px;color:var(--text-dim);">Sin cambios que reportar.</div>`;

    document.getElementById('levelUpNewsBody').innerHTML = html;

    overlay.style.display = 'flex';
  }

  /* ══════════════════════════════════════════════════════
     DIARIO
  ══════════════════════════════════════════════════════ */

  function toggleDiary() {
    toggleNotebook();
  }

  const _DIARY_CAT_EMOJI = { combate:'🗡️', lugar:'📍', historia:'📖', npc:'🧑', nota:'💡', item:'🎒', quest:'⚔️', '':'📝' };
  const _DIARY_CAT_COLOR = {
    combate:  'rgba(200,80,80,0.18)',
    lugar:    'rgba(80,160,200,0.18)',
    historia: 'rgba(180,120,60,0.18)',
    npc:      'rgba(140,100,200,0.18)',
    nota:     'rgba(80,180,120,0.18)',
    item:     'rgba(201,151,58,0.18)',
    quest:    'rgba(220,140,40,0.18)',
    '':       'transparent',
  };

  // Shortcuts /xxx → categoría
  /* ══════════════════════════════════════════════════════════════════
     DETECCIÓN AUTOMÁTICA DE CATEGORÍA

     En notas reales el 76% quedaba sin categoría: elegirla a mano es
     fricción que en la mesa se saltea. Esto la sugiere al enviar.

     Criterio deliberadamente CONSERVADOR: ante la duda no categoriza.
     Una nota narrativa sin categoría es lo normal; una mal clasificada
     ensucia el Codex y hay que ir a corregirla. Solo dispara cuando el
     patrón es inequívoco.
  ══════════════════════════════════════════════════════════════════ */

  // Palabras que delatan una oración narrativa (hay un verbo conjugado).
  // Si aparecen, NO es un nombre propio suelto aunque empiece en mayúscula.
  const _VERBOS_NARRATIVOS = /\b(es|son|est[áa](?:n|mos)?|estuvimos|hay|tiene|tienen|ten[ée]mos|vamos|fuimos|somos|llev(?:a|amos)|lleg(?:a|ó|amos)|aparec(?:e|en|ió)|nos|me|se|hizo|hace|dice|dijo|cuenta|habla|entrega|pasa(?:mos)?|encontra(?:mos|ron)|qued(?:a|ó|amos)|puede|debe|quiere|sabe|vio|viene|salió|entró|empieza|empez[óa])\b/i;

  function _detectarCategoria(text) {
    const t = (text || '').trim();
    if (!t) return '';
    const low = t.toLowerCase();

    // 1. Tiradas y números sueltos: "25 avanzar", "1. 3444", "Exp: 1625+1000".
    //    Un tercio de las notas reales son esto. No son narrativa.
    const sinNumeros = t.replace(/[\d\s.,:;+\-/()]/g, '');
    // Se marcan como 'nota' (categoría existente) y no como una nueva:
    // inventar 'tirada' exigiría chip, filtro e icono propios.
    if (sinNumeros.length <= 2) return 'nota';
    if (/^(exp|xp|pg|hp|ca|cd)\s*[:=]/i.test(t)) return 'nota';
    if (/^\d+\s*\.?\s*\d/.test(t) && t.length < 40) return 'nota';

    // 2. Combate: verbos y sustantivos que solo aparecen peleando.
    if (/\b(atac(?:a|o|ó|amos|an)|golpe[ao]?|da[ñn]o|ataque|iniciativa|emboscada|nos embosc|aparecen?\s+\d|mata(?:mos|ron)?|mu(?:ere|rió)|herid[oa]|derrot|pelea|combate|turno\s+de|salvaci[óo]n|tirada\s+de\s+ataque)\b/i.test(low)) return 'combate';
    if (/\bslot(s)?\b.*\bnivel\b|\bnivel\b.*\bslot(s)?\b/i.test(low)) return 'combate';

    // 3. Lugar: empieza con un tipo de sitio y nombre propio detrás.
    if (/^(la|el|los|las)?\s*(capital|ciudad|cuidad|pueblo|aldea|villa|reino|bosque|castillo|fortaleza|ciudadela|cuidadela|taberna|posada|templo|iglesia|cripta|mazmorra|caverna|cueva|torre|puerto|mercado|plaza|palacio|isla|monta[ñn]a|r[íi]o|camino|puente|muelle|barrio|calabozo)\b/i.test(low)) return 'lugar';

    // 4. Ítem: objeto obtenido.
    if (/\b(encontramos|obtuv(?:e|imos)|nos dieron|recib(?:í|imos)|loot|botín|tesoro)\b.*\b(espada|escudo|anillo|amuleto|poci[óo]n|pergamino|vara|bast[óo]n|armadura|daga|arco|gema|moneda|oro)\b/i.test(low)) return 'item';

    // 5. NPC: nombre propio sin verbo narrativo. El patrón más claro de
    //    los datos reales ("Kaleen Giaco", "Mister Light", "Talios").
    //    Se exige que NO haya verbo, para no marcar "Maya miedo a la luz".
    if (!_VERBOS_NARRATIVOS.test(t)) {
      const palabras = t.split(/\s+/);
      if (palabras.length <= 6) {
        const propias = palabras.filter(p => /^[A-ZÁÉÍÓÚÑ][a-záéíóúñ'-]{1,}$/.test(p));
        // Al menos un nombre propio y que la nota sea mayormente eso.
        if (propias.length >= 1 && propias.length >= palabras.length / 2) return 'npc';
      }
    }

    // Ante la duda: sin categoría. Es el caso más común y está bien.
    return '';
  }

  const _DIARY_SHORTCUTS = {
    '/npc':      'npc',
    '/mapa':     'lugar',
    '/map':      'lugar',
    '/lugar':    'lugar',
    '/combate':  'combate',
    '/batalla':  'combate',
    '/historia': 'historia',
    '/lore':     'historia',
    '/nota':     'nota',
    '/note':     'nota',
    '/item':     'item',
    '/objeto':   'item',
    '/quest':    'quest',
    '/misión':   'quest',
    '/mision':   'quest',
  };

  /* ══════════════════════════════════════════════════════
     FUZZY MATCH — sin dependencias externas.
     "subsequence + prefix boost": true si `query` aparece como
     subsecuencia de `target` (letras en orden, no necesariamente
     contiguas) O si la distancia de Levenshtein acotada es baja.
     Suficiente para nombres cortos de NPCs/tags/quests.
  ══════════════════════════════════════════════════════ */
  function _fuzzyMatch(query, target) {
    if (!query) return true;
    query = query.toLowerCase();
    target = (target || '').toLowerCase();
    if (target.includes(query)) return true;
    // Subsequence match: cada char de query aparece en orden dentro de target
    let qi = 0;
    for (let ti = 0; ti < target.length && qi < query.length; ti++) {
      if (target[ti] === query[qi]) qi++;
    }
    if (qi === query.length) return true;
    // Levenshtein acotada (tolera 1-2 typos) para strings cortos
    if (query.length >= 3) {
      const dist = _levenshteinBounded(query, target, 2);
      if (dist <= 2) return true;
      // También comparar contra la primera palabra de target (nombres compuestos)
      const firstWord = target.split(/\s+/)[0] || '';
      if (firstWord && _levenshteinBounded(query, firstWord, 2) <= 2) return true;
    }
    return false;
  }

  function _levenshteinBounded(a, b, maxDist) {
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > maxDist) return maxDist + 1;
    let prev = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
      const cur = new Array(lb + 1);
      cur[0] = i;
      let rowMin = cur[0];
      for (let j = 1; j <= lb; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        if (cur[j] < rowMin) rowMin = cur[j];
      }
      if (rowMin > maxDist) return maxDist + 1;
      prev = cur;
    }
    return prev[lb];
  }

  /* ══════════════════════════════════════════════════════
     SESIONES DE JUEGO
  ══════════════════════════════════════════════════════ */
  function _getOpenSession() {
    return (_char.sessions || []).find(s => s.endedAt === null) || null;
  }

  /* ── SESIONES AUTOMÁTICAS ────────────────────────────────────────
     Antes había que acordarse de abrir la sesión ANTES de escribir; si
     no, la nota quedaba con sessionId:null y huérfana para siempre (en
     backups reales: 37 de 37 notas sin sesión). Ahora la sesión se abre
     sola con la primera nota y se cierra sola tras 6h de inactividad,
     que es más que una partida y menos que el hueco entre dos. */
  const _SESSION_GAP_MS = 6 * 60 * 60 * 1000;

  // Devuelve la sesión donde debe caer una nota nueva, creándola o
  // cerrando la anterior si corresponde. Nunca retorna null.
  function _ensureSessionForNow() {
    if (!_char.sessions) _char.sessions = [];
    const ahora = Date.now();
    const open = _getOpenSession();

    if (open) {
      // ¿Sigue viva? Se mide contra la última nota de esa sesión, no
      // contra su hora de inicio: una partida larga no debe cortarse.
      const notas = (_char.diary || []).filter(e => e.sessionId === open.id);
      const ultima = notas.length
        ? Math.max(...notas.map(e => new Date(e.timestamp).getTime()))
        : new Date(open.startedAt).getTime();
      if (ahora - ultima <= _SESSION_GAP_MS) return open;
      // Quedó abierta de una partida vieja: se cierra al final de su
      // actividad real, no ahora, para que el Timeline no mienta.
      open.endedAt = new Date(ultima).toISOString();
      open.autoClosed = true;
    }

    const sess = {
      id: 'sess-' + ahora,
      startedAt: new Date().toISOString(),
      endedAt: null,
      label: '',
      auto: true,
    };
    _char.sessions.push(sess);
    return sess;
  }

  function startNewSession() {
    if (!_char.sessions) _char.sessions = [];
    const open = _getOpenSession();
    if (open) open.endedAt = new Date().toISOString();
    _char.sessions.push({
      id: 'sess-' + Date.now(),
      startedAt: new Date().toISOString(),
      endedAt: null,
      label: '',
    });
    _saveChar();
    _renderSessionBar();
    if (_notebookTab === 'timeline') _renderTimeline();
    showToast('Nueva sesión iniciada');
  }

  function closeCurrentSession() {
    const open = _getOpenSession();
    if (!open) return;
    open.endedAt = new Date().toISOString();
    _saveChar();
    _renderSessionBar();
    if (_notebookTab === 'timeline') _renderTimeline();
    showToast('Sesión cerrada');
  }

  // Renombrar la sesión: se hace DESPUÉS, con calma, no en la mesa.
  // Sin nombre las sesiones son "Sesión 1, 2, 3…" e indistinguibles.
  async function renameSession(sessionId) {
    const sess = (_char.sessions || []).find(s => s.id === sessionId)
              || _getOpenSession();
    if (!sess) return;
    const n = _sessionNumber(sess.id);
    const nuevo = await _pedir(`Nombre de la sesión ${n}`, sess.label || '');
    if (nuevo === null) return;
    sess.label = nuevo.trim().slice(0, 60);
    _saveChar();
    _renderSessionBar();
    if (_notebookTab === 'timeline') _renderTimeline();
    showToast(sess.label ? `Sesión ${n}: ${sess.label}` : `Sesión ${n} sin nombre`);
  }

  function _sessionNumber(sessionId) {
    // Número de sesión = posición cronológica ascendente (1-indexed) por startedAt
    const sessions = (_char.sessions || []).slice().sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    const idx = sessions.findIndex(s => s.id === sessionId);
    return idx === -1 ? null : idx + 1;
  }

  function _renderSessionBar() {
    const bar = document.getElementById('sessionBar');
    const barClosed = document.getElementById('sessionBarClosed');
    if (!bar || !barClosed || !_char) return;
    const open = _getOpenSession();
    if (open) {
      const n = _sessionNumber(open.id);
      const time = new Date(open.startedAt).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
      // El nombre, si lo tiene, manda: "Sesión 3 · El carnaval" se
      // reconoce después; "Sesión 3 · desde 21:14" no.
      document.getElementById('sessionBarLabel').textContent = open.label
        ? `Sesión ${n} · ${open.label}`
        : `Sesión ${n} · desde ${time}`;
      const aiBtn = document.getElementById('sessionAIExportBtn');
      if (aiBtn) aiBtn.dataset.sessionId = open.id;
      const renBtn = document.getElementById('sessionRenameBtn');
      if (renBtn) renBtn.dataset.sessionId = open.id;
      bar.style.display = 'flex';
      barClosed.style.display = 'none';
    } else {
      bar.style.display = 'none';
      barClosed.style.display = 'flex';
    }
  }

  /* ══════════════════════════════════════════════════════
     EXPORTAR SESIÓN PARA IA / IMPORTAR RESULTADO ESTRUCTURADO
  ══════════════════════════════════════════════════════ */

  // Copia texto al portapapeles con fallback a textarea+execCommand
  // si la Clipboard API no está disponible o falla (ej. http sin TLS).
  function _copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => _copyToClipboardFallback(text));
    }
    return _copyToClipboardFallback(text);
  }

  function _copyToClipboardFallback(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  const _AI_IMPORT_CAT_LABEL = { combate: 'Combate', lugar: 'Lugar', historia: 'Historia', item: 'Ítem', nota: 'Nota' };

  function _buildAIExportText(sessionId) {
    const session = (_char.sessions || []).find(s => s.id === sessionId);
    if (!session) return '';
    const n = _sessionNumber(sessionId);
    const startStr = new Date(session.startedAt).toLocaleDateString('es', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const endStr = session.endedAt
      ? new Date(session.endedAt).toLocaleDateString('es', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : 'en curso';
    const notes = (_char.diary || [])
      .filter(e => e.sessionId === sessionId)
      .slice()
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    const notesText = notes
      .map(e => e.cat ? `[${e.cat}] ${e.text}` : e.text)
      .join('\n');

    return `Sos un asistente que organiza notas de una sesión de D&D. Te paso las notas crudas que un jugador escribió durante su sesión de juego. Tu tarea es reorganizarlas y devolver ÚNICAMENTE un JSON válido (sin texto antes ni después, sin bloques de código markdown) con esta forma exacta:

{
  "titulo": "string — 4 a 6 palabras que nombren esta sesión, como el título de un capítulo",
  "resumen": "string — 3 a 5 frases contando qué pasó, en orden, como se lo contarías a alguien que faltó",
  "npcs": [{"name": "string", "note": "breve descripción de quién es o qué se supo de él en esta sesión"}],
  "quests": [{"name": "string", "status": "active" o "resolved", "note": "breve descripción del objetivo o resultado"}],
  "lugares": [{"name": "string", "note": "breve descripción"}],
  "notas": [{"text": "string", "cat": "combate"|"lugar"|"historia"|"item"|"nota"}]
}

Reglas:
- Si una nota cruda no encaja en npcs/quests/lugares, va en "notas" con la categoría que más se ajuste.
- No inventes información que no esté en las notas originales. Si las notas son escasas o confusas, hacé un resumen corto antes que rellenar con suposiciones.
- Los nombres de NPCs/quests deben ser cortos (2-4 palabras), aptos para usar como título.
- Si dos notas hablan del mismo NPC o la misma quest, consolidalas en una sola entrada con toda la info relevante en "note".
- El "resumen" es lo más importante: sirve para que el jugador recuerde meses después qué pasó en esta sesión. Escribilo en pasado y en español rioplatense, mencionando los nombres propios que aparezcan.
- Ignorá para el resumen las notas que sean solo números sueltos (tiradas de dados, posiciones, XP).

Notas crudas de la sesión (Sesión ${n}, ${startStr} – ${endStr}):

${notesText}`;
  }

  function exportSessionForAI(sessionId) {
    if (!sessionId) return;
    const text = _buildAIExportText(sessionId);
    if (!text) { showToast('No se pudo generar el export'); return; }
    _copyToClipboard(text)
      .then(() => showToast('Prompt copiado — pegalo en Gemini o Claude', 'success'))
      .catch(() => showToast('No se pudo copiar al portapapeles'));
  }

  // Estado temporal del modal de importación de IA (parsed + selección de filas)
  let _aiImportParsed = null;
  let _aiImportSessionId = null;

  function openAIImportModal() {
    _aiImportParsed = null;
    _aiImportSessionId = (_getOpenSession() || {}).id || null;
    const ta = document.getElementById('aiImportTextarea');
    if (ta) ta.value = '';
    const err = document.getElementById('aiImportError');
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    document.getElementById('aiImportStep1').style.display = '';
    document.getElementById('aiImportStep2').style.display = 'none';
    document.getElementById('aiImportModal').classList.add('show');
  }

  function closeAIImportModal() {
    document.getElementById('aiImportModal').classList.remove('show');
    _aiImportParsed = null;
  }

  function _aiImportBackToStep1() {
    document.getElementById('aiImportStep1').style.display = '';
    document.getElementById('aiImportStep2').style.display = 'none';
  }

  function _aiImportShowError(msg) {
    const err = document.getElementById('aiImportError');
    if (!err) return;
    err.textContent = msg;
    err.style.display = 'block';
  }

  function analyzeAIImport() {
    const ta = document.getElementById('aiImportTextarea');
    const raw = (ta ? ta.value : '').trim();
    const err = document.getElementById('aiImportError');
    if (err) { err.style.display = 'none'; err.textContent = ''; }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      _aiImportShowError('El texto pegado no es JSON válido. Verificá que copiaste solo la respuesta de la IA, sin texto extra.');
      return;
    }

    const keys = ['npcs', 'quests', 'lugares', 'notas'];
    const hasValidKey = keys.some(k => Array.isArray(parsed[k]));
    // Un JSON con solo titulo/resumen también sirve: puede que la sesión
    // no tenga NPCs ni misiones nuevas y aun así valga guardar el relato.
    const hasResumen = typeof parsed.resumen === 'string' && parsed.resumen.trim();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (!hasValidKey && !hasResumen)) {
      _aiImportShowError('El JSON no tiene el formato esperado (faltan npcs/quests/lugares/notas o resumen).');
      return;
    }

    _aiImportParsed = parsed;
    _renderAIImportPreview(parsed);
    document.getElementById('aiImportStep1').style.display = 'none';
    document.getElementById('aiImportStep2').style.display = '';
  }

  function _aiImportFindExisting(name, type) {
    const nameLc = (name || '').trim().toLowerCase();
    if (!nameLc) return null;
    return (_char.entities || []).find(en => en.type === type && (en.name || '').trim().toLowerCase() === nameLc) || null;
  }

  function _renderAIImportPreview(parsed) {
    const cont = document.getElementById('aiImportPreview');
    if (!cont) return;
    cont.innerHTML = _buildAIImportPreviewHtml(parsed);
  }

  function _buildAIImportPreviewHtml(parsed) {
    const escapeHtml = (s) => (s || '').toString().replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let html = '';

    const npcs = parsed.npcs || [];
    const quests = parsed.quests || [];
    const lugares = parsed.lugares || [];
    const notas = parsed.notas || [];

    // El resumen va primero y destacado: es lo que más se va a leer
    // después, así que conviene revisarlo antes de aceptarlo.
    const resumen = (parsed.resumen || '').toString().trim();
    const titulo  = (parsed.titulo  || '').toString().trim();
    if (resumen) {
      html += `<div class="ai-imp-group ai-imp-resumen">
        <label class="ai-imp-item">
          <input type="checkbox" data-kind="resumen" checked>
          <span class="ai-imp-body">
            <b>📖 Resumen de la sesión${titulo ? ` · ${escapeHtml(titulo)}` : ''}</b>
            <span class="ai-imp-note">${escapeHtml(resumen)}</span>
          </span>
        </label>
      </div>`;
    }

    if (npcs.length) {
      html += `<div class="ai-import-section"><div class="ai-import-section-hd">🧑 NPCs nuevos <span class="ai-import-count">${npcs.length}</span></div>`;
      npcs.forEach((item, i) => {
        const existing = _aiImportFindExisting(item.name, 'npc');
        const statusTxt = existing ? 'ya existe — se actualizará la nota' : 'se creará';
        html += `<label class="ai-import-row${existing ? ' existing' : ''}">
          <input type="checkbox" checked data-kind="npcs" data-idx="${i}">
          <div class="ai-import-row-main">
            <span class="ai-import-row-name">${escapeHtml(item.name)}</span>
            <span class="ai-import-row-tag">${statusTxt}</span>
            <div class="ai-import-row-note">${escapeHtml(item.note)}</div>
          </div>
        </label>`;
      });
      html += `</div>`;
    }

    if (quests.length) {
      html += `<div class="ai-import-section"><div class="ai-import-section-hd">📜 Misiones <span class="ai-import-count">${quests.length}</span></div>`;
      quests.forEach((item, i) => {
        const existing = _aiImportFindExisting(item.name, 'quest');
        const statusTxt = existing ? 'ya existe — se actualizará la nota' : 'se creará';
        const statusLbl = item.status === 'resolved' ? 'Resuelta' : 'Activa';
        html += `<label class="ai-import-row${existing ? ' existing' : ''}">
          <input type="checkbox" checked data-kind="quests" data-idx="${i}">
          <div class="ai-import-row-main">
            <span class="ai-import-row-name">${escapeHtml(item.name)} <span class="ai-import-row-status">${statusLbl}</span></span>
            <span class="ai-import-row-tag">${statusTxt}</span>
            <div class="ai-import-row-note">${escapeHtml(item.note)}</div>
          </div>
        </label>`;
      });
      html += `</div>`;
    }

    if (lugares.length) {
      html += `<div class="ai-import-section"><div class="ai-import-section-hd">📍 Lugares <span class="ai-import-count">${lugares.length}</span></div>`;
      lugares.forEach((item, i) => {
        html += `<label class="ai-import-row">
          <input type="checkbox" checked data-kind="lugares" data-idx="${i}">
          <div class="ai-import-row-main">
            <span class="ai-import-row-name">${escapeHtml(item.name)}</span>
            <div class="ai-import-row-note">${escapeHtml(item.note)}</div>
          </div>
        </label>`;
      });
      html += `</div>`;
    }

    if (notas.length) {
      html += `<div class="ai-import-section"><div class="ai-import-section-hd">💡 Notas <span class="ai-import-count">${notas.length}</span></div>`;
      notas.forEach((item, i) => {
        const catLbl = _AI_IMPORT_CAT_LABEL[item.cat] || 'Nota';
        html += `<label class="ai-import-row">
          <input type="checkbox" checked data-kind="notas" data-idx="${i}">
          <div class="ai-import-row-main">
            <span class="ai-import-row-tag">${catLbl}</span>
            <div class="ai-import-row-note">${escapeHtml(item.text)}</div>
          </div>
        </label>`;
      });
      html += `</div>`;
    }

    if (!html) html = `<div class="codex-empty">Nada para importar.</div>`;
    return html;
  }

  function _aiImportNewId() {
    return 'ent-' + Date.now() + Math.random().toString(36).slice(2, 6);
  }

  function confirmAIImport() {
    if (!_aiImportParsed) return;
    const cont = document.getElementById('aiImportPreview');
    const checked = (kind) => {
      const idxs = [];
      cont.querySelectorAll(`input[data-kind="${kind}"]:checked`).forEach(cb => idxs.push(parseInt(cb.dataset.idx, 10)));
      return idxs;
    };

    if (!_char.entities) _char.entities = [];
    if (!_char.diary) _char.diary = [];

    /* El resumen y el título se guardan EN la sesión, no como una nota
       suelta: es lo que se lee meses después en el Timeline para
       recordar qué pasó, y le da nombre a la sesión (antes todas se
       llamaban "Sesión 1, 2, 3" y eran indistinguibles). */
    let resumenGuardado = false;
    const sesionDestino = (_char.sessions || []).find(x => x.id === _aiImportSessionId);
    if (sesionDestino) {
      const chkResumen = cont.querySelector('input[data-kind="resumen"]');
      if (!chkResumen || chkResumen.checked) {
        const r = (_aiImportParsed.resumen || '').toString().trim();
        const t = (_aiImportParsed.titulo || '').toString().trim();
        if (r) { sesionDestino.resumen = r; sesionDestino.resumenAt = new Date().toISOString(); resumenGuardado = true; }
        // El título no pisa uno puesto a mano.
        if (t && !sesionDestino.label) sesionDestino.label = t.slice(0, 60);
      }
    }

    let npcCount = 0, questCount = 0, noteCount = 0;
    const nowIso = () => new Date().toISOString();
    const newDiaryId = () => 'e-' + Date.now() + Math.random().toString(36).slice(2, 6);

    // NPCs
    (checked('npcs')).forEach(i => {
      const item = (_aiImportParsed.npcs || [])[i];
      if (!item || !item.name) return;
      let entity = _aiImportFindExisting(item.name, 'npc');
      if (!entity) {
        entity = { id: _aiImportNewId(), type: 'npc', name: item.name, createdAt: nowIso() };
        _char.entities.push(entity);
      }
      _char.diary.push({
        id: newDiaryId(),
        timestamp: nowIso(),
        text: item.note || item.name,
        cat: 'npc',
        mentions: [{ type: 'npc', id: entity.id, name: entity.name }],
        tags: [],
        sessionId: _aiImportSessionId,
      });
      npcCount++;
    });

    // Quests
    (checked('quests')).forEach(i => {
      const item = (_aiImportParsed.quests || [])[i];
      if (!item || !item.name) return;
      let entity = _aiImportFindExisting(item.name, 'quest');
      if (!entity) {
        entity = { id: _aiImportNewId(), type: 'quest', name: item.name, status: item.status || 'active', createdAt: nowIso() };
        _char.entities.push(entity);
      } else if (item.status) {
        entity.status = item.status;
      }
      _char.diary.push({
        id: newDiaryId(),
        timestamp: nowIso(),
        text: item.note || item.name,
        cat: 'quest',
        mentions: [{ type: 'quest', id: entity.id, name: entity.name }],
        tags: [],
        sessionId: _aiImportSessionId,
      });
      questCount++;
    });

    // Lugares — ahora sí son entidades tipadas, con ficha y backlinks
    // propios en el Codex igual que NPCs y misiones.
    let lugarCount = 0;
    (checked('lugares')).forEach(i => {
      const item = (_aiImportParsed.lugares || [])[i];
      if (!item || !item.name) return;
      let entity = _aiImportFindExisting(item.name, 'lugar');
      if (!entity) {
        entity = { id: _aiImportNewId(), type: 'lugar', name: item.name, createdAt: nowIso() };
        _char.entities.push(entity);
      }
      _char.diary.push({
        id: newDiaryId(),
        timestamp: nowIso(),
        text: item.note ? `${item.name}: ${item.note}` : item.name,
        cat: 'lugar',
        mentions: [{ type: 'lugar', id: entity.id, name: entity.name }],
        tags: [],
        sessionId: _aiImportSessionId,
      });
      lugarCount++;
    });

    // Notas sueltas
    (checked('notas')).forEach(i => {
      const item = (_aiImportParsed.notas || [])[i];
      if (!item || !item.text) return;
      _char.diary.push({
        id: newDiaryId(),
        timestamp: nowIso(),
        text: item.text,
        cat: item.cat || '',
        mentions: [],
        tags: [],
        sessionId: _aiImportSessionId,
      });
      noteCount++;
    });

    _saveChar();
    closeAIImportModal();
    const partes = [];
    if (resumenGuardado) partes.push('resumen');
    if (npcCount) partes.push(`${npcCount} ${npcCount === 1 ? 'NPC' : 'NPCs'}`);
    if (questCount) partes.push(`${questCount} ${questCount === 1 ? 'misión' : 'misiones'}`);
    if (lugarCount) partes.push(`${lugarCount} ${lugarCount === 1 ? 'lugar' : 'lugares'}`);
    if (noteCount) partes.push(`${noteCount} ${noteCount === 1 ? 'nota' : 'notas'}`);
    showToast(partes.length ? `✓ Importado: ${partes.join(', ')}` : '✓ Nada que importar', 'success', 4000);

    if (_notebookTab === 'codex') _renderCodex();
    else if (_notebookTab === 'diary') { _renderDiaryEntries(); _renderSessionBar(); }
    else if (_notebookTab === 'timeline') _renderTimeline();
  }

  /* ══════════════════════════════════════════════════════
     MENCIONES (@/npc, /quest) Y TAGS (#tag) — autocompletado
     estilo Notion en el composer del diario.
  ══════════════════════════════════════════════════════ */

  // Detecta si el texto hasta la posición del cursor termina en un patrón
  // de mención ("/npc algo" o "/quest algo") o de tag ("#algo").
  function _detectComposerTrigger(text, cursorPos) {
    const upto = text.slice(0, cursorPos);

    // Nombre entre comillas: /npc "Jorge el herrero" — todo lo que va entre
    // comillas es el nombre, y lo que sigue después es la nota.
    const quotedRe = /\/(npc|quest)\s+"([^"]{0,40})$/i;
    const qMatch = upto.match(quotedRe);
    if (qMatch) {
      return {
        kind: 'mention',
        entityType: qMatch[1].toLowerCase(),
        query: qMatch[2].trim(),
        quoted: true,
        matchStart: qMatch.index,
      };
    }

    // Sin comillas: solo la PRIMERA palabra es el nombre. Antes el regex tomaba
    // hasta 30 caracteres con espacios, así que en "/npc Jorge el hijo del
    // vecino" guardaba la frase entera como nombre del NPC.
    const mentionRe = /\/(npc|quest)\s+([\wáéíóúñÁÉÍÓÚÑ'-]{1,30})$/i;
    const mMatch = upto.match(mentionRe);
    if (mMatch) {
      return {
        kind: 'mention',
        entityType: mMatch[1].toLowerCase(),
        query: mMatch[2].trim(),
        quoted: false,
        matchStart: mMatch.index,
      };
    }
    // Tag: '#' precedido de inicio de texto o espacio/salto de línea (para no confundir con almohadillas sueltas)
    const tagRe = /(?:^|[\s])#([^\s#]{0,30})$/;
    const tMatch = upto.match(tagRe);
    if (tMatch) {
      const hashIdx = upto.lastIndexOf('#' + tMatch[1]);
      return {
        kind: 'tag',
        query: tMatch[1].trim(),
        matchStart: hashIdx,
      };
    }
    return null;
  }

  function _collectAllTags() {
    const set = new Set();
    (_char.diary || []).forEach(e => (e.tags || []).forEach(t => set.add(t)));
    return Array.from(set);
  }

  function onDiaryInput(el) {
    // Auto-resize
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';

    // Detectar shortcut al inicio del texto
    const val = el.value;
    const hint = document.getElementById('diaryShortcutHint');
    const matched = Object.keys(_DIARY_SHORTCUTS).find(k => val.toLowerCase().startsWith(k + ' ') || val.toLowerCase() === k);
    if (matched) {
      const cat = _DIARY_SHORTCUTS[matched];
      const emoji = _DIARY_CAT_EMOJI[cat] || '📝';
      // Activar categoría visualmente
      document.querySelectorAll('.diary-new-cat-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.cat === cat);
      });
      _newDiaryCat = cat;
      if (hint) {
        hint.textContent = `${emoji} Categoría: ${cat}  —  borra "${matched}" o escribe el resto`;
        hint.style.display = 'block';
      }
    } else {
      if (hint) hint.style.display = 'none';
    }

    // Detectar trigger de mención/tag
    const trigger = _detectComposerTrigger(val, el.selectionStart);
    if (trigger) {
      _openMentionDropdown(trigger);
    } else {
      _closeMentionDropdown();
    }
  }

  function _openMentionDropdown(trigger) {
    const dd = document.getElementById('mentionDropdown');
    if (!dd) return;
    let items = [];
    if (trigger.kind === 'mention') {
      const pool = (_char.entities || []).filter(en => en.type === trigger.entityType);
      items = pool.filter(en => _fuzzyMatch(trigger.query, en.name)).slice(0, 6)
        .map(en => ({ type: 'existing', entityType: en.type, id: en.id, name: en.name }));
      items.push({ type: 'create', entityType: trigger.entityType, name: trigger.query });
    } else {
      const pool = _collectAllTags();
      items = pool.filter(t => _fuzzyMatch(trigger.query, t)).slice(0, 6)
        .map(t => ({ type: 'existing-tag', name: t }));
      if (trigger.query && !pool.some(t => t.toLowerCase() === trigger.query.toLowerCase())) {
        items.push({ type: 'create-tag', name: trigger.query });
      } else if (!trigger.query) {
        // sin query aún, no forzar opción de crear vacía
      }
    }
    _mentionDropdown = {
      open: true,
      kind: trigger.kind,
      entityType: trigger.entityType || null,
      query: trigger.query,
      matchStart: trigger.matchStart,
      // Fin del trigger en el texto: al confirmar se reemplaza desde matchStart
      // hasta acá por el nombre limpio.
      cursorPos: (document.getElementById('diaryInput') || {}).selectionStart,
      items,
      selIdx: 0,
    };
    _renderMentionDropdown();
  }

  function _closeMentionDropdown() {
    if (!_mentionDropdown.open) return;
    _mentionDropdown.open = false;
    const dd = document.getElementById('mentionDropdown');
    if (dd) { dd.style.display = 'none'; dd.innerHTML = ''; }
  }

  function _renderMentionDropdown() {
    const dd = document.getElementById('mentionDropdown');
    if (!dd || !_mentionDropdown.open) return;
    const st = _mentionDropdown;
    if (!st.items.length) { dd.style.display = 'none'; dd.innerHTML = ''; return; }
    const hdText = st.kind === 'mention'
      ? (st.entityType === 'npc' ? '🧑 NPCs' : '⚔️ Misiones')
      : '# Tags';
    let html = `<div class="mention-dropdown"><div class="mention-dropdown-hd">${hdText}</div>`;
    html += st.items.map((it, i) => {
      const sel = i === st.selIdx ? ' sel' : '';
      if (it.type === 'existing') {
        const dotClass = it.entityType === 'npc' ? 'npc' : 'quest';
        return `<div class="mention-item${sel}" data-idx="${i}" onmousedown="event.preventDefault();App._pickMentionItem(${i})">
          <span class="dot ${dotClass}"></span><span class="name">${it.name.replace(/</g,'&lt;')}</span>
        </div>`;
      } else if (it.type === 'create') {
        const label = it.entityType === 'npc' ? 'NPC' : 'quest';
        return `<div class="mention-item create${sel}" data-idx="${i}" onmousedown="event.preventDefault();App._pickMentionItem(${i})">
          <span class="name">➕ Crear ${label} "${(it.name||'').replace(/</g,'&lt;')}"</span>
        </div>`;
      } else if (it.type === 'existing-tag') {
        return `<div class="mention-item${sel}" data-idx="${i}" onmousedown="event.preventDefault();App._pickMentionItem(${i})">
          <span class="name">#${it.name.replace(/</g,'&lt;')}</span>
        </div>`;
      } else {
        return `<div class="mention-item create${sel}" data-idx="${i}" onmousedown="event.preventDefault();App._pickMentionItem(${i})">
          <span class="name">➕ Crear tag "#${(it.name||'').replace(/</g,'&lt;')}"</span>
        </div>`;
      }
    }).join('');
    html += '</div>';
    dd.innerHTML = html;
    dd.style.display = 'block';
  }

  // Navegación de teclado en el textarea del diario: flechas, Enter/Tab, Escape,
  // y el comportamiento normal (Enter = enviar, Shift+Enter = salto de línea)
  // cuando el dropdown no está abierto.
  function _onDiaryKeydown(event, el) {
    if (_mentionDropdown.open && _mentionDropdown.items.length) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        _mentionDropdown.selIdx = (_mentionDropdown.selIdx + 1) % _mentionDropdown.items.length;
        _renderMentionDropdown();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        _mentionDropdown.selIdx = (_mentionDropdown.selIdx - 1 + _mentionDropdown.items.length) % _mentionDropdown.items.length;
        _renderMentionDropdown();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        _pickMentionItem(_mentionDropdown.selIdx);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        _closeMentionDropdown();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      addDiaryEntry();
      event.preventDefault();
    }
  }

  function _pickMentionItem(idx) {
    const st = _mentionDropdown;
    const item = st.items[idx];
    if (!item) return;
    const textarea = document.getElementById('diaryInput');

    if (st.kind === 'mention') {
      let entity;
      if (item.type === 'create') {
        if (!_char.entities) _char.entities = [];
        entity = {
          id: 'ent-' + Date.now(),
          type: item.entityType,
          name: item.name,
          createdAt: new Date().toISOString(),
        };
        if (item.entityType === 'quest') entity.status = 'active';
        _char.entities.push(entity);
      } else {
        entity = (_char.entities || []).find(en => en.id === item.id);
      }
      if (entity && !_pendingMentions.some(m => m.id === entity.id)) {
        _pendingMentions.push({ type: entity.type, id: entity.id, name: entity.name });
      }
    } else {
      const tagName = item.name;
      if (tagName && !_pendingTags.includes(tagName)) _pendingTags.push(tagName);
    }

    // Reemplazar el trigger ("/npc Jorge" o '/npc "Jorge el herrero') por el
    // nombre limpio: al confirmar, lo que sigas escribiendo ya es la nota, no
    // parte del nombre. Antes el "/npc ..." quedaba crudo dentro del texto.
    if (textarea && st.matchStart != null) {
      const nombre = (st.kind === 'mention')
        ? ((item.type === 'create') ? item.name : (item.name || ''))
        : ('#' + item.name);
      const antes = textarea.value.slice(0, st.matchStart);
      const despues = textarea.value.slice(st.cursorPos != null ? st.cursorPos : textarea.selectionStart);
      const insertado = nombre + ' ';
      textarea.value = antes + insertado + despues;
      const nuevoCursor = (antes + insertado).length;
      textarea.setSelectionRange(nuevoCursor, nuevoCursor);
    }

    _closeMentionDropdown();
    if (textarea) {
      textarea.focus();
      // Reajustar altura por si acaso
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 120) + 'px';
    }
  }

  // Resalta, dentro de un HTML ya escapado, cualquier substring que coincida
  // con mentions[].name (case-insensitive), envolviendo en <span class="mtxt-npc|mtxt-quest">.
  function _highlightMentionsInText(html, mentions) {
    if (!mentions || !mentions.length) return html;
    // Ordenar por longitud de nombre descendente para no pisar nombres cortos dentro de largos
    const sorted = mentions.slice().sort((a, b) => (b.name || '').length - (a.name || '').length);
    sorted.forEach(m => {
      if (!m.name) return;
      const cls = m.type === 'npc' ? 'mtxt-npc' : (m.type === 'lugar' ? 'mtxt-lugar' : 'mtxt-quest');
      const esc = m.name.replace(/</g,'&lt;').replace(/>/g,'&gt;');
      const escRe = esc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escRe, 'gi');
      html = html.replace(re, (match) => `<span class="${cls}">${match}</span>`);
    });
    return html;
  }

  function _renderDiaryEntries() {
    let entries = (_char.diary || []).slice(); // cronológico, más antiguo primero

    // Filtrar por categoría
    if (_diaryCatFilter) {
      entries = entries.filter(e => (e.cat || '') === _diaryCatFilter);
    }
    // Filtrar por búsqueda (fuzzy: substring, subsecuencia o Levenshtein acotada)
    if (_diarySearch) {
      // Busca también en el resumen de la sesión: una nota puede no
      // contener la palabra que recordás, pero el resumen sí.
      const sesionesQueMatchean = new Set(
        (_char.sessions || [])
          .filter(ss => (ss.resumen && _fuzzyMatch(_diarySearch, ss.resumen)) ||
                        (ss.label   && _fuzzyMatch(_diarySearch, ss.label)))
          .map(ss => ss.id)
      );
      entries = entries.filter(e =>
        _fuzzyMatch(_diarySearch, e.text) ||
        (e.sessionId && sesionesQueMatchean.has(e.sessionId)));
    }

    const container = document.getElementById('diaryEntries');
    if (!container) return;

    if ((_char.diary || []).length === 0) {
      container.innerHTML = `<div class="empty-state"><div class="es-icon">📓</div><div class="es-title">Sin notas aún</div><div class="es-text">Escribe algo y presiona Enter para guardar.</div></div>`;
      return;
    }
    if (entries.length === 0) {
      container.innerHTML = `<div class="empty-state"><div class="es-icon">🔍</div><div class="es-title">Sin resultados</div><div class="es-text">Prueba con otro filtro o búsqueda.</div></div>`;
      return;
    }

    // Render de una burbuja de entrada.
    const bubble = (e) => {
      const d = new Date(e.timestamp);
      const time = d.toLocaleTimeString('es', { hour:'2-digit', minute:'2-digit' });
      const cat   = e.cat || '';
      const emoji = _DIARY_CAT_EMOJI[cat] || '📝';
      const catBg = _DIARY_CAT_COLOR[cat]  || 'transparent';
      const catTag = cat
        ? `<span class="diary-cat-tag" style="background:${catBg}">${emoji} ${cat}</span>`
        : '';
      let textHtml = e.text.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>');
      textHtml = _highlightMentionsInText(textHtml, e.mentions);
      if (_diarySearch) {
        const re = new RegExp(`(${_diarySearch.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')})`, 'gi');
        textHtml = textHtml.replace(re, '<mark class="diary-highlight">$1</mark>');
      }
      const pinBtn = `<button class="diary-pin-btn${e.pinned ? ' pinned' : ''}" onclick="App.togglePinDiary('${e.id}')" title="${e.pinned ? 'Quitar de importantes' : 'Marcar como importante'}">📌</button>`;
      const tagsHtml = (e.tags && e.tags.length)
        ? `<span class="diary-bubble-tags">${e.tags.map(t => `<span class="tag-pill">#${t.replace(/</g,'&lt;')}</span>`).join(' ')}</span>`
        : '';
      return `<div class="diary-bubble${e.pinned ? ' pinned' : ''}" data-id="${e.id}" style="${catBg !== 'transparent' ? `border-left:3px solid ${catBg.replace('0.18','0.6')}` : ''}">
        ${catTag}
        <div class="diary-bubble-text" ondblclick="App.editDiaryEntry('${e.id}',this)" title="Doble click para editar">${textHtml}</div>
        ${e.image ? `<div class="diary-bubble-img" data-img="${e.image.imgId}" data-map="${e.image.mapId || ''}" onclick="App.openDiaryImage('${e.image.imgId}','${e.image.mapId || ''}')" title="Abrir para ver y anotar">📎 ${(e.image.name || 'Imagen').replace(/</g,'&lt;')}</div>` : ''}
        <div class="diary-bubble-meta">
          <span class="diary-bubble-time">${time}${e.editedAt ? ' · editada' : ''}</span>
          ${tagsHtml}
          <button class="diary-edit-open" onclick="App.editDiaryEntryById('${e.id}')" title="Editar nota">✎</button>
          ${pinBtn}
          <button class="diary-del-btn" onclick="App.deleteDiaryEntry('${e.id}')" title="Eliminar nota">✕</button>
        </div>
      </div>`;
    };

    let html = '';

    // Entradas fijadas arriba (solo si no hay búsqueda/filtro activo, para no confundir).
    const pinned = entries.filter(e => e.pinned);
    if (pinned.length && !_diaryCatFilter && !_diarySearch) {
      html += `<div class="diary-day-sep pinned-sep"><span>📌 Importante</span></div>`;
      // Fijadas más recientes primero
      pinned.slice().sort((a,b) => new Date(b.timestamp) - new Date(a.timestamp)).forEach(e => { html += bubble(e); });
    }

    // Resto cronológico, agrupado por día. Si hay pinned mostradas arriba, no repetirlas.
    const rest = (pinned.length && !_diaryCatFilter && !_diarySearch)
      ? entries.filter(e => !e.pinned)
      : entries;
    let lastDay = '';
    rest.forEach(e => {
      const d = new Date(e.timestamp);
      const day = d.toLocaleDateString('es', { weekday:'long', day:'2-digit', month:'long', year:'numeric' });
      if (day !== lastDay) {
        html += `<div class="diary-day-sep"><span>${day}</span></div>`;
        lastDay = day;
      }
      html += bubble(e);
    });
    container.innerHTML = html;
    _cargarMiniaturasDiario(container);
    // Auto-scroll al fondo (más reciente) solo si no hay filtros activos
    if (!_diaryCatFilter && !_diarySearch) container.scrollTop = container.scrollHeight;
  }

  /* Carga las miniaturas de las notas con imagen. Va aparte del render
     porque leer IndexedDB es asíncrono y el HTML se arma en sincrónico. */
  async function _cargarMiniaturasDiario(container) {
    if (typeof Maps === 'undefined' || !Maps.getImageBlob) return;
    const nodos = container.querySelectorAll('.diary-bubble-img[data-img]');
    for (const nodo of nodos) {
      const imgId = nodo.dataset.img;
      if (!imgId || nodo.dataset.cargada) continue;
      nodo.dataset.cargada = '1';
      try {
        const blob = await Maps.getImageBlob(imgId);
        if (!blob) { nodo.classList.add('missing'); nodo.textContent = '📎 imagen no encontrada'; continue; }
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        img.alt = nodo.textContent.trim();
        img.onload = () => URL.revokeObjectURL(url);
        nodo.textContent = '';
        nodo.appendChild(img);
      } catch (e) { nodo.classList.add('missing'); }
    }
  }

  function addDiaryEntry() {
    const textarea = document.getElementById('diaryInput');
    let text = textarea.value.trim();
    // Una foto sola es una nota válida: en la mesa se saca la imagen del
    // mapa y se describe después (o nunca).
    if (!text && !_pendingImage) return;
    if (!text && _pendingImage) text = _pendingImage.name;

    // Remover shortcut del inicio si lo hay
    const matched = Object.keys(_DIARY_SHORTCUTS).find(k => text.toLowerCase().startsWith(k + ' ') || text.toLowerCase() === k);
    if (matched) {
      text = text.slice(matched.length).trimStart();
      // Si solo pusieron el shortcut sin texto, no guardar
      if (!text) { showToast('Escribe algo después del shortcut'); return; }
    }

    // ── Tags automáticos ────────────────────────────────────────────
    // Los #tag escritos en el texto se guardan aunque no se haya tocado
    // el dropdown: en la mesa nadie confirma el menú. Se suman a los que
    // sí vinieron del dropdown, sin duplicar.
    const tags = [..._pendingTags];
    const tagRe = /#([\wáéíóúñÁÉÍÓÚÑ-]{1,30})/g;
    let tagMatch;
    while ((tagMatch = tagRe.exec(text)) !== null) {
      const t = tagMatch[1];
      if (!tags.some(x => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    }

    // ── Categoría automática ────────────────────────────────────────
    // Si no se eligió categoría a mano, se infiere del texto. La elección
    // manual siempre gana. Se marca catAuto para poder mostrarla como
    // sugerencia corregible y no como un hecho.
    let catFinal = _newDiaryCat || '';
    let catAuto = false;
    if (!catFinal) {
      const sugerida = _detectarCategoria(text);
      if (sugerida) { catFinal = sugerida; catAuto = true; }
    }

    // ── Entidad automática ──────────────────────────────────────────
    // Si la nota tiene categoría npc/quest y NO se confirmó una mención
    // en el dropdown, se crea (o reusa) la entidad con la primera palabra
    // del texto. Sin esto el Codex queda vacío salvo que se toque el menú.
    const mentions = [..._pendingMentions];
    // Los lugares también son entidades: en las notas reales eran la
    // segunda categoría más usada y no tenían ficha ni backlinks.
    const autoTipo = (catFinal === 'npc' || catFinal === 'quest' || catFinal === 'lugar') ? catFinal : null;
    if (autoTipo && !mentions.some(m => m.type === autoTipo)) {
      // Nombre entre comillas al inicio → nombre compuesto explícito.
      // Si no: un NPC se identifica por su nombre propio (primera
      // palabra), pero una misión se describe con una frase, así que
      // se toma la primera oración acotada a 6 palabras.
      const comillas = text.match(/^"([^"]{1,40})"/);
      const limpio = text.replace(tagRe, ' ').trim();
      let nombre;
      if (comillas) {
        nombre = comillas[1].trim();
      } else if (autoTipo === 'quest' || autoTipo === 'lugar') {
        let frase = limpio.split(/[.;,\n]/)[0].trim();
        if (autoTipo === 'lugar') {
          // El nombre termina donde arranca la descripción: "La posada del
          // Dragón tiene sótano" es el lugar "La posada del Dragón".
          frase = frase.split(/\s+(?:tiene|es|está|esta|era|donde|lugar|con|que|y|de donde)\b/i)[0].trim();
        }
        nombre = frase.split(/\s+/).slice(0, 6).join(' ');
      } else if (catAuto) {
        // Categoría deducida: el nombre es la racha inicial de palabras
        // capitalizadas, así "Kaleen Giaco" no se guarda como "Kaleen"
        // ni "Mister Whiter" como "Mister".
        const props = [];
        for (const p of limpio.split(/\s+/)) {
          if (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ'’-]*$/.test(p) && props.length < 3) props.push(p);
          else break;
        }
        nombre = props.join(' ') || (limpio.split(/\s+/)[0] || '');
      } else {
        nombre = limpio.split(/\s+/)[0] || '';
      }
      nombre = nombre.replace(/[.,;:!?¿¡)（）"']+$/g, '').trim();

      if (nombre) {
        if (!_char.entities) _char.entities = [];
        let entity = _aiImportFindExisting(nombre, autoTipo);
        if (!entity) {
          entity = {
            id: _aiImportNewId(),
            type: autoTipo,
            name: nombre,
            createdAt: new Date().toISOString(),
          };
          if (autoTipo === 'quest') entity.status = 'active';
          _char.entities.push(entity);
        }
        mentions.push({ type: entity.type, id: entity.id, name: entity.name });
      }
    }

    const openSession = _ensureSessionForNow();
    const entry = {
      id: 'e-' + Date.now(),
      timestamp: new Date().toISOString(),
      text,
      cat: catFinal,
      catAuto: catAuto || undefined,
      image: _pendingImage
        ? { imgId: _pendingImage.imgId, mapId: _pendingImage.mapId, name: _pendingImage.name }
        : undefined,
      mentions,
      tags,
      sessionId: openSession ? openSession.id : null,
    };

    // Vinculación automática: si hay menciones de ambos tipos (npc y quest) en la
    // misma nota, se relacionan bidireccionalmente (evitando duplicados).
    const npcMentions = entry.mentions.filter(m => m.type === 'npc');
    const questMentions = entry.mentions.filter(m => m.type === 'quest');
    if (npcMentions.length && questMentions.length && _char.entities) {
      npcMentions.forEach(nm => {
        const npcEnt = _char.entities.find(en => en.id === nm.id);
        if (!npcEnt) return;
        questMentions.forEach(qm => {
          const questEnt = _char.entities.find(en => en.id === qm.id);
          if (!questEnt) return;
          if (!npcEnt.relatedTo) npcEnt.relatedTo = [];
          if (!npcEnt.relatedTo.some(r => r.type === 'quest' && r.id === questEnt.id)) {
            npcEnt.relatedTo.push({ type: 'quest', id: questEnt.id });
          }
          if (!questEnt.relatedTo) questEnt.relatedTo = [];
          if (!questEnt.relatedTo.some(r => r.type === 'npc' && r.id === npcEnt.id)) {
            questEnt.relatedTo.push({ type: 'npc', id: npcEnt.id });
          }
        });
      });
    }

    if (!_char.diary) _char.diary = [];
    _char.diary.push(entry);
    _pendingMentions = [];
    _pendingTags = [];
    if (_pendingImage) { if (_pendingImage.url) URL.revokeObjectURL(_pendingImage.url); _pendingImage = null; _renderAttachPreview(); }
    _saveChar();

    // Avisar qué se dedujo, para que se pueda corregir de inmediato si
    // erró. Sin esto la categoría automática sería magia invisible.
    if (catAuto) {
      const etiqueta = { npc:'NPC', quest:'Misión', lugar:'Lugar', item:'Ítem', combate:'Combate', nota:'Nota' }[catFinal] || catFinal;
      const nuevaEnt = mentions.length && !_pendingMentions.length;
      showToast(nuevaEnt
        ? `Guardado como ${etiqueta}: ${mentions[mentions.length - 1].name}`
        : `Guardado como ${etiqueta}`);
    }
    textarea.value = '';
    textarea.style.height = 'auto';
    // Resetear categoría y hint
    const hint = document.getElementById('diaryShortcutHint');
    if (hint) hint.style.display = 'none';
    _newDiaryCat = '';
    _closeMentionDropdown();
    document.querySelectorAll('.diary-new-cat-btn').forEach(b => b.classList.toggle('active', b.dataset.cat === ''));
    // Quitar modo composing al enviar
    document.getElementById('notebookPanel')?.classList.remove('diary-composing');
    document.getElementById('notebookFab').style.display = '';
    _renderDiaryEntries();
  }

  function filterDiarySearch(query) {
    _diarySearch = query.trim();
    _renderDiaryEntries();
  }

  function selectDiaryCat(el, cat) {
    _diaryCatFilter = cat;
    document.querySelectorAll('#diaryCatBar .diary-cat-chip').forEach(c => c.classList.remove('active'));
    el.classList.add('active');
    _renderDiaryEntries();
  }

  function setNewDiaryCat(el, cat) {
    _newDiaryCat = cat;
    document.querySelectorAll('.diary-new-cat-btn').forEach(c => c.classList.remove('active'));
    el.classList.add('active');
  }

  function editDiaryEntry(id, el) {
    // Si ya hay un textarea editando, no abrir otro
    if (el.querySelector('textarea')) return;
    const entry = (_char.diary || []).find(e => e.id === id);
    if (!entry) return;

    const orig = entry.text;
    const ta = document.createElement('textarea');
    ta.className = 'diary-edit-ta';
    ta.value = orig;
    ta.rows = Math.max(2, orig.split('\n').length);

    /* Antes se hacía el.innerHTML = '' y se confiaba en blur para guardar:
       si el blur no llegaba (tocar fuera en iPad, cerrar el panel, recargar)
       el texto quedaba destruido en pantalla y parecía que la nota se había
       borrado. Ahora el texto original se conserva oculto y se restaura
       siempre que la edición no termine en guardado explícito. */
    const previo = el.innerHTML;
    el.innerHTML = '';
    el.appendChild(ta);

    // Botones explícitos: en táctil no hay "clic afuera" evidente ni
    // Ctrl+Enter, así que guardar y cancelar tienen que verse.
    const acciones = document.createElement('div');
    acciones.className = 'diary-edit-actions';
    const btnGuardar = document.createElement('button');
    btnGuardar.className = 'diary-edit-btn save';
    btnGuardar.textContent = '✓ Guardar';
    const btnCancelar = document.createElement('button');
    btnCancelar.className = 'diary-edit-btn cancel';
    btnCancelar.textContent = 'Cancelar';
    acciones.appendChild(btnGuardar);
    acciones.appendChild(btnCancelar);
    el.appendChild(acciones);

    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);

    let cerrado = false;
    const cerrar = (guardar) => {
      if (cerrado) return;
      cerrado = true;
      if (guardar) {
        const val = ta.value.trim();
        if (!val) {
          // Vaciar el texto no debe borrar la nota en silencio: antes
          // el `if (val && ...)` simplemente no guardaba y parecía un bug.
          cerrado = false;
          showToast('La nota no puede quedar vacía — usá ✕ para eliminarla');
          ta.focus();
          return;
        }
        if (val !== orig) {
          entry.text = val;
          entry.editedAt = new Date().toISOString();
          _saveChar();
          showToast('Nota actualizada');
        }
      } else {
        el.innerHTML = previo; // restaura el texto tal cual estaba
      }
      _renderDiaryEntries();
    };

    btnGuardar.addEventListener('click', (ev) => { ev.stopPropagation(); cerrar(true); });
    btnCancelar.addEventListener('click', (ev) => { ev.stopPropagation(); cerrar(false); });
    ta.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); cerrar(false); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); cerrar(true); }
    });
  }

  /* ══════════════════════════════════════════════════════
     ADJUNTAR IMAGEN A UNA NOTA

     Antes, para guardar un mapa había que salir del diario, ir a la
     pestaña Mapas y volver: en plena partida eso significa perder la
     escena. Ahora la foto se adjunta desde el compositor, y además
     queda en Mapas para poder anotarla.
  ══════════════════════════════════════════════════════ */
  let _pendingImage = null; // {imgId, mapId, name, url}

  function triggerDiaryImage() {
    document.getElementById('diaryImageInput')?.click();
  }

  async function handleDiaryImage(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { showToast('Solo se admiten imágenes'); return; }
    if (file.size > 20 * 1024 * 1024)   { showToast('Imagen demasiado grande (máx 20 MB)'); return; }
    if (typeof Maps === 'undefined' || !Maps.addMapFromBlob) { showToast('Mapas no disponible'); return; }

    // Nombre por defecto sin preguntar: en la mesa no hay tiempo. Se
    // puede renombrar después desde la pestaña Mapas.
    const hora = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
    const nombre = `Foto ${hora}`;
    try {
      const rec = await Maps.addMapFromBlob(file, nombre, _char && _char.id);
      if (!rec) { showToast('No se pudo guardar la imagen'); return; }
      if (_pendingImage && _pendingImage.url) URL.revokeObjectURL(_pendingImage.url);
      _pendingImage = { imgId: rec.imgId, mapId: rec.id, name: nombre, url: URL.createObjectURL(file) };
      _renderAttachPreview();
    } catch (e) {
      showToast('No se pudo guardar la imagen');
    }
  }

  function _renderAttachPreview() {
    const cont = document.getElementById('diaryAttachPreview');
    if (!cont) return;
    if (!_pendingImage) { cont.style.display = 'none'; cont.innerHTML = ''; return; }
    cont.style.display = 'flex';
    cont.innerHTML =
      `<img src="${_pendingImage.url}" alt="adjunto">` +
      `<span class="dap-name">${_pendingImage.name}</span>` +
      `<button class="dap-remove" onclick="App.clearDiaryImage()" title="Quitar adjunto">✕</button>`;
  }

  function clearDiaryImage() {
    // Solo se quita de la nota: la imagen sigue en Mapas, que es donde
    // el usuario esperaría encontrarla.
    if (_pendingImage && _pendingImage.url) URL.revokeObjectURL(_pendingImage.url);
    _pendingImage = null;
    _renderAttachPreview();
  }

  // Muestra la imagen de una nota, cargándola de IndexedDB bajo demanda.
  async function openDiaryImage(imgId, mapId) {
    if (typeof Maps !== 'undefined' && mapId && Maps.openMap) {
      // Abrir el mapa da además las herramientas de anotación.
      const panel = document.getElementById('notebookPanel');
      if (panel) panel.classList.remove('open');
      Maps.openMap(mapId);
      return;
    }
    showToast('La imagen ya no está disponible');
  }

  // Entrada de edición desde el botón ✎: en táctil no hay doble click,
  // así que la burbuja no puede ser la única vía.
  function editDiaryEntryById(id) {
    const el = document.querySelector(`.diary-bubble[data-id="${id}"] .diary-bubble-text`);
    if (el) editDiaryEntry(id, el);
  }

  function deleteDiaryEntry(id) {
    if (!_char.diary) return;
    _confirm('¿Eliminar esta nota?', () => {
      _char.diary = _char.diary.filter(e => e.id !== id);
      _saveChar();
      _renderDiaryEntries();
    });
  }

  function togglePinDiary(id) {
    if (!_char.diary) return;
    const e = _char.diary.find(x => x.id === id);
    if (!e) return;
    e.pinned = !e.pinned;
    _saveChar();
    _renderDiaryEntries();
    // Al fijar, la nota SALTA a la sección "📌 Fijadas" de arriba y
    // desaparece de donde estaba: sin aviso parece que se borró.
    showToast(e.pinned ? '📌 Marcada como importante — queda arriba del diario' : 'Ya no está entre las importantes');
  }

  function filterDiary() { /* no-op, kept for compat */ }

  /* ══════════════════════════════════════════════════════
     NOTA RÁPIDA (FAB)
  ══════════════════════════════════════════════════════ */
  let _qnCat = '';

  function openQuickNote() {
    _qnCat = '';
    const modal = document.getElementById('quickNoteModal');
    const backdrop = document.getElementById('qnBackdrop');
    const input = document.getElementById('qnInput');
    const hint = document.getElementById('qnHint');
    if (!modal) return;
    // Reset estado
    input.value = '';
    input.style.height = 'auto';
    if (hint) hint.style.display = 'none';
    document.querySelectorAll('.qn-cat').forEach(b => b.classList.toggle('active', b.dataset.cat === ''));
    modal.classList.add('show');
    if (backdrop) backdrop.classList.add('show');
    setTimeout(() => input.focus(), 80);
  }

  function closeQuickNote() {
    const modal = document.getElementById('quickNoteModal');
    const backdrop = document.getElementById('qnBackdrop');
    if (modal) modal.classList.remove('show');
    if (backdrop) backdrop.classList.remove('show');
  }

  function setQNCat(el, cat) {
    _qnCat = cat;
    document.querySelectorAll('.qn-cat').forEach(b => b.classList.toggle('active', b.dataset.cat === cat));
  }

  function onQNInput(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
    // Reusar la misma lógica de shortcuts del diario
    const val = el.value;
    const hint = document.getElementById('qnHint');
    const matched = Object.keys(_DIARY_SHORTCUTS).find(k => val.toLowerCase().startsWith(k + ' ') || val.toLowerCase() === k);
    if (matched) {
      const cat = _DIARY_SHORTCUTS[matched];
      const emoji = _DIARY_CAT_EMOJI[cat] || '📝';
      document.querySelectorAll('.qn-cat').forEach(b => b.classList.toggle('active', b.dataset.cat === cat));
      _qnCat = cat;
      if (hint) { hint.textContent = `${emoji} ${cat}`; hint.style.display = 'block'; }
    } else {
      if (hint) hint.style.display = 'none';
    }
  }

  function saveQuickNote() {
    const input = document.getElementById('qnInput');
    if (!input) return;
    let text = input.value.trim();
    if (!text) return;
    // Remover shortcut del inicio
    const matched = Object.keys(_DIARY_SHORTCUTS).find(k => text.toLowerCase().startsWith(k + ' ') || text.toLowerCase() === k);
    if (matched) {
      text = text.slice(matched.length).trimStart();
      if (!text) { showToast('Escribe algo después del shortcut'); return; }
    }
    if (!_char.diary) _char.diary = [];
    _char.diary.push({
      id: 'e-' + Date.now(),
      timestamp: new Date().toISOString(),
      text,
      cat: _qnCat || '',
    });
    _saveChar();
    closeQuickNote();
    const emoji = _DIARY_CAT_EMOJI[_qnCat] || '📝';
    showToast(`${emoji} Nota guardada`);
  }

  /* ── Stats de Campaña ── */
  function _renderCampaignStats() {
    const panel = document.getElementById('statsPanel');
    if (!panel || !_char) return;

    const c = _char;
    const diary   = c.diary   || [];
    const log     = _combatLog;
    const spells  = c.spells  || [];

    // Días desde creación
    const created  = new Date(c.createdAt || Date.now());
    const now      = new Date();
    const daysSince = Math.floor((now - created) / (1000 * 60 * 60 * 24));

    // Entradas de diario por categoría
    const catCounts = { combate:0, lugar:0, historia:0, npc:0, nota:0, '':0 };
    diary.forEach(e => { catCounts[e.cat || '']++; });

    /* Antes esto leía el texto del log con regex: buscaba «🔮 Nombre (» y
       «−N», que no coinciden con lo que se escribe («✨ Nombre · slot N»),
       y filtraba por type 'damage' cuando se guarda 'dmg'. Resultado: todos
       los contadores en cero. Ahora se usan los campos `amount` y `name`.
       El fallback por regex queda para las entradas viejas del log. */
    const spellUsage = {};
    log.forEach(e => {
      if (e.type !== 'spell') return;
      const nombre = e.name || (e.text ? (e.text.match(/[✨🔮]\s+([^·(]+)/) || [])[1] : null);
      if (nombre) { const n = nombre.trim(); spellUsage[n] = (spellUsage[n] || 0) + 1; }
    });
    const topSpells = Object.entries(spellUsage).sort((a,b) => b[1]-a[1]).slice(0, 3);

    // HP total perdido (desde log)
    let totalDmg = 0;
    log.forEach(e => {
      if (e.type === 'dmg' || e.type === 'damage') {
        if (typeof e.amount === 'number') totalDmg += e.amount;
        else { const m = (e.text || '').match(/(\d+)\s*daño/); if (m) totalDmg += parseInt(m[1]); }
      }
    });

    // HP total curado
    let totalHeal = 0;
    log.forEach(e => {
      if (e.type === 'heal') {
        if (typeof e.amount === 'number') { totalHeal += e.amount; return; }
        const m = (e.text || '').match(/Curado\s+(\d+)/);
        if (m) totalHeal += parseInt(m[1]);
      }
    });

    // Slots gastados (estimado desde log)
    // Solo cuenta lo que gastó slot: los trucos y las entradas sin slot no.
    let slotsUsed = 0;
    log.forEach(e => {
      if (e.type !== 'spell') return;
      if (typeof e.slot === 'number') { if (e.slot > 0) slotsUsed++; }
      else slotsUsed++;  // entradas viejas sin el dato
    });

    // Recursos usados
    let resourcesUsed = 0;
    log.forEach(e => { if (e.type === 'resource') resourcesUsed++; });

    // Rounds de combate jugados (aprox)
    const combatRounds = Math.max(_combatRound, 0);

    const totalNotes = diary.length;

    // Construir HTML
    const statCard = (icon, label, value, sub='') => `
      <div class="cs-card">
        <div class="cs-icon">${icon}</div>
        <div class="cs-body">
          <div class="cs-value">${value}</div>
          <div class="cs-label">${label}</div>
          ${sub ? `<div class="cs-sub">${sub}</div>` : ''}
        </div>
      </div>`;

    let html = `<div class="cs-section-title">Aventura</div>
    <div class="cs-grid">
      ${statCard('📅', 'Días aventurando', daysSince > 0 ? daysSince : '< 1')}
      ${statCard('📓', 'Notas totales', totalNotes, totalNotes > 0 ? `${catCounts.combate} combate · ${catCounts.historia} historia · ${catCounts.lugar} lugar` : '')}
      ${statCard('⚔️', 'Rounds de combate', combatRounds)}
    </div>`;

    html += `<div class="cs-section-title">Combate</div>
    <div class="cs-grid">
      ${statCard('💔', 'Daño recibido', totalDmg > 0 ? totalDmg + ' HP' : '0 HP')}
      ${statCard('💚', 'Curación total', totalHeal > 0 ? '+' + totalHeal + ' HP' : '—')}
      ${statCard('✨', 'Slots usados', slotsUsed > 0 ? slotsUsed : '0')}
      ${statCard('⚡', 'Recursos usados', resourcesUsed > 0 ? resourcesUsed : '0')}
    </div>`;

    if (topSpells.length > 0) {
      html += `<div class="cs-section-title">Hechizos más usados</div>
      <div class="cs-spell-list">
        ${topSpells.map(([name, count], i) =>
          `<div class="cs-spell-row">
            <span class="cs-spell-rank">#${i+1}</span>
            <span class="cs-spell-name">${name}</span>
            <span class="cs-spell-count">${count}×</span>
          </div>`).join('')}
      </div>`;
    }

    // Distribución del diario por categoría
    if (totalNotes > 0) {
      const cats = [
        { key:'combate',  emoji:'🗡️', label:'Combate' },
        { key:'historia', emoji:'📖', label:'Historia' },
        { key:'lugar',    emoji:'📍', label:'Lugar' },
        { key:'npc',      emoji:'🧑', label:'NPC' },
        { key:'nota',     emoji:'💡', label:'Notas' },
        { key:'',         emoji:'📝', label:'Sin categoría' },
      ].filter(c => catCounts[c.key] > 0);

      if (cats.length > 0) {
        html += `<div class="cs-section-title">Diario por categoría</div>
        <div class="cs-cat-dist">
          ${cats.map(c => `
            <div class="cs-cat-row">
              <span class="cs-cat-emoji">${c.emoji}</span>
              <span class="cs-cat-label">${c.label}</span>
              <div class="cs-cat-bar-wrap">
                <div class="cs-cat-bar-fill" style="width:${Math.round(catCounts[c.key]/totalNotes*100)}%"></div>
              </div>
              <span class="cs-cat-num">${catCounts[c.key]}</span>
            </div>`).join('')}
        </div>`;
      }
    }

    if (totalDmg === 0 && slotsUsed === 0 && totalNotes === 0) {
      html = `<div class="empty-state" style="margin-top:40px;">
        <div class="es-icon">📊</div>
        <div class="es-title">Sin datos aún</div>
        <div class="es-text">Las estadísticas se acumularán a medida que juegues.</div>
      </div>`;
    }

    panel.innerHTML = html;
  }

  function exportDiary() {
    Storage.exportDiaryTxt(_char);
    showToast('Diario exportado');
  }

  /* ══════════════════════════════════════════════════════
     PANEL IFTTT
  ══════════════════════════════════════════════════════ */

  function openIfttt() {
    _iftttOpen = true;
    _renderIftttBody();
    document.getElementById('iftttOverlay').classList.add('open');
    document.getElementById('overlayBackdrop').classList.add('show');
  }

  function closeIfttt() {
    _iftttOpen = false;
    document.getElementById('iftttOverlay').classList.remove('open');
    document.getElementById('overlayBackdrop').classList.toggle('show', _diaryOpen);
  }

  /* ══════════════════════════════════════════════════════
     MODAL DETALLE SPELL
  ══════════════════════════════════════════════════════ */

  function openSpellDetail(spellId) {
    const sp = (_char.spells || []).find(s => s.id === spellId);
    if (!sp) return;

    const levelLabel = sp.level === 0 ? 'Truco' : `Nivel ${sp.level}`;
    const badgeClass = sp.domain ? 'sdm-badge-dom' : sp.mi ? 'sdm-badge-mi' : sp.level === 0 ? 'sdm-badge-cantrip' : 'sdm-badge-spell';

    document.getElementById('sdmBadge').textContent = levelLabel;
    document.getElementById('sdmBadge').className = `sdm-level-badge ${badgeClass}`;
    document.getElementById('sdmName').innerHTML = _nmEs(sp.name.replace(/\s*[◆†○]/g, ''));
    document.getElementById('sdmCastTime').textContent = sp.castTime || '—';
    document.getElementById('sdmDuration').textContent = sp.duration || '—';
    document.getElementById('sdmRange').textContent = fmtDistGrid(sp.range) || '—';
    const comp = Characters.componentes(sp), compEl = document.getElementById('sdmComp');
    if (compEl) {
      compEl.textContent = comp ? `Componentes: ${comp.texto}` : '';
      compEl.title = comp ? _tituloComp(comp) : '';
      compEl.style.display = comp ? '' : 'none';
    }

    // Bloque destacado: lo primero que el ojo encuentra. Sustituye al viejo
    // tile "Daño" de la fila de metadata (que quedaba perdido entre casteo y
    // duración) y unifica CD + daño para anunciar de un golpe de vista.
    const announceWrap = document.getElementById('sdmAnnounce');
    if (announceWrap) announceWrap.innerHTML = _castAnnounceHTML(sp);

    document.getElementById('sdmDesc').textContent = fmtDesc(sp.fullDesc || sp.desc || '');

    const upcastWrap = document.getElementById('sdmUpcastWrap');
    if (sp.upcast) {
      document.getElementById('sdmUpcast').textContent = sp.upcast;
      upcastWrap.style.display = '';
    } else {
      upcastWrap.style.display = 'none';
    }

    // Botonera de lanzamiento integrada: elegir slot y lanzar ocurren acá
    // mismo, sin abrir ningún otro modal.
    _renderCastButtons(sp);

    const r20El = document.getElementById('sdmR20');
    if (r20El) r20El.innerHTML =
      `<button class="btn btn-ghost" onclick="App.copiarRoll20('conjuro','${sp.id}')" title="Copiar la tirada para el chat de Roll20">📋 Tirada para Roll20</button>
       <button class="btn btn-ghost" onclick="App.copiarRoll20('conjuro-desc','${sp.id}')" title="Copiar nombre y descripción">📋 Descripción</button>`;

    _spellDetailOpen = true;
    document.getElementById('spellDetailModal').classList.add('show');
    document.getElementById('overlayBackdrop').classList.add('show');
  }

  /* Botonera de lanzamiento del modal de detalle. Reglas en _castOptions():
     truco → un solo "Lanzar"; MI (†) → "✦ Sin slot" + slots para upcastear;
     dominio (◆) → slots normales, sin opción gratis; normal → un botón por
     slot disponible. Sin slots → estado deshabilitado con mensaje claro. */
  function _renderCastButtons(sp) {
    const foot = document.getElementById('sdmCastBtns');
    if (!foot) return;

    const { free, slots } = _castOptions(sp);
    const btns = [];

    if (sp.level === 0) {
      btns.push(`<button class="btn btn-gold sdm-cast-btn" onclick="App.castSpellAt('${sp.id}',0)">✨ Lanzar</button>`);
    } else {
      if (free) {
        btns.push(`<button class="btn btn-gold sdm-cast-btn" onclick="App.castSpellAt('${sp.id}',0)">✦ Sin slot</button>`);
      }
      slots.forEach(lv => {
        const up = lv > sp.level ? ' sdm-cast-btn--up' : '';
        btns.push(`<button class="btn sdm-cast-btn${free ? ' btn-ghost' : ' btn-gold'}${up}" onclick="App.castSpellAt('${sp.id}',${lv})">Slot ${lv}</button>`);
      });
    }

    // Un truco no "se lanza con" nada: no gasta slot, así que sobra el rótulo.
    const label = sp.level === 0 ? '' : `<div class="sdm-cast-label">Lanzar con</div>`;
    foot.innerHTML = btns.length
      ? `${label}<div class="sdm-cast-row">${btns.join('')}</div>`
      : `<div class="sdm-cast-empty">Sin slots disponibles</div>`;
  }

  // Lanza desde la botonera del modal unificado.
  function castSpellAt(spellId, slotLevel) {
    castSpell(spellId, slotLevel);
  }

  function closeSpellDetail() {
    _spellDetailOpen = false;
    document.getElementById('spellDetailModal').classList.remove('show');
    document.getElementById('overlayBackdrop').classList.toggle('show', _diaryOpen || _iftttOpen);
  }

  /* ── Feature Detail Modal ── */
  // Unleash Incarnation: gasta un uso y suma un ataque desde el eco a la acción de Ataque
  function usarUnleash() {
    if (!_char) return;
    const r = (_char.resources || []).find(x => x.id === 'echo-unleash');
    if (!r || r.current <= 0) { showToast('Sin usos de Unleash Incarnation'); return; }
    if (!_char.echoActive) { showToast('Primero invoca el eco'); return; }
    r.current--;
    if (_combatActive) { const t = _turnoDe(_char); t.ataquesEco = (t.ataquesEco || 0) + 1; }
    _saveChar(true);
    _refreshResourceDots(r.id);
    _renderTurnTracker();
    showToast(_combatActive ? `+1 ataque desde el eco · ${_ataquesDelTurno(_char)} ataques este turno` : 'Unleash Incarnation · +1 ataque desde el eco');
  }
  // Blessing of the Raven Queen (Shadar-Kai): teletransporte 9 m; desde nivel 3, resistencia a todo el daño
  function usarBendicionCuervo() {
    if (!_char) return;
    const r = (_char.resources || []).find(x => x.id === 'raven-queen-blessing');
    if (!r || r.current <= 0) { showToast('Sin usos de Blessing of the Raven Queen'); return; }
    r.current--;
    _gastarActivacionRecurso(r);
    const conResist = (_char.nivel || 1) >= 3;
    if (conResist) _char.resistTodo = { fuente: 'Raven Queen', fines: 0 };
    _saveChar(true);
    _refreshResourceDots(r.id);
    setTimeout(() => showToast(`Teletransporte hasta ${fmtDist('9 m')}${conResist ? ' · resistencia a todo el daño hasta tu próximo turno' : ''}`), 50);
  }
  function quitarResistTodo() {
    if (!_char || !_char.resistTodo) return;
    delete _char.resistTodo;
    _saveChar(true);
    showToast('Resistencia terminada');
  }

  function toggleEcho() {
    if (!_char) return;
    _char.echoActive = !_char.echoActive;
    _saveChar();
    _renderCombateTab();
    showToast(_char.echoActive ? 'Eco invocado' : 'Eco descartado');
  }

  // Abre el detalle de un recurso activable (Second Wind, Action Surge, Unleash, etc.)
  function openAbilityDetail(resourceId) {
    const r = (_char.resources || []).find(r => r.id === resourceId);
    if (!r) return;
    const rechargeLabel = { short:'↺ Corto', short1:'↺ Corto (+1)', long:'↺ Largo', dawn:'↺ Amanecer', never:'—' }[r.recharge] || r.recharge || '';
    const badge = `<span class="feat-badge feat-active" style="font-size:11px;padding:2px 8px;">Activa</span>`;
    document.getElementById('fdmBadge').innerHTML = badge;
    document.getElementById('fdmName').textContent = r.name;
    document.getElementById('fdmSource').textContent = `${r.current}/${r.max} usos · ${rechargeLabel}`;
    let statsHtml = '';
    if (r.action)   statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Acción</div><div class="fdm-stat-val">${r.action}</div></div>`;
    if (r.range)    statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Distancia</div><div class="fdm-stat-val">${fmtDistGrid(r.range)}</div></div>`;
    if (rechargeLabel) statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Recarga</div><div class="fdm-stat-val">${rechargeLabel}</div></div>`;
    document.getElementById('fdmStatsRow').innerHTML = statsHtml;
    document.getElementById('fdmSummary').textContent = fmtDesc(r.desc || r.note || '');
    document.getElementById('fdmFull').innerHTML = fmtDesc(r.fullDesc
      ? '<p>' + r.fullDesc.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n\n/g,'</p><p>').replace(/\n/g,'<br>') + '</p>'
      : '');
    document.getElementById('featureDetailModal').classList.add('show');
  }

  function openFeatureDetail(featId) {
    // Si es el placeholder de subclase (aún no elegida), abrir directo el modal de subclase
    if (featId === 'fighter-subclass' || featId === 'ranger-subclass' || featId === 'rogue-subclass' ||
        (_char && _char.features && (_char.features.find(f => f.id === featId && f.id.endsWith('-subclass'))))) {
      closeFeatureDetail();
      openSubclaseModal();
      return;
    }
    const f = (_char.features || []).find(f => f.id === featId);
    if (!f) return;
    _rasgoAbierto = f.id;

    const badge = f.type === 'passive'
      ? `<span class="feat-badge feat-passive" style="font-size:11px;padding:2px 8px;">Pasiva</span>`
      : `<span class="feat-badge feat-active" style="font-size:11px;padding:2px 8px;">Activa</span>`;

    document.getElementById('fdmBadge').innerHTML = badge;
    document.getElementById('fdmName').innerHTML = _nmEs(f.name);
    document.getElementById('fdmSource').textContent = f.source;

    // Stats row: Acción + Distancia + Recarga
    let statsHtml = '';
    if (f.action) statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Acción</div><div class="fdm-stat-val">${f.action}</div></div>`;
    if (f.range)  statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Distancia</div><div class="fdm-stat-val">${fmtDist(f.range)}</div></div>`;
    if (f.recharge) statsHtml += `<div class="fdm-stat"><div class="fdm-stat-label">Recarga</div><div class="fdm-stat-val">↺ ${f.recharge}</div></div>`;
    document.getElementById('fdmStatsRow').innerHTML = statsHtml;

    document.getElementById('fdmSummary').textContent = fmtDesc(f.desc);
    // fullDesc with newlines rendered as <br><br>
    document.getElementById('fdmFull').innerHTML = fmtDesc((f.fullDesc || '')
      .replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/\n\n/g,'</p><p>').replace(/\n/g,'<br>'));
    document.getElementById('fdmFull').innerHTML =
      '<p>' + document.getElementById('fdmFull').innerHTML + '</p>';

    document.getElementById('featureDetailModal').classList.add('show');
  }

  function closeFeatureDetail() {
    document.getElementById('featureDetailModal').classList.remove('show');
  }

  function toggleHideFeature(featId) {
    if (!_char) return;
    if (!Array.isArray(_char.hiddenFeatures)) _char.hiddenFeatures = [];
    const idx = _char.hiddenFeatures.indexOf(featId);
    if (idx === -1) {
      _char.hiddenFeatures.push(featId);
      showToast('Feature oculta — toca "Mostrar ocultos" para restaurarla');
    } else {
      _char.hiddenFeatures.splice(idx, 1);
    }
    Storage.saveChar(_char);
    _renderActiveTab();
  }

  function toggleShowHidden() {
    _showingHidden = !_showingHidden;
    _renderActiveTab();
  }

  function showAllHiddenFeatures() {
    if (!_char) return;
    _char.hiddenFeatures = [];
    _showingHidden = false;
    Storage.saveChar(_char);
    _renderActiveTab();
    showToast('Todas las features restauradas');
  }

  function _renderIftttBody() {
    const ifttt = _char.ifttt || [];
    const sections = [...new Set(ifttt.map(i => i.section))];
    let html = '';

    const _tagLabel = t => {
      if (t === 'siempre') return 'Siempre';
      if (t === 'tip')     return 'Tip';
      if (t === 'feat')    return 'Feat';
      if (t === 'subclase') return 'Subclase';
      return 'Si';
    };

    sections.forEach(sec => {
      html += `<div class="section-divider">${_esc(sec)}</div>`;
      ifttt.filter(i => i.section === sec).forEach((item, _idx) => {
        const idx = ifttt.indexOf(item);
        html += `
        <div class="ifttt-item">
          <span class="if-tag ${item.tag || 'si'}">${_tagLabel(item.tag)}</span>
          <span class="ifttt-text">
            <em style="color:var(--text-mid);font-style:normal;">${_esc(item.trigger)}</em>
            ${item.trigger ? ' → ' : ''}${_esc(item.action)}
          </span>
          <span class="ifttt-item-actions">
            <button class="ifttt-edit-btn" onclick="App.openIftttForm(${idx})" title="Editar">✎</button>
            <button class="ifttt-del-btn"  onclick="App.deleteIftttEntry(${idx})" title="Eliminar">✕</button>
          </span>
        </div>`;
      });
    });

    if (!html) html = `<div class="ifttt-empty">No hay entradas todavía. Pulsa <strong>＋</strong> para agregar tips, feats o reglas de combate.</div>`;
    document.getElementById('iftttBody').innerHTML = html;
  }

  let _iftttEditIdx = null; // null = nueva entrada

  function openIftttForm(idx) {
    _iftttEditIdx = (idx !== undefined) ? idx : null;
    const entry = (idx !== undefined) ? (_char.ifttt || [])[idx] : null;
    document.getElementById('iftttFormTitle').textContent = entry ? 'Editar entrada' : 'Nueva entrada';
    document.getElementById('ifSection').value = entry ? (entry.section || '') : '';
    document.getElementById('ifTrigger').value = entry ? (entry.trigger || '') : '';
    document.getElementById('ifAction').value  = entry ? (entry.action  || '') : '';
    // Tag buttons
    const tag = entry ? (entry.tag || 'siempre') : 'siempre';
    document.querySelectorAll('#ifTagGroup .if-tag-btn').forEach(b => {
      b.classList.toggle('selected', b.dataset.tag === tag);
    });
    document.getElementById('iftttFormModal').classList.add('show');
  }

  function closeIftttForm() {
    document.getElementById('iftttFormModal').classList.remove('show');
    _iftttEditIdx = null;
  }

  function selectIftttTag(el) {
    document.querySelectorAll('#ifTagGroup .if-tag-btn').forEach(b => b.classList.remove('selected'));
    el.classList.add('selected');
  }

  function saveIftttForm() {
    const section = document.getElementById('ifSection').value.trim();
    const trigger = document.getElementById('ifTrigger').value.trim();
    const action  = document.getElementById('ifAction').value.trim();
    const tagBtn  = document.querySelector('#ifTagGroup .if-tag-btn.selected');
    const tag     = tagBtn ? tagBtn.dataset.tag : 'siempre';

    if (!action) { document.getElementById('ifAction').focus(); return; }
    if (!section) { document.getElementById('ifSection').focus(); return; }

    if (!_char.ifttt) _char.ifttt = [];
    const entry = { section, trigger, action, tag };

    if (_iftttEditIdx !== null && _iftttEditIdx >= 0) {
      _char.ifttt[_iftttEditIdx] = entry;
    } else {
      _char.ifttt.push(entry);
    }
    _saveChar();
    closeIftttForm();
    _renderIftttBody();
    showToast((_iftttEditIdx !== null) ? 'Entrada actualizada' : 'Entrada agregada');
  }

  function deleteIftttEntry(idx) {
    if (!_char.ifttt || idx < 0 || idx >= _char.ifttt.length) return;
    _char.ifttt.splice(idx, 1);
    _saveChar();
    _renderIftttBody();
    showToast('Entrada eliminada');
  }

  function _esc(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function closeAllOverlays() {
    if (_notebookOpen) toggleNotebook();
    if (_iftttOpen) closeIfttt();
    if (_spellDetailOpen) closeSpellDetail();
  }

  /* ══════════════════════════════════════════════════════
     CONFIRM MODAL
  ══════════════════════════════════════════════════════ */

  let _confirmCallback = null;

  /* ══════════════════════════════════════════════════════
     GUARDAR EN NUBE (explícito — modelo savepoint)
  ══════════════════════════════════════════════════════ */

  async function saveToCloud() {
    if (!_char) return;
    if (!window.Cloud || !Cloud.isLoggedIn()) {
      showToast('Iniciá sesión primero', 'error', 3000);
      return;
    }
    if (!navigator.onLine) {
      showToast('Sin conexión — no se puede guardar en la nube', 'error', 3000);
      return;
    }
    // Asegurar que lo último está guardado localmente antes de subir
    _saveChar();
    _showCloudSaveOverlay('☁ Guardando en nube…');
    const res = await Cloud.saveNow(_char);
    if (res === 'saved') {
      _hideCloudSaveOverlay();
      showToast('✓ Guardado en nube', 'success', 3000);
      _updateCloudSaveBtn();
    } else if (res === 'conflict') {
      _hideCloudSaveOverlay();
      // La nube cambió desde la última sincronización (otro dispositivo).
      const cloudChar = await Cloud.loadCloudChar(_char.id);
      if (!cloudChar) { showToast('No se pudo leer la nube', 'error', 3000); return; }
      _confirmChoice(
        'La nube tiene cambios de otro dispositivo',
        `📱 ESTE DISPOSITIVO:\n${_fmtVersion(_char)}\n\n☁ NUBE:\n${_fmtVersion(cloudChar)}\n\n¿Cuál conservás? La otra se pierde.`,
        'Usar la de la NUBE',
        'Subir ESTA',
        () => _adoptarNube(cloudChar, '✓ Cargada la versión de la nube'),
        async () => {
          _showCloudSaveOverlay('☁ Sobrescribiendo…');
          const forced = await Cloud.saveNow(_char, { force: true });
          _hideCloudSaveOverlay();
          if (forced === 'saved') { showToast('✓ Subida a la nube', 'success', 3000); _updateCloudSaveBtn(); }
          else if (forced === 'toolarge') _avisoTamano();
          else showToast('No se pudo guardar', 'error', 3000);
        }
      );
    } else if (res === 'toolarge') {
      _hideCloudSaveOverlay();
      _avisoTamano();
    } else if (res === 'error') {
      _hideCloudSaveOverlay();
      const msg = !navigator.onLine
        ? '⚠ Sin conexión. Tus cambios están en el dispositivo; guardá en la nube cuando tengas red.'
        : '⚠ No se pudo guardar en la nube (esta red podría estar bloqueándola). Tus cambios están seguros en el dispositivo.';
      showToast(msg, 'error', 6000);
    } else if (res === 'skipped') {
      _hideCloudSaveOverlay();
      showToast('No se guardó (sin sesión o sin conexión)', 'info', 3000);
    }
  }

  function _showCloudSaveOverlay(text) {
    const ov = document.getElementById('cloudSaveOverlay');
    const tx = document.getElementById('cloudSaveOverlayText');
    if (tx && text) tx.textContent = text;
    if (ov) ov.style.display = 'flex';
  }

  /* ══════════════════════════════════════════════════════
     CHECKPOINTS (savepoints manuales con historial)
  ══════════════════════════════════════════════════════ */

  async function saveCheckpointManual() {
    if (!_char) return;
    if (!window.Cloud || !Cloud.isLoggedIn() || !navigator.onLine) {
      showToast('Necesitás sesión y conexión para crear un checkpoint', 'error', 3500);
      return;
    }
    const def = `HP ${_char.hp.current}/${_char.hp.max} · Nvl ${_char.nivel || '?'}`;
    const label = await _pedir('Nombre del checkpoint', def, { ayuda: 'Por ejemplo: "antes del jefe"' });
    if (label === null) return; // canceló
    _saveChar();
    _showCloudSaveOverlay('☁ Creando checkpoint…');
    // cpId: timestamp ISO local aproximado (único y ordenable). Usamos performance+Date evitando Date.now prohibido en workflows, pero acá es app normal.
    const cpId = new Date().toISOString();
    const res = await Cloud.saveCheckpoint(_char, label.trim() || def, cpId);
    _hideCloudSaveOverlay();
    if (res === 'saved') showToast('✓ Checkpoint creado', 'success', 3000);
    else showToast('No se pudo crear el checkpoint', 'error', 3000);
  }

  // Modal "Cargar": muestra el autosave de la nube + los checkpoints, para restaurar.
  async function openLoadModal() {
    if (!_char) return;
    if (!window.Cloud || !Cloud.isLoggedIn()) {
      showToast('Necesitás iniciar sesión', 'error', 3000);
      return;
    }
    const modal = document.getElementById('loadPointsModal');
    const list  = document.getElementById('loadPointsList');
    if (!modal || !list) return;
    const offline = !navigator.onLine;
    list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-dim);">Cargando…</div>';
    modal.classList.add('show');

    // Sin conexión, loadCloudChar devuelve null; listCheckpoints cae al cache local.
    const [cloudChar, checkpoints] = await Promise.all([
      Cloud.loadCloudChar(_char.id),
      Cloud.listCheckpoints(_char.id)
    ]);

    const fmtWhen = ts => ts ? new Date(ts).toLocaleString('es', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—';
    const hpStr = hp => hp ? `${hp.current}/${hp.max}` : '?';
    let html = '';

    if (offline) {
      html += '<div style="padding:8px 10px;margin-bottom:6px;background:rgba(232,184,75,0.12);border:1px solid rgba(232,184,75,0.3);border-radius:8px;font-size:11px;color:#e8b84b;">📴 Sin conexión — mostrando checkpoints guardados localmente. El último autosave de la nube no está disponible ahora.</div>';
    }

    // Autosave (documento principal de la nube)
    if (cloudChar) {
      html += `
        <div class="lp-item" onclick="App.restoreAutosave()">
          <div class="lp-item-main">
            <div class="lp-item-title">☁ Último guardado (autosave)</div>
            <div class="lp-item-sub">Nvl ${cloudChar.nivel || '?'} · HP ${hpStr(cloudChar.hp)} · ${fmtWhen(cloudChar.updatedAt)}</div>
          </div>
          <span class="lp-item-arrow">Cargar ›</span>
        </div>`;
    }

    if (checkpoints.length === 0) {
      html += '<div style="padding:14px;text-align:center;color:var(--text-dim);font-size:12px;">No hay checkpoints guardados.</div>';
    } else {
      checkpoints.forEach(cp => {
        html += `
          <div class="lp-item">
            <div class="lp-item-main" onclick="App.restoreCheckpoint('${cp.id}')">
              <div class="lp-item-title">🏁 ${_esc(cp.label || 'Checkpoint')}</div>
              <div class="lp-item-sub">Nvl ${cp.nivel || '?'} · HP ${hpStr(cp.hp)} · ${fmtWhen(cp.createdAt)}</div>
            </div>
            <button class="lp-item-del" onclick="App.removeCheckpoint('${cp.id}')" title="Eliminar checkpoint">✕</button>
          </div>`;
      });
    }
    list.innerHTML = html;
  }

  function closeLoadModal() {
    const m = document.getElementById('loadPointsModal');
    if (m) m.classList.remove('show');
  }

  async function restoreAutosave() {
    closeLoadModal();
    _showCloudSaveOverlay('☁ Cargando…');
    const c = await Cloud.loadCloudChar(_char.id);
    _hideCloudSaveOverlay();
    if (!c) { showToast('No se pudo cargar', 'error', 3000); return; }
    _adoptarNube(c, '✓ Cargado último guardado');
  }

  async function restoreCheckpoint(cpId) {
    const id = _char.id;
    closeLoadModal();
    _showCloudSaveOverlay('🏁 Restaurando checkpoint…');
    const c = await Cloud.loadCheckpoint(id, cpId);
    _hideCloudSaveOverlay();
    if (!c) { showToast('No se pudo restaurar', 'error', 3000); return; }
    const migrated = Storage.migrateChar ? Storage.migrateChar(c) : c;
    Storage.saveCharRaw(migrated);
    App.reloadChar(migrated);
    _markCloudDirty(); // el checkpoint puede diferir del autosave → pendiente de subir
    showToast('✓ Checkpoint restaurado (recordá Guardar en nube si querés que sea el actual)', 'success', 5000);
  }

  function removeCheckpoint(cpId) {
    _confirm('¿Eliminar este checkpoint? No se puede deshacer.', async () => {
      await Cloud.deleteCheckpoint(_char.id, cpId);
      openLoadModal(); // refrescar lista
    });
  }

  function _hideCloudSaveOverlay() {
    const ov = document.getElementById('cloudSaveOverlay');
    if (ov) ov.style.display = 'none';
  }

  function _updateCloudSaveBtn() {
    const ts = document.getElementById('cloudSaveTs');
    if (ts) {
      const hm = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
      ts.textContent = hm;
    }
    // Subida exitosa → ya no hay cambios pendientes.
    _markCloudClean();
  }

  // Compara contenido de dos chars ignorando campos derivados/volátiles.
  function _charContentDiffers(a, b) {
    return Cloud.contenidoDistinto ? Cloud.contenidoDistinto(a, b) : true;
  }

  /* ── Verificación contra la nube ──────────────────────────────────────
     Se hace al abrir el personaje, al volver a la app (otra pestaña, el
     iPad que vuelve del segundo plano) y al recuperar conexión. Antes solo
     al cargar la página: un desktop con la pestaña abierta desde la semana
     pasada nunca se enteraba de lo jugado en el iPad. Casos:
       · la nube no cambió desde mi última sync → solo actualizar indicador
       · la nube cambió y yo no toqué nada     → traer la de la nube solo
       · la nube cambió y yo también           → preguntar cuál conservar */
  function _fmtVersion(c) {
    const when = c.updatedAt ? new Date(c.updatedAt).toLocaleString('es', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—';
    const hp = c.hp ? `${c.hp.current}/${c.hp.max}` : '?';
    return `Nvl ${c.nivel || '?'} · HP ${hp} · ${when}`;
  }

  // Reemplaza lo local por la versión de la nube y la deja como base.
  function _adoptarNube(cloudChar, msg) {
    const migrated = Storage.migrateChar ? Storage.migrateChar(cloudChar) : cloudChar;
    Storage.saveCharRaw(migrated);
    if (Cloud.setBase) Cloud.setBase(cloudChar.id, cloudChar.updatedAt);
    App.reloadChar(migrated);
    _markCloudClean();
    if (msg) showToast(msg, 'success', 4000);
  }

  // Hay un diálogo abierto o se está escribiendo: no interrumpir.
  function _usuarioOcupado() {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return true;
    return !!document.querySelector('.modal-overlay.show, #confirmModal.show, #choiceModalOverlay[style*="flex"]');
  }

  let _verificando = false;
  let _ultimaVerificacion = 0;

  // cloud.js es un módulo: carga después de que init() ya corrió. Sin esta
  // espera la verificación al abrir se saltaba siempre en silencio.
  async function _esperarSesionNube(ms) {
    const t0 = Date.now();
    while (!(window.Cloud && Cloud.isLoggedIn()) && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 250));
    return !!(window.Cloud && Cloud.isLoggedIn());
  }

  async function _verificarNube(motivo) {
    if (!_char || !navigator.onLine || _verificando) return;
    // Firebase tarda unos segundos en cargar y restaurar la sesión.
    if (!(window.Cloud && Cloud.isLoggedIn())) {
      if (motivo !== 'abrir' || !(await _esperarSesionNube(15000))) return;
    }
    // cloud.js viejo en caché (sin la versión base): no arriesgar decisiones.
    if (typeof Cloud.nubeCambio !== 'function') return;
    _verificando = true;
    _ultimaVerificacion = Date.now();
    try {
      const id = _char.id;
      let cloudChar;
      try { cloudChar = await Cloud.loadCloudChar(id, { lanzar: true }); } catch (e) {
        if (motivo === 'abrir') showToast('⚠ No se pudo revisar la nube: ' + (e.code || e.message), 'error', 6000);
        return;
      }
      if (!_char || _char.id !== id) return;          // cambió de personaje mientras tanto
      if (!cloudChar) { _markCloudDirty(); return; }   // no está en la nube → hay que subirlo

      const base = Cloud.getBase(id);
      const cambioNube = Cloud.nubeCambio(_char, cloudChar);
      const cambioLocal = base ? _char.updatedAt !== base : _charContentDiffers(_char, cloudChar);

      if (!cambioNube) {
        if (base) {
          if (cambioLocal) _markCloudDirty(); else _markCloudClean();
        } else {
          // Primera vez con esta versión de la app y misma fecha: es la misma
          // versión (las diferencias de contenido vienen de la sincronización
          // de reglas al cargar). Queda como base.
          Cloud.setBase(id, cloudChar.updatedAt);
          _markCloudClean();
        }
        return;
      }
      if (!cambioLocal) {
        if (!base) {
          // Primera sync y mismo contenido: misma versión, solo alinear fecha.
          _char.updatedAt = cloudChar.updatedAt;
          Storage.saveCharRaw(_char);
          Cloud.setBase(id, cloudChar.updatedAt);
          _markCloudClean();
          return;
        }
        if (_usuarioOcupado()) return;                 // se reintenta en la próxima vuelta
        _adoptarNube(cloudChar, '☁ Actualizado con lo guardado en tu otro dispositivo');
        return;
      }
      if (_usuarioOcupado() && motivo !== 'abrir') return;
      _confirmChoice(
        'Hay dos versiones de este personaje',
        `Lo cambiaste en este dispositivo y también en otro.\n\n📱 ESTE DISPOSITIVO:\n${_fmtVersion(_char)}\n\n☁ NUBE (otro dispositivo):\n${_fmtVersion(cloudChar)}\n\n¿Cuál conservás? La otra se pierde (podés recuperarla desde un checkpoint si lo creaste).`,
        'Usar la de la NUBE',
        'Conservar ESTA',
        () => _adoptarNube(cloudChar, '✓ Cargada la versión de la nube'),
        () => {
          // Elegir la local es decidir pisar la nube: se toma su versión como
          // base para que la próxima subida no vuelva a marcar conflicto.
          Cloud.setBase(id, cloudChar.updatedAt);
          _markCloudDirty();
          showToast('Se conserva la de este dispositivo; se subirá a la nube', 'info', 4000);
        }
      );
    } finally {
      _verificando = false;
    }
  }

  async function _sincronizarListaApp() {
    if (!(await _esperarSesionNube(15000)) || !Cloud.sincronizarLista || !_char) return;
    const r = await Cloud.sincronizarLista({ excluir: _char.id });
    if (!r) return;
    if (r.error) { showToast('⚠ No se pudo sincronizar la lista: ' + r.error, 'error', 6000); return; }
    if (r.aviso) showToast('⚠ ' + r.aviso, 'error', 6000);
    if (r.fallos && r.fallos.length) showToast('⚠ No se subió: ' + r.fallos.join(' · '), 'error', 6000);
    _populateCharSelector();
    const n = r.bajados.length + r.borrados.length;
    if (n) showToast(`☁ Lista actualizada${r.bajados.length ? ' · nuevos: ' + r.bajados.join(', ') : ''}${r.borrados.length ? ' · borrados en otro dispositivo: ' + r.borrados.join(', ') : ''}`, 'info', 5000);
  }

  // Compat: el arranque llama a este nombre.
  function _checkCloudVersionOnOpen() { return _verificarNube('abrir'); }

  /* ── Subida automática ───────────────────────────────────────────────
     Antes subía cada 10 min: al cerrar el iPad justo al terminar, la última
     parte de la sesión quedaba solo en el dispositivo. Ahora sube 45 s
     después del último cambio, al salir de la app y al recuperar red. Es
     seguro porque saveNow nunca pisa una nube que cambió (ver Cloud.nubeCambio). */
  let _autoSaveTimer = null;
  let _autoSubidaTimer = null;
  const AUTOSAVE_MS = 10 * 60 * 1000;   // red de seguridad
  const AUTOSUBIDA_MS = 45 * 1000;

  function _programarAutoSubida() {
    clearTimeout(_autoSubidaTimer);
    _autoSubidaTimer = setTimeout(() => _autoSaveTick(), AUTOSUBIDA_MS);
  }

  function _startAutoSaveCloud() {
    if (_autoSaveTimer) clearInterval(_autoSaveTimer);
    _autoSaveTimer = setInterval(_autoSaveTick, AUTOSAVE_MS);
  }

  let _subiendo = false;
  async function _autoSaveTick(opts = {}) {
    if (!_char || _subiendo) return;
    if (!window.Cloud || !Cloud.isLoggedIn() || !navigator.onLine) return;
    if (!_cloudDirty) return;
    // En un campo de texto el valor se confirma al salir de él: esperar.
    // El editor de Hojas (contenteditable) ya guarda mientras se escribe, así
    // que tomar notas durante la partida no frena la subida.
    if (!opts.alSalir) {
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
        _programarAutoSubida();
        return;
      }
    }
    _subiendo = true;
    try {
      _saveChar();
      const res = await Cloud.saveNow(_char);
      if (res === 'saved') {
        _updateCloudSaveBtn();
      } else if (res === 'conflict') {
        // El otro dispositivo guardó algo que este no tiene: decidir ahora,
        // no en silencio.
        if (!opts.alSalir) _verificarNube('conflicto');
      } else if (res === 'toolarge') {
        _avisoTamano();
      } else if (res === 'error' && !opts.alSalir) {
        showToast('⚠ No se pudo guardar en la nube (revisá tu conexión). Tus cambios están en el dispositivo.', 'error', 6000);
      }
    } finally {
      _subiendo = false;
    }
  }

  function _avisoTamano() {
    const kb = Cloud.tamano ? Math.round(Cloud.tamano(_char) / 1024) : '?';
    showToast(`⚠ El personaje pesa ${kb} KB y la nube acepta hasta 1024 KB. No se subió: está a salvo en este dispositivo. Exportá un respaldo y avisame para mover las notas a otro lugar.`, 'error', 10000);
  }

  /* ── Detección de misma app abierta en otra pestaña ──
     Dos pestañas del mismo PJ pueden pisarse. Al abrir, esta pestaña anuncia
     su PJ por BroadcastChannel; si otra pestaña ya lo tenía abierto, responde
     y mostramos un aviso para que el usuario cierre una. */
  let _tabChannel = null;
  function _setupMultiTabDetection() {
    if (typeof BroadcastChannel === 'undefined' || !_char) return;
    try {
      if (_tabChannel) _tabChannel.close();
      _tabChannel = new BroadcastChannel('dnd-tabs');
      const myId = _char.id;
      _tabChannel.onmessage = (ev) => {
        const d = ev.data || {};
        if (d.type === 'hello' && d.charId === myId) {
          // Otra pestaña abrió el mismo PJ → le confirmo que yo también lo tengo
          _tabChannel.postMessage({ type: 'already-open', charId: myId });
        } else if (d.type === 'already-open' && d.charId === myId) {
          showToast('⚠ Este personaje ya está abierto en otra pestaña. Cerrá una para evitar conflictos de guardado.', 'error', 8000);
        }
      };
      // Anunciar mi apertura (las otras pestañas del mismo PJ responderán)
      _tabChannel.postMessage({ type: 'hello', charId: myId });
    } catch (e) { /* BroadcastChannel no disponible: ignorar */ }
  }

  function _confirm(msg, onOk) {
    _confirmCallback = onOk;
    document.getElementById('confirmMsg').textContent = msg;
    document.getElementById('confirmOkBtn').onclick = () => { closeConfirm(); onOk(); };
    document.getElementById('confirmModal').classList.add('show');
  }

  // Diálogo de dos opciones con etiquetas propias (para elegir versión nube/local).
  // Restaura título, botones y estilos al cerrar para no afectar los _confirm de borrado.
  function _confirmChoice(title, msg, okLabel, cancelLabel, onOk, onCancel) {
    const titleEl  = document.getElementById('confirmTitle');
    const msgEl    = document.getElementById('confirmMsg');
    const okBtn    = document.getElementById('confirmOkBtn');
    const cancelBtn = document.querySelector('#confirmModal .btn-ghost');
    const _restore = () => {
      if (titleEl)  titleEl.textContent = '¿Eliminar?';
      if (msgEl)    msgEl.style.whiteSpace = '';
      if (okBtn)    { okBtn.textContent = 'Eliminar'; okBtn.classList.add('btn-danger'); }
      if (cancelBtn) { cancelBtn.textContent = 'Cancelar'; cancelBtn.onclick = () => closeConfirm(); }
    };
    if (titleEl) titleEl.textContent = title;
    if (msgEl)  { msgEl.style.whiteSpace = 'pre-line'; msgEl.textContent = msg; }
    if (okBtn)  {
      okBtn.textContent = okLabel;
      okBtn.classList.remove('btn-danger');
      okBtn.onclick = () => { closeConfirm(); _restore(); if (onOk) onOk(); };
    }
    if (cancelBtn) {
      cancelBtn.textContent = cancelLabel;
      cancelBtn.onclick = () => { closeConfirm(); _restore(); if (onCancel) onCancel(); };
    }
    document.getElementById('confirmModal').classList.add('show');
  }

  /* Pide un dato con el estilo de la app (antes era prompt() del navegador).
     Devuelve una promesa con el texto, o null si se cancela. */
  let _pedirResolver = null;
  function _pedir(titulo, valor = '', { ayuda = '', numero = false } = {}) {
    if (_pedirResolver) _pedirResolver(null);
    const input = document.getElementById('pedirInput');
    document.getElementById('pedirTitulo').textContent = titulo;
    const ayudaEl = document.getElementById('pedirAyuda');
    ayudaEl.textContent = ayuda;
    ayudaEl.style.display = ayuda ? '' : 'none';
    input.type = numero ? 'number' : 'text';
    input.inputMode = numero ? 'numeric' : 'text';
    input.value = valor == null ? '' : valor;
    document.getElementById('pedirModal').classList.add('show');
    setTimeout(() => { input.focus(); input.select(); }, 50);
    return new Promise(res => { _pedirResolver = res; });
  }

  function _pedirCerrar(valor) {
    document.getElementById('pedirModal').classList.remove('show');
    const res = _pedirResolver;
    _pedirResolver = null;
    if (res) res(valor);
  }

  function closeConfirm() {
    document.getElementById('confirmModal').classList.remove('show');
    _confirmCallback = null;
  }

  /* ══════════════════════════════════════════════════════
     BACKUP
  ══════════════════════════════════════════════════════ */

  function doBackup() {
    const ok = Storage.exportJSON();
    if (ok) {
      _updateBackupBtn();
      showToast('Backup guardado ☁');
    } else {
      showToast('Error al exportar backup');
    }
  }

  // Hoja resumen: se dibuja desde cero, sin la plantilla oficial de 13,7 MB.
  // Muestra todo (habilidades, slots, conjuros, recursos) en vez de los 11
  // renglones de conjuro que tiene la hoja oficial.
  async function exportResumenPDF() {
    if (!_char) { showToast('No hay personaje activo'); return; }
    if (typeof ExportResumen === 'undefined') {
      showToast('Módulo no cargado, intentá de nuevo');
      return;
    }
    showToast('Generando hoja resumen…');
    try {
      await ExportResumen.download(_char);
      showToast('Hoja resumen descargada');
    } catch (e) {
      console.error('Resumen PDF error:', e);
      showToast('Error: ' + e.message);
    }
  }

  function importBackup(input) {
    const file = input.files[0];
    if (!file) return;
    Storage.importJSON(file,
      (count, firstId) => {
        input.value = '';
        _char = Storage.getActiveChar();
        _refreshCharFeatures(_char);
        _populateCharSelector();
        _renderHeader();
        _renderActiveTab();
        showToast(`✓ ${count} personaje(s) importado(s)`);
      },
      err => {
        showToast('Error al importar: ' + err);
        input.value = '';
      }
    );
  }

  /* ══════════════════════════════════════════════════════
     CAMBIAR PERSONAJE
  ══════════════════════════════════════════════════════ */

  function switchChar(id) {
    if (!id || id === _char.id) return;
    if (_hojasOk()) Hojas.reset();
    _saveChar();
    Storage.setActiveId(id);
    _char = Storage.getActiveChar();
    _showingHidden = false;
    _refreshCharFeatures(_char);
    _renderHeader();
    _renderActiveTab();
    showToast(`Personaje: ${_char.name}`);
  }

  /* ══════════════════════════════════════════════════════
     TOAST
  ══════════════════════════════════════════════════════ */

  function showToast(msg, type, duration) {
    const t = document.getElementById('toast');
    t.className = 'toast show' + (type ? ' toast-' + type : '');
    // toast-combat admite HTML; el resto usa textContent por seguridad
    if (type === 'combat') t.innerHTML = msg;
    else t.textContent = msg;
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => t.classList.remove('show'), duration || 2400);
  }

  /* ══════════════════════════════════════════════════════
     EXPORTS
  ══════════════════════════════════════════════════════ */

  return {
    init,
    switchTab,
    switchChar,

    // HP
    setHP, adjustHP, applyFreeHP, applyFreeHPAs, healFull, setHPMax,
    setTempHP, adjustTempHP, promptTempHP,
    setBonus, openArmorPicker, closeArmorPicker, selectArmorType,

    // Turn & Rounds
    toggleTurn, endTurn,
    startCombat, nextCombatTurn, nextCombatRound, resetCombat, botonCombate,
    addEnemy, moveEnemy, toggleEnemyBleeding, removeEnemy, editEnemyAC, _saveEnemyAC,
    _etDragStart, _etDragOver, _etDrop, _etDragEnd,
    addCombatant, removeCombatant, cycleCombatantStatus,
    editCombatantInit, setCombatantInit, setCombatantAC, editCombatantHP, setActiveTurn,
    _itDragStart, _itDragOver, _itDrop, _itDragEnd,

    // Concentración
    setConc, closeConcAlert,

    // Tiradas de muerte
    toggleDeathSave, resetDeathSaves,

    // Recursos
    adjustResource, toggleResourceDot, adjustSlot, toggleSlotDot, adjustHitDice, toggleHitDieDot,
    openCustomResource, closeCustomResource, saveCustomResource, deleteResource,

    // Condiciones
    toggleCondition, clearConditions,
    adjustExhaustion, setExhaustion,
    toggleInspiration,

    // Conjuros
    toggleSpellPrepared, removeKnownSpell, addKnownSpell, clearAllKnownSpells, toggleCantripRacial, setSpellFilter, setSpellSearch,
    castSpell, castSpellAt, setVistaConjuros,
    // Reglas de espacios de un conjuro (la vista Mesa arma sus botones con esto)
    sumarDaño,
    // Estado del combate y ataques por turno, para la vista Mesa
    enCombate: () => _combatActive,
    // Efecto de cada condición (Mesa lo muestra bajo las activas)
    efectoCondicion: id => (CONDITIONS.find(x => x.id === id) || {}).effect || '',
    ataquesDelTurno: () => _char ? _ataquesDelTurno(_char) : 1,
    // Bloques que la vista Mesa reutiliza tal cual (ficha de la bestia, maestrías)
    mesaHTML: { companion: () => _char ? _renderCompanionHTML(_char) : '', maestrias: () => _char ? _renderMasteriesHTML(_char) : '' },
        bonoPotente: _bonoPotente, esTipoDaño: t => _TIPO_DAÑO.test(t || ''),
        castOptions(id) { const sp = _char && (_char.spells || []).find(s => s.id === id); return sp ? _castOptions(sp) : null; },
    openActionRefModal, closeActionRefModal, attackWithWeapon,
    confirmPendingCast, cancelPendingCast,
    openCantripPicker, closeCantripPicker, saveCantripPicker, _onCantripCheck,

    // Equipo
    openAddWeapon, openEditWeapon, closeAddWeapon, saveAddWeapon,
    awmSearch, awmPick, awmSearchKey,
    openAddItem, openEditItem, closeAddItem, saveAddItem, toggleContainerBtn, toggleChargesFields,
    adjustConsumable, deleteConsumable, addConsumable, refillContainer, refillCharges,
    setCurrency, setBagSearch, setBagCatFilter,
    openEquipPicker, openSlotOptions, _closeSlotOptions, _slotOptEdit, _slotOptUnequip, _slotOptDelete,
    toggleAttunement, toggleAttunementBag, _pickSlotForBagItem, _pickFromBag, _crearParaSlot, _equiparDeMochila,
    openBuffModal, _closeBuffModal, _saveBuffModal, removeSlotBuff, removeStatBuff,
    _closeWondrousModal, _saveWondrousModal,
    setSpeciesTraits,
    addResistance, removeResistance, addLanguage, removeLanguage,

    // Habilidades
    editStat, openEditStats, saveEditStats, closeEditStats, toggleSkillProf, toggleSavingThrow, setVelocidad, setXP, addXP, setProgresion,

    // Companion (Beast Master)
    setCompanionBeast, clearCompanionBeast, setCompanionHP, nivelDragonsWrath,
    adjustCompanionHP, setCompanionField, useCompanionOrder, toggleCompanionForceDamage,
    openCompanionRevive, closeCompanionRevive, reviveCompanion,
    usarRecursoTurno, toggleRecursoTurno, usarAtaque, nuevoTurno,
    recuperarMunicion, setMunicionArma, setLandType, wildShapeConocida, wildShapeTransformar, wildShapeTerminar, gastarEspacioMasBajo,
    agregarVinculo, quitarVinculo, toggleD4Vinculo, romperVinculos,
    abrirEntidadEnHojas,
    toggleRecursoBestia, comandarBestia,
    toggleCharge, registrarGrapple, liberarGrapple, verRasgoBestia,
    marcarObjetivo, usarBonusHM,
    openMasteryPicker, closeMasteryPicker, toggleMastery,
    openMasteryDetail, closeMasteryDetail,

    // Subclase
    openSubclaseModal, _selectSubclaseChip, _toggleManeuver, saveSubclase, closeSubclaseModal,

    // Elecciones de personaje
    openChoicesQueue, _processNextChoice, _saveChoice, _skipChoice, _promptChoice, reopenChoice,
    _onPick1Change, _setASIMode, _onASISingleChange, _onASISplitChange, _onASIFeatChange, _pickFeatASI, _onPickSkillChange, _onPickLangChange, _onPickMultipleChange, _renderPickMultiple,
    _filterSpellPickList, _onSpellPickChange,

    // Descansos
    openShortRest, closeShortRest, applyShortRest, srAdjustQty,
    srPreview: _updateShortRestPreview,
    longRest, closeLongRest, applyLongRest, lrElegirTerreno, marcarFurtivo,

    // Level up
    openLevelUp, closeLevelUp, applyLevelUp,

    // Notebook (diario + log + stats)
    toggleNotebook, switchNotebookTab, toggleCombatPanel, abrirMapas,
    toggleDiary, addDiaryEntry, onDiaryInput, editDiaryEntry, editDiaryEntryById, deleteDiaryEntry, triggerDiaryImage, handleDiaryImage, clearDiaryImage, openDiaryImage, togglePinDiary, filterDiary, exportDiary,
    openQuickNote, closeQuickNote, setQNCat, onQNInput, saveQuickNote,
    filterDiarySearch, selectDiaryCat, setNewDiaryCat,
    toggleCombatLog, clearCombatLog, exportCombatLog,

    // Sesiones de juego
    startNewSession, closeCurrentSession, renameSession,

    // Exportar sesión para IA / importar resultado estructurado
    exportSessionForAI, openAIImportModal, closeAIImportModal,
    analyzeAIImport, confirmAIImport, _aiImportBackToStep1,

    // Menciones (@/npc, /quest) y tags (#tag) del composer
    _onDiaryKeydown, _pickMentionItem,

    // Codex (entidades: NPCs / misiones)
    toggleEntityStatus,

    // IFTTT
    openIfttt, closeIfttt, openIftttForm, closeIftttForm,
    selectIftttTag, saveIftttForm, deleteIftttEntry,
    closeAllOverlays, closeConfirm, _pedirCerrar,

    // Detalle spell
    openSpellDetail, closeSpellDetail,
    openAbilityDetail, toggleEcho, usarUnleash, usarBendicionCuervo, quitarResistTodo,
    maestriaArma: item => _maestriaArma(_char, item),
    openFeatureDetail, closeFeatureDetail,
    copiarRoll20,
    toggleHideFeature, toggleShowHidden, showAllHiddenFeatures,
    togglePouchDetail, openDicePouchModal, closeDicePouchModal,
    openPrepSesion, closePrepSesion, prepArreglar, prepAvisosCount, prepAbrirHoja,
    openShareModal, closeShareModal, publishShare, revokeShare, copyShareUrl,
    exportResumenPDF,

    // Monedas
    addCoin, consolidateCurrency,

    // Backup / Export
    doBackup, importBackup,

    // Avatar
    uploadAvatar, cancelAvatarCrop, confirmAvatarCrop,

    // Toast
    showToast,

    // Header menu
    toggleHeaderMenu, closeHeaderMenu, forceAppUpdate,

    // Cloud / Undo
    undoLastChange, toggleDistUnit, getDistUnit, toggleLayout, fmtDist,
    saveToCloud,
    saveCheckpointManual, openLoadModal, closeLoadModal,
    restoreAutosave, restoreCheckpoint, removeCheckpoint,
    getActiveChar() { return _char; },
    reloadChar(char) {
      if (_hojasOk()) Hojas.reset();
      _char = char || Storage.getActiveChar();
      _cargarCombatLog();
      if (_char && _char.id !== 'lursey-brumaclara') {
        // Aplicar migraciones y sync de subclassSpells también en carga desde Firebase
        const syncChanged = _syncCharData(_char);
        if (_syncSpellCatalog(_char)) Storage.saveCharRaw(_char);
        _cleanSpells(_char);
        const before = JSON.stringify(_char.features);
        _refreshCharFeatures(_char);
        const after = JSON.stringify(_char.features);
        if (syncChanged || before !== after) {
          Storage.saveCharRaw(_char);
          if (window.Cloud && Cloud.isLoggedIn()) Cloud.saveNow(_char);
        }
      }
      if (_char) {
        _renderHeader();
        _renderActiveTab();
        _updateTempHPDisplay();
        _populateCharSelector();
        _updateCombatHUD();
      }
    },
  };
})();

// INICIO
document.addEventListener('DOMContentLoaded', App.init);
