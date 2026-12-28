/*
 * Progressive — arayüz.
 * Basit bir yapı: tek bir `state` (kalıcı veri) + `ui` (geçici ekran durumu).
 * Her değişiklikte render() tüm ekranı yeniden çizer; olaylar data-action ile yakalanır.
 */
(function () {
  'use strict';

  // Her güncellemede artır (index.html'deki ?v= ve sw.js'deki VERSION ile aynı tut).
  const APP_VERSION = 59;

  const L = window.Logic;
  const Store = window.Store;
  const Seed = window.Seed;
  const storage = window.localStorage;

  let state = Store.load(storage);
  const ui = {
    view: state.activeWorkoutId ? 'workout' : 'home', // home | workout | summary | settings | history | detail | overview | exercise
    detailId: null,     // geçmişte açık antrenman
    ovKind: 'week',     // özet: 'week' | 'month'
    mvId: null,         // Hareketler sekmesi (v55): açık hareket
    mmKind: 'plan',     // Görünüm sekmesi (v46): 'plan' | 'month'
    ovOffset: 0,        // özet: 0 = bu dönem, -1 = önceki ...
    histGroup: 'all',   // geçmiş sekmesi: 'all' ya da şablon id'si
    ovGroup: 'all',     // özet sekmesi
    focus: null,        // aktif antrenmanda açık olan hareket sırası
    drafts: {},         // { [exIndex]: { weight, reps, isWarmup } } henüz kaydedilmemiş set
    sheet: null,        // açık alt panel
    summaryWorkoutId: null,
    welcomeStep: 1,     // ilk kurulum adımı (1 tanıtım, 2 program, 3 profil)
    welcomeProgram: 'push-pull',
    sw: null,           // kronometre { ex, workoutId, startedAt }
    exerciseId: null,   // hareket sayfası
    exBack: 'home',     // hareket sayfasından dönülecek ekran
    chartSel: null,     // grafikte seçili nokta
  };

  const $app = document.getElementById('app');
  const $sheet = document.getElementById('sheet-root');
  const $toast = document.getElementById('toast');

  // ---------- Yardımcılar ----------

  function persist() { Store.save(storage, state); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtDate(iso, withWeekday) {
    const d = new Date(iso);
    const opts = { day: 'numeric', month: 'short' };
    if (withWeekday) opts.weekday = 'short';
    return d.toLocaleDateString('tr-TR', opts);
  }

  function minutesSince(iso) {
    return Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
  }

  function toast(msg) {
    $toast.textContent = msg;
    $toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => $toast.classList.remove('show'), 2200);
  }

  function exercise(id) {
    return state.exercises[id] || { id, name: id, type: 'weighted', weightStep: 2.5, machineSetting: '' };
  }

  // Makineler (v30): görünen ad "Chest press · Makine 2", birim makineye özel (kg / lb)
  function exName(id) { return L.exerciseLabel(state.exercises, id); }
  function unitOf(e) { return L.unitOf(e); }

  function activeWorkout() {
    return state.workouts.find((w) => w.id === state.activeWorkoutId) || null;
  }

  function template(id) {
    return state.templates.find((t) => t.id === id) || null;
  }

  function prevSetsFor(exerciseId, excludeId, before) {
    const p = L.lastPerformance(state.workouts, exerciseId, excludeId, before);
    return p ? p : { workout: null, sets: [] };
  }

  function lastDoneDate(templateId) {
    const done = state.workouts
      .filter((w) => w.templateId === templateId && w.endedAt)
      .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    return done[0] ? done[0].startedAt : null;
  }

  function weightLabel(type) {
    return type === 'bodyweight' || type === 'timed' ? 'Ek ağırlık' : type === 'assisted' ? 'Destek' : 'Ağırlık';
  }

  // Grafik/özet birimi ve adı: ağırlıkta güç puanı (kg), vücut ağırlığında tekrar, süreli harekette saniye
  function metricUnit(metric, e) { return metric === 'reps' ? ' tekrar' : metric === 'seconds' ? ' sn' : ' ' + unitOf(e); }
  function metricName(metric) {
    return metric === 'reps' ? 'En iyi setteki tekrar' : metric === 'seconds' ? 'En iyi setteki süre' : 'Güç puanı';
  }

  const PR_BADGE = '<span class="pr" title="Kişisel rekor" aria-label="Kişisel rekor">🏆</span>';

  // Bir antrenmandaki her hareketin rekor bayrakları (o antrenmandan önceki tüm kayıtlara göre)
  function workoutRecords(w) {
    return w.exercises.map((ex) => {
      const type = exercise(ex.exerciseId).type;
      return L.recordFlags(type, ex.sets, L.priorBest(state.workouts, type, ex.exerciseId, w.startedAt, w.id));
    });
  }

  function trendIcon(t) {
    return { up: '<span class="trend up">↑</span>', down: '<span class="trend down">↓</span>',
      same: '<span class="trend same">=</span>', new: '<span class="trend new">yeni</span>' }[t] || '';
  }

  // ---------- Antrenman işlemleri ----------

  function lastBodyWeight() {
    return L.bodyWeightStatus(state.workouts, 'week', new Date()).current;
  }

  function startWorkout(templateId, bodyWeight) {
    const t = template(templateId);
    const w = {
      id: Store.uid('w'),
      templateId,
      name: t ? t.name : 'Antrenman',
      startedAt: new Date().toISOString(),
      endedAt: null,
      bodyWeight: bodyWeight > 0 ? bodyWeight : null,
      sessionRpe: null,
      notes: '',
      exercises: (t ? t.items : []).map((it) => ({ exerciseId: L.lastUsedMachine(state.workouts, state.exercises, it.exerciseId), targetSets: it.targetSets || 3, sets: [] })),
      cardio: [],
      // v59: günün sabit kardiyosu (planlı); kaydedilince w.cardio'ya planId ile girer
      plannedCardio: t && (t.cardio || []).length ? JSON.parse(JSON.stringify(t.cardio)) : undefined,
    };
    snapshotPlan(w);
    state.workouts.push(w);
    state.activeWorkoutId = w.id;
    ui.view = 'workout';
    ui.focus = w.exercises.length ? 0 : null;
    ui.drafts = {};
    ui.sw = null;
    persist();
    if (t && t.kind === 'cardio') {
      const pi = (w.plannedCardio || []).findIndex((p) => !p.warmup);
      openSheet(pi >= 0 ? { type: 'cardio', plan: pi } : { type: 'cardio' });
    }
    render();
    window.scrollTo(0, 0);
  }

  // Setin çalışma seti sırası (ısınmalar sayılmaz): 1, 2, 3
  function workNo(sets, si) { return sets.slice(0, si + 1).filter((x) => !x.isWarmup).length; }

  // Planlanan set sayısına sadece çalışma setleri sayılır; ısınma setleri ekstradır
  function workDone(ex) { return ex.sets.filter((s) => !s.isWarmup).length; }

  function focusIndex(w) {
    if (ui.focus !== null && ui.focus < w.exercises.length) return ui.focus;
    const i = w.exercises.findIndex((e) => workDone(e) < e.targetSets);
    return i === -1 ? null : i;
  }

  function draftFor(w, exIndex) {
    if (!ui.drafts[exIndex]) {
      const ex = w.exercises[exIndex];
      const prev = prevSetsFor(ex.exerciseId, w.id, w.startedAt).sets;
      const e = exercise(ex.exerciseId);
      const d = L.prefill(prev, ex.sets, ex.sets.length, e);
      // Hedef (üst set ya da son setler) ve düşüş setleri doğrudan önerilen değerle dolar (tutturursan tek dokunuş)
      const plan = planFor(ex, e, prev, d.isWarmup, w);
      if (plan.draft) Object.assign(d, plan.draft);
      ui.drafts[exIndex] = d;
    }
    return ui.drafts[exIndex];
  }

  // Hedef düzeni (Ayarlar → Hedef önerisi): 'top' üst set + düşüş setleri (varsayılan), 'last1' / 'last2' piramit
  function targetMode() {
    const m = state.settings.targetMode;
    return m === 'top' || m === 'straight' || m === 'last1' || m === 'last2' ? m : 'top';
  }

  const TARGET_MODES = [
    // v38: açıklama ve örnek güncel ayarlardan (Düşüş setinde hafif ağırlık adımı, Ayarlar → Isınma seti)
    { id: 'top', title: 'Üst set + düşüş setleri <span class="rec">önerilen</span>',
      desc: () => 'En ağır set ısınmadan hemen sonra, dinçken. Hedef bu sette. Sonraki setler aynı ağırlıkla; tekrar aralığın altına düşecekse son setten ' +
        backoffSteps() + ' ağırlık adımı hafif.',
      example: () => {
        const wu = L.warmupDraft(37.5, 2.5, state.settings.warmup);
        const lighter = L.fmtNum(37.5 - 2.5 * backoffSteps());
        return ['<span class="muted">Isınma</span> ' + L.fmtNum(wu.weight) + '×' + wu.reps + ' <span class="muted">Isınma seti ayarına göre</span>',
          '<b>Set 1</b> 37,5×7 🎯 <span class="muted">üst set</span>',
          '<b>Set 2</b> 37,5×6 <span class="muted">aynı ağırlık</span>',
          '<b>Set 3</b> ' + lighter + '×7 <span class="muted">6\'ya ulaşamayacaksan ' + backoffSteps() + ' adım hafif</span>'];
      } },
    // v39 (kullanıcı isteği): 2 setlik düzen için düz setler
    { id: 'straight', title: 'Düz setler · hedef her sette',
      desc: 'Bütün setler aynı ağırlıkla. Her sette hedef geçen seferin aynı seti +1 tekrar; hepsi aralığın tepesine ulaşınca ağırlık artar. Son sette ağırlık düşürmezsin; 2 setlik çalışmaya uygun.',
      example: () => {
        const wu = L.warmupDraft(40, 2.5, state.settings.warmup);
        return ['<span class="muted">Isınma</span> ' + L.fmtNum(wu.weight) + '×' + wu.reps + ' <span class="muted">Isınma seti ayarına göre</span>',
          '<b>Set 1</b> 40×9 🎯 <span class="muted">geçen sefer 40×8</span>',
          '<b>Set 2</b> 40×8 🎯 <span class="muted">geçen sefer 40×7</span>',
          '<span class="muted">İki set de 40×10 olunca → 42,5×6</span>'];
      } },
    { id: 'last1', title: 'Piramit · hedef son sette',
      desc: 'Hafiften ağıra çıkarsın, en ağır set sonda. Hedef sadece son sette; önceki setler geçen seferki gibi.',
      example: ['<b>Set 1</b> 32,5×9 <span class="muted">geçen seferki gibi</span>', '<b>Set 2</b> 35×8 <span class="muted">geçen seferki gibi</span>',
        '<b>Set 3</b> 37,5×7 🎯'] },
    { id: 'last2', title: 'Piramit · hedef son 2 sette',
      desc: 'Hafiften ağıra çıkarsın. Hedef son iki sette; ilk set geçen seferki gibi.',
      example: ['<b>Set 1</b> 32,5×9 <span class="muted">geçen seferki gibi</span>', '<b>Set 2</b> 35×9 🎯', '<b>Set 3</b> 37,5×7 🎯'] },
  ];

  // v39: ısınma yürüyüşü kardiyoya sayılsın mı (varsayılan hayır)
  function wac() { return !!state.settings.warmupAsCardio; }
  function backoffSteps() { return state.settings.backoffSteps || 1; }
  const modeVal = (x) => (typeof x === 'function' ? x() : x);

  // v42: makine bitti (MAX) işareti — kırmızı rozet; ana hareketin satırında makinelerden biri bittiyse onun adıyla
  function maxBadge(id, withMachines) {
    const e = exercise(id);
    if (!e) return '';
    if (e.maxed) return ' <span class="max-badge" title="Makine bitti">MAX</span>';
    if (!withMachines) return '';
    const m = L.machineIds(state.exercises, id).find((x) => x !== id && state.exercises[x].maxed);
    return m ? ' <span class="max-badge" title="Makine bitti">' + esc(L.machineName(state.exercises, m)) + ' MAX</span>' : '';
  }

  // v43: kas haritası için ana hareket (boş = addan otomatik, 'none' = haritaya girmesin)
  function movementField(e) {
    const guess = L.guessMovement(e.name, Muscles);
    const cur = e.movementId || '';
    const groups = [];
    for (const m of Muscles.MOVEMENTS) {
      let g = groups.find((x) => x.name === m.group);
      if (!g) groups.push(g = { name: m.group, items: [] });
      g.items.push(m);
    }
    const opt = (v, label) => '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + (v === '' ? ' id="mv-auto"' : '') + '>' + esc(label) + '</option>';
    const m = e.id ? L.movementOf(state.exercises, e.id, Muscles) : guess;
    return '<label class="field mv-field">' + (e.id ? 'Kas haritası' : 'Bu hangi harekete benziyor? <span class="muted small">(kas haritası için)</span>') +
      '<select name="movementId" id="mv-select">' + opt('', autoLabel(guess)) +
      groups.map((g) => '<optgroup label="' + esc(g.name) + '">' + g.items.map((x) => opt(x.id, x.name)).join('') + '</optgroup>').join('') +
      opt('none', 'Haritaya katma') + '</select>' +
      '<span class="muted small" id="mv-info">' + movementInfo(m) + '</span></label>';
  }

  // v50: kas haritası satırı yazarken güncellenir (render yok)
  function autoLabel(guess) { return guess ? 'Otomatik: ' + guess.name : 'Otomatik: eşleşmedi, listeden seç'; }
  function movementInfo(m) {
    return m ? 'Çalıştırdığı: ' + Object.entries(m.shares).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, v]) => esc(regionOf(r).name) + ' ' + L.fmtNum(v)).join(', ') +
      ' · dayanak: ' + esc(Muscles.BASIS_TR[m.basis]) : 'Kas haritasında sayılmıyor.';
  }
  function mvSuggestHtml(q) {
    const list = L.searchMovements(q, Muscles, 6);
    if (!list.length) return '';
    return '<p class="muted small">Katalogdan seç:</p><div class="chips">' +
      list.map((m) => '<button type="button" class="chip mv-pick" data-action="mv-pick" data-id="' + esc(m.id) + '">' + esc(m.name) + '</button>').join('') + '</div>';
  }
  function updateMovementField(form) {
    const sel = form.querySelector('#mv-select');
    if (!sel) return;
    const name = form.querySelector('input[name="name"]').value;
    const guess = L.guessMovement(name, Muscles);
    const auto = form.querySelector('#mv-auto');
    if (auto) auto.textContent = autoLabel(guess);
    const v = sel.value;
    const m = v === 'none' ? null : v ? Muscles.MOVEMENTS.find((x) => x.id === v) : guess;
    form.querySelector('#mv-info').innerHTML = movementInfo(m);
    form.querySelector('.mv-field').classList.remove('need');
  }

  function maxField(e) {
    if (!e || !e.id) return '';
    const hw = e.maxWeight || L.heaviestWeight(state.workouts, e.id);
    return '<div class="field only-weighted max-field"><input type="hidden" name="maxedShown" value="1">' +
      '<label class="check-field"><input type="checkbox" name="maxed"' + (e.maxed ? ' checked' : '') + '> Makineyi bitirdim <span class="max-badge">MAX</span></label>' +
      '<p class="muted small">En ağır kademeye geldiysen işaretle: ağırlık artışı önerilmez, hedef tekrarla artar' +
      (hw ? ' (en ağır: ' + L.fmtNum(hw) + ' ' + unitOf(e) + ')' : '') + '. Hareket listelerinde kırmızı MAX ile görünür.</p></div>';
  }

  function readMaxField(f, e) {
    if (!f.get('maxedShown')) return;
    if (f.get('maxed')) {
      if (!e.maxed) e.maxWeight = L.heaviestWeight(state.workouts, e.id) || e.maxWeight || null;
      e.maxed = true;
    } else { delete e.maxed; delete e.maxWeight; }
  }

  // v41: makineler arası ilerleme (diğer makinede güç puanı arttıysa bu makinenin son setleri o oranla büyütülür)
  function carryFor(ex, w) {
    return w ? L.machineCarry(state.workouts, state.exercises, ex.exerciseId, w.startedAt, w.id) : null;
  }

  function planFor(ex, e, prevSets, isWarmup, w) {
    const carry = carryFor(ex, w);
    if (carry) prevSets = carry.sets;
    const positionBests = w ? L.positionBests(state.workouts, e.type, ex.exerciseId, w.startedAt, w.id) : [];
    return L.setPlan({ mode: targetMode(), exercise: e, prevSets, currentSets: ex.sets, plannedSets: ex.targetSets, isWarmup, positionBests,
      backoffSteps: state.settings.backoffSteps || 1 });
  }

  function confirmSet(exIndex) {
    const w = activeWorkout();
    const ex = w.exercises[exIndex];
    const d = draftFor(w, exIndex);
    const timed = exercise(ex.exerciseId).type === 'timed';
    // Kronometre çalışıyorsa durdurup ölçülen süreyi kullan (Başlat → Seti kaydet: 2 dokunuş)
    if (timed && ui.sw && ui.sw.ex === exIndex) stopStopwatch();
    if (timed ? !(d.seconds > 0) : !(d.reps > 0)) { toast(timed ? 'Süre 0 olamaz' : 'Tekrar sayısı 0 olamaz'); return; }
    const isBw = exercise(ex.exerciseId).type === 'bodyweight';
    ex.sets.push({
      id: Store.uid('s'),
      weight: d.weight,
      reps: timed ? null : d.reps,
      seconds: timed ? d.seconds : undefined,
      bodyWeight: isBw ? (w.bodyWeight || null) : null, // o günkü kilo (vücut ağırlığı hareketlerinde)
      isWarmup: !!d.isWarmup,
      isFailure: null,
      rir: null,
      completedAt: new Date().toISOString(),
    });
    // v39: kaydetmeden önce girilen drop'lar ve yarım tekrarlar (ısınma setinde yok)
    const saved = ex.sets[ex.sets.length - 1];
    if (!d.isWarmup && d.drops && d.drops.length) saved.drops = d.drops.map((x) => ({ id: Store.uid('d'), weight: x.weight, reps: x.reps, completedAt: saved.completedAt }));
    if (!d.isWarmup && !timed && d.partials > 0) saved.partials = d.partials;
    delete ui.drafts[exIndex];
    persist();
    startRest(w, !!d.isWarmup);
    const type = exercise(ex.exerciseId).type;
    const flags = L.recordFlags(type, ex.sets, L.priorBest(state.workouts, type, ex.exerciseId, w.startedAt, w.id));
    if (flags[flags.length - 1]) toast('🏆 Yeni rekor: ' + L.formatSet(type, ex.sets[ex.sets.length - 1]));
    // Hareket bitti ise sıradaki bitmemiş harekete geç
    if (workDone(ex) >= ex.targetSets) {
      const next = w.exercises.findIndex((e, i) => i > exIndex && workDone(e) < e.targetSets);
      const any = next !== -1 ? next : w.exercises.findIndex((e) => workDone(e) < e.targetSets);
      ui.focus = any === -1 ? null : any;
      render();
      if (ui.focus !== null) scrollToCard(ui.focus);
    } else {
      render();
    }
  }

  // ---------- Kronometre (süreli hareketler) ----------
  // ui.sw = { ex, workoutId, startedAt(ms) }. Ekran yeniden çizilmeden sadece sayaç metni güncellenir.

  function swElapsed() { return ui.sw ? Math.max(0, Math.round((Date.now() - ui.sw.startedAt) / 1000)) : 0; }

  function stopStopwatch() {
    const w = activeWorkout();
    if (!ui.sw || !w || ui.sw.workoutId !== w.id) { ui.sw = null; return; }
    const d = draftFor(w, ui.sw.ex);
    d.seconds = swElapsed();
    ui.sw = null;
  }

  function tickStopwatch() {
    if (!ui.sw) return;
    const el = document.getElementById('sw-time');
    if (!el) return;
    const sec = swElapsed();
    el.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    const target = Number(el.dataset.target) || 0;
    const box = el.closest('.stopwatch');
    if (box) box.classList.toggle('reached', target > 0 && sec >= target);
  }
  setInterval(tickStopwatch, 250);

  // ---------- Dinlenme sayacı (v57, eksikler listesi 2. madde) ----------
  // Set kaydedilince kendiliğinden başlar (ek dokunuş yok). ui.rest = { workoutId, startedAt(ms), seconds, alerted }.
  // Ekran yeniden çizilmeden yalnızca #rest-time metni ve çubuğun sınıfı güncellenir.
  let audioCtx = null;
  function unlockAudio() {
    // iOS: ses ancak bir dokunuşun içinde açılabilir; "Seti kaydet" dokunuşunda hazırlanır
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { audioCtx = null; }
  }
  function beep() {
    if (!audioCtx) return;
    try {
      const t0 = audioCtx.currentTime;
      [0, 0.25, 0.5].forEach((dt) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, t0 + dt);
        g.gain.exponentialRampToValueAtTime(0.3, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.18);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t0 + dt); o.stop(t0 + dt + 0.2);
      });
    } catch (e) { /* ses çalınamadı: önemli değil */ }
  }
  function startRest(w, isWarmup) {
    if (w.editingEndedAt) return; // geçmişi düzenlerken sayaç yok
    const seconds = L.restSecondsFor(state.settings, isWarmup);
    if (!seconds) { ui.rest = null; return; }
    if (L.restConfig(state.settings).sound) unlockAudio();
    ui.rest = { workoutId: w.id, startedAt: Date.now(), seconds, alerted: false };
  }
  function restVisible() {
    const w = activeWorkout();
    return !!(ui.rest && w && ui.rest.workoutId === w.id && ui.view === 'workout' && !w.editingEndedAt);
  }
  function restBar() {
    if (!restVisible()) return '';
    const st = L.restState(ui.rest.startedAt, ui.rest.seconds, Date.now());
    return '<div class="rest-bar' + (st.done ? ' done' : '') + '" id="rest-bar">' +
      '<button class="rest-adj" data-action="rest-adj" data-d="-15" aria-label="15 saniye azalt">−15</button>' +
      '<div class="rest-mid"><span class="rest-label" id="rest-label">' + (st.done ? 'Hazır' : 'Dinlenme') + '</span>' +
      '<span class="rest-time" id="rest-time">' + (st.done ? '+' + L.fmtClock(st.over) : L.fmtClock(st.remaining)) + '</span></div>' +
      '<button class="rest-adj" data-action="rest-adj" data-d="15" aria-label="15 saniye artır">+15</button>' +
      '<button class="rest-x" data-action="rest-stop" aria-label="Sayacı kapat">✕</button></div>';
  }
  function tickRest() {
    if (!ui.rest) return;
    const st = L.restState(ui.rest.startedAt, ui.rest.seconds, Date.now());
    if (st.done && !ui.rest.alerted) {
      ui.rest.alerted = true;
      if (restVisible()) {
        if (L.restConfig(state.settings).sound) beep();
        try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { /* yok */ }
      }
    }
    if (st.over > 300) { // 5 dk sonra kendiliğinden kapanır
      ui.rest = null;
      const bar = document.getElementById('rest-bar');
      if (bar) bar.remove();
      return;
    }
    const el = document.getElementById('rest-time');
    if (!el) return;
    el.textContent = st.done ? '+' + L.fmtClock(st.over) : L.fmtClock(st.remaining);
    const bar = document.getElementById('rest-bar');
    if (bar) bar.classList.toggle('done', st.done);
    const lab = document.getElementById('rest-label');
    if (lab) lab.textContent = st.done ? 'Hazır' : 'Dinlenme';
  }
  setInterval(tickRest, 250);

  function scrollToCard(i) {
    requestAnimationFrame(() => {
      const el = document.querySelector('[data-card="' + i + '"]');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  // Uygulama içi onay penceresi (tarayıcının üstten çıkan confirm/alert'i yerine).
  // ok: true/false döner. cancel: null verilirse tek butonlu bilgi penceresi olur.
  function ask(opts) {
    const o = Object.assign({ title: '', message: '', ok: 'Tamam', cancel: 'Vazgeç', danger: false, alt: null, list: null }, opts);
    const root = document.getElementById('dialog-root');
    return new Promise((resolve) => {
      root.innerHTML = '<div class="dialog-backdrop" data-dialog="cancel"></div>' +
        '<div class="dialog" role="alertdialog" aria-modal="true">' +
        (o.title ? '<h3>' + esc(o.title) + '</h3>' : '') +
        (o.message ? '<p>' + esc(o.message) + '</p>' : '') +
        (o.list && o.list.length ? '<ul class="dialog-list">' + o.list.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '') +
        '<div class="dialog-actions' + (o.alt ? ' three' : '') + '">' +
        (o.cancel ? '<button class="dialog-cancel" data-dialog="cancel">' + esc(o.cancel) + '</button>' : '') +
        (o.alt ? '<button class="dialog-cancel" data-dialog="alt">' + esc(o.alt) + '</button>' : '') +
        '<button class="primary' + (o.danger ? ' danger-fill' : '') + '" data-dialog="ok">' + esc(o.ok) + '</button>' +
        '</div></div>';
      const done = (v) => {
        root.innerHTML = '';
        root.onclick = null;
        resolve(v);
      };
      root.onclick = (ev) => {
        const b = ev.target.closest('[data-dialog]');
        if (!b) return;
        ev.stopPropagation();
        if (b.dataset.dialog === 'alt') { done('alt'); return; }
        done(b.dataset.dialog === 'ok' || (!o.cancel && b.dataset.dialog === 'cancel'));
      };
      const okBtn = root.querySelector('[data-dialog="ok"]');
      if (okBtn) okBtn.focus({ preventScroll: true });
    });
  }

  async function finishWorkout() {
    const w = activeWorkout();
    if (!w) return;
    const hasSets = w.exercises.some((e) => e.sets.length);
    const hasCardio = w.cardio.length > 0;
    if (!hasSets && !hasCardio) {
      const del = await ask({ title: 'Antrenman boş', message: 'Hiç set veya kardiyo kaydedilmedi. Antrenman silinsin mi?',
        ok: 'Sil', danger: true });
      if (del) discardWorkout(true);
      return;
    }
    if (w.editingEndedAt) { await leaveEditing('save'); return; }
    const left = w.exercises.reduce((t, e) => t + Math.max(0, e.targetSets - workDone(e)), 0);
    const ok = await ask({
      title: 'Antrenmanı bitir?',
      message: left ? left + ' planlı set yapılmadı, kayda geçmeyecek.' : 'Tüm planlı setleri tamamladın.',
      ok: 'Bitir',
    });
    if (!ok) return;
    // Hiç set girilmemiş hareketleri kayıttan çıkar
    w.exercises = w.exercises.filter((e) => e.sets.length);
    w.endedAt = new Date().toISOString();
    state.activeWorkoutId = null;
    // Antrenman içindeki ekleme/çıkarma/sıra değişiklikleri sadece bu antrenmana aittir;
    // günlerin kalıcı listesi yalnızca Ayarlar'dan değişir.
    delete w._plan;
    persist();
    ui.summaryWorkoutId = w.id;
    ui.view = 'summary';
    ui.focus = null;
    ui.drafts = {};
    ui.sw = null;
    render();
    window.scrollTo(0, 0);
  }

  // ---------- Bitmiş antrenmanı düzenleme ----------

  function editChanges(w) {
    // v16'da açılmış (kopyası olmayan) düzenleme: karşılaştırılacak hal yok, değişiklik yok sayılır, veri olduğu gibi kalır
    if (!w.editingSnapshot) return [];
    return L.workoutChanges(w.editingSnapshot, w, state.exercises, cardioName);
  }

  // Düzenlemeyi bitir: değişiklikleri kaydet (save) ya da başlangıç haline döndür (discard)
  function closeEditing(w, mode) {
    if (mode === 'discard' && w.editingSnapshot) {
      w.exercises = w.editingSnapshot.exercises;
      w.cardio = w.editingSnapshot.cardio;
    }
    w.exercises = w.exercises.filter((e) => e.sets.length);
    w.endedAt = w.editingEndedAt;
    delete w.editingEndedAt;
    delete w.editingSnapshot;
    delete w._plan;
    state.activeWorkoutId = null;
    persist();
    ui.detailId = w.id;
    ui.view = 'detail';
    ui.focus = null;
    ui.drafts = {};
    ui.sw = null;
    closeSheet();
    render();
    window.scrollTo(0, 0);
  }

  // intent: 'save' (Kaydet butonu) | 'exit' (geri oku). Düzenlemeden onaysız çıkılmaz.
  async function leaveEditing(intent) {
    const w = activeWorkout();
    if (!w || !w.editingEndedAt) return;
    const changes = editChanges(w).map((c) => c.text);
    if (!changes.length) {
      const ok = await ask({ title: 'Hiçbir şey değiştirmedin',
        message: intent === 'save' ? 'Kaydedilecek bir değişiklik yok. Düzenlemeden çıkılsın mı?' : 'Düzenlemeden çıkmak istiyor musun?',
        ok: 'Çık', cancel: 'Düzenle' });
      if (ok) { closeEditing(w, 'discard'); toast('Değişiklik yapılmadı'); }
      return;
    }
    const n = changes.length;
    const r = intent === 'save'
      ? await ask({ title: n + ' değişiklik kaydedilecek', message: L.dateTr(w.startedAt, { noYear: true }) + ' ' + w.name + ' kaydına:', list: changes,
        ok: 'Kaydet', cancel: 'Geri dön' })
      : await ask({ title: 'Kaydedilmemiş ' + n + ' değişiklik', message: 'Çıkarsan bu değişiklikler silinir. Kaydetmek için Kaydet butonunu kullan.', list: changes,
        ok: 'Değişiklikleri sil', danger: true, cancel: 'Düzenle' });
    if (r === true && intent === 'save') { closeEditing(w, 'save'); toast(n + ' değişiklik kaydedildi'); }
    else if (r === true) { closeEditing(w, 'discard'); toast('Değişiklikler silindi'); }
  }

  // Antrenmandaki hareket listesi değiştiğinde güncel planı sakla (şablon önerisi için).
  function snapshotPlan(w) {
    w._plan = w.exercises.map((e) => ({ exerciseId: e.exerciseId, targetSets: e.targetSets }));
  }

  async function discardWorkout(silent) {
    const w = activeWorkout();
    if (!w) return;
    if (!silent && !(await ask({ title: 'Antrenmanı sil?', message: 'Bu antrenman ve girilen tüm setler silinecek.',
      ok: 'Sil', danger: true }))) return;
    state.workouts = state.workouts.filter((x) => x.id !== w.id);
    state.activeWorkoutId = null;
    persist();
    ui.view = 'home';
    ui.focus = null;
    ui.drafts = {};
    ui.sw = null;
    closeSheet();
    render();
  }

  // ---------- Ekranlar ----------

  const TAB_VIEWS = ['home', 'history', 'overview', 'muscles', 'moves'];

  function render() {
    // İlk açılış (v19): kurulum bitmeden başka ekran yok
    if (!state.onboarded) ui.view = 'welcome';
    else if (ui.view === 'welcome') ui.view = 'home';
    if (ui.view === 'workout' && !activeWorkout()) ui.view = 'home';
    if (ui.view === 'detail' && !state.workouts.some((w) => w.id === ui.detailId)) ui.view = 'history';
    let html;
    tipShown = false;
    try {
      html = renderView();
    } catch (err) {
      // Bir ekran çizilemezse sessizce donmak yerine hatayı göster ve geri dönüş yolu bırak
      console.error(err);
      html = '<header class="top"><button class="icon-btn" data-action="go-home" aria-label="Ana sayfa">‹</button>' +
        '<div class="center"><h2>Bu ekran açılamadı</h2></div><span class="icon-btn"></span></header>' +
        '<section class="card"><p>Bir hata oluştu, verilerin güvende. Bu ekranın görüntüsünü Claude\'a gönder.</p>' +
        '<p class="muted small error-text">' + esc((ui.view || '') + ': ' + (err && err.message ? err.message : String(err))) + '</p></section>' +
        '<button class="primary wide" data-action="go-home">Ana sayfa</button>';
    }
    const tabs = TAB_VIEWS.includes(ui.view);
    document.body.classList.toggle('has-tabbar', tabs);
    $app.innerHTML = html + (tabs ? renderTabbar() : '');
    renderSheet();
  }

  function renderView() {
    const html = renderViewInner();
    const screenTip = { home: ['home'], history: ['history', 'hist-tabs'], overview: ['overview', 'ov-tabs', 'progress'], exercise: ['exercise', 'e1rm'],
      settings: ['settings', 'backup', 'target-mode', 'day-sets'], summary: ['finish', 'summary'], detail: ['detail'], moves: ['moves'] }[ui.view];
    return screenTip ? withScreenTip(html, screenTip) : html;
  }

  function renderViewInner() {
    return ui.view === 'welcome' ? renderWelcome()
      : ui.view === 'workout' ? renderWorkout()
      : ui.view === 'summary' ? renderSummary()
      : ui.view === 'settings' ? renderSettings()
      : ui.view === 'history' ? renderHistory()
      : ui.view === 'detail' ? renderDetail()
      : ui.view === 'overview' ? renderOverview()
      : ui.view === 'muscles' ? renderMuscles()
      : ui.view === 'moves' ? renderMoves()
      : ui.view === 'move' ? renderMove()
      : ui.view === 'exercise' ? renderExercisePage()
      : renderHome();
  }

  // ---------- Alt sekmeler ----------

  const ICONS = {
    home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 7v10M3.5 9.5v5M17.5 7v10M20.5 9.5v5M6.5 12h11"/></svg>',
    history: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="2.5"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>',
    overview: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20v-7M12 20V5M19 20v-10"/></svg>',
    moves: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
    muscles: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="4.5" r="2"/><path d="M5 8.5c2.5 1 4.5 1.3 7 1.3s4.5-.3 7-1.3M12 9.8v5.2M9 21l1.5-6h3L15 21M8.5 10l-1 5M15.5 10l1 5"/></svg>',
  };

  function renderTabbar() {
    const tab = (v, label) => '<button class="tab' + (ui.view === v ? ' on' : '') + '" data-action="tab" data-v="' + v + '"' +
      (ui.view === v ? ' aria-current="page"' : '') + '>' + ICONS[v] + '<span>' + label + '</span></button>';
    return '<nav class="tabbar">' + tab('home', 'Antrenman') + tab('history', 'Geçmiş') + tab('overview', 'Özet') + tab('muscles', 'Kas haritası') + tab('moves', 'Hareketler') + '</nav>';
  }

  // ---------- Geçmiş ----------

  // Liste başlıkları: "Bu hafta", "Geçen hafta", sonra ay ay ("Ekim 2026")
  function historyGroup(iso, now) {
    const t = new Date(iso);
    const w0 = L.periodRange('week', now, 0);
    const w1 = L.periodRange('week', now, -1);
    if (t >= w0.start) return 'Bu hafta';
    if (t >= w1.start) return 'Geçen hafta';
    return L.MONTHS_TR[t.getMonth()] + ' ' + t.getFullYear();
  }

  function workoutMeta(w) {
    const st = L.workoutStats(w, wac());
    return [
      st.exercises ? st.exercises + ' hareket · ' + st.sets + ' set' : '',
      st.warmupMinutes ? st.warmupMinutes + ' dk ısınma' : '',
      st.cardioMinutes ? st.cardioMinutes + ' dk kardiyo' + (st.calories ? ' · ' + L.fmtNum(st.calories) + ' kcal' : '') +
        (st.caloriesMissing ? ' · ' + st.caloriesMissing + ' kayıtta kalori girilmedi' : '') : '',
      st.durationMin ? st.durationMin + ' dk' : '',
    ].filter(Boolean).join(' · ');
  }

  // Tümü · Push · Pull · (yeni günler) · Kardiyo sekmeleri
  function groupChips(current, action) {
    const groups = [{ id: 'all', name: 'Tümü' }].concat(L.workoutGroups(state));
    return '<div class="chips-row" role="tablist">' + groups.map((g) =>
      '<button class="chip-tab' + (current === g.id ? ' on' : '') + '" data-action="' + action + '" data-g="' + esc(g.id) + '" role="tab"' +
      (current === g.id ? ' aria-selected="true"' : '') + '>' + esc(g.kind === 'cardio' ? 'Kardiyo' : g.name) + '</button>').join('') + '</div>';
  }

  function validGroup(g) {
    return g === 'all' || L.workoutGroups(state).some((x) => x.id === g) ? g : 'all';
  }

  function renderHistory() {
    const now = new Date();
    ui.histGroup = validGroup(ui.histGroup);
    const list = L.history(state.workouts).filter((w) => L.inGroup(w, ui.histGroup));
    let html = '<header class="top"><div><h1>Geçmiş</h1><p class="muted">' + list.length + ' antrenman</p></div></header>' +
      groupChips(ui.histGroup, 'hist-group');
    if (!list.length) {
      return html + '<p class="muted empty">' + (ui.histGroup === 'all'
        ? 'Henüz bitmiş antrenman yok. İlk antrenmanını bitirince burada görünecek.'
        : 'Bu türde henüz kayıt yok.') + '</p>';
    }
    let group = null;
    for (const w of list) {
      const g = historyGroup(w.startedAt, now);
      if (g !== group) { html += '<p class="section-label">' + esc(g) + '</p>'; group = g; }
      html += '<button class="hist-card" data-action="open-workout" data-id="' + esc(w.id) + '">' +
        '<span class="hist-top"><b>' + esc(w.name) + '</b><span class="muted small">' + esc(fmtDate(w.startedAt, true)) + '</span></span>' +
        '<span class="muted small">' + esc(workoutMeta(w) || 'Boş kayıt') + '</span></button>';
    }
    return html;
  }

  function renderDetail() {
    const w = state.workouts.find((x) => x.id === ui.detailId);
    const d = new Date(w.startedAt);
    const when = L.dateTr(w.startedAt, { withTime: true }) + ', ' + d.toLocaleDateString('tr-TR', { weekday: 'long' });
    const records = workoutRecords(w);
    const cards = w.exercises.map((ex, i) => {
      const e = exercise(ex.exerciseId);
      const best = L.bestSet(e.type, ex.sets);
      // Salt okunur: düzeltmek için "Antrenmanı düzenle"
      const rows = ex.sets.map((s, si) =>
        '<div class="set-row done static">' +
        '<span class="set-no">' + (s.isWarmup ? 'Is' : workNo(ex.sets, si)) + '</span>' +
        '<span class="set-val' + (s.isWarmup ? ' warm' : '') + '">' + esc(L.formatSet(e.type, s)) + (s.partials ? ' <span class="partial">+' + s.partials + ' yarım</span>' : '') + '</span>' +
        (s === best ? '<span class="best-tag">en iyi</span>' : '') + (records[i][si] ? PR_BADGE : '') + '</div>' +
        (s.drops || []).map((d) => '<div class="set-row drop static"><span class="drop-tag">drop</span><span class="set-val">' + esc(L.formatSet(e.type, d)) + '</span></div>').join('')).join('');
      return '<section class="card">' + exerciseTitle(e) + '<div class="sets">' +
        (rows || '<p class="muted small">Set yok</p>') + '</div></section>';
    }).join('');
    const cardio = w.cardio.map((c, i) => cardioRow(c, i, w.id, true)).join('');
    return '<header class="top"><button class="icon-btn" data-action="tab" data-v="history" aria-label="Geçmiş">‹</button>' +
      '<div class="center"><h2>' + esc(w.name) + '</h2><p class="muted small">' + esc(when) + '</p></div><span class="icon-btn"></span></header>' +
      '<div class="detail-meta"><p class="muted small">' + esc(workoutMeta(w)) + '</p>' +
      '<button class="mini-btn" data-action="reopen-workout" data-id="' + esc(w.id) + '">✎ Antrenmanı düzenle</button></div>' + kcalLine(w) +
      cards +
      (w.cardio.length ? '<section class="cardio-section"><p class="section-label">Kardiyo</p>' + cardio + cardioTotalLine(w.cardio) + '</section>' : '') +
      muscleMapCard([w], 'workout', 1, 'Bu antrenmanın kas haritası') +
      '<button class="text-btn danger" data-action="delete-workout" data-id="' + esc(w.id) + '">Bu antrenmanı sil</button>';
  }

  // Hareket adı: dokununca hareket sayfası (grafik, rekorlar) açılır
  function exerciseTitle(e) {
    return '<h3><button class="link-name" data-action="open-exercise" data-id="' + esc(e.id) + '">' + esc(exName(e.id)) +
      ' <span class="chev">›</span></button></h3>';
  }

  // ---------- Kas haritası (v43, kullanıcı isteği) ----------
  // v45: gerçekçi figür görseli (kullanıcının Midjourney'de ürettiği, img/body-front.webp / body-back.webp, 434×896)
  // altta; bölgeler üstüne yarı saydam renkle basılır (multiply, doku görünür). Yollar görselin sol yarısı için
  // görsel pikselinde; sağ yarı aynalanır (x → 433 − x). Gri = renk yok (hiç), mavi az → kırmızı çok.
  const BODY = {
    front: {
      'trap-up': 'M177 132 C180.5 131.7 184.2 137.3 183 140 C181.8 142.7 175.2 145.5 170 148 C164.8 150.5 156.8 153.5 152 155 C147.2 156.5 141.3 157.8 141 157 C140.7 156.2 146.5 152.5 150 150 C153.5 147.5 157.5 145 162 142 C166.5 139 173.5 132.3 177 132 Z',
      'delt-ant': 'M152 158 C150.3 156.3 144 155.7 140 156 C136 156.3 131.3 156.8 128 160 C124.7 163.2 122 169.2 120 175 C118 180.8 116.7 188.8 116 195 C115.3 201.2 114.3 209.8 116 212 C117.7 214.2 123.3 210.8 126 208 C128.7 205.2 129.7 199.7 132 195 C134.3 190.3 137 184.8 140 180 C143 175.2 148 169.7 150 166 C152 162.3 153.7 159.7 152 158 Z',
      'delt-lat': 'M128 158 C126.3 156.2 115 160.7 110 164 C105 167.3 101 172.3 98 178 C95 183.7 92.7 192.2 92 198 C91.3 203.8 92 209.8 94 213 C96 216.2 100.3 217 104 217 C107.7 217 114 216.7 116 213 C118 209.3 115.3 201.3 116 195 C116.7 188.7 118 181.2 120 175 C122 168.8 129.7 159.8 128 158 Z',
      'chest-clav': 'M162 164 C167 163.2 177.3 164.5 185 165 C192.7 165.5 204 162.3 208 167 C212 171.7 212.7 188.3 209 193 C205.3 197.7 194.2 195.2 186 195 C177.8 194.8 167.3 191.8 160 192 C152.7 192.2 144 198 142 196 C140 194 145.8 184.3 148 180 C150.2 175.7 152.7 172.7 155 170 C157.3 167.3 157 164.8 162 164 Z',
      'chest-stern': 'M142 197 C146.3 195.2 152.7 193.2 160 193 C167.3 192.8 177.8 195.8 186 196 C194.2 196.2 205.2 187 209 194 C212.8 201 209.8 229.3 209 238 C208.2 246.7 208 243.8 204 246 C200 248.2 192.3 250.3 185 251 C177.7 251.7 166.7 251.5 160 250 C153.3 248.5 149.2 245.7 145 242 C140.8 238.3 137.5 233 135 228 C132.5 223 130.2 216 130 212 C129.8 208 132 206.5 134 204 C136 201.5 137.7 198.8 142 197 Z',
      'bi-long': 'M110 216 C108.2 216.5 105.2 220.2 103 225 C100.8 229.8 98.5 237.5 97 245 C95.5 252.5 94.3 262.5 94 270 C93.7 277.5 93.7 284.7 95 290 C96.3 295.3 100.2 302 102 302 C103.8 302 105 296.2 106 290 C107 283.8 107.2 273.3 108 265 C108.8 256.7 110 247.2 111 240 C112 232.8 114.2 226 114 222 C113.8 218 111.8 215.5 110 216 Z',
      'bi-short': 'M114 218 C116.2 213.7 121.3 212.7 124 214 C126.7 215.3 129 219.2 130 226 C131 232.8 130.7 246.3 130 255 C129.3 263.7 128 271.5 126 278 C124 284.5 121.3 289.7 118 294 C114.7 298.3 108 304.7 106 304 C104 303.3 105.7 296.5 106 290 C106.3 283.5 107.2 273.3 108 265 C108.8 256.7 110 247.8 111 240 C112 232.2 111.8 222.3 114 218 Z',
      'brachialis': 'M98 222 C100.2 221 103.2 222.2 103 226 C102.8 229.8 98.5 237.7 97 245 C95.5 252.3 94.5 262.2 94 270 C93.5 277.8 95 286.2 94 292 C93 297.8 90.7 303.7 88 305 C85.3 306.3 79.8 305 78 300 C76.2 295 76.3 283.3 77 275 C77.7 266.7 79.8 257.2 82 250 C84.2 242.8 87.3 236.7 90 232 C92.7 227.3 95.8 223 98 222 Z',
      'brachiorad': 'M66 296 C71 293 79.7 297 82 300 C84.3 303 81.3 307.3 80 314 C78.7 320.7 76.7 331.3 74 340 C71.3 348.7 67 358.7 64 366 C61 373.3 58.7 378.3 56 384 C53.3 389.7 51 397 48 400 C45 403 39.3 406.2 38 402 C36.7 397.8 38.8 384.5 40 375 C41.2 365.5 43 354.5 45 345 C47 335.5 48.5 326.2 52 318 C55.5 309.8 61 299 66 296 Z',
      'fa-flex': 'M82 301 C85 298.7 94 297.8 98 300 C102 302.2 105.7 307.3 106 314 C106.3 320.7 103 331.3 100 340 C97 348.7 92.7 358.3 88 366 C83.3 373.7 76.7 380 72 386 C67.3 392 64 399.3 60 402 C56 404.7 48.7 405 48 402 C47.3 399 53.3 390 56 384 C58.7 378 61 373.3 64 366 C67 358.7 71.3 348.7 74 340 C76.7 331.3 78.7 320.5 80 314 C81.3 307.5 79 303.3 82 301 Z',
      'abs': 'M174 256 C180.3 248.3 207.2 223.3 214 254 C220.8 284.7 216.3 410.3 215 440 C213.7 469.7 209.2 436.2 206 432 C202.8 427.8 199.3 422.8 196 415 C192.7 407.2 188.7 395.8 186 385 C183.3 374.2 181.7 364.2 180 350 C178.3 335.8 177 315.7 176 300 C175 284.3 167.7 263.7 174 256 Z',
      'obliques': 'M148 258 C152.2 252.7 167.3 251 172 258 C176.7 265 174.7 284.7 176 300 C177.3 315.3 178.3 335.8 180 350 C181.7 364.2 183.3 374.2 186 385 C188.7 395.8 197 411.7 196 415 C195 418.3 186 410 180 405 C174 400 165.5 390.8 160 385 C154.5 379.2 149.3 379.2 147 370 C144.7 360.8 146 343.3 146 330 C146 316.7 146.7 302 147 290 C147.3 278 143.8 263.3 148 258 Z',
      'rec-fem': 'M152 428 C155.2 422.2 164.2 421.3 168 425 C171.8 428.7 173.5 437.5 175 450 C176.5 462.5 177.3 485 177 500 C176.7 515 174.7 528.3 173 540 C171.3 551.7 169.2 560.8 167 570 C164.8 579.2 162 594.2 160 595 C158 595.8 156.5 584.2 155 575 C153.5 565.8 152 552.5 151 540 C150 527.5 149.3 513.3 149 500 C148.7 486.7 148.5 472 149 460 C149.5 448 148.8 433.8 152 428 Z',
      'vas-lat': 'M138 432 C140.7 429.2 145.3 421.7 147 428 C148.7 434.3 147.7 454.7 148 470 C148.3 485.3 148.7 505 149 520 C149.3 535 149.8 548.3 150 560 C150.2 571.7 150.7 582 150 590 C149.3 598 148 604.3 146 608 C144 611.7 140.7 614.2 138 612 C135.3 609.8 132 603.7 130 595 C128 586.3 126.8 572.5 126 560 C125.2 547.5 124.8 535 125 520 C125.2 505 126 482.5 127 470 C128 457.5 129.2 451.3 131 445 C132.8 438.7 135.3 434.8 138 432 Z',
      'vas-med': 'M172 545 C175.3 535.8 181 535 185 540 C189 545 194.2 563.3 196 575 C197.8 586.7 197.7 601.2 196 610 C194.3 618.8 190.3 626.7 186 628 C181.7 629.3 173.5 623.5 170 618 C166.5 612.5 164.7 607.2 165 595 C165.3 582.8 168.7 554.2 172 545 Z',
      'adductors': 'M180 436 C184.5 431.2 199.2 437 203 446 C206.8 455 203.8 475.2 203 490 C202.2 504.8 200.8 526.7 198 535 C195.2 543.3 189.3 542.5 186 540 C182.7 537.5 179.7 530.8 178 520 C176.3 509.2 175.7 489 176 475 C176.3 461 175.5 440.8 180 436 Z',
      'neck-flex': 'M184 106 C184.5 102 189.5 100.8 192 104 C194.5 107.2 196.5 117.7 199 125 C201.5 132.3 204.8 141.8 207 148 C209.2 154.2 212.3 159 212 162 C211.7 165 207.5 168 205 166 C202.5 164 199.7 156.3 197 150 C194.3 143.7 191.2 135.3 189 128 C186.8 120.7 183.5 110 184 106 Z',
    },
    back: {
      'trap-up': 'M207 80 C210 75 214.5 71.3 216 80 C217.5 88.7 220.3 122 216 132 C211.7 142 198.5 137 190 140 C181.5 143 173.3 147.8 165 150 C156.7 152.2 140.8 154.7 140 153 C139.2 151.3 152.8 144.7 160 140 C167.2 135.3 176.7 130 183 125 C189.3 120 194 117.5 198 110 C202 102.5 204 85 207 80 Z',
      'trap-mid': 'M142 154 C142.8 150.8 157 153 165 151 C173 149 181.5 144.5 190 142 C198.5 139.5 211.7 123.8 216 136 C220.3 148.2 219.5 203.5 216 215 C212.5 226.5 201.8 209.8 195 205 C188.2 200.2 180.8 191.8 175 186 C169.2 180.2 165.5 175.3 160 170 C154.5 164.7 141.2 157.2 142 154 Z',
      'trap-low': 'M176 190 C177.8 186.3 188.3 203.2 195 208 C201.7 212.8 212.5 200.3 216 219 C219.5 237.7 217.3 305.7 216 320 C214.7 334.3 211.5 313.3 208 305 C204.5 296.7 199 282.5 195 270 C191 257.5 187.2 243.3 184 230 C180.8 216.7 174.2 193.7 176 190 Z',
      'delt-lat': 'M120 156 C117.8 156.2 108.2 161.7 104 166 C99.8 170.3 97 176.3 95 182 C93 187.7 92 194.7 92 200 C92 205.3 93 211.3 95 214 C97 216.7 102.3 218.3 104 216 C105.7 213.7 104 206 105 200 C106 194 108 185.8 110 180 C112 174.2 115.3 169 117 165 C118.7 161 122.2 155.8 120 156 Z',
      'delt-post': 'M122 156 C125.7 153.7 135.3 151 140 152 C144.7 153 146.5 158 150 162 C153.5 166 163.2 172 161 176 C158.8 180 143.8 182 137 186 C130.2 190 125 195.2 120 200 C115 204.8 109.7 215 107 215 C104.3 215 103.2 205.8 104 200 C104.8 194.2 109.7 185.7 112 180 C114.3 174.3 116.3 170 118 166 C119.7 162 118.3 158.3 122 156 Z',
      'rotator-cuff': 'M137 188 C143.8 184.3 156.2 179.7 162 180 C167.8 180.3 169.8 184.2 172 190 C174.2 195.8 175.3 208.5 175 215 C174.7 221.5 174.2 226.3 170 229 C165.8 231.7 156.7 230.8 150 231 C143.3 231.2 134.7 232.2 130 230 C125.3 227.8 123.5 222.7 122 218 C120.5 213.3 118.5 207 121 202 C123.5 197 130.2 191.7 137 188 Z',
      'rhomboids': 'M173 188 C174.5 183.8 181.3 182 185 190 C188.7 198 194.8 227.5 195 236 C195.2 244.5 189.2 244.5 186 241 C182.8 237.5 178.2 223.8 176 215 C173.8 206.2 171.5 192.2 173 188 Z',
      'lats': 'M133 231 C136.5 225.8 147.8 229 155 229 C162.2 229 170.5 227.5 176 231 C181.5 234.5 184 243.2 188 250 C192 256.8 197.2 265.7 200 272 C202.8 278.3 206.3 282.5 205 288 C203.7 293.5 196.2 299.3 192 305 C187.8 310.7 183.5 315.3 180 322 C176.5 328.7 174.3 340.3 171 345 C167.7 349.7 163.2 351.7 160 350 C156.8 348.3 154.5 341.7 152 335 C149.5 328.3 147.3 318.3 145 310 C142.7 301.7 139.8 293.3 138 285 C136.2 276.7 134.8 269 134 260 C133.2 251 129.5 236.2 133 231 Z',
      'erectors': 'M206 290 C209 290 208.3 299.7 210 305 C211.7 310.3 215 312.7 216 322 C217 331.3 219.5 354.3 216 361 C212.5 367.7 201.8 362.2 195 362 C188.2 361.8 179.7 361.5 175 360 C170.3 358.5 167.7 355.5 167 353 C166.3 350.5 168.8 350.2 171 345 C173.2 339.8 176.5 328.7 180 322 C183.5 315.3 187.7 310.3 192 305 C196.3 299.7 203 290 206 290 Z',
      'glute-med': 'M148 365 C152.7 358.8 175.7 359.8 178 363 C180.3 366.2 166.7 377.8 162 384 C157.3 390.2 152.3 403.2 150 400 C147.7 396.8 143.3 371.2 148 365 Z',
      'glute-max': 'M150 400 C152.2 391.5 157.3 390 162 384 C166.7 378 170.8 367.3 178 364 C185.2 360.7 199.3 361.3 205 364 C210.7 366.7 210.5 370.7 212 380 C213.5 389.3 213.8 407 214 420 C214.2 433 215.3 450 213 458 C210.7 466 207.2 466 200 468 C192.8 470 177.5 471.3 170 470 C162.5 468.7 158.5 465.8 155 460 C151.5 454.2 149.8 445 149 435 C148.2 425 147.8 408.5 150 400 Z',
      'hams': 'M145 478 C155.8 472.7 194.2 471 205 478 C215.8 485 209.7 504.7 210 520 C210.3 535.3 209 555 207 570 C205 585 205 602.5 198 610 C191 617.5 173.3 616.7 165 615 C156.7 613.3 152 609.2 148 600 C144 590.8 142.3 575 141 560 C139.7 545 139.3 523.7 140 510 C140.7 496.3 134.2 483.3 145 478 Z',
      'gastroc': 'M140 630 C145.5 624.2 156.7 623.3 165 625 C173.3 626.7 185 629.2 190 640 C195 650.8 195.3 675 195 690 C194.7 705 193 720.8 188 730 C183 739.2 173 744.2 165 745 C157 745.8 145.8 742.5 140 735 C134.2 727.5 131.3 712.5 130 700 C128.7 687.5 130.3 671.7 132 660 C133.7 648.3 134.5 635.8 140 630 Z',
      'soleus': 'M141 737 C145.2 734 157.3 747.8 165 747 C172.7 746.2 184.2 728.2 187 732 C189.8 735.8 185.2 760.3 182 770 C178.8 779.7 173.3 786.7 168 790 C162.7 793.3 154.7 794.2 150 790 C145.3 785.8 141.5 773.8 140 765 C138.5 756.2 136.8 740 141 737 Z',
      'tri-long': 'M110 215 C113.8 209.2 124.3 210 128 215 C131.7 220 132 234.2 132 245 C132 255.8 130.8 270.8 128 280 C125.2 289.2 118.8 299.2 115 300 C111.2 300.8 106.7 293.3 105 285 C103.3 276.7 104.2 261.7 105 250 C105.8 238.3 106.2 220.8 110 215 Z',
      'tri-lat': 'M92 216 C96.7 210.2 107.8 209.3 110 215 C112.2 220.7 105.8 238.3 105 250 C104.2 261.7 106.7 276.7 105 285 C103.3 293.3 98.8 299.2 95 300 C91.2 300.8 84.2 298.3 82 290 C79.8 281.7 80.3 262.3 82 250 C83.7 237.7 87.3 221.8 92 216 Z',
      'tri-med': 'M95 301 C98.2 298.5 112.8 298.7 115 301 C117.2 303.3 111.2 312.5 108 315 C104.8 317.5 98.2 318.3 96 316 C93.8 313.7 91.8 303.5 95 301 Z',
      'fa-ext': 'M65 312 C72.5 308.2 95 307.3 100 312 C105 316.7 99.2 329.5 95 340 C90.8 350.5 81.7 363.3 75 375 C68.3 386.7 61.2 404.2 55 410 C48.8 415.8 40.2 416.7 38 410 C35.8 403.3 39.2 382.5 42 370 C44.8 357.5 51.2 344.7 55 335 C58.8 325.3 57.5 315.8 65 312 Z',
      'neck-ext': 'M185 76 C188.7 72 202.8 73.7 206 76 C209.2 78.3 205.2 84.7 204 90 C202.8 95.3 201.3 102.8 199 108 C196.7 113.2 192.5 122.3 190 121 C187.5 119.7 184.8 107.5 184 100 C183.2 92.5 181.3 80 185 76 Z',
    },
  };
  // Haftalık set eşikleri (araştırmalar: kas başına haftada ~10 set ve üstü bol). Tek antrenmanda daha düşük.
  // v53 (kullanıcı isteği, araştırmaya göre): haftada kas başına ~6 set işe yarar, ~10 iyi, 15+ fazladan kazancı az
  const MM_THRESHOLDS = { week: [0, 3, 6, 15], workout: [0, 2, 3, 7] };
  const MM_LEVEL_NAMES = ['Hiç', 'Yetersiz', 'Orta', 'Yeterli', 'Aşırı fazla']; // v52, kullanıcı isteği

  function mirrorPath(d) {
    return d.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (m, x, y) => Math.round((433 - Number(x)) * 10) / 10 + ' ' + y);
  }

  function regionOf(id) { return Muscles.REGIONS.find((r) => r.id === id); }

  function figureSvg(view, byRegion, scale, sel, big) {
    const paths = BODY[view];
    const lvl = (id) => L.muscleLevel(byRegion[id] || 0, MM_THRESHOLDS[scale]);
    const regs = Object.entries(paths).map(([id, d]) => {
      const cls = 'mm-r mm-l' + lvl(id) + (sel === id ? ' sel' : '');
      return '<path class="' + cls + '" data-action="mm-sel" data-r="' + id + '" d="' + d + '"/>' +
        '<path class="' + cls + '" data-action="mm-sel" data-r="' + id + '" d="' + mirrorPath(d) + '"/>';
    }).join('') +
      // v46: seçili kasın çerçevesi ayrı çizilir; dolgu diğerleriyle aynı kalır (karışım modunda beyaz çizgi görünmüyordu)
      // v48: fareyle üstüne gelince beyaz çerçeve (mm-ol, JS ile `hov`); seçili kas vurgu renginde
      Object.entries(paths).map(([id, d]) => '<path class="mm-ol" data-r="' + id + '" d="' + d + '"/><path class="mm-ol" data-r="' + id + '" d="' + mirrorPath(d) + '"/>').join('') +
      (sel && paths[sel] ? '<path class="mm-sel-line" d="' + paths[sel] + '"/><path class="mm-sel-line" d="' + mirrorPath(paths[sel]) + '"/>' : '');
    return '<svg class="mm-fig" viewBox="' + (big ? '-6 0 446 896' : '0 0 434 896') + '" role="img" aria-label="' + (view === 'front' ? 'Önden' : 'Arkadan') + ' kas haritası">' +
      '<image href="img/body-' + view + '.webp?v=' + APP_VERSION + '" x="0" y="0" width="434" height="896"/>' + regs + '</svg>';
  }

  // v44 (kullanıcı isteği): programın kas haritası, plana göre. Her güç günü haftada kaç kez (template.perWeek;
  // girilmemişse son 4 haftadaki sıklık) × planlanan set sayısı. Programı değiştirmeden önce neyin eksik kaldığını gösterir.
  function perWeekOf(t) {
    if (typeof t.perWeek === 'number') return t.perWeek;
    const f = L.templateFrequency(state.workouts, t.id, new Date());
    // v49: hiç yapılmamış gün (yeni kullanıcı) haftada 1 sayılır; yoksa programın haritası bomboş çıkıyordu
    return f || (state.workouts.some((w) => w.templateId === t.id && w.endedAt) ? 0 : 1);
  }

  function programMapCard(big) {
    const days = state.templates.filter((t) => (t.kind === 'strength' || (t.items || []).length));
    if (!days.length) return '';
    const total = days.reduce((n, t) => n + perWeekOf(t), 0);
    const rows = days.map((t) => '<div class="plan-freq"><span>' + esc(t.name) + '</span><div class="stepper-row inline">' +
      '<button class="step" data-action="plan-freq" data-t="' + esc(t.id) + '" data-dir="-1"' + (perWeekOf(t) <= 0 ? ' disabled' : '') + ' aria-label="Bir azalt">−</button>' +
      '<span class="plain-val">' + perWeekOf(t) + '×</span>' +
      '<button class="step" data-action="plan-freq" data-t="' + esc(t.id) + '" data-dir="1"' + (perWeekOf(t) >= 7 ? ' disabled' : '') + ' aria-label="Bir artır">+</button></div></div>').join('');
    const extra = '<p class="muted small">Haftada kaç kez yapıyorsun? Harita bu plana ve günlerdeki set sayılarına göre çizilir.</p>' +
      '<div class="plan-freqs">' + rows + '</div><p class="muted small">Toplam haftada ' + total + ' güç günü' +
      (days.some((t) => typeof t.perWeek !== 'number') ? ' · girilmeyenler son 4 haftandan' : '') + '.</p>';
    return muscleMapCard(L.planWorkouts(state.templates, perWeekOf), 'week', 1, big ? 'Programın, haftalık' : 'Programın kas haritası', extra, { always: true, plan: true, big });
  }

  // workouts: haritaya giren antrenmanlar; scale: 'week' (haftalık ortalamaya göre) | 'workout'; weeks: dönemdeki hafta sayısı
  function muscleMapCard(workouts, scale, weeks, title, extra, opts) {
    const v = L.muscleVolume(workouts, state.exercises, Muscles);
    if (!v.sets && !v.unmapped.length && !(opts && opts.always)) return '';
    const per = {};
    for (const [k, val] of Object.entries(v.byRegion)) per[k] = scale === 'week' ? val / (weeks || 1) : val;
    const sel = ui.mmSel && regionOf(ui.mmSel) ? ui.mmSel : null;
    const one = (x) => L.fmtNum(Math.round(x * 10) / 10);
    const unitNote = scale === 'week' && weeks > 1 ? ' (haftalık ortalama)' : '';
    let detail;
    if (sel) {
      const r = regionOf(sel);
      const c = Object.entries(v.contrib[sel] || {}).sort((a, b) => b[1] - a[1])
        .map(([id, x]) => esc(exercise(id).name) + ' ' + one(scale === 'week' ? x / (weeks || 1) : x)).join(', ');
      detail = '<p class="mm-detail"><b>' + esc(r.name) + '</b> <span class="muted">' + esc(r.tr) + '</span><br>' +
        one(per[sel] || 0) + ' set' + unitNote + ' · ' + MM_LEVEL_NAMES[L.muscleLevel(per[sel] || 0, MM_THRESHOLDS[scale])] +
        (c ? '<br><span class="muted small">' + c + '</span>' : '<br><span class="muted small">Bu bölgeyi çalıştıran hareket yok.</span>') + '</p>';
    } else {
      detail = '<p class="muted small mm-detail">Bir kasa dokun: kaç set aldığını ve hangi hareketlerden geldiğini gösterir.</p>';
    }
    // Eksik kalanlar: hiç ya da az (görünmeyen derin kaslar dahil)
    // Dönemde hiç çalışmayanlar da sayılır; tek antrenmanda yalnızca çalışıp az kalanlar (çekiş gününde göğüs eksik sayılmaz)
    const low = Muscles.REGIONS.filter((r) => L.muscleLevel(per[r.id] || 0, MM_THRESHOLDS[scale]) <= 1 && (scale === 'week' || (per[r.id] || 0) > 0))
      .map((r) => '<button class="mm-chip" data-action="mm-sel" data-r="' + r.id + '">' + esc(r.name) + ' <span class="muted">' + one(per[r.id] || 0) + '</span></button>').join('');
    const legend = '<div class="mm-legend">' + MM_LEVEL_NAMES.map((n, i) => '<span><i class="mm-l' + i + '"></i>' + n + '</span>').join('') + '</div>';
    const th = MM_THRESHOLDS[scale];
    const big = opts && opts.big;
    const colorNote = '<p class="muted small">Renk: ' + (scale === 'week' ? 'haftada' : 'bu antrenmanda') + ' kas başına set (ana kas tam, yardımcı kas payı kadar). ' +
      (opts && opts.plan ? 'Plana göre, haftada. ' : '') + 'Yetersiz &lt;' + L.fmtNum(th[1]) + ', orta ' + L.fmtNum(th[1]) + '–' + L.fmtNum(th[2]) + ', yeterli ' + L.fmtNum(th[2]) + '–' + L.fmtNum(th[3]) + ', aşırı fazla ' + L.fmtNum(th[3]) + '+.' +
      (scale === 'week' ? ' <br>Neden: araştırmalara göre kas başına haftada ~6 set işe yarar, ~10 set iyi bir hacim; 15 setin üstünde her ek set çok az kazandırır ama yorgunluğu artırır. Her kası yeterli seviyede tutmak, birkaçını aşırıya itmekten daha verimli.' : '') + '</p>';
    const lowHtml = (low ? '<p class="small mm-low-label">' + (scale === 'week' ? 'Eksik kalanlar' : 'Bu antrenmanda az çalışanlar') + '</p><div class="mm-low">' + low + '</div>' : '') +
      (v.unmapped.length ? '<p class="muted small">Haritada yok: ' + v.unmapped.map((id) => esc(exercise(id).name)).join(', ') +
        '. Hareketin ayarlarından "Kas haritası" seç.</p>' : '');
    if (big) {
      // v46 (kullanıcı isteği): Görünüm sekmesi; önden üstte, arkadan altta, büyük. Seçili kasın bilgisi ve renkler üstte sabit kalır.
      return '<section class="card mm-card">' + (title ? '<p class="section-label">' + esc(title) + '</p>' : '') + tip('muscle-map') + (extra || '') + '</section>' +
        '<div class="mm-sticky">' + detail + legend + '</div>' +
        '<div class="mm-big"><p class="section-label">Önden</p>' + figureSvg('front', per, scale, sel, true) +
        '<p class="section-label">Arkadan</p>' + figureSvg('back', per, scale, sel, true) + '</div>' +
        '<section class="card">' + colorNote + lowHtml + '</section>';
    }
    return '<section class="card mm-card"><p class="section-label">' + esc(title) + '</p>' + tip('muscle-map') + (extra || '') + detail +
      '<div class="mm-figs">' + figureSvg('front', per, scale, sel) + figureSvg('back', per, scale, sel) + '</div>' +
      '<div class="mm-caption muted small"><span>Önden</span><span>Arkadan</span></div>' + legend + colorNote + lowHtml +
      '</section>';
  }

  // ---------- Hareket sayfası: gelişim grafiği, rekorlar, son antrenmanlar ----------

  function renderExercisePage() {
    const e = exercise(ui.exerciseId);
    const h = L.exerciseHistory(state, e.id);
    const isReps = h.metric !== 'e1rm';   // tekrar ya da süre: güç puanı yok, değer doğrudan
    const one = (v) => L.fmtNum(Math.round(v * 10) / 10);
    const unit = metricUnit(h.metric, e);
    const r = L.repRange(e);
    const header = '<header class="top"><button class="icon-btn" data-action="ex-back" aria-label="Geri">‹</button>' +
      '<div class="center"><h2>' + esc(exercise(L.machinePrimary(state.exercises, e.id)).name) + maxBadge(e.id) + '</h2><p class="muted small">' +
      (e.type === 'timed' ? 'Süreli · her seferinde +' + L.timeStepOf(e) + ' sn' : isReps ? 'Vücut ağırlığı · tekrar' : 'Tekrar aralığı ' + r.min + '–' + r.max) + '</p></div>' +
      '<button class="icon-btn" data-action="edit-exercise" data-id="' + esc(e.id) + '" aria-label="Hareket ayarları">⚙︎</button></header>' +
      // Makineler (v30): her makinenin grafiği ve rekoru ayrı
      (L.hasMachines(state.exercises, e.id)
        ? '<div class="chips-row machine-tabs">' + L.machineIds(state.exercises, e.id, true).map((id) =>
          '<button class="chip-tab' + (id === e.id ? ' on' : '') + '" data-action="ex-machine" data-id="' + esc(id) + '">' +
          esc(L.machineName(state.exercises, id)) + (unitOf(exercise(id)) === 'lb' ? ' (lb)' : '') + '</button>').join('') + '</div>'
        : '');
    if (!h.sessions.length) {
      const inProgress = (activeWorkout() || { exercises: [] }).exercises.some((x) => x.exerciseId === e.id && x.sets.length);
      return header + '<section class="card"><p class="section-label">' + metricName(h.metric) + '</p>' +
        chartPlaceholder('Henüz kayıt yok.', inProgress
          ? 'Bu antrenmanı bitirince ilk kaydın burada görünür. Grafik ikinci antrenmandan sonra çizilir.'
          : 'Bu hareketle ilk antrenmanını bitirince kaydın burada görünür. Grafik ikinci antrenmandan sonra çizilir.') + '</section>';
    }
    const best = h.bestSession;
    const tile = (big, small, sub) => '<div class="tile"><b>' + big + '</b><span>' + small + '</span>' + (sub ? '<em>' + sub + '</em>' : '') + '</div>';
    const tiles = '<div class="tiles">' +
      tile(esc(L.formatSet(h.type, best.best)), 'en iyi setin', esc(L.dateTr(best.date, { noYear: true }))) +
      tile(h.sessions.length, 'antrenman', h.prCount ? h.prCount + ' kez rekor kırıldı' : 'henüz rekor yok') +
      '</div>';

    const recent = h.sessions.slice().reverse().slice(0, 12).map((x) =>
      '<button class="hist-card" data-action="open-workout" data-id="' + esc(x.workoutId) + '">' +
      '<span class="hist-top"><b>' + esc(L.dateTr(x.date, { noYear: true })) + ' <span class="muted small">' + esc(x.workoutName || '') + '</span></b>' +
      '<span class="small">' + (x.isPR ? PR_BADGE + ' ' : '') + 'en iyi ' + esc(L.formatSet(h.type, x.best)) + '</span></span>' +
      '<span class="muted small">' + x.sets.map((st) => (st.isWarmup ? 'Is ' : '') + L.formatSetFull(h.type, st)).map(esc).join(' · ') + '</span></button>').join('');

    return header +
      '<section class="card">' + renderChart(h, isReps, unit) + '</section>' +
      tiles +
      '<p class="section-label">Son antrenmanlar</p>' + recent;
  }

  // Grafik çizilemediğinde (0–1 kayıt) grafiğin yerinde duran açıklama kutusu
  function chartPlaceholder(title, text) {
    return '<div class="chart-empty"><span class="chart-empty-icon" aria-hidden="true">📈</span>' +
      '<p><b>' + esc(title) + '</b></p><p class="muted small">' + esc(text) + '</p></div>';
  }

  // Sade çizgi grafik: her antrenmanın en iyi seti tek sayıya çevrilir (kg: güç puanı = tahmini 1RM, vücut ağırlığı: tekrar).
  // Üstte tek cümlelik özet; çizgide yalnızca rekorlar işaretli; dokunulan antrenman altta yazılır.
  function renderChart(h, isReps, unit) {
    const pts = h.sessions;
    const one = (v) => L.fmtNum(Math.round(v * 10) / 10);
    const day = (iso) => L.dateTr(iso, { noYear: true });
    const name = metricName(h.metric);
    const help = isReps ? '' : '<p class="muted small chart-help">Güç puanı, en iyi setinin ağırlığını ve tekrarını tek sayıda birleştirir. ' +
      'Çizgi yukarı gidiyorsa güçleniyorsun.</p>';
    if (pts.length < 2) {
      return '<p class="section-label">' + name + '</p>' + chartPlaceholder(
        'Grafik ikinci antrenmandan sonra çizilir.',
        'Şimdilik 1 kayıt var: ' + day(pts[0].date) + ' · en iyi set ' + L.formatSet(h.type, pts[0].best) + '. ' +
        'Bu hareketi bir kez daha yapınca gelişim çizgin burada başlar.');
    }
    const first = pts[0], last = pts[pts.length - 1];
    const diff = last.score - first.score;
    const change = isReps
      ? (diff > 0 ? '+' : '') + one(diff) + unit
      : (h.changePct > 0 ? '+' : '') + L.fmtNum(h.changePct) + '%';
    const head = '<p class="section-label">' + name + '</p>' +
      '<p class="chart-head"><span class="muted">' + one(first.score) + ' → </span><b>' + one(last.score) + unit + '</b> ' +
      '<span class="prog-pct ' + (diff > 0 ? 'up' : diff < 0 ? 'down' : 'same') + '">' + change + '</span></p>' +
      '<p class="muted small">' + esc(day(first.date)) + ' – ' + esc(day(last.date)) + ' · ' + pts.length + ' antrenman</p>';

    const sel = ui.chartSel !== null && ui.chartSel < pts.length ? ui.chartSel : null;
    const W = 340, H = 150, padL = 30, padR = 10, padT = 12, padB = 22;
    const ys = pts.map((x) => x.score);
    let lo = Math.min(...ys), hi = Math.max(...ys);
    if (hi - lo < 2) { const m = (hi + lo) / 2; lo = m - 1; hi = m + 1; }
    const t0 = new Date(first.date).getTime(), t1 = new Date(last.date).getTime();
    const X = (x) => padL + ((new Date(x.date).getTime() - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
    const Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
    const grid = [lo, hi].map((v) => {
      const y = Y(v).toFixed(1);
      return '<line class="grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="axis" x="' + (padL - 6) + '" y="' + y + '" dy="0.35em" text-anchor="end">' + Math.round(v) + '</text>';
    }).join('');
    const line = '<polyline class="series" points="' + pts.map((x) => X(x).toFixed(1) + ',' + Y(x.score).toFixed(1)).join(' ') + '"/>';
    const dots = pts.map((x, i) => (x.isPR || i === sel || i === pts.length - 1)
      ? '<circle class="dot-pt' + (x.isPR ? ' pr' : '') + (i === sel ? ' sel' : '') + '" cx="' + X(x).toFixed(1) +
        '" cy="' + Y(x.score).toFixed(1) + '" r="' + (i === sel ? 7 : 5) + '"/>' : '').join('');
    const xs = pts.map(X);
    const hits = pts.map((x, i) => {
      const a = i === 0 ? 0 : (xs[i - 1] + xs[i]) / 2;
      const b = i === pts.length - 1 ? W : (xs[i] + xs[i + 1]) / 2;
      return '<rect class="hit" data-action="chart-pt" data-i="' + i + '" x="' + a.toFixed(1) + '" y="0" width="' + Math.max(1, b - a).toFixed(1) + '" height="' + H + '"/>';
    }).join('');
    const dates = '<text class="axis" x="' + padL + '" y="' + (H - 4) + '">' + esc(day(first.date)) + '</text>' +
      '<text class="axis" x="' + (W - padR) + '" y="' + (H - 4) + '" text-anchor="end">' + esc(day(last.date)) + '</text>';
    const p = sel === null ? null : pts[sel];
    const readout = p
      ? '<p class="small chart-read">' + (p.isPR ? PR_BADGE + ' ' : '') + '<b>' + esc(day(p.date)) + ':</b> en iyi set ' + esc(L.formatSet(h.type, p.best)) +
        (isReps ? '' : ' <span class="muted">(güç puanı ' + one(p.score) + ')</span>') + '</p>'
      : '<p class="muted small chart-read"><i class="lg-dot pr"></i> rekor kırdığın antrenmanlar · bir güne dokun, o günün setini gör</p>';
    return head +
      '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(name + ': ' + one(first.score) + ' → ' + one(last.score)) + '">' +
      grid + line + dots + dates + hits + '</svg>' + readout + help;
  }

  function cardioName(type) {
    return (Seed.CARDIO_TYPES.find((x) => x.id === type) || { name: type }).name;
  }

  // Makine ayarları metni: "hız 7 km/s · eğim 5%"
  function cardioSettingsText(c) {
    const def = Seed.CARDIO_TYPES.find((x) => x.id === c.type) || { fields: [] };
    const st = c.settings || {};
    const list = def.fields.filter((k) => st[k] !== undefined && st[k] !== null).map((k) => {
      const f = Seed.CARDIO_FIELDS[k];
      return f.label.toLocaleLowerCase('tr') + ' ' + L.fmtNum(st[k]) + (f.unit === '%' ? '%' : f.unit ? ' ' + f.unit : '');
    });
    if (!list.length && c.difficulty) list.push('zorluk ' + c.difficulty + '/10');
    return list;
  }

  function kcalText(c) {
    return c.calories > 0 ? (c.caloriesEstimated ? '~' : '') + c.calories + ' kcal' + (c.caloriesEstimated ? ' (tahmini)' : '') : '';
  }

  // readonly: Geçmiş detayında (düzenleme modu dışında) dokunulamaz satır
  // v59: günün sabit kardiyosu, antrenmanda henüz kaydedilmemiş satır (dokununca değerleri hazır panel açılır)
  function planCardioRow(p, pi) {
    const extra = cardioSettingsText(p).join(' · ');
    return '<button class="row-btn plan-row" data-action="plan-cardio" data-p="' + pi + '"><span class="plan-tag">planlı</span> ' +
      (p.warmup ? '<span class="warm-tag">ısınma</span> ' : '') + '<b>' + esc(cardioName(p.type)) + '</b> ' + p.minutes + ' dk' +
      (extra ? ' <span class="muted">· ' + esc(extra) + '</span>' : '') + '<span class="plan-go">Kaydet ›</span></button>';
  }

  function cardioRow(c, i, workoutId, readonly) {
    const extra = [c.distanceKm ? L.fmtNum(c.distanceKm) + ' km' : '', kcalText(c)]
      .concat(cardioSettingsText(c)).filter(Boolean).join(' · ');
    const missing = c.calories > 0 ? '' : ' <span class="kcal-missing">kalori yok</span>';
    const inner = (c.warmup ? '<span class="warm-tag">ısınma</span> ' : '') + '<b>' + esc(cardioName(c.type)) + '</b> ' + c.minutes + ' dk' + (extra ? ' <span class="muted">· ' + esc(extra) + '</span>' : '') + missing;
    if (readonly) return '<div class="row-btn static">' + inner + '</div>';
    return '<button class="row-btn" data-action="edit-cardio" data-i="' + i + '"' + (workoutId ? ' data-w="' + esc(workoutId) + '"' : '') + '>' + inner + '</button>';
  }

  // Kardiyo panelindeki değerlerden kalori tahmini (bu kayıt hariç tüm kardiyo geçmişi)
  function cardioFormEntry(f) {
    const type = f.get('type') || 'other';
    const def = Seed.CARDIO_TYPES.find((t) => t.id === type) || { fields: [] };
    const settings = {};
    for (const k of def.fields) {
      const v = L.parseNum(f.get(type + '.' + k) || '');
      if (v !== null && v >= 0) settings[k] = v;
    }
    return { type, minutes: parseInt(f.get('minutes'), 10) || 0, settings };
  }

  function estimateFromForm(f) {
    const w = sheetWorkout();
    const editing = ui.sheet && ui.sheet.i !== undefined ? w.cardio[ui.sheet.i] : null;
    const past = state.workouts.flatMap((x) => x.cardio || []).filter((c) => c !== editing);
    const kg = w.bodyWeight > 0 ? w.bodyWeight : L.bodyWeightAt(state.workouts, w.startedAt);
    return L.estimateCardioCalories(cardioFormEntry(f), past, kg, state.settings.profile || {});
  }

  function estimateSource(est) {
    return est.source === 'history' ? 'bu makinedeki benzer ' + est.basedOn + ' kaydına göre' : 'genel formülle (kilona göre)';
  }

  // ---------- Ana ekrana ekleme rehberi (v21) ----------

  function installInfo() {
    const ua = navigator.userAgent || '';
    const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const android = /Android/.test(ua);
    // Instagram, WhatsApp, Facebook vb. uygulama içi tarayıcılar ana ekrana ekleyemez
    const inApp = /FBAN|FBAV|Instagram|WhatsApp|Line\/|Twitter|LinkedInApp|GSA\//.test(ua);
    return { standalone, ios, android, inApp, platform: ios ? 'ios' : android ? 'android' : 'desktop' };
  }

  // compact: karşılama ekranı (kısa), değilse Ayarlar (tüm platformlar)
  function installBox(compact) {
    const info = installInfo();
    if (info.standalone) return '';
    const step = (n, html) => '<li><span class="ins-n">' + n + '</span><span>' + html + '</span></li>';
    const iosSteps = '<ol class="ins-steps">' +
      step(1, 'Bu sayfayı <b>Safari</b>\'de aç.') +
      step(2, 'Alttaki <b>•••</b> (ya da <b>Paylaş</b> ⬆︎) butonuna dokun, sonra <b>Paylaş</b>.') +
      step(3, 'Listeyi kaydır, <b>Ana Ekrana Ekle</b>\'yi seç.') +
      step(4, '<b>Web Uygulaması Olarak Aç</b> açık kalsın, <b>Ekle</b>\'ye dokun.') +
      step(5, '<b>Bu Safari sayfasını kapat</b>, uygulamayı ana ekrandaki <b>Progressive</b> simgesinden aç. Kuruluma orada devam et.') + '</ol>';
    const androidSteps = '<ol class="ins-steps">' +
      step(1, 'Bu sayfayı <b>Chrome</b>\'da aç.') +
      step(2, 'Sağ üstteki <b>⋮</b> menüsüne dokun.') +
      step(3, '<b>Ana ekrana ekle</b> ya da <b>Uygulamayı yükle</b>\'yi seç, onayla.') +
      step(4, 'Bu sekmeyi kapat, uygulamayı ana ekrandaki <b>Progressive</b> simgesinden aç.') + '</ol>';
    const warnInApp = info.inApp
      ? '<p class="ins-warn">Bu sayfa bir uygulamanın içinden (WhatsApp, Instagram…) açılmış. Önce ⋯ menüsünden <b>' +
        (info.ios ? 'Safari' : 'tarayıcıda') + '\'de aç</b>, sonra ekle.</p>' : '';
    // Neden önemli: kayıtlar yalnızca bu cihazda tutulduğu için nereden açıldığı veriyi etkiler
    const why = (items) => '<details class="ins-why"><summary class="ins-why-title">Neden önemli?</summary><ul>' + items.map((x) => '<li>' + x + '</li>').join('') + '</ul></details>';
    const whyIos = why([
      '<b>Kayıtların silinmesin:</b> Safari, bir süre (yaklaşık 7 gün) açmadığın sitelerin kayıtlarını kendiliğinden silebilir. Ana ekrandaki uygulamada bu olmaz.',
      '<b>Kayıtlar taşınmaz:</b> Safari\'de girdiğin antrenmanlar ana ekran uygulamasına geçmez; ikisi ayrı yer kullanır. Önce ekle, sonra uygulamayı simgeden açıp başla.',
      'Tam ekran açılır, salonda internet olmasa da çalışır.',
    ]);
    const whyOther = why([
      'Tek dokunuşla, tam ekran açılır; salonda internet olmasa da çalışır.',
      '<b>Eklemeden de kullanabilirsin:</b> Android\'de Chrome\'da girdiğin kayıtlar, uygulamayı sonradan eklesen de durur.',
      'Kayıtların bu telefonda durur; Chrome\'da site verilerini temizlersen silinebilir. Ara ara Ayarlar → Yedek al.',
    ]);
    const warnData = info.ios ? whyIos : info.android ? whyOther : '';
    let body;
    if (info.ios) body = iosSteps;
    else if (info.android) body = androidSteps;
    else body = compact ? '<p class="small">Telefonunda bu sayfayı aç: iPhone\'da Safari → Paylaş → <b>Ana Ekrana Ekle</b>, Android\'de Chrome → ⋮ → <b>Ana ekrana ekle</b>.</p>'
      : '<p class="small"><b>iPhone</b></p>' + iosSteps + whyIos + '<p class="small"><b>Android</b></p>' + androidSteps;
    return '<div class="install-box"><p class="ins-title">📲 ' + (compact ? 'Önce telefonuna uygulama gibi ekle' : 'Telefonda ana ekrana ekle') + '</p>' +
      '<p class="muted small">Tam ekran açılır, internetsiz de çalışır.</p>' + warnInApp + body + warnData + '</div>';
  }

  // ---------- İpuçları (v26) ----------
  // Bilgi, kişi o ekrana/özelliğe ilk geldiğinde tek seferlik küçük kartla verilir ("Anladım" → bir daha çıkmaz).
  // settings.tipsSeen = { id: true }; _existing: true → bu özellikten önce kullananlar (hepsi görülmüş sayılır).
  const TIPS = {
    home: 'Bir güne dokun, antrenman başlasın. Günlerini ve hareketlerini sağ üstteki ⚙︎ Ayarlar\'dan değiştirirsin.',
    'set-log': '−/+ ile ayarla ya da kutuya yazarak gir, sonra Seti kaydet. −/+ adımını hareketin ⋯ menüsü → Ayarlar\'dan değiştirebilirsin.',
    target: '🎯 Bugünkü hedefin: geçen seferinden biraz fazlası. Değerler buna göre hazır gelir; yapamazsan değiştirip kaydet.',
    warmup: 'Isınma setini "Isınma" ile işaretle; ilerleme ve rekor hesabına girmez. Önerilen ağırlık ve tekrarı ⚙︎ Ayarlar → Isınma seti\'nden değiştirebilirsin.',
    'plan-cardio': 'Sabit kardiyo: bu gün her açıldığında makine, süre ve ayarlar hazır gelir. Antrenmanda "planlı" satıra dokunup kalorini girer, kaydedersin.',
    rest: 'Set kaydedince dinlenme sayacı kendiliğinden başlar, süre dolunca ses ve titreşimle haber verir. −15/+15 ile ayarla; süreyi, sesi ya da sayacı tamamen kapatmayı ⚙︎ Ayarlar → Dinlenme sayacı\'ndan seçersin.',
    'add-exercise': 'Hareket eklerken bu güne kalıcı eklemek isteyip istemediğin sorulur. Çıkardığın ya da taşıdığın hareketler sadece bu antrenmana aittir.',
    cardio: 'Makinedeki kaloriyi girersen haftalık kalori özetin doğru olur. Göremediysen "Kaloriyi tahmin et".',
    summary: 'Bir hareketin adına dokunursan o hareketin grafiğini ve rekorlarını görürsün.',
    history: 'Bir antrenmana dokun, detayını gör. Değiştirmek için içindeki ✎ Antrenmanı düzenle.',
    overview: 'Hafta / ay arasında geç, ‹ › ile önceki dönemlere bak. Kalori kutusuna ve hareketlere dokununca grafik açılır.',
    exercise: 'Grafikte bir güne dokun, o günün setini gör. ⚙︎ ile tekrar aralığını ve ağırlık adımını değiştir.',
    settings: 'Günlerini burada kalıcı olarak düzenlersin: hareket ekle, çıkar, sırala. Antrenman sırasında yaptığın değişiklikler sadece o güne aittir.',
    kcal: 'Ağırlık kalorisi yaptığın set sayısından tahmin edilir; kardiyo kalorisi girdiğin değerdir.',
    machines: 'Bu hareketin birden çok makinesi var. Kullandığın makineyi seç: geçen sefer, hedef, rekor ve birim o makineye göre gelir. Set girdikten sonra başka makineye geçersen ona ayrı kart açılır.',
    'machine-add': 'Salonda bu hareket için başka bir makine de kullanıyorsan (farklı ağırlık adımı ya da lb) "+ Makine ekle". Her makinenin hedefi ve rekoru ayrı tutulur.',
    // v27: daha fazla özellik tanıtımı (her biri ilgili yer ilk görüldüğünde, ekranda tek ipucu)
    'warmup-walk': 'Antrenman öncesi yürüyüşünü buradan gir. Antrenmanın içinde ayrıca görünür, kalorisi antrenmana eklenir; kardiyoya sayılıp sayılmayacağını ⚙︎ Ayarlar\'dan seçersin.',
    best: '🏆 Rekorun: bu hareketteki tüm zamanların en iyi setin ve ne zaman yaptığın. Hedef ise geçen seferine göre çıkar.',
    'edit-set': 'Kaydettiğin bir sete dokunarak düzeltebilir ya da silebilirsin.',
    record: '🏆 işareti kişisel rekor: o set bu hareketteki tüm zamanların en iyisi.',
    drop: 'Setin hemen ardından ağırlığı düşürüp devam ettiysen kaydetmeden önce "+ Drop set", zorlanarak yaptığın yarım tekrarlar için "+ Yarım tekrar" (her dokunuş +1). Seti kaydedince onunla kaydedilir; set sayısına ve rekora girmez.',
    'rep-range': 'Hareketlerin çoğu için genel tekrar aralığını buradan seç. Bir hareket farklı olsun istersen o hareketin ayarlarından aralığını değiştir; o hareket genel değişince etkilenmez.',
    'muscle-map': 'Kas haritası: hangi kasın kaç set aldığını gösterir. Renksiz hiç, mavi yetersiz, mor orta, turuncu yeterli, kırmızı aşırı fazla. Kasa dokununca hangi hareketlerden geldiği çıkar.',
    'moves': 'Hareket kataloğu: her hareketin hangi kasları ne kadar çalıştırdığı. Bir harekete dokun, kasları figürün üstünde gör.',
    'mv-catalog': 'Adı yazmaya başla, altta katalogdan öneriler çıkar. Birini seçersen kas haritası doğru eşleşir. Listede yoksa kendi adını yaz ve hangi harekete benzediğini seç.',
    'step-check': 'Ağırlık adımı doğru olsun: ısınma, hafif ağırlık ve −/+ önerileri buna göre hesaplanır. Altındaki örnek son setine göre ne önerileceğini gösterir.',
    backoff: 'Üst setten sonraki setler düşüş seti: hedef yok, amaç hacim. Set düzenini ⚙︎ Ayarlar → Set düzeni ve hedef\'ten değiştirebilirsin.',
    stopwatch: 'Başlat\'a bas, bitince "Seti kaydet": ölçülen süre otomatik yazılır. Hedef her sette geçen seferden biraz fazlası.',
    menu: 'Hareketin ⋯ menüsünden grafiğini açar, sırasını değiştirir, bu antrenmandan çıkarır ya da tekrar aralığını ve ağırlık adımını değiştirirsin.',
    editing: 'Düzenleme modundasın: değişiklikler "Kaydet" ile kaydedilir. Kaydetmeden çıkarsan hepsi geri alınır; tarih değişmez.',
    detail: 'Geçmiş antrenmanlar salt okunur. Unuttuğun bir hareketi ya da kardiyoyu eklemek için ✎ Antrenmanı düzenle.',
    finish: 'Bitirince rekorların ve geçen seferden iyi olan hareketlerin burada listelenir.',
    'hist-tabs': 'Üstteki sekmelerle yalnızca bir günün (ör. Push) antrenmanlarını listeleyebilirsin.',
    'ov-tabs': 'Üstte bir gün seçersen (ör. Push) karşılaştırma da o günün önceki dönemiyle yapılır.',
    progress: 'Hareket ilerlemesi: bu dönemdeki antrenmanlarının ortalama güç puanı, önceki dönemle karşılaştırılır.',
    e1rm: 'Güç puanı = tahmini 1 tekrar maksimumu. Ağırlık ve tekrarı tek sayıda birleştirir; böylece 80×8 ile 85×6 kıyaslanabilir.',
    backup: 'Veriler yalnızca bu telefonda durur. Ara ara "Yedek al" ile dosya olarak sakla (iPhone\'da iCloud Drive\'a).',
    'target-mode': 'Set düzeni: üst set (ilk set en ağır, sonra düşüş), düz setler (hepsi aynı ağırlık, hedef her sette) ya da piramit (hedef son setlerde). Hedefler seçtiğin düzene göre çıkar.',
    'cardio-memory': 'Makine ayarların (hız, eğim, seviye) bir dahaki sefere hazır gelir; birden çok makine girersen toplamı altta görürsün.',
    // v38: planlanan set sayısı
    'day-sets': 'Bir hareketin yanındaki "3 set" kutusuna dokunarak o gündeki planlanan set sayısını kalıcı değiştirebilirsin.',
    'plan-sets': 'Planlanan seti −/+ ile bugün için değiştir. Kapatınca bu günde kalıcı olsun mu diye sorulur.',
    'kcal-goal': 'Haftalık kalori ve kardiyo hedefini ⚙︎ Ayarlar\'dan değiştirebilirsin; aylık görünümde gün sayısına göre ölçeklenir.',
  };
  // v26'da var olan ipuçları: v26'dan önceki kullanıcılar bunları görmüş sayılır (_existing). Sonradan eklenenler herkese bir kez çıkar.
  const TIPS_V26 = ['home', 'set-log', 'target', 'warmup', 'add-exercise', 'cardio', 'summary', 'history', 'overview', 'exercise', 'settings', 'kcal'];

  function tipSeen(id) {
    const seen = state.settings.tipsSeen || {};
    return !!(seen[id] || (seen._existing && TIPS_V26.includes(id)));
  }

  // Bir ekranda (ve bir panelde) tek ipucu: render() ve renderSheet() başında sıfırlanır
  let tipShown = false;

  // Sıradaki ilk görülmemiş ipucu (boş/false id'ler atlanır)
  function tip(...ids) {
    if (tipShown) return '';
    const id = ids.find((x) => x && TIPS[x] && !tipSeen(x));
    if (!id) return '';
    tipShown = true;
    return '<div class="tip" role="note"><span class="tip-ic" aria-hidden="true">💡</span><span class="tip-text">' + esc(TIPS[id]) + '</span>' +
      '<button type="button" class="tip-ok" data-action="tip-ok" data-id="' + id + '">Anladım</button></div>';
  }

  // Ekran ipucu: başlığın hemen altına
  function withScreenTip(html, ids) {
    const t = tip(...ids);
    if (!t) return html;
    const i = html.indexOf('</header>');
    return i === -1 ? t + html : html.slice(0, i + 9) + t + html.slice(i + 9);
  }

  // ---------- Sürüm notu (v21) ----------
  // Yeni sürüm gelince açılışta bir kez "Neler yeni" paneli (settings.lastSeenVersion)

  function checkWhatsNew() {
    if (!state.onboarded) return;
    const seen = state.settings.lastSeenVersion;
    if (seen >= APP_VERSION) return;
    const list = L.changesSince(Seed.CHANGELOG, seen, APP_VERSION, 4);
    // v29: "görüldü" yalnızca "Anladım"a basınca kaydedilir. Yeni sürüm yüklenince sayfa bir kez kendiliğinden
    // yenilenebiliyor (service worker); panel o yenilemede kaybolursa bir sonraki açılışta yine çıkar.
    if (list.length) openSheet({ type: 'whatsnew', list });
    else { state.settings.lastSeenVersion = APP_VERSION; persist(); }
  }

  function sheetWhatsNew(s) {
    return '<h3>Yeni sürüm · ' + APP_VERSION + '</h3><p class="muted small">Uygulama güncellendi. Neler değişti:</p>' +
      s.list.map((c) => '<div class="wn-block"><p class="section-label">Sürüm ' + c.v + '</p><ul class="wn-list">' +
        c.items.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></div>').join('') +
      '<div class="sheet-actions"><button class="primary wide" data-action="whatsnew-ok">Anladım</button></div>';
  }

  // ---------- İlk kurulum (v19) ----------
  // Yeni kullanıcı: tanıtım → program seçimi → isteğe bağlı profil. Kurulum bitince ana ekran.

  // Adımlar: ana ekrandan açılmışsa "ekle" sayfası atlanır
  function welcomeSteps() {
    return installInfo().standalone ? ['intro', 'program', 'profile'] : ['intro', 'install', 'program', 'profile'];
  }

  function renderWelcome() {
    const steps = welcomeSteps();
    ui.welcomeStep = Math.min(Math.max(1, ui.welcomeStep), steps.length);
    const n = ui.welcomeStep;
    const step = steps[n - 1];
    const dots = '<div class="wl-dots" aria-label="Adım ' + n + ' / ' + steps.length + '">' + steps.map((_, i) =>
      '<i class="' + (i + 1 === n ? 'on' : i + 1 < n ? 'done' : '') + '"></i>').join('') + '</div>';
    if (step === 'intro') {
      const point = (n, text) => '<li><span class="wl-ic" aria-hidden="true">' + n + '</span><span><b>' + text + '</b></span></li>';
      return '<div class="welcome">' + dots +
        '<h1>Progressive</h1><p class="wl-lead">Her antrenmanda biraz daha ileri git.</p>' +
        '<ul class="wl-points">' +
        point('1', 'Günü seç, başlat') +
        point('2', 'Her seti tek dokunuşla kaydet') +
        point('3', 'İlerlemeni gör') +
        '</ul>' +
        (steps.includes('install') ? '<p class="muted small wl-note">📲 Sonraki adımda telefonuna nasıl ekleyeceğini göstereceğiz.</p>' : '') +
        '<button class="primary wide" data-action="wl-next">Başla</button>' +
        '<label class="text-btn file-btn wl-restore">Yedeğim var, geri yükle<input type="file" accept="application/json,.json" data-action="import" hidden></label>' +
        '<p class="muted small center-text">sürüm ' + APP_VERSION + '</p></div>';
    }
    if (step === 'install') {
      const info = installInfo();
      const phone = info.ios || info.android;
      return '<div class="welcome">' + dots +
        '<h2>Telefonuna ekle</h2>' +
        (phone ? '' : '<p class="muted">Telefonda kullanacaksan bu adımları telefonunda yap.</p>') +
        installBox(false) +
        // Her telefonda aynı: zaten eklediyse atlar, eklemeden de devam edebilir
        '<div class="wl-actions"><button class="ghost-btn" data-action="wl-back">Geri</button>' +
        '<button class="primary" data-action="wl-next">' + (phone ? 'Zaten ekledim' : 'Devam') + '</button></div>' +
        (phone ? '<button class="text-btn" data-action="wl-next">Eklemeden devam et</button>' +
          (info.ios ? '<p class="muted small center-text">Eklemeden devam edersen kayıtların Safari\'de kalır ve silinebilir.</p>' : '') : '') +
        '</div>';
    }
    if (step === 'program') {
      const cards = Seed.PROGRAMS.map((p) => {
        const on = ui.welcomeProgram === p.id;
        const days = p.templates.map((t) => '<span class="wl-day"><b>' + esc(t.name) + '</b> ' +
          esc(t.items.map((it) => (Store.catalogExercise(it.exerciseId) || { name: it.exerciseId }).name).join(', ')) + '</span>').join('');
        return '<button class="mode-opt wl-prog' + (on ? ' on' : '') + '" data-action="wl-program" data-id="' + p.id + '" role="radio" aria-checked="' + on + '">' +
          '<span class="mode-radio" aria-hidden="true"></span><span class="mode-text"><b>' + esc(p.name) + '</b>' +
          '<span class="muted small">' + esc(p.desc) + '</span>' + (on && days ? '<span class="wl-days small">' + days + '</span>' : '') + '</span></button>';
      }).join('');
      return '<div class="welcome">' + dots +
        '<h2>Programını seç</h2><p class="muted">Sonra istediğin gibi değiştirebilirsin.</p>' +
        '<div class="mode-list" role="radiogroup">' + cards + '</div>' +
        '<p class="muted small wl-note">Her programda ayrıca "Sadece kardiyo" günü var.</p>' +
        '<div class="wl-actions"><button class="ghost-btn" data-action="wl-back">Geri</button>' +
        '<button class="primary" data-action="wl-next">Devam</button></div></div>';
    }
    const p = state.settings.profile || {};
    return '<div class="welcome">' + dots +
      '<h2>Biraz seni tanıyalım</h2><p class="muted">İsteğe bağlı. Kalori tahminini daha isabetli yapar; kilo, antrenman başında sorulur.</p>' +
      '<form data-form="welcome-profile">' +
      '<div class="two-col"><label class="field">Boy (cm)<input name="heightCm" inputmode="numeric" value="' + (p.heightCm || '') + '" placeholder="ör. 180"></label>' +
      '<label class="field">Yaş<input name="age" inputmode="numeric" value="' + (p.age || '') + '" placeholder="ör. 28"></label></div>' +
      '<div class="field">Cinsiyet<div class="chips">' + [['m', 'Erkek'], ['f', 'Kadın']].map(([v, n]) =>
        '<label class="chip-radio"><input type="radio" name="sex" value="' + v + '"' + (p.sex === v ? ' checked' : '') + '><span>' + n + '</span></label>').join('') + '</div></div>' +
      '<div class="wl-actions"><button type="button" class="ghost-btn" data-action="wl-back">Geri</button>' +
      '<button type="submit" class="primary">Bitir</button></div>' +
      '<button type="button" class="text-btn" data-action="wl-finish">Şimdilik atla</button></form></div>';
  }

  function finishWelcome() {
    Store.applyProgram(state, ui.welcomeProgram);
    state.settings.lastSeenVersion = APP_VERSION;   // yeni kullanıcıya "Neler yeni" gösterme
    state.settings.tipsSeen = {};                   // yeni kullanıcı ipuçlarını görür
    persist();
    ui.view = 'home';
    ui.welcomeStep = 1;
    render();
    window.scrollTo(0, 0);
    toast(ui.welcomeProgram === 'custom' ? 'Hazır! Ayarlar\'dan ilk gününü ekle' : 'Hazır! İlk antrenmanını başlat');
  }

  // ---------- Kalori ----------

  // Ayarlar: kalori tahmini için profil (hepsi isteğe bağlı; kilo antrenman başında girilen değerden)
  function profileSection() {
    const p = state.settings.profile || {};
    const kg = L.bodyWeightAt(state.workouts, new Date());
    return '<section class="card"><p class="section-label">Profil (kalori tahmini için)</p>' +
      '<form data-form="profile">' +
      '<div class="two-col"><label class="field">Boy (cm)<input name="heightCm" inputmode="numeric" value="' + (p.heightCm || '') + '" placeholder="ör. 180"></label>' +
      '<label class="field">Yaş<input name="age" inputmode="numeric" value="' + (p.age || '') + '" placeholder="ör. 28"></label></div>' +
      '<div class="field">Cinsiyet<div class="chips">' + [['m', 'Erkek'], ['f', 'Kadın']].map(([v, n]) =>
        '<label class="chip-radio"><input type="radio" name="sex" value="' + v + '"' + (p.sex === v ? ' checked' : '') + '><span>' + n + '</span></label>').join('') + '</div></div>' +
      '<p class="muted small">Kilo: ' + (kg ? L.fmtNum(kg) + ' kg (son ölçüm)' : 'henüz yok, antrenman başında girilir') +
      '. Boy, yaş ve cinsiyetle dinlenme metabolizman hesaplanır; ağırlık ve kardiyo kalori tahminleri buna göre yapılır.</p>' +
      '<button type="submit" class="primary wide">Profili kaydet</button></form></section>';
  }

  function kcalGoal(kind, range) {
    const weekly = state.settings.weeklyKcalGoal || 2000;
    return kind === 'week' ? weekly : Math.round(weekly * Math.round((range.end - range.start) / 86400000) / 7 / 10) * 10;
  }

  function fmtKcal(n) { return Math.round(n).toLocaleString('tr-TR'); }

  // Özet'teki kalori kutusu (dokununca grafik paneli açılır)
  function kcalTile(kind, ref, group, sum) {
    const cs = L.calorieSeries(state, kind, ref, group);
    const parts = [(cs.warmup ? 'ağırlık + ısınma ~' : 'ağırlık ~') + fmtKcal(cs.strength), 'kardiyo ' + fmtKcal(cs.cardio)];
    if (sum.cardio.distanceKm) parts.push(L.fmtNum(sum.cardio.distanceKm) + ' km');
    return '<button class="tile tile-btn wide" data-action="kcal-chart">' +
      '<span class="tile-row"><b>~' + fmtKcal(cs.total) + '</b><span class="chev">Grafik ›</span></span>' +
      '<span>kcal yakıldı · hedef ' + fmtKcal(kcalGoal(kind, cs.range)) + '</span><em>' + esc(parts.join(' · ')) + '</em></button>';
  }

  // Antrenmanın kalori satırı (bitiş ekranı, Geçmiş detayı)
  function kcalLine(w) {
    const c = L.workoutCalories(state, w);
    const parts = [];
    if (c.strength) parts.push('ağırlık ~' + fmtKcal(c.strength) + ' (tahmini)');
    if (c.warmup) parts.push('ısınma ' + fmtKcal(c.warmup));
    if (c.cardioEntries) parts.push('kardiyo ' + fmtKcal(c.cardio) + (c.cardioMissing ? ' · ' + c.cardioMissing + ' kayıtta kalori yok' : ''));
    if (!c.total) {
      const why = [c.strength === null && w.exercises.some((e) => e.sets.length) ? 'ağırlık kalorisi için kilo kaydı gerekli' : '',
        c.cardioMissing ? 'kardiyo kalorisi girilmedi' : ''].filter(Boolean).join(' · ');
      return why ? '<p class="muted small kcal-line">🔥 ' + esc(why) + '</p>' : '';
    }
    return '<p class="kcal-line">🔥 <b>~' + fmtKcal(c.total) + ' kcal</b> <span class="muted small">' + esc(parts.join(' · ')) + '</span></p>';
  }

  // Kalori paneli: günlük sütunlar (ağırlık + kardiyo), hedefe kalan
  function sheetKcal(s) {
    const kind = ui.ovKind;
    const range = L.periodRange(kind, new Date(), ui.ovOffset);
    const cs = L.calorieSeries(state, kind, range.start, ui.ovGroup);
    const goal = kcalGoal(kind, cs.range);
    const left = goal - cs.total;
    const pct = Math.min(100, Math.round((cs.total / goal) * 100));
    const label = L.periodLabel(kind, ui.ovOffset, range);
    const days = cs.days;
    const W = 340, H = 170, padL = 34, padR = 6, padT = 10, padB = 22;
    const max = Math.max(1, ...days.map((d) => d.total));
    const niceMax = Math.ceil(max / 100) * 100;
    const slot = (W - padL - padR) / days.length;
    const bw = Math.max(3, Math.min(28, slot * 0.62));
    const Y = (v) => padT + (1 - v / niceMax) * (H - padT - padB);
    const sel = s.sel !== undefined && s.sel !== null ? s.sel : null;
    const dayNames = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'];
    const grid = [0, niceMax / 2, niceMax].map((v) => '<line class="grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '"/>' +
      '<text class="axis" x="' + (padL - 6) + '" y="' + Y(v).toFixed(1) + '" dy="0.35em" text-anchor="end">' + fmtKcal(v) + '</text>').join('');
    const bars = days.map((d, i) => {
      const x = padL + slot * i + (slot - bw) / 2;
      let out = '';
      // Alt: ağırlık, üst: kardiyo; segmentler arasında 2px boşluk, üst uç yuvarlatılmış
      const yS = Y(d.strength), yC = Y(d.total);
      if (d.strength > 0) out += '<rect class="kb strength" x="' + x.toFixed(1) + '" y="' + (yS + (d.cardio > 0 ? 1 : 0)).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, Y(0) - yS - (d.cardio > 0 ? 1 : 0)).toFixed(1) + '" rx="' + (d.cardio > 0 ? 0 : 3) + '"/>';
      if (d.cardio > 0) out += '<rect class="kb cardio" x="' + x.toFixed(1) + '" y="' + yC.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, (d.strength > 0 ? yS - 1 : Y(0)) - yC).toFixed(1) + '" rx="3"/>';
      if (i === sel) out = '<rect class="kb-sel" x="' + (padL + slot * i + 1).toFixed(1) + '" y="' + padT + '" width="' + (slot - 2).toFixed(1) + '" height="' + (H - padT - padB) + '" rx="4"/>' + out;
      const lbl = kind === 'week' ? dayNames[i] : ((i % 5 === 0 || i === days.length - 1) ? String(d.date.getDate()) : '');
      if (lbl) out += '<text class="axis" x="' + (padL + slot * i + slot / 2).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + lbl + '</text>';
      out += '<rect class="hit" data-action="kcal-day" data-i="' + i + '" x="' + (padL + slot * i).toFixed(1) + '" y="0" width="' + slot.toFixed(1) + '" height="' + H + '"/>';
      return out;
    }).join('');
    const d = sel !== null ? days[sel] : null;
    const readout = d
      ? '<p class="small kcal-read"><b>' + esc(L.dateTr(d.date, { noYear: true })) + ':</b> ' + (d.total ? '~' + fmtKcal(d.total) + ' kcal · ağırlık ~' + fmtKcal(d.strength) + ' · kardiyo ' + fmtKcal(d.cardio) : 'antrenman yok') + '</p>'
      : '<p class="muted small kcal-read">Bir güne dokun, o günün kalorisini gör.</p>';
    const notes = [];
    if (cs.cardioMissing) notes.push(cs.cardioMissing + ' kardiyo kaydında kalori girilmedi; toplama katılmadı. Geçmiş\'te o antrenmanı açıp "Antrenmanı düzenle" ile girebilir ya da tahmin ettirebilirsin.');
    if (cs.strengthUnknown) notes.push('Kilo kaydı olmadığı için ' + cs.strengthUnknown + ' antrenmanın ağırlık kalorisi hesaplanamadı.');
    const p = state.settings.profile || {};
    notes.push('Ağırlık kalorisi set sayısından tahmin edilir (set başına ~2 dk, orta-yoğun antrenman)' +
      (p.heightCm && p.age && p.sex ? '; boy, yaş ve cinsiyetin hesaba katılıyor.' : '. Ayarlar\'a boy, yaş ve cinsiyet girersen daha isabetli olur.'));
    return '<h3>Yakılan kalori · ' + esc(label) + '</h3>' + tip('kcal', 'kcal-goal') +
      '<p class="kcal-head"><b>~' + fmtKcal(cs.total) + '</b> <span class="muted">/ ' + fmtKcal(goal) + ' kcal hedef</span></p>' +
      '<div class="bar" aria-label="Kalori hedefi"><i style="width:' + pct + '%"></i></div>' +
      '<p class="small">' + (left > 0 ? 'Hedefe <b>' + fmtKcal(left) + ' kcal</b> kaldı' : 'Hedef tamam · <b>+' + fmtKcal(-left) + ' kcal</b>') + '</p>' +
      '<div class="kcal-legend small"><span><i class="lg-sq cardio"></i>Kardiyo ' + fmtKcal(cs.cardio) + '</span>' +
      '<span><i class="lg-sq strength"></i>' + (cs.warmup ? 'Ağırlık + ısınma ~' : 'Ağırlık ~') + fmtKcal(cs.strength) + ' <span class="muted">(tahmini)</span></span></div>' +
      '<svg class="chart kcal-chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Günlük kalori">' + grid + bars + '</svg>' +
      readout +
      notes.map((n) => '<p class="muted small kcal-note">' + esc(n) + '</p>').join('') +
      '<div class="sheet-actions"><button class="ghost-btn" data-action="close-sheet">Kapat</button></div>';
  }

  // Birden çok makine girildiyse toplam satırı
  function cardioTotalLine(list) {
    const t = L.cardioTotals(list, wac());
    if (t.count < 2) return '';
    const notes = [t.caloriesMissing ? t.caloriesMissing + ' kayıtta kalori girilmedi' : '', t.caloriesEstimated ? 'tahmini kalori dahil' : '']
      .filter(Boolean).join(' · ');
    return '<p class="cardio-total"><span class="muted">Toplam</span> <b>' + t.minutes + ' dk</b>' +
      (t.distanceKm ? ' · <b>' + L.fmtNum(t.distanceKm) + ' km</b>' : '') +
      (t.calories ? ' · <b>' + (t.caloriesEstimated ? '~' : '') + L.fmtNum(t.calories) + ' kcal</b>' : '') +
      (notes ? '<span class="muted small cardio-note">' + esc(notes) + '</span>' : '') + '</p>';
  }

  // ---------- Özet ----------

  // ---------- Hareketler sekmesi (v55, kullanıcı isteği): katalog ve hareket sayfası ----------
  const GROUP_TR = { Chest: 'Göğüs', Shoulders: 'Omuz', Back: 'Sırt', Arms: 'Kol', Forearms: 'Ön kol', Core: 'Karın', Hips: 'Kalça', Thighs: 'Bacak', Calves: 'Kalf', Neck: 'Boyun' };
  const GROUP_ORDER = ['Chest', 'Shoulders', 'Back', 'Arms', 'Forearms', 'Core', 'Hips', 'Thighs', 'Calves', 'Neck'];
  const TIER_NAMES = { 3: 'Ana kas', 2: 'Yardımcı', 1: 'Az' };

  function renderMoves() {
    const mine = new Set(Object.values(state.exercises).filter((e) => !e.groupOf && !e.archived)
      .map((e) => (L.movementOf(state.exercises, e.id, Muscles) || {}).id).filter(Boolean));
    const row = (m) => {
      const t = L.movementTiers(m);
      const main = t.filter((x) => x.tier === 3).map((x) => regionOf(x.region).tr);
      const help = t.filter((x) => x.tier === 2).slice(0, 3).map((x) => regionOf(x.region).tr);
      const search = (m.name + ' ' + (m.variations || '') + ' ' + t.map((x) => regionOf(x.region).tr + ' ' + regionOf(x.region).name).join(' ')).toLocaleLowerCase('tr');
      return '<button class="row-btn mv-row" data-action="open-move" data-id="' + esc(m.id) + '" data-s="' + esc(search) + '">' +
        '<span class="mv-row-main"><span><b>' + esc(m.name) + '</b>' + (mine.has(m.id) ? ' <span class="mv-mine" title="Programında var">✓</span>' : '') + '</span>' +
        '<span class="muted small mv-row-sub"><span class="mv-dot t3"></span>' + esc(main.join(', ')) +
        (help.length ? ' · <span class="mv-dot t2"></span>' + esc(help.join(', ')) : '') + '</span></span><span class="chev">›</span></button>';
    };
    const groups = GROUP_ORDER.map((g) => {
      const items = Muscles.MOVEMENTS.filter((m) => m.group === g);
      return items.length ? '<section class="mv-group" data-g="' + g + '"><p class="section-label">' + esc(GROUP_TR[g] || g) + ' <span class="muted">· ' + items.length + '</span></p>' +
        items.map(row).join('') + '</section>' : '';
    }).join('');
    return '<header class="top"><div><h1>Hareketler</h1><p class="muted small">' + Muscles.MOVEMENTS.length + ' hareket · hangi kası ne kadar çalıştırır</p></div></header>' +
      '<input class="mv-search" type="search" placeholder="Ara: hareket ya da kas (ör. göğüs, row)" autocomplete="off" data-mv-filter="1">' +
      '<p class="muted small mv-legend-line"><span class="mv-dot t3"></span>ana kas · <span class="mv-dot t2"></span>yardımcı · <span class="mv-mine">✓</span> programında var</p>' +
      groups + '<p class="muted empty mv-none" hidden>Eşleşen hareket yok.</p>';
  }

  function moveFigure(view, tiers) {
    const paths = BODY[view];
    const by = Object.fromEntries(tiers.map((x) => [x.region, x.tier]));
    const regs = Object.entries(paths).map(([id, d]) => {
      const t = by[id];
      if (!t) return '';
      const cls = 'mv-r mv-t' + t;
      return '<path class="' + cls + '" d="' + d + '"/><path class="' + cls + '" d="' + mirrorPath(d) + '"/>';
    }).join('');
    const glow = Object.entries(paths).filter(([id]) => by[id] === 3)
      .map(([, d]) => '<path class="mv-glow" d="' + d + '"/><path class="mv-glow" d="' + mirrorPath(d) + '"/>').join('');
    return '<svg class="mm-fig mv-fig" viewBox="-6 0 446 896" role="img" aria-label="' + (view === 'front' ? 'Önden' : 'Arkadan') + '">' +
      '<image href="img/body-' + view + '.webp?v=' + APP_VERSION + '" x="0" y="0" width="434" height="896"/>' + regs + glow + '</svg>';
  }

  function renderMove() {
    const m = Muscles.MOVEMENTS.find((x) => x.id === ui.mvId);
    if (!m) { ui.view = 'moves'; return renderMoves(); }
    const tiers = L.movementTiers(m);
    // Hangi görünüş: hareketin çalıştırdığı kaslardan çizilen bölgesi olan taraf(lar)
    const views = ['front', 'back'].filter((v) => tiers.some((x) => BODY[v][x.region]));
    const figs = '<div class="mv-figs' + (views.length === 2 ? ' two' : '') + '">' + views.map((v) =>
      '<div><p class="section-label">' + (v === 'front' ? 'Önden' : 'Arkadan') + '</p>' + moveFigure(v, tiers) + '</div>').join('') + '</div>';
    const legend = '<div class="mm-legend mv-legend">' + [3, 2, 1].filter((t) => tiers.some((x) => x.tier === t))
      .map((t) => '<span><i class="mv-sw t' + t + '"></i>' + TIER_NAMES[t] + '</span>').join('') + '</div>';
    const list = tiers.map((x) => {
      const r = regionOf(x.region);
      return '<div class="mv-musc"><div class="mv-musc-top"><span><b>' + esc(r.tr) + '</b> <span class="muted small">' + esc(r.name) + '</span></span>' +
        '<span class="small mv-tier t' + x.tier + '">' + TIER_NAMES[x.tier] + ' · ' + L.fmtNum(x.share) + '</span></div>' +
        '<div class="mv-bar"><i class="t' + x.tier + '" style="width:' + Math.round(x.share * 100) + '%"></i></div>' +
        (BODY.front[x.region] || BODY.back[x.region] ? '' : '<p class="muted small">Derinde, figürde görünmüyor.</p>') + '</div>';
    }).join('');
    const usage = L.movementUsage(state, m.id, Muscles, new Date(), 28);
    const mine = usage.length
      ? usage.map((u) => '<button class="row-btn" data-action="open-exercise" data-id="' + esc(u.exerciseId) + '"><b>' + esc(exercise(u.exerciseId).name) + '</b>' +
          '<span class="muted small"> · son 4 haftada ' + u.sets + ' set</span><span class="chev">›</span></button>').join('')
      : '<p class="muted small">Bu harekete bağlı bir hareketin yok. Eklerken katalogdan seçersen burada görünür.</p>';
    return '<header class="top"><button class="icon-btn" data-action="move-back" aria-label="Geri">‹</button>' +
      '<div class="center"><h2>' + esc(m.name) + '</h2><p class="muted small">' + esc(GROUP_TR[m.group] || m.group) + '</p></div><span class="icon-btn"></span></header>' +
      '<div class="mm-sticky">' + legend + '</div>' + figs +
      '<section class="card"><p class="section-label">Çalıştırdığı kaslar</p>' + list +
      '<p class="muted small mv-note">Sayı, bir setin o kasa kaç set olarak yazıldığı: ana kas 1, yardımcı kas yaklaşık yarım. Dayanak: ' + esc(Muscles.BASIS_TR[m.basis]) + '.</p></section>' +
      (m.variations ? '<section class="card"><p class="section-label">Varyasyonlar</p><p>' + esc(m.variations) + '</p><p class="muted small">Sadece ekipman farkı; kaslar aynı sayılır.</p></section>' : '') +
      '<section class="card"><p class="section-label">Senin hareketlerin</p>' + mine + '</section>';
  }

  // ---------- Görünüm sekmesi (v46, kullanıcı isteği): büyük kas haritası ----------
  function renderMuscles() {
    const now = new Date();
    const kind = ui.mmKind === 'month' ? 'month' : 'plan';
    const seg = (k, n) => '<button class="seg' + (kind === k ? ' on' : '') + '" data-action="mm-kind" data-k="' + k + '">' + n + '</button>';
    let body;
    if (kind === 'plan') {
      body = state.templates.some((t) => (t.kind === 'strength' || (t.items || []).length)) ? programMapCard(true)
        : '<p class="muted empty">Henüz güç günün yok. Ayarlar\'dan bir gün oluştur.</p>';
    } else {
      const range = L.periodRange('month', now, 0);
      const ws = state.workouts.filter((w) => w.endedAt && new Date(w.startedAt) >= range.start && new Date(w.startedAt) < range.end);
      const days = Math.max(7, Math.ceil((Math.min(now, range.end) - range.start) / 86400000));
      body = muscleMapCard(ws, 'week', days / 7, '', '<p class="muted small">Bu ayki antrenmanların, haftalık ortalama.</p>', { always: true, big: true });
    }
    return '<header class="top"><div><h1>Kas haritası</h1></div><div class="segmented">' + seg('plan', 'Program') + seg('month', 'Bu ay') + '</div></header>' + body;
  }

  function renderOverview() {
    const now = new Date();
    const kind = ui.ovKind;
    ui.ovGroup = validGroup(ui.ovGroup);
    const range = L.periodRange(kind, now, ui.ovOffset);
    const sum = L.summarize(state, kind, range.start, ui.ovGroup);
    const label = L.periodLabel(kind, ui.ovOffset, range);
    const prevName = kind === 'week' ? 'önceki haftaya' : 'önceki aya';

    const seg = (k, n) => '<button class="seg' + (kind === k ? ' on' : '') + '" data-action="ov-kind" data-k="' + k + '">' + n + '</button>';
    const nav = '<div class="period-nav">' +
      '<button class="icon-btn" data-action="ov-shift" data-dir="-1" aria-label="Önceki">‹</button>' +
      '<span class="period-label">' + esc(label) + '</span>' +
      '<button class="icon-btn" data-action="ov-shift" data-dir="1" aria-label="Sonraki"' + (ui.ovOffset >= 0 ? ' disabled' : '') + '>›</button></div>';

    const cal = L.periodCalendar(state, kind, range.start, ui.ovGroup, now);
    const weeklyGoal = state.settings.weeklyCardioGoal || 150;
    const daysInPeriod = Math.round((range.end - range.start) / 86400000);
    const goal = kind === 'week' ? weeklyGoal : Math.round(weeklyGoal * daysInPeriod / 7);
    const pct = Math.min(100, Math.round((sum.cardioMinutes / goal) * 100));

    const tile = (big, small, sub) => '<div class="tile"><b>' + big + '</b><span>' + small + '</span>' + (sub ? '<em>' + sub + '</em>' : '') + '</div>';
    const tiles = '<div class="tiles">' +
      tile(sum.workoutCount, 'antrenman', sum.strengthCount + ' ağırlık · ' + sum.cardioOnlyCount + ' kardiyo') +
      // v35: "5/7", "22/30" — devam eden dönemde bugüne kadar geçen gün de yazılır
      tile(cal.trainingDays + '<small>/' + cal.totalDays + '</small>', 'spor günü',
        cal.elapsedDays < cal.totalDays ? 'bugüne kadar ' + cal.elapsedDays + ' gün geçti' : '%' + Math.round(cal.trainingDays / cal.totalDays * 100) + ' gün') +
      tile(sum.totalSets, 'çalışma seti', 'ısınma hariç') +
      // Isınma yürüyüşleri (v27): ayarla toplama dahil; v39 varsayılan: dahil değil, alt satırda ayrıca
      tile(sum.cardioMinutes, 'dk kardiyo', sum.cardio.warmupMinutes
        ? (sum.cardio.warmupIncluded
          ? 'ısınma ' + sum.cardio.warmupMinutes + ' · kardiyo ' + (sum.cardioMinutes - sum.cardio.warmupMinutes) + ' dk'
          : '+ ' + sum.cardio.warmupMinutes + ' dk ısınma (sayılmadı)')
        : 'hedef ' + goal + ' dk') +
      kcalTile(kind, range.start, ui.ovGroup, sum) +
      '</div>' +
      '<div class="bar" aria-label="Kardiyo hedefi"><i style="width:' + pct + '%"></i></div>' +
      '<p class="muted small">' + sum.cardioMinutes + ' / ' + goal + ' dk kardiyo</p>';

    // Takvim (v35): hangi gün hangi antrenman. Güne dokununca o günün antrenmanları altta, dokununca açılır.
    const strip = calendarHtml(cal, kind);

    let progress = '';
    if (sum.exerciseProgress.length) {
      const one = (v) => L.fmtNum(Math.round(v * 10) / 10);
      const rows = sum.exerciseProgress.map((p) => {
        const e = exercise(p.exerciseId);
        const unit = metricUnit(p.metric, e);
        const values = (p.prevAvg !== null ? '<span class="muted">' + one(p.prevAvg) + ' → </span>' : '') +
          '<b>' + one(p.avg) + unit + '</b>';
        let change = '';
        if (p.trend !== 'new' && p.prevAvg !== null) {
          change = p.metric === 'e1rm'
            ? (p.pct > 0 ? '+' : '') + L.fmtNum(p.pct) + '%'
            : (p.avg - p.prevAvg > 0 ? '+' : '') + one(p.avg - p.prevAvg);
        }
        const sub = p.sessions + ' antrenman · en iyi set ' + L.formatSet(e.type, p.best) +
          (p.comparedTo === 'earlier' ? ' · önceki dönemde yok, son antrenmanla kıyas' : '');
        return '<button class="prog-row" data-action="open-exercise" data-id="' + esc(e.id) + '"><span class="prog-main"><span class="prog-name">' + esc(exName(e.id)) + ' <span class="chev">›</span></span>' +
          '<span class="prog-val">' + values + ' ' + trendIcon(p.trend) + (change ? '<span class="prog-pct ' + p.trend + '">' + change + '</span>' : '') + '</span></span>' +
          '<span class="muted small prog-sub">' + esc(sub) + '</span></button>';
      }).join('');
      const allNew = sum.exerciseProgress.every((p) => p.trend === 'new');
      const headline = allNew ? 'Bu hareketler ilk kez kaydedildi'
        : sum.upCount
          ? sum.upCount + ' harekette ' + prevName + ' göre ilerleme' + (sum.downCount ? ', ' + sum.downCount + ' harekette düşüş' : '')
          : sum.downCount
            ? sum.downCount + ' harekette ' + prevName + ' göre düşüş'
            : 'Önceki döneme göre aynı seviyede';
      progress = '<section class="card"><p class="section-label">Hareketlerde ilerleme</p>' +
        '<p class="small progress-head">' + esc(headline) + '</p>' +
        '<p class="muted small progress-help">Her antrenmandaki en iyi setinin ortalaması. kg: tahmini 1RM (tek tekrarda kaldırabileceğin tahmini ağırlık); vücut ağırlığında tekrar.</p>' +
        rows + '</section>';
    }

    const empty = sum.workoutCount ? '' : '<p class="muted empty">Bu dönemde kayıt yok.</p>';

    // v46: kas haritası Görünüm sekmesine taşındı
    const muscleMap = '<p class="muted small mm-hint"><button class="link-btn" data-action="tab" data-v="muscles">Kas haritası sekmesi →</button></p>';

    return '<header class="top"><div><h1>Özet</h1></div><div class="segmented">' + seg('week', 'Hafta') + seg('month', 'Ay') + '</div></header>' +
      groupChips(ui.ovGroup, 'ov-group') +
      nav + '<section class="card">' + tiles + strip + '</section>' + empty + muscleMap + progress;
  }

  function calLabel(x) {
    if (!x.strength && x.cardio) return 'Kard';
    const first = String(x.name || '').split(/\s+/)[0];
    return first.length > 5 ? first.slice(0, 4) + '.' : first;
  }

  function calendarHtml(cal, kind) {
    const names = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'];
    const head = '<div class="cal-head">' + names.map((n) => '<span>' + n + '</span>').join('') + '</div>';
    const cells = cal.cells.map((c) => {
      const cls = 'cal-day' + (c.inPeriod ? '' : ' out') + (c.isToday ? ' today' : '') + (c.future ? ' future' : '') +
        (c.workouts.length ? ' has' : '') + (ui.calSel === c.key ? ' sel' : '');
      const marks = c.workouts.slice(0, 2).map((x) => '<i class="cal-mark' + (x.strength ? ' s' : ' c') + '">' + esc(calLabel(x)) + '</i>').join('') +
        (c.workouts.length > 2 ? '<i class="cal-more">+' + (c.workouts.length - 2) + '</i>' : '');
      const tag = c.workouts.length ? 'button' : 'div';
      return '<' + tag + ' class="' + cls + '"' + (c.workouts.length ? ' data-action="cal-day" data-key="' + c.key + '"' : '') + '>' +
        '<span class="cal-num">' + c.date.getDate() + '</span>' + marks + '</' + tag + '>';
    }).join('');
    const sel = cal.cells.find((c) => c.key === ui.calSel && c.workouts.length);
    const detail = sel
      ? '<div class="cal-sel"><span class="muted small">' + esc(L.dateTr(sel.date.toISOString(), { noYear: true })) + '</span>' +
        sel.workouts.map((x) => '<button class="chip" data-action="open-workout" data-id="' + esc(x.id) + '">' + esc(x.name) + ' ›</button>').join('') + '</div>'
      : '<p class="muted small cal-hint">Antrenman yaptığın güne dokun, o günün antrenmanını aç.</p>';
    return '<div class="calendar' + (kind === 'week' ? ' week' : '') + '">' + head + '<div class="cal-grid">' + cells + '</div></div>' + detail;
  }

  function renderHome() {
    const w = activeWorkout();
    const now = new Date();
    const week = L.summarize(state, 'week', now);
    const realWorkouts = state.workouts.filter((x) => x.endedAt && !String(x.id).startsWith('seed-')).length;
    const needBackup = realWorkouts > 0 && L.daysSince(state.settings.lastBackupAt, now) >= 7;

    let main;
    if (w) {
      const sets = w.exercises.reduce((t, e) => t + e.sets.length, 0);
      main = '<button class="big-card resume" data-action="resume">' +
        '<span class="eyebrow">' + (w.editingEndedAt ? 'Düzenlenen antrenman' : 'Devam eden antrenman') + '</span>' +
        '<span class="big-title">' + esc(w.name) + '</span>' +
        '<span class="muted">' + (w.editingEndedAt ? esc(L.dateTr(w.startedAt, { noYear: true })) + ' · kaydet ya da vazgeç'
          : minutesSince(w.startedAt) + ' dk') + ' · ' + sets + ' set</span>' +
        '<span class="cta">Devam et →</span></button>';
    } else {
      main = '<p class="section-label">Antrenmana başla</p><div class="template-list">' +
        state.templates.map((t) => {
          const last = lastDoneDate(t.id);
          // v59: kardiyo gününde sabit kardiyo ve hareketler; güç gününde sabit kardiyo varsa o da
          const plan = (t.cardio || []).filter((p) => !p.warmup).map((p) => cardioName(p.type) + ' ' + p.minutes + ' dk').join(', ');
          const sub = t.kind === 'cardio'
            ? ([plan || 'Kardiyo'].concat(t.items.length ? [t.items.length + ' hareket'] : []).join(' · ') || 'Sadece kardiyo kaydı') + (last ? ' · son: ' + fmtDate(last) : '')
            : t.items.length + ' hareket' + (plan ? ' · ' + plan : '') + (last ? ' · son: ' + fmtDate(last) : '');
          return '<button class="big-card" data-action="start" data-id="' + esc(t.id) + '">' +
            '<span class="big-title">' + esc(t.name) + '</span>' +
            '<span class="muted">' + esc(sub) + '</span></button>';
        }).join('') +
        // Hiç güç günü yoksa (ilk kurulumda "Kendim oluşturacağım"): ilk günü ekletme kartı
        (state.templates.some((t) => t.kind === 'strength') ? ''
          : '<button class="big-card add-day" data-action="day-new"><span class="big-title">+ İlk gününü oluştur</span>' +
            '<span class="muted">Ör. Push, Bacak, Tüm vücut. Hareketlerini sonra Ayarlar\'dan eklersin.</span></button>') +
        '</div>';
    }

    const backup = needBackup
      ? '<button class="banner" data-action="go-settings">💾 ' +
        (state.settings.lastBackupAt
          ? 'Son yedeğin üzerinden ' + L.daysSince(state.settings.lastBackupAt, now) + ' gün geçti.'
          : 'Henüz hiç yedek almadın.') +
        ' Yedek al →</button>'
      : '';

    const goal = state.settings.weeklyCardioGoal || 150;
    const pct = Math.min(100, Math.round((week.cardioMinutes / goal) * 100));
    const weekBox = '<div class="week-box">' +
      '<div class="week-head"><p class="section-label">Bu hafta</p>' +
      '<button class="link-btn" data-action="tab" data-v="overview">Özet →</button></div>' +
      '<div class="stats"><div><b>' + week.strengthCount + '</b><span>ağırlık</span></div>' +
      '<div><b>' + week.cardioOnlyCount + '</b><span>sadece kardiyo</span></div>' +
      '<div><b>' + week.cardioMinutes + '</b><span>dk kardiyo</span></div></div>' +
      '<div class="bar" aria-label="Haftalık kardiyo hedefi"><i style="width:' + pct + '%"></i></div>' +
      '<p class="muted small">' + week.cardioMinutes + ' / ' + goal + ' dk kardiyo hedefi</p>' +
      bodyWeightLine(now) + '</div>';

    const lb = state.settings.lastBackupAt;
    const footer = '<p class="muted small center-text">' +
      (lb ? 'Son yedek: ' + L.dateTr(lb, { noYear: true }) + ' (' + L.relativeDay(lb, now) + ')' : 'Henüz yedek alınmadı') +
      ' · sürüm ' + APP_VERSION + '</p>';

    return '<header class="top"><div><h1>Progressive</h1><p class="muted">' +
      esc(now.toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' })) + '</p></div>' +
      '<button class="icon-btn" data-action="go-settings" aria-label="Ayarlar">⚙︎</button></header>' +
      backup + main + weekBox + footer;
  }

  // Sadece haftalık karşılaştırma: ~1 hafta önceki ölçüm → son ölçüm
  function bodyWeightLine(now) {
    const bw = L.weeklyBodyWeight(state.workouts);
    if (!bw) return '';
    if (bw.weekAgo === null) {
      return '<p class="small bw-line muted">⚖︎ Kilon kaydediliyor; 1 hafta sonra haftalık değişim burada görünecek.</p>';
    }
    const day = (iso) => (L.relativeDay(iso, now) === 'bugün' ? 'bugün' : L.dateTr(iso, { noYear: true }));
    const sign = bw.change > 0 ? '+' : '';
    const diff = bw.change === 0 ? 'değişmedi' : sign + L.fmtNum(bw.change) + ' kg';
    return '<div class="bw-line"><p class="small muted">⚖︎ Haftalık kilo</p>' +
      '<p class="bw-compare"><span class="muted">' + esc(L.dateTr(bw.weekAgoAt, { noYear: true })) + ':</span> ' + L.fmtNum(bw.weekAgo) +
      ' → <span class="muted">' + esc(day(bw.currentAt)) + ':</span> <b>' + L.fmtNum(bw.current) + ' kg</b>' +
      ' <span class="bw-diff' + (bw.change < 0 ? ' down' : bw.change > 0 ? ' up' : '') + '">(' + diff + ')</span></p></div>';
  }

  function renderWorkout() {
    const w = activeWorkout();
    const fi = focusIndex(w);
    const totalSets = w.exercises.reduce((t, e) => t + e.sets.length, 0);
    const editing = !!w.editingEndedAt;   // Geçmiş'ten "Antrenmanı düzenle" ile yeniden açıldı

    // Isınma yürüyüşü (v27): güç gününde en üstte; set kaydedilmeden önce tek dokunuşla eklenir
    const tpl = template(w.templateId);
    const strengthDay = !(tpl && tpl.kind === 'cardio') || w.exercises.length > 0;
    // v59: planlı (sabit) kardiyo, henüz kaydedilmediyse dokunulacak satır olarak
    const planRows = (warmFlag) => (editing ? [] : (w.plannedCardio || [])).map((p, pi) =>
      (!!p.warmup === warmFlag && !w.cardio.some((c) => c.planId === p.id)) ? planCardioRow(p, pi) : '').join('');
    const warmPlan = planRows(true);
    const warmRows = w.cardio.map((c, i) => (c.warmup ? cardioRow(c, i, null) : '')).join('') + warmPlan;
    const warmTop = warmRows
      ? '<section class="cardio-section warmup-section"><p class="section-label">Isınma</p>' + warmRows + '</section>'
      : strengthDay && !editing && !totalSets
        ? '<button class="ghost-btn warmup-btn" data-action="add-warmup">🚶 Isınma yürüyüşü ekle</button>'
        : '';
    // Bir ekranda tek ipucu: sırası düzenleme → ısınma yürüyüşü → kartlar → hareket ekleme
    const topTip = editing ? tip('editing') : (warmTop && !warmRows && tipSeen('set-log') ? tip('warmup-walk') : '');

    const cards = w.exercises.map((ex, i) => renderExerciseCard(w, ex, i, i === fi)).join('');

    const cardio = w.cardio.map((c, i) => (c.warmup ? '' : cardioRow(c, i, null))).join('') + planRows(false);

    return '<header class="top sticky">' +
      '<button class="icon-btn" data-action="' + (editing ? 'edit-exit' : 'go-home') + '" aria-label="' + (editing ? 'Düzenlemeden çık' : 'Ana sayfa') + '">‹</button>' +
      '<div class="center"><h2>' + esc(w.name) + '</h2>' + (editing
        ? '<p class="muted small">Düzenleniyor · ' + esc(L.dateTr(w.startedAt, { noYear: true })) + ' · ' + totalSets + ' set</p></div>'
        : '<p class="muted small" id="elapsed">' + minutesSince(w.startedAt) + ' dk · ' + totalSets + ' set</p></div>') +
      '<button class="pill-btn" data-action="finish">' + (editing ? 'Kaydet' : 'Bitir') + '</button></header>' +
      topTip + warmTop +
      cards +
      (totalSets ? (restVisible() ? tip('rest', 'add-exercise') : tip('add-exercise')) : '') +
      '<button class="ghost-btn" data-action="add-exercise">+ Hareket ekle</button>' +
      '<section class="cardio-section"><p class="section-label">Kardiyo</p>' + cardio + cardioTotalLine(w.cardio) +
      '<button class="ghost-btn" data-action="add-cardio">+ Kardiyo ekle</button></section>' +
      (editing
        ? '<button class="primary wide" data-action="finish">Değişiklikleri kaydet</button>' +
          '<button class="text-btn" data-action="edit-exit">Kaydetmeden çık</button>' +
          '<p class="muted small center-text">Tarih ve süre değişmez; değişiklikler ' + esc(L.dateTr(w.startedAt, { noYear: true })) + ' kaydına girer.</p>'
        : '<button class="primary wide" data-action="finish">Antrenmanı bitir</button>' +
          '<button class="text-btn danger" data-action="discard">Antrenmanı sil</button>') +
      (restVisible() ? '<div class="rest-spacer"></div>' + restBar() : '');
  }

  function renderExerciseCard(w, ex, i, focused) {
    const e = exercise(ex.exerciseId);
    const prev = prevSetsFor(ex.exerciseId, w.id, w.startedAt);
    const done = workDone(ex) >= ex.targetSets;
    const prevLine = prev.sets.length
      ? '<p class="prev">Geçen sefer <span class="muted">(' + fmtDate(prev.workout.startedAt) + ')</span>: ' +
        prev.sets.map((s) => '<span class="' + (s.isWarmup ? 'warm' : '') + '">' + esc(L.formatSetFull(e.type, s)) + '</span>').join(' · ') + '</p>'
      : '<p class="prev muted">' + (L.hasMachines(state.exercises, ex.exerciseId) ? 'Bu makinede ilk kez' : 'İlk kez yapıyorsun') + '</p>';

    // Makine seçimi (v30): geçen sefer, hedef, rekor ve birim seçilen makineye göre. Set kaydedilince değişmez.
    const mIds = L.machineIds(state.exercises, ex.exerciseId);
    if (!mIds.includes(ex.exerciseId)) mIds.push(ex.exerciseId);   // kaldırılmış makineyle yapılmış eski kayıt
    const machineChips = mIds.length > 1
      ? '<div class="machine-chips">' + mIds.map((id) => {
        const on = id === ex.exerciseId;
        return '<button class="chip' + (on ? ' on' : '') + '" data-action="pick-machine" data-ex="' + i + '" data-id="' + esc(id) + '"' +
          '>' + esc(L.machineName(state.exercises, id)) +
          (unitOf(exercise(id)) === 'lb' ? ' · lb' : '') + (exercise(id).maxed ? ' <span class="max-dot" title="Makine bitti">MAX</span>' : '') + '</button>';
      }).join('') + '</div>'
      : '';

    const flags = L.recordFlags(e.type, ex.sets, L.priorBest(state.workouts, e.type, ex.exerciseId, w.startedAt, w.id));
    const prevWork = prev.sets.filter((x) => !x.isWarmup);
    const doneSets = ex.sets.map((s, si) => {
      const p = s.isWarmup ? null : prevWork[workNo(ex.sets, si) - 1];
      let t = '';
      if (p && !s.isWarmup && !p.isWarmup) t = trendIcon(L.trend(e.type, p, s));
      return '<button class="set-row done" data-action="edit-set" data-ex="' + i + '" data-si="' + si + '">' +
        '<span class="set-no">' + (s.isWarmup ? 'Is' : workNo(ex.sets, si)) + '</span>' +
        '<span class="set-val">' + esc(L.formatSet(e.type, s)) + (s.partials ? ' <span class="partial">+' + s.partials + ' yarım</span>' : '') + '</span>' + t + (flags[si] ? PR_BADGE : '') +
        '<span class="check">✓</span></button>' +
        // Drop setleri (v27): ana setin altında, girintili; ayrı set sayılmaz
        (s.drops || []).map((d, di) => '<button class="set-row drop" data-action="edit-drop" data-ex="' + i + '" data-si="' + si + '" data-di="' + di + '">' +
          '<span class="drop-tag">drop</span><span class="set-val">' + esc(L.formatSet(e.type, d)) + '</span></button>').join('');
    }).join('');
    // v39 (kullanıcı isteği): drop set ve yarım tekrar artık girilen setin içinde, "Seti kaydet"in hemen üstünde
    // (preSaveBox). Kaydedilmiş sete sonradan eklemek için sete dokun → set paneli.
    const canDrop = e.type === 'weighted' || e.type === 'bodyweight';

    let active = '';
    if (focused && !done) {
      const d = draftFor(w, i);
      const n = workDone(ex) + 1;
      const plan = planFor(ex, e, prev.sets, d.isWarmup, w);
      const tg = plan.target;
      // v32: düşüş / hazırlık setinde "bu setteki rekorun" (o sıradaki setin en iyisi); dokununca taslağa uygulanır
      const g = plan.goal && plan.draft ? plan.goal : null;
      const onGoal = g && d.weight === plan.draft.weight && d.reps === plan.draft.reps;
      const goalBtn = g
        ? '<button class="target' + (onGoal ? ' on' : '') + '" data-action="apply-target" data-ex="' + i + '" data-tw="' + plan.draft.weight +
          '" data-tr="' + (plan.draft.reps || '') + '" data-ts="">🎯 Bu setteki rekorun: <b>' + esc(L.formatSet(e.type, g.set)) + '</b>' +
          '<span class="muted small"> · ' + (g.sessionsAgo === 1 ? 'geçen sefer' : g.sessionsAgo + ' antrenman önce') +
          (plan.draft.weight !== g.set.weight ? ' · bugünkü son setten ağır olmasın diye ' + esc(L.fmtNum(plan.draft.weight)) + ' öneriliyor' : '') +
          (onGoal ? '' : ' · uygula') + '</span></button>'
        : '';
      const r = L.repRange(e);
      const timed = e.type === 'timed';
      const onTarget = tg && d.weight === tg.weight && (timed ? d.seconds === tg.seconds : d.reps === tg.reps);
      const target = tg
        ? '<button class="target' + (onTarget ? ' on' : '') + '" data-action="apply-target" data-ex="' + i + '" data-tw="' + tg.weight +
          '" data-tr="' + (tg.reps || '') + '" data-ts="' + (tg.seconds || '') + '">🎯 ' + (plan.role === 'top' ? 'Üst set hedefi' : 'Hedef') + ': <b>' + esc(L.formatSet(e.type, tg)) + '</b>' +
          '<span class="muted small">' + (tg.kind === 'weight' ? ' · ağırlığı artır' : tg.kind === 'time' ? ' · +' + L.timeStepOf(e) + ' sn'
            : tg.kind === 'hold' ? ' · tepedesin, koru' : ' · +1 tekrar') +
          (onTarget ? '' : ' · uygula') + '</span></button>'
        : plan.role === 'backoff'
          ? goalBtn + '<p class="muted small easy-set"><b class="plain">Düşüş seti</b> · ' +
            (plan.lighter !== null && plan.lighter !== undefined
              ? 'tekrar ' + r.min + '–' + r.max + ' arasında kalsın; ' + r.min + ' tekrara ulaşamayacaksan bir alt ağırlığa geç: ' +
                '<button class="mini-btn lighter-btn" data-action="apply-lighter" data-ex="' + i + '" data-w="' + plan.lighter + '">' + esc(L.fmtNum(plan.lighter)) + ' ' + unitOf(e) + '</button>'
              : 'aynı şekilde devam et, ' + (timed ? 'sürenin' : 'tekrarın') + ' düşmesi normal.') + '</p>'
          : plan.role === 'prep' && g
            ? goalBtn + '<p class="muted small easy-set">Hazırlık seti · hedef son ' + (targetMode() === 'last1' ? 'sette' : '2 sette') + '.</p>'
          : plan.role === 'prep' && plan.ref
            ? '<p class="muted small easy-set">Hazırlık seti · geçen seferki gibi (' + esc(L.formatSet(e.type, plan.ref)) + '). Hedef son ' +
              (targetMode() === 'last1' ? 'sette' : '2 sette') + '.</p>'
            : '';
      // Tüm zamanların en iyisi (v27): hedefin geldiği "geçen sefer"den ayrı, rekora ne kadar uzak olduğunu gösterir
      // v36 (kullanıcı isteği): üst set dışındaki hedef setlerinde rekor o sıradaki setin rekoru (2. set için 2. setlerin en iyisi)
      const wIdx = ex.sets.filter((x) => !x.isWarmup).length;
      const be = !tg ? null
        : plan.role === 'top' ? L.bestEver(state.workouts, e.type, ex.exerciseId, w.startedAt, w.id)
          : plan.role === 'target' ? L.positionBests(state.workouts, e.type, ex.exerciseId, w.startedAt, w.id)[wIdx] || null : null;
      const bestLine = be
        ? '<p class="muted small best-ever">🏆 ' + (plan.role === 'top' ? 'Rekorun' : (wIdx + 1) + '. sette rekorun') + ': <b class="plain">' + esc(L.formatSet(e.type, be.set)) + '</b> · ' +
          (be.sessionsAgo === 1 ? 'geçen sefer' : be.sessionsAgo + ' antrenman önce') + ' (' + esc(L.dateTr(be.startedAt, { noYear: true })) + ')</p>'
        : '';
      // Sırayla, her biri ilk kez gerektiğinde (bir ekranda tek ipucu)
      const has = ex.sets.length > 0;
      const setTip = tip('set-log', machineChips && 'machines', timed && 'stopwatch', tg && 'target', be && 'best', has && 'edit-set', has && 'warmup',
        flags.some(Boolean) && 'record', canDrop && has && !d.isWarmup && 'drop', plan.role === 'backoff' && 'backoff', ex.sets.length >= 2 && 'menu');
      active = setTip + '<div class="active-set">' +
        '<div class="active-head"><span>' + (d.isWarmup ? 'Isınma seti' : 'Set ' + n + (ex.targetSets ? ' / ' + ex.targetSets : '')) + '</span>' +
        '<button class="chip' + (d.isWarmup ? ' on' : '') + '" data-action="toggle-warmup" data-ex="' + i + '">Isınma</button></div>' +
        target + bestLine + maxNote(e, d) + carryNote(ex, e, w, d) + capNote(plan, e) + straightNote(e, d) +
        (timed ? stopwatchBox(i, d, tg) : '') +
        '<div class="steppers">' +
        stepper(weightLabel(e.type) + ' (' + unitOf(e) + ')', 'weight', i, L.fmtNum(d.weight)) +
        (timed ? stepper('Süre (sn)', 'seconds', i, String(d.seconds || 0)) : stepper('Tekrar', 'reps', i, String(d.reps))) +
        '</div>' +
        (canDrop && !d.isWarmup ? preSaveBox(i, e, d) : '') +
        '<button class="primary wide confirm" data-action="confirm-set" data-ex="' + i + '">✓ Seti kaydet</button></div>';
    }

    const remaining = Math.max(0, ex.targetSets - workDone(ex) - (focused && !done && !(ui.drafts[i] && ui.drafts[i].isWarmup) ? 1 : 0));
    const rest = remaining
      ? '<p class="muted small rest">' + (focused ? '+' + remaining + ' set daha' : remaining + ' set planlı · başlamak için dokun') + '</p>' : '';
    const addSet = done
      ? '<button class="text-btn" data-action="add-set" data-ex="' + i + '">+ Set ekle</button>' : '';

    // Odakta olmayan kartın tamamına dokunmak onu açar
    const cardAction = focused ? '' : ' data-action="focus" data-ex="' + i + '"';
    return '<section class="card' + (focused ? ' focused' : '') + (done ? ' complete' : '') + '" data-card="' + i + '"' + cardAction + '>' +
      '<div class="card-head" data-action="focus" data-ex="' + i + '">' +
      '<h3>' + esc(e.name) + maxBadge(ex.exerciseId, mIds.length < 2) + (done ? ' <span class="done-badge">✓</span>' : '') + '</h3>' +
      '<button class="icon-btn small" data-action="exercise-menu" data-ex="' + i + '" aria-label="Hareket menüsü">⋯</button></div>' +
      machineChips + prevLine + '<div class="sets">' + doneSets + '</div>' + active + rest + addSet + '</section>';
  }

  // Girilen setin drop'ları ve yarım tekrarları (v39): set kaydedilince onunla birlikte kaydedilir
  function preSaveBox(i, e, d) {
    const drops = (d.drops || []).map((x, di) => '<button class="mini-btn drop-chip" data-action="edit-drop" data-draft="1" data-ex="' + i + '" data-di="' + di + '">' +
      '<span class="drop-tag">drop</span> ' + esc(L.formatSet(e.type, x)) + '</button>').join('');
    return '<div class="pre-save">' + drops +
      '<button class="mini-btn" data-action="add-drop" data-draft="1" data-ex="' + i + '">+ Drop set</button>' +
      '<button class="mini-btn' + (d.partials ? ' on' : '') + '" data-action="add-partial" data-draft="1" data-ex="' + i + '">+ Yarım tekrar' +
      (d.partials ? ' <b>' + d.partials + '</b>' : '') + '</button>' +
      (d.partials ? '<button class="mini-btn clear" data-action="clear-partials" data-ex="' + i + '" aria-label="Yarım tekrarı sıfırla">✕</button>' : '') +
      '</div>';
  }

  // v41: hedef diğer makinedeki ilerlemeden geliyorsa söyle (yalnızca ilk çalışma setinde)
  function carryNote(ex, e, w, d) {
    if (d.isWarmup || workDone(ex) > 0) return '';
    const c = carryFor(ex, w);
    if (!c) return '';
    const other = state.exercises[c.from];
    const name = (other && other.machineName) || 'diğer makine';
    const pct = Math.round((c.ratio - 1) * 100);
    return '<p class="muted small carry-note">↗︎ Hedef ' + esc(name) + '\'daki ilerlemeden: orada güç puanın %' + pct + ' arttı (' +
      esc(L.formatSet(e.type, c.base)) + ' → ' + esc(L.formatSet(e.type, c.latest)) + '). Buradaki son en iyi setin ' +
      esc(L.formatSet(e.type, c.mine)) + ' bu oranla büyütüldü.</p>';
  }

  // v42: makine bitti
  function maxNote(e, d) {
    if (!e.maxed || d.isWarmup || e.type !== 'weighted') return '';
    return '<p class="small max-note"><span class="max-badge">MAX</span> Makine bitti' + (e.maxWeight ? ' (' + L.fmtNum(e.maxWeight) + ' ' + unitOf(e) + ')' : '') +
      ': ağırlık artmaz, hedef tekrarla artar. Tek kol / tek bacak ya da yavaş iniş ile zorlaştırabilirsin.</p>';
  }

  // v41: önceki set geçen seferden kötü geçtiyse sonraki setin hedefi bir tekrar altında
  function capNote(plan, e) {
    const c = plan && plan.capped;
    if (!c) return '';
    return '<p class="muted small cap-note">' + c.setNo + '. sette geçen seferden az yaptın (' + esc(L.formatSet(e.type, c.after)) +
      ', geçen sefer ' + esc(L.formatSet(e.type, c.prev)) + '); bu sette en çok ' + c.reps + ' tekrar öneriliyor.</p>';
  }

  // Düz setler (v39): ağırlığın ne zaman artacağını hatırlat
  function straightNote(e, d) {
    if (targetMode() !== 'straight' || e.type !== 'weighted' || d.isWarmup || e.maxed) return '';
    const r = L.repRange(e);
    return '<p class="muted small easy-set">Düz set · tüm setler ' + r.max + ' tekrara ulaşınca ağırlık artar.</p>';
  }

  // Kronometre: Başlat → Durdur, ölçülen süre "Süre" kutusuna yazılır. Elle de girilebilir.
  function stopwatchBox(i, d, tg) {
    const running = ui.sw && ui.sw.ex === i;
    const sec = running ? swElapsed() : (d.seconds || 0);
    const target = tg && tg.seconds ? tg.seconds : 0;
    return '<div class="stopwatch' + (running ? ' running' : '') + (running && target && sec >= target ? ' reached' : '') + '">' +
      '<span class="sw-time" id="' + (running ? 'sw-time' : '') + '" data-target="' + target + '">' +
      Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') + '</span>' +
      '<span class="muted small sw-hint">' + (running ? (target ? 'Hedef ' + L.fmtDuration(target) + ' · durdurunca süre kutuya yazılır' : 'Durdurunca süre kutuya yazılır')
        : 'Kronometre ya da süreyi elle gir') + '</span>' +
      '<button class="sw-btn' + (running ? ' stop' : '') + '" data-action="sw-toggle" data-ex="' + i + '">' + (running ? '■ Durdur' : '▶ Başlat') + '</button></div>';
  }

  function stepper(label, field, exIndex, value) {
    return '<div class="stepper"><label>' + esc(label) + '</label><div class="stepper-row">' +
      '<button class="step" data-action="step" data-field="' + field + '" data-ex="' + exIndex + '" data-dir="-1" aria-label="azalt">−</button>' +
      '<input class="step-input" inputmode="decimal" data-field="' + field + '" data-ex="' + exIndex + '" value="' + esc(value) + '" aria-label="' + esc(label) + '">' +
      '<button class="step" data-action="step" data-field="' + field + '" data-ex="' + exIndex + '" data-dir="1" aria-label="artır">+</button>' +
      '</div></div>';
  }

  // ---------- İlerleme durdu uyarısı (v59, kullanıcı isteği) ----------
  // Bitiş ekranında kırmızı büyük kart: hareket son 3 antrenmanda (aynı makine) önceki en iyisini geçemediyse.
  // Öneri araştırmaya dayanır (docs/ilerleme-durmasi-arastirma.md): kasın haftalık seti yüksekse önce 1 set azalt,
  // değilse hareketi değiştir ya da 1 set ekle. "1 set azalt" günün planını kalıcı değiştirir; "Tamam" ya da azaltma
  // sonrası aynı hareket için yeniden 3 antrenman beklenir (exercise.stallAckAt).
  function stallItems(w) {
    const out = [];
    w.exercises.forEach((ex, i) => {
      const e = exercise(ex.exerciseId);
      if (!e || !ex.sets.some((s) => !s.isWarmup)) return;
      const info = L.stallInfo(state.workouts, ex.exerciseId, e.type, e.stallAckAt);
      if (!info) return;
      const m = L.movementOf(state.exercises, ex.exerciseId, Muscles);
      const mains = m ? L.movementTiers(m).filter((x) => x.tier === 3).map((x) => x.region) : [];
      // Son 4 haftanın haftalık ortalama seti (ana kaslar)
      const since = new Date(new Date(w.endedAt).getTime() - 28 * 864e5);
      const recent = state.workouts.filter((x) => x.endedAt && new Date(x.startedAt) >= since);
      const vol = L.muscleVolume(recent, state.exercises, Muscles).byRegion;
      const weekly = {};
      mains.forEach((r) => { weekly[r] = (vol[r] || 0) / 4; });
      const adv = L.stallAdvice(weekly);
      const alts = m ? Muscles.MOVEMENTS.filter((x) => x.id !== m.id &&
        L.movementTiers(x).some((y) => y.tier === 3 && mains.includes(y.region))).slice(0, 4) : [];
      out.push({ i, e, info, mains, weekly, adv, alts, day: dayItemFor(w, ex) });
    });
    return out;
  }
  function stallCard(w) {
    const items = stallItems(w);
    if (!items.length) return '';
    const regionTr = (r) => (Muscles.REGIONS.find((x) => x.id === r) || {}).tr || r;
    const rows = items.map((s) => {
      const fmt = (x) => L.formatSet(s.e.type, x);
      const hist = s.info.sessions.map((x) => fmt(L.bestSet(s.e.type, x.sets))).join(' · ');
      const bestTxt = s.e.type === 'bodyweight' ? s.info.best[0] + ' tekrar' : s.e.type === 'timed' ? L.fmtDuration(s.info.best[0])
        : L.fmtNum(s.info.best[0]) + '×' + s.info.best[1];
      const muscles = s.mains.map((r) => regionTr(r) + ' ~' + L.fmtNum(Math.round(s.weekly[r] * 10) / 10) + ' set/hafta').join(', ');
      const n = s.day ? (s.day.it.targetSets || 3) : null;
      const reduce = s.day && n > 1
        ? '<button class="stall-btn main" data-action="stall-sets" data-d="-1" data-ex="' + s.i + '">1 set azalt · ' + esc(s.day.t.name) + ' gününde ' + n + ' → ' + (n - 1) + '</button>' : '';
      const add = s.day && n < L.PLANNED_SETS_MAX
        ? '<button class="stall-btn alt" data-action="stall-sets" data-d="1" data-ex="' + s.i + '">1 set ekle · ' + esc(s.day.t.name) + ' gününde ' + n + ' → ' + (n + 1) + '</button>' : '';
      const swap = s.alts.length
        ? '<p class="small stall-sub">Benzer hareketler:</p><div class="chips-row wrap">' + s.alts.map((a) =>
          '<button class="chip-tab" data-action="open-move" data-id="' + esc(a.id) + '">' + esc(a.name) + '</button>').join('') + '</div>' : '';
      const advice = s.adv.first === 'reduce'
        ? '<p class="small">Bu kasa haftada yüksek set yapıyorsun; bu sayıda her yeni setin getirisi azalır. <b>1 set azaltmak</b> ya da bir hafta setleri yarıya indirmek kazanımı kaybettirmez.</p>'
        : '<p class="small">Bu kasın haftalık seti yüksek değil. <b>Hareketi benzer bir hareketle değiştirmeyi</b> ya da 1 set eklemeyi dene; değişikliği birkaç hafta koru.</p>';
      return '<div class="stall-item"><p class="stall-name">' + esc(exName(s.e.id)) + '</p>' +
        '<p class="small">Son ' + s.info.n + ' antrenman: <b>' + esc(hist) + '</b> · en iyin ' + esc(bestTxt) +
        ' (' + esc(L.dateTr(s.info.bestAt, { noYear: true })) + ')</p>' +
        (muscles ? '<p class="muted small">' + esc(muscles) + '</p>' : '') + advice +
        (s.adv.first === 'reduce' ? '<div class="stall-actions">' + reduce + '</div>' + swap : swap + '<div class="stall-actions">' + add + '</div>') +
        '<button class="text-btn stall-ok" data-action="stall-ack" data-ex="' + s.i + '">Tamam, böyle devam</button></div>';
    }).join('');
    return '<section class="stall-card" role="alert"><p class="stall-title">⚠︎ İlerleme durdu' + (items.length > 1 ? ' · ' + items.length + ' hareket' : '') + '</p>' +
      '<p class="small">Son 3 antrenmanda ağırlık ya da tekrar artmadı. Uyku, beslenme ve stres de etkiler; önce bunları düşün.</p>' +
      rows + '</section>';
  }

  function renderSummary() {
    const w = state.workouts.find((x) => x.id === ui.summaryWorkoutId);
    if (!w) { ui.view = 'home'; return renderHome(); }
    const mins = Math.round((new Date(w.endedAt) - new Date(w.startedAt)) / 60000);
    const rows = w.exercises.map((ex) => {
      const e = exercise(ex.exerciseId);
      const best = L.bestSet(e.type, ex.sets);
      const prev = L.lastPerformance(state.workouts, ex.exerciseId, w.id, w.startedAt);
      const prevBest = prev ? L.bestSet(e.type, prev.sets) : null;
      const t = L.trend(e.type, prevBest, best);
      return '<div class="sum-row"><button class="link-name" data-action="open-exercise" data-id="' + esc(e.id) + '">' + esc(exName(e.id)) + '</button><span>' +
        (prevBest ? '<span class="muted">' + esc(L.formatSet(e.type, prevBest)) + ' → </span>' : '') +
        '<b>' + esc(L.formatSet(e.type, best)) + '</b> ' + trendIcon(t) + '</span></div>';
    }).join('');
    const ups = w.exercises.filter((ex) => {
      const e = exercise(ex.exerciseId);
      const prev = L.lastPerformance(state.workouts, ex.exerciseId, w.id, w.startedAt);
      return L.trend(e.type, prev ? L.bestSet(e.type, prev.sets) : null, L.bestSet(e.type, ex.sets)) === 'up';
    }).length;
    const cardioMin = L.cardioMinutes(w, wac());
    const recs = workoutRecords(w);
    const prList = w.exercises.map((ex, i) => {
      const e = exercise(ex.exerciseId);
      const sets = ex.sets.filter((s, si) => recs[i][si]);
      return sets.length ? '<li><b>' + esc(exName(e.id)) + '</b> <span class="muted">' + sets.map((s) => esc(L.formatSetFull(e.type, s))).join(', ') + '</span></li>' : '';
    }).filter(Boolean);
    const prCount = recs.reduce((t, f) => t + f.filter(Boolean).length, 0);
    const upNames = w.exercises.filter((ex) => {
      const e = exercise(ex.exerciseId);
      const prev = L.lastPerformance(state.workouts, ex.exerciseId, w.id, w.startedAt);
      return L.trend(e.type, prev ? L.bestSet(e.type, prev.sets) : null, L.bestSet(e.type, ex.sets)) === 'up';
    }).map((ex) => exName(ex.exerciseId));
    return '<header class="top"><div><h1>Tebrikler 💪</h1><p class="muted">' + esc(w.name) + ' · ' + mins + ' dk' +
      (cardioMin ? ' · ' + cardioMin + ' dk kardiyo' : '') + '</p></div></header>' + kcalLine(w) +
      (w.cardio.length ? '<section class="card"><p class="section-label">Kardiyo</p>' +
        w.cardio.map((c, i) => cardioRow(c, i, w.id)).join('') + cardioTotalLine(w.cardio) + '</section>' : '') +
      stallCard(w) +
      (prCount ? '<div class="highlight"><p class="pr-line">🏆 Bugün ' + prCount + ' kişisel rekor kırdın</p><ul class="pr-list">' + prList.join('') + '</ul></div>' : '') +
      (ups ? '<p class="highlight">Geçen seferden daha iyi: <b>' + upNames.map(esc).join(', ') + '</b></p>' : '') +
      (rows ? '<section class="card"><p class="section-label">En iyi setler</p>' + rows + '</section>' : '') +
      '<button class="primary wide" data-action="go-home">Ana sayfa</button>';
  }

  function renderSettings() {
    const last = state.settings.lastBackupAt;
    // Günlerin kalıcı hareket listeleri (Push, Pull): sıra değiştir, çıkar, ekle
    // v59: kardiyo günleri de listede (hareket ve sabit kardiyo eklenebilir)
    const days = state.templates;
    const inDay = new Set(days.flatMap((t) => t.items.map((i) => i.exerciseId)));
    const daySections = days.map((t) => {
      const rows = t.items.map((it, idx) => {
        const e = exercise(it.exerciseId);
        const btn = (dir, label, off) => '<button class="mini" data-action="tpl-move" data-t="' + esc(t.id) + '" data-i="' + idx +
          '" data-dir="' + dir + '" aria-label="' + label + '"' + (off ? ' disabled' : '') + '>' + (dir < 0 ? '↑' : '↓') + '</button>';
        return '<div class="tpl-row">' +
          '<button class="tpl-name" data-action="edit-exercise" data-id="' + esc(e.id) + '"><b>' + esc(e.name) + '</b>' + maxBadge(e.id, true) +
          (L.hasMachines(state.exercises, e.id) ? '<span class="muted small"> · ' + L.machineIds(state.exercises, e.id).length + ' makine</span>' : '') + '</button>' +
          // v38: planlanan set sayısı (kalıcı), dokununca −/+ paneli
          '<button class="mini sets-chip" data-action="tpl-sets" data-t="' + esc(t.id) + '" data-i="' + idx + '" aria-label="Planlanan set sayısı">' +
          (it.targetSets || 3) + '<small>set</small></button>' +
          btn(-1, 'Yukarı taşı', idx === 0) + btn(1, 'Aşağı taşı', idx === t.items.length - 1) +
          '<button class="mini remove" data-action="tpl-remove" data-t="' + esc(t.id) + '" data-i="' + idx + '" aria-label="Günden çıkar">✕</button>' +
          '</div>';
      }).join('');
      const planRows = (t.cardio || []).map((p, pi) => {
        const extra = cardioSettingsText(p).join(' · ');
        return '<button class="row-btn" data-action="plan-cardio-edit" data-t="' + esc(t.id) + '" data-pi="' + pi + '">' +
          (p.warmup ? '<span class="warm-tag">ısınma</span> ' : '') + '<b>' + esc(cardioName(p.type)) + '</b> ' + p.minutes + ' dk' +
          (extra ? ' <span class="muted">· ' + esc(extra) + '</span>' : '') + '</button>';
      }).join('');
      const cardioDay = t.kind === 'cardio';
      const suffix = cardioDay ? (/kardiyo/i.test(t.name) ? '' : ' · kardiyo günü') : ' günü';
      return '<section class="card"><div class="week-head"><p class="section-label">' + esc(t.name) + suffix + '</p>' +
        '<button class="link-btn" data-action="day-edit" data-t="' + esc(t.id) + '">Düzenle</button></div>' +
        (rows || (cardioDay ? '' : '<p class="muted small">Bu günde hareket yok.</p>')) +
        '<button class="ghost-btn" data-action="tpl-add" data-t="' + esc(t.id) + '">+ ' + esc(t.name) + ' gününe hareket ekle</button>' +
        '<p class="small wac-label">Sabit kardiyo</p>' + (planRows || '<p class="muted small">' + (cardioDay
          ? 'Ekle: bu gün açılınca makine, süre ve ayarlar hazır gelir.'
          : 'Ör. sondaki 20 dk koşu bandı ya da başta ısınma yürüyüşü; gün açılınca hazır gelir.') + '</p>') +
        '<button class="ghost-btn" data-action="plan-cardio-add" data-t="' + esc(t.id) + '">+ Sabit kardiyo ekle</button></section>';
    }).join('');
    const others = Object.values(state.exercises).filter((e) => !e.archived && !e.groupOf && !inDay.has(e.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'tr'))
      .map((e) => '<button class="row-btn" data-action="edit-exercise" data-id="' + esc(e.id) + '"><b>' + esc(e.name) + '</b>' + maxBadge(e.id, true) + '</button>')
      .join('');
    const otherSection = others
      ? '<section class="card"><p class="section-label">Diğer hareketler</p>' +
        '<p class="muted small">Hiçbir güne kayıtlı değil (ör. antrenman içinde eklediklerin).</p>' + others + '</section>'
      : '';
    return '<header class="top"><button class="icon-btn" data-action="go-home" aria-label="Geri">‹</button>' +
      '<div class="center"><h2>Ayarlar</h2></div><span class="icon-btn"></span></header>' +
      '<section class="card"><p class="section-label">Yedekleme</p>' +
      '<p class="small">Verilerin sadece bu cihazda saklanıyor. Haftada bir yedek al: bilgisayarda dosya İndirilenler klasörüne iner; ' +
      'iPhone\'da açılan pencerede "Dosyalar\'a Kaydet" ile iCloud Drive\'a kaydedebilirsin.</p>' +
      '<p class="last-backup">Son yedek: <b>' + (last ? esc(L.dateTr(last, { withTime: true })) + '</b> <span class="muted">(' + L.relativeDay(last, new Date()) + ')</span>' : 'hiç alınmadı</b>') + '</p>' +
      '<button class="primary wide" data-action="export">Yedeği dışa aktar</button>' +
      '<label class="ghost-btn file-btn">Yedekten geri yükle<input type="file" accept="application/json,.json" data-action="import" hidden></label>' +
      '</section>' +
      '<section class="card"><p class="section-label">Set düzeni ve hedef</p>' +
      '<p class="small">Setlerini nasıl yapıyorsun? 🎯 hedef buna göre doğru sette çıkar. Isınma setleri her düzende ayrı sayılır.</p>' +
      '<div class="mode-list" role="radiogroup">' + TARGET_MODES.map((m) =>
        '<button class="mode-opt' + (targetMode() === m.id ? ' on' : '') + '" data-action="target-mode" data-m="' + m.id + '" role="radio"' +
        ' aria-checked="' + (targetMode() === m.id) + '"><span class="mode-radio" aria-hidden="true"></span><span class="mode-text"><b>' + m.title +
        '</b><span class="muted small">' + modeVal(m.desc) + '</span></span></button>').join('') + '</div>' +
      '<div class="mode-example"><p class="muted small">Örnek · ' + (targetMode() === 'straight' ? 2 : 3) + ' set, tekrar aralığı 6–10, ağırlık adımı 2,5</p><ol>' +
      modeVal(TARGET_MODES.find((m) => m.id === targetMode()).example).map((x) => '<li>' + x + '</li>').join('') + '</ol></div>' +
      allSetsRow() +
      // v37: düşüş setinde "bir alt ağırlık" önerisi kaç ağırlık adımı aşağı
      (targetMode() === 'top'
        ? '<div class="wu-row"><span>Düşüş setinde hafif ağırlık: son setten kaç adım aşağı</span>' + stepperPlain('bo-steps', state.settings.backoffSteps || 1, 'adım') + '</div>' +
          '<p class="muted small">Ör. son set 30 kg, ağırlık adımı 2,5 → ' + esc(L.fmtNum(30 - 2.5 * (state.settings.backoffSteps || 1))) + ' kg önerilir.</p>'
        : '') +
      '</section>' +
      repRangeSection() +
      warmupSection() +
      restSection() +
      '<section class="card"><p class="section-label">Haftalık kardiyo hedefi</p>' +
      stepperPlain('goal', state.settings.weeklyCardioGoal, 'dk') +
      // v39: ısınma yürüyüşü kardiyoya sayılsın mı
      '<p class="small wac-label">Isınma yürüyüşü kardiyoya sayılsın mı?</p>' +
      '<div class="chips-row"><button class="chip-tab' + (wac() ? '' : ' on') + '" data-action="wac" data-v="0">Sayılmasın</button>' +
      '<button class="chip-tab' + (wac() ? ' on' : '') + '" data-action="wac" data-v="1">Sayılsın</button></div>' +
      '<p class="muted small">' + (wac()
        ? 'Isınma yürüyüşü kardiyo dakikasına, hedefe ve kardiyo kalorisine girer.'
        : 'Isınma yürüyüşü antrenmanın içinde ayrıca görünür; kardiyo dakikasına ve hedefe girmez, kalorisi antrenmana eklenir.') + '</p></section>' +
      '<section class="card"><p class="section-label">Haftalık kalori hedefi</p>' +
      '<p class="muted small">Antrenmanla yakılan (ağırlık + kardiyo). Özet\'teki kalori grafiğinde hedefe kalanı gösterir.</p>' +
      stepperPlain('kcal-goal', state.settings.weeklyKcalGoal || 2000, 'kcal') + '</section>' +
      profileSection() +
      daySections +
      '<button class="ghost-btn new-day" data-action="day-new">+ Yeni gün ekle <span class="muted small">(ör. Legs)</span></button>' +
      otherSection +
      (installInfo().standalone ? '' : '<section class="card">' + installBox(false) + '</section>') +
      '<section class="card"><p class="section-label">İpuçları</p><p class="small muted">Ekranlarda bir kez çıkan kısa açıklamaları tekrar görmek için.</p>' +
      '<button class="ghost-btn" data-action="tips-reset">İpuçlarını yeniden göster</button></section>' +
      '<section class="card danger-zone"><p class="section-label">Baştan başla</p>' +
      '<p class="small muted">Tüm antrenmanları, günleri, hareketleri ve ayarları siler; uygulama ilk açılış ekranına döner. Geri alınamaz.</p>' +
      '<button class="ghost-btn danger" data-action="reset-all">Tüm verileri sıfırla</button></section>' +
      '<p class="muted small center-text">Progressive · sürüm ' + APP_VERSION + '</p>';
  }

  // Ayarlar → Set düzeni → "Tüm hareketlerin set sayısı" (v39, kullanıcı isteği: 2 setlik düzene tek dokunuşla geçiş)
  function allSetsRow() {
    const items = state.templates.filter((t) => (t.items || []).length).flatMap((t) => t.items);
    if (!items.length) return '';
    const same = items.every((it) => (it.targetSets || 3) === (items[0].targetSets || 3)) ? (items[0].targetSets || 3) : null;
    return '<div class="all-sets"><p class="small"><b>Tüm hareketlerin set sayısı</b></p>' +
      '<div class="chips-row">' + [2, 3, 4].map((n) => '<button class="chip-tab' + (same === n ? ' on' : '') + '" data-action="all-sets" data-n="' + n + '">' + n + ' set</button>').join('') + '</div>' +
      '<p class="muted small">' + (same ? 'Şu an tüm günlerde her hareket ' + same + ' set.' : 'Şu an hareketlerin set sayıları farklı.') +
      ' Tek tek değiştirmek için aşağıda günlerdeki "set" kutusuna dokun.</p></div>';
  }

  // Ayarlar → Isınma seti (v37, kullanıcı isteği)
  // Ayarlar → Tekrar aralığı (genel) (v40, kullanıcı isteği): ağırlık × tekrar hareketlerinin çoğu bu aralıkla;
  // harekete özel aralık hareketin panelinden. Genel değişince yalnızca genele bağlı hareketler değişir.
  function repRangeSection() {
    const g = L.generalRepRange(state);
    const own = L.ownRepExercises(state);
    const chips = L.REP_PRESETS.map(([a, b]) => '<button class="chip-tab' + (g.min === a && g.max === b ? ' on' : '') +
      '" data-action="rep-preset" data-min="' + a + '" data-max="' + b + '">' + a + '–' + b + '</button>').join('');
    return '<section class="card rep-settings"><p class="section-label">Tekrar aralığı (genel)</p>' + tip('rep-range') +
      '<p class="muted small">Ağırlık × tekrar hareketlerinin hedefi bu aralıkla hesaplanır: üst sınıra ulaşınca ağırlık artar, alt sınırdan devam edilir.</p>' +
      '<div class="chips-row">' + chips + '</div>' +
      '<div class="rep-steppers"><span>En az</span>' + stepperPlain('rep-min', g.min, '') +
      '<span>En çok</span>' + stepperPlain('rep-max', g.max, '') + '</div>' +
      (own.length
        ? '<p class="small rep-own-label">Kendi aralığı olanlar <span class="muted">(genel değişince bunlar değişmez)</span></p>' +
          '<div class="rep-own">' + own.map((e) => '<button class="row-btn" data-action="edit-exercise" data-id="' + esc(e.id) + '">' + esc(e.name) +
            ' <span class="muted">' + L.repRange(e).min + '–' + L.repRange(e).max + '</span></button>').join('') + '</div>' +
          '<button class="ghost-btn" data-action="rep-all">Hepsini ' + g.min + '–' + g.max + ' yap</button>'
        : '<p class="muted small">Tüm ağırlık hareketlerin genel aralıkta. Bir harekete özel aralık için hareketin ayarlarından değiştir.</p>') +
      '</section>';
  }

  function setGeneralRange(min, max) {
    const n = L.applyGeneralRepRange(state, { min, max });
    ui.drafts = {};
    persist();
    render();
    toast('Genel aralık ' + min + '–' + max + (n ? ' · ' + n + ' hareket güncellendi' : ''));
  }

  function warmupSection() {
    const c = L.warmupConfig(state.settings.warmup);
    const chip = (m, label) => '<button class="chip-tab' + (c.mode === m ? ' on' : '') + '" data-action="wu-mode" data-m="' + m + '">' + label + '</button>';
    const ex = L.warmupDraft(30, 2.5, c);
    return '<section class="card warmup-settings"><p class="section-label">Isınma seti</p>' +
      '<p class="small">"Isınma"ya dokununca önerilecek ağırlık ve tekrar.</p>' +
      '<div class="chips-row">' + chip('steps', 'Ağırlık adımıyla') + chip('percent', 'Yüzdeyle') + '</div>' +
      (c.mode === 'steps'
        ? '<div class="wu-row"><span>Çalışma ağırlığından kaç adım aşağı</span>' + stepperPlain('wu-steps', c.steps, 'adım') + '</div>'
        : '<div class="wu-row"><span>Çalışma ağırlığının yüzde kaçı</span>' + stepperPlain('wu-pct', c.percent, '%') + '</div>') +
      '<div class="wu-row"><span>Tekrar</span>' + stepperPlain('wu-reps', c.reps, 'tekrar') + '</div>' +
      '<p class="muted small">Örnek: 30 kg, ağırlık adımı 2,5 → ısınma <b>' + esc(L.fmtNum(ex.weight)) + ' kg × ' + ex.reps + '</b></p></section>';
  }

  function restSection() {
    const r = L.restConfig(state.settings);
    const name = (s) => (s % 60 ? L.fmtNum(s / 60) : s / 60) + ' dk';
    return '<section class="card"><p class="section-label">Dinlenme sayacı</p>' +
      '<div class="chips-row"><button class="chip-tab' + (r.on ? ' on' : '') + '" data-action="rest-on" data-v="1">Açık</button>' +
      '<button class="chip-tab' + (r.on ? '' : ' on') + '" data-action="rest-on" data-v="0">Kapalı</button></div>' +
      (r.on
        ? '<p class="muted small">Set kaydedince kendiliğinden başlar. Isınma setinden sonra en çok 1 dk.</p>' +
          '<p class="small wac-label">Süre</p><div class="chips-row rest-chips">' + L.REST_PRESETS.map((s) => '<button class="chip-tab' + (r.seconds === s ? ' on' : '') +
            '" data-action="rest-set" data-s="' + s + '">' + name(s) + '</button>').join('') + '</div>' +
          '<p class="small wac-label">Süre dolunca ses</p><div class="chips-row">' +
          '<button class="chip-tab' + (r.sound ? ' on' : '') + '" data-action="rest-sound" data-v="1">Açık</button>' +
          '<button class="chip-tab' + (r.sound ? '' : ' on') + '" data-action="rest-sound" data-v="0">Kapalı</button></div>' +
          '<p class="muted small">Telefon sessizdeyse iPhone ses çalmaz; Android titreşir.</p>'
        : '<p class="muted small">Set kaydedince sayaç çıkmaz. Açınca son seçtiğin süre (' + name(r.seconds) + ') geri gelir.</p>') +
      '</section>';
  }

  function stepperPlain(field, value, unit) {
    return '<div class="stepper-row inline">' +
      '<button class="step" data-action="plain-step" data-field="' + field + '" data-dir="-1">−</button>' +
      '<span class="plain-val">' + esc(value) + ' ' + unit + '</span>' +
      '<button class="step" data-action="plain-step" data-field="' + field + '" data-dir="1">+</button></div>';
  }

  // ---------- Alt paneller ----------

  function openSheet(s) { ui.sheet = s; renderSheet(); }
  function closeSheet() { ui.sheet = null; renderSheet(); }

  function renderSheet() {
    const s = ui.sheet;
    if (!s) { $sheet.innerHTML = ''; $sheet.dataset.type = ''; document.body.classList.remove('locked'); return; }
    document.body.classList.add('locked');
    tipShown = false;
    let body = '';
    if (s.type === 'exercise') body = sheetExercise(s);
    else if (s.type === 'set') body = sheetSet(s);
    else if (s.type === 'drop') body = sheetDrop(s);
    else if (s.type === 'cardio') body = sheetCardio(s);
    else if (s.type === 'add-exercise') body = sheetAddExercise();
    else if (s.type === 'add-to-template') body = sheetAddToTemplate(s);
    else if (s.type === 'kcal') body = sheetKcal(s);
    else if (s.type === 'whatsnew') body = sheetWhatsNew(s);
    else if (s.type === 'day') body = sheetDay(s);
    else if (s.type === 'exercise-menu') body = sheetExerciseMenu(s);
    else if (s.type === 'tpl-sets') body = sheetTplSets(s);
    else if (s.type === 'bodyweight') body = sheetBodyWeight(s);
    // v39: aynı panel açıksa yalnızca içini güncelle (−/+ dokunuşlarında açılış animasyonu yeniden oynayıp
    // arkadaki sayfa bir an görünmesin)
    const open = $sheet.querySelector('.sheet');
    if (open && $sheet.dataset.type === s.type) { open.innerHTML = body; return; }
    $sheet.dataset.type = s.type;
    // "Neler değişti" yanlışlıkla kapanmasın: dışına dokunmak kapatmaz, yalnızca "Anladım"
    $sheet.innerHTML = '<div class="backdrop"' + (s.type === 'whatsnew' ? '' : ' data-action="close-sheet"') + '></div><div class="sheet" role="dialog">' + body + '</div>';
  }

  // Makine ayarları (v30): ad, ağırlık adımı, birim. Tip ve tekrar aralığı ana hareketten gelir.
  function unitChips(e) {
    return '<div class="field">Birim<div class="chips">' + [['kg', 'kg'], ['lb', 'lb (pound)']].map(([v, n]) =>
      '<label class="chip-radio"><input type="radio" name="unit" value="' + v + '"' + (unitOf(e) === v ? ' checked' : '') + '><span>' + n + '</span></label>').join('') +
      '</div><p class="muted small">Makinenin üstünde yazan birim. Kayıtlar bu birimle tutulur, çevrilmez.</p></div>';
  }

  // Ağırlık adımı önizlemesi (v39, kullanıcı isteği): ısınma ve hafif ağırlık önerileri bu adıma göre;
  // son kayıtlar adımla uyuşmuyorsa uyarı. Adım kutusuna yazdıkça yalnızca bu kutu güncellenir (render yok).
  function recentWorkingSets(id, limit) {
    return state.workouts.filter((w) => w.endedAt || w.id === state.activeWorkoutId)
      .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
      .flatMap((w) => (w.exercises || []).filter((x) => x.exerciseId === id).flatMap((x) => x.sets.filter((st) => !st.isWarmup).reverse()))
      .slice(0, limit || 20);
  }

  function stepCheckHtml(id, step) {
    const e = exercise(id);
    const st = Number(step) || 0;
    if (!(st > 0)) return '<span class="warn">Ağırlık adımı 0 olamaz.</span>';
    const chk = L.weightStepCheck(recentWorkingSets(id), st);
    if (chk.lastWeight === null) return 'Henüz kayıt yok. Makinedeki iki plaka/kademe arasındaki farkı gir (ör. 2,5 ya da 5).';
    const u = ' ' + unitOf(e);
    const W = chk.lastWeight;
    const wu = L.warmupDraft(W, st, state.settings.warmup);
    const parts = ['ısınma <b>' + L.fmtNum(wu.weight) + '×' + wu.reps + '</b>',
      '−/+ ile <b>' + L.fmtNum(Math.max(0, W - st)) + '</b> / <b>' + L.fmtNum(W + st) + '</b>'];
    if (targetMode() === 'top') parts.push('hafif ağırlık <b>' + L.fmtNum(Math.max(0, W - st * backoffSteps())) + '</b>');
    return 'Son çalışma setin ' + L.fmtNum(W) + u + ' → ' + parts.join(' · ') +
      (chk.mismatched.length
        ? '<br><span class="warn">⚠︎ Kayıtların (' + chk.mismatched.slice(0, 3).map((v) => L.fmtNum(v)).join(', ') + u + ') bu adımla uyuşmuyor' +
          (chk.suggested ? '; adım ' + L.fmtNum(chk.suggested) + ' olabilir' : '') + '.</span>'
        : '');
  }

  function stepCheckBox(id, step) {
    return tip('step-check') + '<p class="muted small step-check" data-id="' + esc(id) + '">' + stepCheckHtml(id, step) + '</p>';
  }

  function sheetMachine(e) {
    return '<form data-form="machine" data-id="' + esc(e.id) + '">' +
      '<h3>' + esc(exName(e.id)) + '</h3>' +
      '<label class="field">Makine adı<input name="machineName" value="' + esc(e.machineName || '') + '" placeholder="' +
      esc(L.machineName(state.exercises, e.id)) + '" autocomplete="off"><span class="muted small">ör. Technogym, Matrix, sağdaki</span></label>' +
      '<label class="field">Ağırlık adımı (' + unitOf(e) + ')<input name="weightStep" inputmode="decimal" value="' + esc(L.fmtNum(e.weightStep)) + '"></label>' +
      stepCheckBox(e.id, e.weightStep) +
      unitChips(e) +
      maxField(e) +
      '<p class="muted small">Hedefi, rekoru ve grafiği diğer makinelerden ayrı tutulur.</p>' +
      '<div class="sheet-actions"><button type="button" class="ghost-btn danger" data-action="machine-remove">Makineyi kaldır</button>' +
      '<button type="submit" class="primary">Kaydet</button></div></form>';
  }

  function sheetExercise(s) {
    if (s.id && exercise(s.id).groupOf) return sheetMachine(exercise(s.id));
    const gr = L.generalRepRange(state);
    const e = s.id ? exercise(s.id) : { name: '', type: 'weighted', weightStep: 2.5, machineSetting: '', repMin: gr.min, repMax: gr.max };
    const rr = L.repRange(e);
    const types = [['weighted', 'Ağırlık × tekrar'], ['bodyweight', 'Vücut ağırlığı'], ['timed', 'Süre']];
    // Yeni harekette hangi güne (Push / Pull) ekleneceği seçilir
    const days = state.templates.filter((t) => true);
    const dayField = s.id ? '' : s.addToWorkout
      ? '<p class="muted small sheet-hint">Oluşturunca bu güne kalıcı eklemek isteyip istemediğin sorulur.</p>' :
      '<div class="field">Hangi gün?<div class="chips">' + days.map((t) =>
        '<label class="chip-radio"><input type="radio" name="templateId" value="' + esc(t.id) + '"' +
        (s.templateId === t.id ? ' checked' : '') + '><span>' + esc(t.name) + '</span></label>').join('') +
      '</div><p class="muted small">Hareket bu günün listesinin sonuna eklenir.</p></div>';
    return '<form data-form="exercise" data-id="' + esc(s.id || '') + '">' +
      '<h3>' + (s.id ? esc(e.name) : 'Yeni hareket') + '</h3>' +
      '<label class="field">Ad<input name="name" value="' + esc(e.name) + '" autocomplete="off"' + (s.id ? '' : ' placeholder="ör. Lat pulldown" data-mv-suggest="1"') + '></label>' +
      (s.id ? '' : tip('mv-catalog') + '<div class="mv-suggest" id="mv-suggest"></div>') +
      (s.id ? '' : movementField(e)) +
      dayField +
      '<div class="field">Tip<div class="chips">' + types.map(([v, n]) =>
        '<label class="chip-radio"><input type="radio" name="type" value="' + v + '"' + (e.type === v ? ' checked' : '') + '><span>' + n + '</span></label>').join('') +
      '</div><p class="muted small only-bw">Vücut ağırlığında girilen ağırlık ek yüktür (ör. bele takılan plaka).</p>' +
      '<p class="muted small only-timed">Süre tutulan hareket. Ek ağırlık isteğe bağlı; asıl ölçüt süre.</p></div>' +
      '<label class="field only-timed">Süre adımı (sn)<input name="timeStep" inputmode="numeric" value="' + L.timeStepOf(e) + '">' +
      '<span class="muted small">Süre kutusundaki −/+ bu kadar değiştirir; hedef her seferinde bu kadar artar.</span></label>' +
      '<label class="field">' + '<span class="only-reps-inline">Ağırlık adımı (kg)</span><span class="only-timed-inline">Ek ağırlık adımı (kg)</span>' +
      '<input name="weightStep" inputmode="decimal" value="' + esc(L.fmtNum(e.weightStep)) + '"></label>' +
      (s.id && e.type === 'weighted' ? stepCheckBox(e.id, e.weightStep) : '') +
      (s.id && (e.type === 'weighted' || e.type === 'bodyweight') ? maxField(e) : '') +
      (s.id ? movementField(e) : '') +
      (s.id ? machinesField(e) : '') +
      '<div class="field only-reps">Tekrar aralığı<div class="range-row">' +
      '<input name="repMin" inputmode="numeric" value="' + rr.min + '" aria-label="En az tekrar"><span>–</span>' +
      '<input name="repMax" inputmode="numeric" value="' + rr.max + '" aria-label="En çok tekrar"></div>' +
      '<p class="muted small">Hedef önerisi için: üst sınıra ulaşınca ağırlık artırılır, alt sınırdan devam edilir.</p>' +
      // v40: genel aralığa bağlı mı, harekete özel mi
      '<p class="small only-weighted rep-link">' + (!s.id || L.followsGeneral(e, gr)
        ? '<span class="muted">Genel aralık (' + gr.min + '–' + gr.max + '). Farklı girersen bu harekete özel olur; genel değişince değişmez.</span>'
        : '<span class="muted">Bu harekete özel · genel ' + gr.min + '–' + gr.max + '.</span> <button type="button" class="link-btn" data-action="rep-to-general" data-id="' + esc(e.id) + '">Genele bağla</button>') +
      '</p></div>' +
      '<div class="sheet-actions"><button type="button" class="ghost-btn" data-action="close-sheet">Vazgeç</button>' +
      '<button type="submit" class="primary">Kaydet</button></div></form>';
  }

  // Ana hareketin ayarlarında: birim, (varsa) Makine 1'in adı, diğer makineler ve "+ Makine ekle"
  function machinesField(e) {
    const ids = L.machineIds(state.exercises, e.id).slice(1);
    const multi = ids.length > 0;
    return unitChips(e) +
      '<div class="field machines-field">Makineler' + (multi ? '' : ' <span class="muted small">(isteğe bağlı)</span>') +
      (multi ? '' : tip('machine-add')) +
      (multi ? '<label class="field">Bu makinenin adı<input name="machineName" value="' + esc(e.machineName || '') + '" placeholder="Makine 1" autocomplete="off"></label>' : '') +
      ids.map((id) => {
        const m = exercise(id);
        return '<button type="button" class="row-btn" data-action="edit-exercise" data-id="' + esc(id) + '"><b>' + esc(L.machineName(state.exercises, id)) + '</b>' + maxBadge(id) +
          '<span class="muted small"> · adım ' + esc(L.fmtNum(m.weightStep)) + ' ' + unitOf(m) + '</span></button>';
      }).join('') +
      '<button type="submit" class="ghost-btn" name="addMachine" value="1">+ Makine ekle</button>' +
      '<p class="muted small">Aynı hareket için farklı makine (farklı ağırlık adımı ya da lb). Antrenmanda kartın üstünden seçersin.</p></div>';
  }

  // Alt panelin üzerinde çalıştığı antrenman: geçmişten açıldıysa o, yoksa devam eden antrenman
  function sheetWorkout() {
    const s = ui.sheet;
    return (s && s.workoutId && state.workouts.find((x) => x.id === s.workoutId)) || activeWorkout();
  }

  function sheetSet(s) {
    const w = sheetWorkout();
    const ex = w.exercises[s.ex];
    const set = ex.sets[s.si];
    const e = exercise(ex.exerciseId);
    return '<form data-form="set">' +
      '<h3>' + esc(exName(e.id)) + ' · ' + (set.isWarmup ? 'ısınma' : 'set ' + workNo(ex.sets, s.si)) + '</h3>' +
      '<label class="field">' + weightLabel(e.type) + ' (' + unitOf(e) + ')<input name="weight" inputmode="decimal" value="' + esc(L.fmtNum(set.weight)) + '"></label>' +
      (e.type === 'timed'
        ? '<label class="field">Süre (sn)<input name="seconds" inputmode="numeric" value="' + esc(set.seconds || 0) + '"></label>'
        : '<label class="field">Tekrar<input name="reps" inputmode="numeric" value="' + esc(set.reps) + '"></label>' +
          '<label class="field">Yarım tekrar <span class="muted small">(zorlanarak, tam açılmadan)</span><input name="partials" inputmode="numeric" value="' + esc(set.partials || 0) + '"></label>') +
      '<label class="check-field"><input type="checkbox" name="isWarmup"' + (set.isWarmup ? ' checked' : '') + '> Isınma seti</label>' +
      // v39: kaydedilmiş sete sonradan drop eklemek
      (!set.isWarmup && (e.type === 'weighted' || e.type === 'bodyweight')
        ? '<button type="button" class="ghost-btn" data-action="add-drop" data-ex="' + s.ex + '" data-si="' + s.si + '"' + (s.workoutId ? ' data-w="' + esc(s.workoutId) + '"' : '') + '>+ Drop set ekle</button>' : '') +
      '<div class="sheet-actions"><button type="button" class="ghost-btn danger" data-action="delete-set">Seti sil</button>' +
      '<button type="submit" class="primary">Kaydet</button></div></form>';
  }

  // Drop seti (v27): ana sete bağlı, daha hafif ağırlıkla hemen devam. Öneri ~%20 hafif, tekrar aynı.
  // Drop'un bağlı olduğu set: kaydedilmiş set ya da (v39) henüz kaydedilmemiş taslak
  function dropTarget(s) {
    const w = sheetWorkout();
    return s.draft ? draftFor(w, s.ex) : w.exercises[s.ex].sets[s.si];
  }

  function sheetDrop(s) {
    const w = sheetWorkout();
    const ex = w.exercises[s.ex];
    const set = dropTarget(s);
    const e = exercise(ex.exerciseId);
    const existing = s.di !== undefined ? (set.drops || [])[s.di] : null;
    const v = existing || L.dropDraft(e, set);
    const step = e.weightStep || 2.5;
    const row = (name, label, value, st) => '<div class="field">' + label + '<div class="stepper-row">' +
      '<button type="button" class="step" data-action="cf-step" data-name="' + name + '" data-step="' + st + '" data-start="0" data-dir="-1" aria-label="azalt">−</button>' +
      '<input class="step-input" name="' + name + '" inputmode="decimal" value="' + esc(value) + '">' +
      '<button type="button" class="step" data-action="cf-step" data-name="' + name + '" data-step="' + st + '" data-start="0" data-dir="1" aria-label="artır">+</button></div></div>';
    return '<form data-form="drop">' +
      '<h3>' + esc(exName(e.id)) + ' · drop set</h3>' +
      '<p class="muted small">' + (s.draft ? 'Şu an girdiğin set: ' + esc(L.formatSet(e.type, set)) + '. Seti kaydedince drop da onunla kaydedilir. '
        : 'Ana set: ' + esc(L.formatSetFull(e.type, set)) + '. ') + 'Drop set ayrı set sayılmaz; rekor ve hedefi etkilemez.</p>' +
      row('weight', weightLabel(e.type) + ' (' + unitOf(e) + ')', L.fmtNum(v.weight), step) + row('reps', 'Tekrar', String(v.reps), 1) +
      '<div class="sheet-actions">' + (existing ? '<button type="button" class="ghost-btn danger" data-action="delete-drop">Sil</button>'
        : '<button type="button" class="ghost-btn" data-action="close-sheet">Vazgeç</button>') +
      '<button type="submit" class="primary">' + (existing ? 'Kaydet' : 'Drop ekle') + '</button></div></form>';
  }

  // Kardiyo günü mü (yalnız kardiyo şablonu ya da hiç hareketi olmayan antrenman)
  function isCardioDay(w) {
    const t = template(w.templateId);
    return t ? t.kind === 'cardio' : !(w.exercises || []).length;
  }

  function sheetCardio(s) {
    // v59 sabit kardiyo: s.planFor = gün id'si (Ayarlar'da günün sabit kardiyosu; s.pi düzenlenen), s.plan = antrenmandaki
    // planlı kardiyonun sırası (değerler plandan gelir, kaydedince antrenmana planId ile girer)
    const planDay = s.planFor ? template(s.planFor) : null;
    const w = planDay ? null : sheetWorkout();
    const fromPlan = !planDay && s.plan !== undefined ? (w.plannedCardio || [])[s.plan] : null;
    const existing = planDay ? (s.pi !== undefined ? (planDay.cardio || [])[s.pi] : null)
      : s.i !== undefined ? w.cardio[s.i] : fromPlan;
    // Isınma yürüyüşü (v27): makine, süre ve ayarlar normal kardiyodan ayrı hatırlanır (yürüyüş hızı ≠ koşu hızı)
    const warm = existing ? !!existing.warmup : !!s.warmup;
    const lw = state.settings.lastWarmup || {};
    // v36 (kullanıcı isteği): normal kardiyo aynı tür günden gelir — kardiyo gününde bir önceki kardiyo günü,
    // güç gününde bir önceki güç gününün sonundaki kardiyo. O türde kayıt yoksa en son girilen değerler.
    const sameKind = (x) => isCardioDay(x) === isCardioDay(w);
    const ctxLast = warm || !w ? null : L.lastCardioSession(state.workouts, w.id, w.startedAt, false, sameKind);
    const ctxByType = warm || !w ? {} : L.lastCardioByType(state.workouts, w.id, w.startedAt, false, sameKind);
    const ctxFirst = ctxLast ? ctxLast.cardio[0] : null;
    const lastType = existing ? existing.type : warm ? (lw.type || 'treadmill') : ctxFirst ? ctxFirst.type : (state.settings.lastCardioType || 'treadmill');
    const minutes = existing ? existing.minutes : warm ? (lw.minutes || 10) : ctxFirst ? ctxFirst.minutes : (state.settings.lastCardioMinutes || 20);
    const lastSettings = warm ? (lw.settings || {})
      : Object.assign({}, state.settings.lastCardioSettings, ...Object.keys(ctxByType).map((k) => ({ [k]: ctxByType[k].settings || {} })));
    // Her makinenin kendi ayar grubu; seçili makineninki görünür (CSS :has). Değerler: bu kayıt ya da o makinede son girilen.
    const groups = Seed.CARDIO_TYPES.map((t) => {
      const vals = existing && existing.type === t.id ? (existing.settings || {}) : (lastSettings[t.id] || {});
      const fields = t.fields.map((k) => {
        const f = Seed.CARDIO_FIELDS[k];
        const v = vals[k] !== undefined && vals[k] !== null ? L.fmtNum(vals[k]) : '';
        return '<div class="field">' + f.label + (f.unit ? ' (' + f.unit + ')' : '') +
          '<div class="stepper-row">' +
          '<button type="button" class="step" data-action="cf-step" data-name="' + t.id + '.' + k + '" data-step="' + f.step + '" data-start="' + f.start + '" data-dir="-1">−</button>' +
          '<input class="step-input" name="' + t.id + '.' + k + '" inputmode="' + (f.decimal ? 'decimal' : 'numeric') + '" value="' + esc(v) + '" placeholder="–">' +
          '<button type="button" class="step" data-action="cf-step" data-name="' + t.id + '.' + k + '" data-step="' + f.step + '" data-start="' + f.start + '" data-dir="1">+</button></div></div>';
      }).join('');
      return '<div class="cf-group" data-type="' + t.id + '">' + fields + '</div>';
    }).join('');
    const legacy = existing && existing.difficulty > 0 && !(existing.settings && existing.settings.level > 0)
      ? '<p class="muted small">Eski kayıt: zorluk ' + existing.difficulty + '/10</p>' : '';
    const last = !w ? null : warm ? L.lastCardioSession(state.workouts, w.id, w.startedAt, true) : (ctxLast || L.lastCardioSession(state.workouts, w.id, w.startedAt, false));
    const lastBox = last && !fromPlan
      ? '<div class="last-cardio"><p class="muted small">' + (warm ? 'Geçen ısınma' : 'Geçen kardiyo') + ' · ' + esc(L.dateTr(last.startedAt, { noYear: true })) + '</p>' +
        last.cardio.map((c) => '<p class="small"><b>' + esc(cardioName(c.type)) + '</b> ' + c.minutes + ' dk' +
          [kcalText(c)].concat(cardioSettingsText(c)).filter(Boolean).map((x) => ' · ' + esc(x)).join('') + '</p>').join('') + '</div>'
      : '';
    const estimated = !!(existing && existing.caloriesEstimated);
    const title = planDay ? (existing ? 'Sabit kardiyoyu düzenle' : 'Sabit kardiyo ekle') + ' · ' + esc(planDay.name)
      : fromPlan ? (warm ? 'Isınma yürüyüşü' : 'Kardiyo') + ' <span class="plan-tag">planlı</span>'
      : warm ? (existing ? 'Isınmayı düzenle' : 'Isınma yürüyüşü') : existing ? 'Kardiyoyu düzenle' : 'Kardiyo ekle';
    const extras = planDay ? '<p class="muted small cf-hint">Bu gün her açıldığında bu kardiyo hazır gelir; dokunup kalorini girer, kaydedersin.</p>'
      : '<p class="muted small cf-hint">Makine ayarları, mesafe ve kalori isteğe bağlı; boş bırakabilirsin.</p>' +
      '<div class="two-col">' +
      '<label class="field">Mesafe (km)<input name="distanceKm" inputmode="decimal" placeholder="isteğe bağlı" value="' + (existing && existing.distanceKm && !fromPlan ? esc(L.fmtNum(existing.distanceKm)) : '') + '"></label>' +
      '<label class="field">Kalori (kcal)<input name="calories" inputmode="numeric" placeholder="makinedeki" value="' + (existing && existing.calories && !fromPlan ? esc(existing.calories) : '') + '"></label>' +
      '</div>' +
      '<input type="hidden" name="caloriesEstimated" value="' + (estimated ? '1' : '') + '">' +
      '<div class="kcal-est"><button type="button" class="mini-btn" data-action="cardio-estimate">Kaloriyi tahmin et</button>' +
      '<span class="muted small" id="kcal-est-note">' + (estimated ? 'Bu değer tahmini. Makinedeki değeri yazarsan o kullanılır.' : 'Makineden göremediysen geçmiş kayıtlarına göre tahmin edilir.') + '</span></div>';
    const delBtn = planDay ? (existing ? '<button type="button" class="ghost-btn danger" data-action="plan-cardio-delete">Kaldır</button>' : '<button type="button" class="ghost-btn" data-action="close-sheet">Vazgeç</button>')
      : existing && !fromPlan ? '<button type="button" class="ghost-btn danger" data-action="delete-cardio">Sil</button>'
      : '<button type="button" class="ghost-btn" data-action="close-sheet">Vazgeç</button>';
    return '<form data-form="cardio">' +
      '<h3>' + title + '</h3>' + (planDay ? tip('plan-cardio') : fromPlan ? '' : tip('cardio', 'cardio-memory')) + lastBox +
      '<div class="field">Makine<div class="chips">' + Seed.CARDIO_TYPES.map((c) =>
        '<label class="chip-radio"><input type="radio" name="type" value="' + c.id + '"' + (c.id === lastType ? ' checked' : '') + '><span>' + esc(c.name) + '</span></label>').join('') +
      '</div></div>' +
      '<div class="field">Süre (dk)<div class="stepper-row">' +
      '<button type="button" class="step" data-action="minutes-step" data-dir="-5">−</button>' +
      '<input class="step-input" name="minutes" inputmode="numeric" value="' + esc(minutes) + '">' +
      '<button type="button" class="step" data-action="minutes-step" data-dir="5">+</button></div></div>' +
      groups + legacy +
      '<label class="check-field"><input type="checkbox" name="warmup"' + (warm ? ' checked' : '') + '> Isınma yürüyüşü <span class="muted small">(' + (planDay ? 'antrenmanın başında gelir' : 'Özet\'te ayrı görünür') + ')</span></label>' +
      extras +
      '<div class="sheet-actions">' + delBtn +
      '<button type="submit" class="primary">Kaydet</button></div></form>';
  }

  // Antrenman başında (edit: false) veya antrenman sırasında (edit: true) kilo girişi.
  function sheetBodyWeight(s) {
    const w = s.edit ? activeWorkout() : null;
    const last = lastBodyWeight();
    const val = (w && w.bodyWeight) || last;
    const t = s.templateId ? template(s.templateId) : null;
    return '<form data-form="bodyweight">' +
      '<h3>' + (t ? esc(t.name) + ' · ' : '') + 'Bugünkü kilon</h3>' +
      '<p class="muted small">Tartıldıysan gir; kayda geçer, ana ekranda haftalık değişimini görürsün.' +
      (last ? ' Son girdiğin: ' + L.fmtNum(last) + ' kg.' : '') + '</p>' +
      '<div class="field"><div class="stepper-row">' +
      '<button type="button" class="step" data-action="bw-step" data-dir="-0.1" aria-label="azalt">−</button>' +
      '<input class="step-input" name="bodyWeight" inputmode="decimal" value="' + (val ? esc(L.fmtNum(val)) : '') + '" placeholder="kg" aria-label="Kilo (kg)">' +
      '<button type="button" class="step" data-action="bw-step" data-dir="0.1" aria-label="artır">+</button></div></div>' +
      '<div class="sheet-actions">' +
      '<button type="button" class="ghost-btn" data-action="bw-skip">' + (s.edit ? 'Vazgeç' : 'Atla') + '</button>' +
      '<button type="submit" class="primary">' + (s.edit ? 'Kaydet' : 'Başla') + '</button></div></form>';
  }

  function setWorkoutBodyWeight(w, bw) {
    w.bodyWeight = bw > 0 ? bw : null;
    // Bu antrenmandaki vücut ağırlığı setlerini de güncelle
    for (const ex of w.exercises) {
      if (exercise(ex.exerciseId).type !== 'bodyweight') continue;
      for (const set of ex.sets) set.bodyWeight = w.bodyWeight;
    }
  }

  function sheetAddExercise() {
    const w = activeWorkout();
    const inWorkout = new Set(w.exercises.map((e) => L.machinePrimary(state.exercises, e.exerciseId)));
    // v31: bu günde daha önce yaptıkların üstte (son tarih ve kaç kez)
    const t = template(w.templateId);
    const extras = t ? L.pastDayExtras(state.workouts, state.exercises, t.id, [...inWorkout], w.id) : [];
    const extraIds = new Set(extras.map((x) => x.exerciseId));
    const pastRows = extras.map((x) => '<button class="row-btn" data-action="pick-exercise" data-id="' + esc(x.exerciseId) + '"><b>' + esc(exercise(x.exerciseId).name) + '</b>' +
      '<span class="muted small"> · ' + x.count + ' kez · son ' + esc(L.dateTr(x.lastDate, { noYear: true })) + '</span></button>').join('');
    const list = Object.values(state.exercises).filter((e) => !e.archived && !e.groupOf && !inWorkout.has(e.id) && !extraIds.has(e.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'tr'))
      .map((e) => '<button class="row-btn" data-action="pick-exercise" data-id="' + esc(e.id) + '">' + esc(e.name) + '</button>').join('');
    return '<h3>Hareket ekle</h3>' +
      '<p class="muted small sheet-hint">Son yaptığın setlerle gelir. ' + (t && !w.editingEndedAt ? 'Bu güne kalıcı eklemek isteyip istemediğin sorulur.' : 'Sadece bu antrenmana eklenir.') + '</p>' +
      (pastRows ? '<p class="section-label">Daha önce ' + esc(t.name) + ' gününde yaptıkların</p>' + pastRows + (list ? '<p class="section-label">Diğer hareketler</p>' : '') : '') +
      (list || (pastRows ? '' : '<p class="muted">Tüm hareketler zaten bu antrenmanda.</p>')) +
      '<button class="ghost-btn" data-action="new-exercise">+ Yeni hareket oluştur</button>' +
      '<div class="sheet-actions"><button class="ghost-btn" data-action="close-sheet">Kapat</button></div>';
  }

  // Ayarlar: yeni gün (ör. Legs) oluşturma veya mevcut günü düzenleme
  function sheetDay(s) {
    const t = s.id ? template(s.id) : null;
    return '<form data-form="day">' +
      '<h3>' + (t ? esc(t.name) + ' gününü düzenle' : 'Yeni gün') + '</h3>' +
      '<label class="field">Gün adı<input name="name" value="' + esc(t ? t.name : '') + '" placeholder="ör. Legs, Upper, Full body" autocomplete="off"></label>' +
      (t ? '' : '<div class="field">Gün türü<div class="chips">' +
        '<label class="chip-radio"><input type="radio" name="kind" value="strength" checked><span>Ağırlık günü</span></label>' +
        '<label class="chip-radio"><input type="radio" name="kind" value="cardio"><span>Kardiyo günü</span></label></div></div>' +
        '<p class="muted small sheet-hint">İkisine de hem hareket hem sabit kardiyo ekleyebilirsin. Kardiyo günü açılınca önce kardiyo paneli gelir.</p>') +
      '<div class="sheet-actions">' +
      (t ? '<button type="button" class="ghost-btn danger" data-action="day-delete">Günü sil</button>'
        : '<button type="button" class="ghost-btn" data-action="close-sheet">Vazgeç</button>') +
      '<button type="submit" class="primary">' + (t ? 'Kaydet' : 'Oluştur') + '</button></div></form>';
  }

  // Ayarlar: bir güne (Push/Pull) kalıcı hareket ekleme
  function sheetAddToTemplate(s) {
    const t = template(s.templateId);
    const inT = new Set(t.items.map((i) => i.exerciseId));
    const list = Object.values(state.exercises).filter((e) => !e.archived && !e.groupOf && !inT.has(e.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'tr'))
      .map((e) => '<button class="row-btn" data-action="tpl-pick" data-id="' + esc(e.id) + '">' + esc(e.name) + '</button>').join('');
    return '<h3>' + esc(t.name) + ' gününe ekle</h3>' +
      '<p class="muted small sheet-hint">Kalıcı olarak eklenir; bundan sonraki her ' + esc(t.name) + ' antrenmanında gelir.</p>' +
      (list ? '<p class="section-label">Mevcut hareketler</p>' + list : '') +
      '<button class="ghost-btn" data-action="new-exercise">+ Yeni hareket oluştur</button>' +
      '<div class="sheet-actions"><button class="ghost-btn" data-action="close-sheet">Kapat</button></div>';
  }

  // Ayarlar → gün → hareketin planlanan set sayısı (v38, kullanıcı isteği). Her dokunuşta kaydedilir.
  // Antrenman içi ⋯ menüsü (v38): bugünkü planlanan set −/+; günün listesindeyse "kalıcı yap" (düzenleme modunda yok)
  function plannedSetsBlock(w, ex, i) {
    const n = ex.targetSets;
    const done = workDone(ex);
    const day = w.editingEndedAt ? null : dayItemFor(w, ex);
    const dayN = day ? (day.it.targetSets || 3) : null;
    return '<div class="plan-sets"><div class="wu-row"><span>Planlanan set <span class="muted small">(bugün)</span></span>' +
      '<div class="stepper-row inline">' +
      '<button class="step" data-action="plan-step" data-ex="' + i + '" data-dir="-1"' + (n <= Math.max(1, done) ? ' disabled' : '') + ' aria-label="Bir set azalt">−</button>' +
      '<span class="plain-val">' + n + ' set</span>' +
      '<button class="step" data-action="plan-step" data-ex="' + i + '" data-dir="1"' + (n >= L.PLANNED_SETS_MAX ? ' disabled' : '') + ' aria-label="Bir set artır">+</button></div></div>' +
      (day
        ? '<p class="muted small">' + esc(day.t.name) + ' gününde ' + dayN + ' set kayıtlı' +
          (dayN === n ? '.' : ' · kapatınca kalıcı olsun mu diye sorulur.') + '</p>'
        : '') +
      '</div>';
  }

  // Hareket menüsü kapanınca (v39, kullanıcı isteği): set sayısı değiştiyse ve hareket o günün listesindeyse
  // hareket eklerken çıkan pencerenin aynısı: "Tüm Push günlerinde 2 set olsun mu?" Kalıcı yap / Sadece bugün
  async function askKeepPlannedSets(s) {
    const w = activeWorkout();
    const ex = w && w.exercises[s.ex];
    if (!ex || w.editingEndedAt || ex.targetSets === s.origSets) return;
    const day = dayItemFor(w, ex);
    if (!day || (day.it.targetSets || 3) === ex.targetSets) return;
    const n = Math.min(L.PLANNED_SETS_MAX, ex.targetSets);
    const res = await ask({ title: 'Tüm ' + day.t.name + ' günlerinde ' + n + ' set olsun mu?',
      message: 'Kalıcı yaparsan bundan sonraki her ' + day.t.name + ' antrenmanında ' + exName(ex.exerciseId) + ' ' + n + ' setle başlar.',
      ok: 'Kalıcı yap', cancel: 'Sadece bugün' });
    if (res !== true) { toast('Sadece bu antrenmanda ' + ex.targetSets + ' set'); return; }
    day.it.targetSets = n;
    persist();
    toast(day.t.name + ' gününde artık ' + n + ' set');
  }

  function sheetTplSets(s) {
    const t = template(s.t);
    const it = t && t.items[s.i];
    if (!it) return '<h3>Hareket bulunamadı</h3><div class="sheet-actions"><button class="ghost-btn" data-action="close-sheet">Kapat</button></div>';
    const n = it.targetSets || 3;
    return '<h3>' + esc(exName(it.exerciseId)) + '</h3>' +
      '<p class="muted small sheet-hint">' + esc(t.name) + ' günü · planlanan çalışma seti (ısınma hariç)</p>' +
      '<div class="stepper-row inline center-row">' +
      '<button class="step" data-action="tpl-sets-step" data-dir="-1"' + (n <= 1 ? ' disabled' : '') + ' aria-label="Bir set azalt">−</button>' +
      '<span class="plain-val">' + n + ' set</span>' +
      '<button class="step" data-action="tpl-sets-step" data-dir="1"' + (n >= L.PLANNED_SETS_MAX ? ' disabled' : '') + ' aria-label="Bir set artır">+</button></div>' +
      '<p class="muted small">Bundan sonraki her ' + esc(t.name) + ' antrenmanında bu hareket ' + n + ' setle başlar. ' +
      'Antrenman içinde de hareketin ⋯ menüsünden değiştirebilirsin.</p>' +
      '<div class="sheet-actions"><button class="primary wide" data-action="close-sheet">Tamam</button></div>';
  }

  // Antrenmanın günü ve hareketin o gündeki kaydı (makineler ana harekete göre eşlenir)
  function dayItemFor(w, ex) {
    const t = template(w.templateId);
    if (!t || !(t.items || []).length) return null;
    const p = L.machinePrimary(state.exercises, ex.exerciseId);
    const it = t.items.find((x) => L.machinePrimary(state.exercises, x.exerciseId) === p);
    return it ? { t, it } : null;
  }

  function sheetExerciseMenu(s) {
    const w = activeWorkout();
    const ex = w.exercises[s.ex];
    const e = exercise(ex.exerciseId);
    return '<h3>' + esc(exName(e.id)) + '</h3>' + tip('plan-sets') +
      '<button class="row-btn" data-action="open-exercise" data-id="' + esc(e.id) + '">📈 Gelişim grafiği ve rekorlar</button>' +
      '<button class="row-btn" data-action="edit-exercise" data-id="' + esc(e.id) + '">Ayarlar (ad, tip, adımlar' + (e.type === 'timed' ? '' : ', tekrar aralığı') + ')</button>' +
      (s.ex > 0 ? '<button class="row-btn" data-action="move" data-ex="' + s.ex + '" data-dir="-1">↑ Yukarı taşı</button>' : '') +
      (s.ex < w.exercises.length - 1 ? '<button class="row-btn" data-action="move" data-ex="' + s.ex + '" data-dir="1">↓ Aşağı taşı</button>' : '') +
      plannedSetsBlock(w, ex, s.ex) +
      '<button class="row-btn danger" data-action="remove-exercise" data-ex="' + s.ex + '">Hareketi çıkar</button>' +
      // v34: kalıcı değişikliklerin nerede yapıldığı
      '<p class="muted small sheet-hint">Taşıma, ekleme ve çıkarmada günü kalıcı değiştirmek isteyip istemediğin sorulur. ' +
      'Günleri ve set sayılarını Ayarlar\'dan da değiştirebilirsin.</p>' +
      '<div class="sheet-actions"><button class="ghost-btn" data-action="close-sheet">Kapat</button></div>';
  }

  // ---------- Olaylar ----------

  const actions = {
    'start': (el) => openSheet({ type: 'bodyweight', templateId: el.dataset.id }),
    'edit-bw': () => openSheet({ type: 'bodyweight', edit: true }),
    'bw-step': (el) => {
      const input = $sheet.querySelector('input[name="bodyWeight"]');
      const cur = L.parseNum(input.value) || lastBodyWeight() || 80;
      input.value = L.fmtNum(Math.max(0, Math.round((cur + Number(el.dataset.dir)) * 10) / 10));
    },
    'bw-skip': () => {
      const s = ui.sheet;
      closeSheet();
      if (!s.edit) startWorkout(s.templateId, null);
    },
    'resume': () => { ui.view = 'workout'; render(); },
    'go-home': () => { ui.view = 'home'; render(); window.scrollTo(0, 0); },
    'go-settings': () => { ui.view = 'settings'; render(); window.scrollTo(0, 0); },
    'finish': finishWorkout,
    'discard': () => discardWorkout(false),

    'focus': (el, ev) => {
      if (ev.target.closest('[data-action="exercise-menu"]')) return;
      ui.focus = Number(el.dataset.ex);
      render();
    },
    'step': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const d = draftFor(w, i);
      const dir = Number(el.dataset.dir);
      const e = exercise(w.exercises[i].exerciseId);
      if (el.dataset.field === 'weight') d.weight = L.stepValue(d.weight, e.weightStep, dir);
      else if (el.dataset.field === 'seconds') d.seconds = Math.max(0, (d.seconds || 0) + dir * L.timeStepOf(e));
      else d.reps = Math.max(0, (d.reps || 0) + dir);
      render();
    },
    'toggle-warmup': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const ex = w.exercises[i];
      const e = exercise(ex.exerciseId);
      const d = draftFor(w, i);
      if (!d.isWarmup) {
        // Isınma (v37): Ayarlar → Isınma seti (varsayılan 2 ağırlık adımı aşağı × 5 tekrar; vücut ağırlığında ek yük yok)
        d.isWarmup = true;
        if (e.type === 'weighted') Object.assign(d, L.warmupDraft(d.weight, e.weightStep, state.settings.warmup));
      } else {
        // Çalışma setine dön: hedef / öneri yeniden hesaplansın
        const prev = prevSetsFor(ex.exerciseId, w.id, w.startedAt).sets;
        const plan = planFor(ex, e, prev, false, w);
        d.isWarmup = false;
        const base = plan.draft || L.prefill(prev, ex.sets, ex.sets.length, e);
        d.weight = base.weight; d.reps = base.reps; d.seconds = base.seconds;
      }
      render();
    },
    'confirm-set': (el) => confirmSet(Number(el.dataset.ex)),
    'target-mode': (el) => {
      state.settings.targetMode = el.dataset.m;
      ui.drafts = {};
      ui.sw = null;
      persist();
      render();
    },
    'apply-lighter': (el) => {
      const d = draftFor(activeWorkout(), Number(el.dataset.ex));
      d.weight = Number(el.dataset.w);
      render();
    },
    'apply-target': (el) => {
      const d = draftFor(activeWorkout(), Number(el.dataset.ex));
      d.weight = Number(el.dataset.tw);
      if (el.dataset.ts) d.seconds = Number(el.dataset.ts); else d.reps = Number(el.dataset.tr);
      render();
    },
    'sw-toggle': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      if (ui.sw && ui.sw.ex === i) stopStopwatch();
      else ui.sw = { ex: i, workoutId: w.id, startedAt: Date.now() };
      render();
    },
    'open-exercise': (el) => {
      if (ui.view !== 'exercise') ui.exBack = ui.view;
      ui.exerciseId = el.dataset.id;
      ui.chartSel = null;
      ui.sheet = null;
      ui.view = 'exercise';
      render();
      window.scrollTo(0, 0);
    },
    'ex-back': () => {
      ui.view = ui.exBack || 'home';
      render();
      window.scrollTo(0, 0);
    },
    'chart-pt': (el) => { ui.chartSel = Number(el.dataset.i); render(); },
    'add-set': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const ex = w.exercises[i];
      ex.targetSets = Math.max(ex.targetSets, workDone(ex)) + 1;
      snapshotPlan(w);
      ui.focus = i;
      persist();
      render();
    },
    'edit-set': (el) => openSheet({ type: 'set', ex: Number(el.dataset.ex), si: Number(el.dataset.si), workoutId: el.dataset.w || null }),
    'delete-set': () => {
      const w = sheetWorkout();
      const ex = w.exercises[ui.sheet.ex];
      ex.sets.splice(ui.sheet.si, 1);
      // Geçmiş bir antrenmanda hareketin son seti silindiyse hareketi de kayıttan çıkar
      if (w.endedAt && !ex.sets.length) w.exercises.splice(ui.sheet.ex, 1);
      if (!w.endedAt) delete ui.drafts[ui.sheet.ex];
      persist();
      closeSheet();
      render();
      toast('Set silindi');
    },

    'tab': (el) => {
      ui.view = el.dataset.v;
      render();
      window.scrollTo(0, 0);
    },
    'open-workout': (el) => {
      ui.detailId = el.dataset.id;
      ui.view = 'detail';
      render();
      window.scrollTo(0, 0);
    },
    // Bitmiş antrenmanı kayıt ekranında yeniden aç (hareket/set eklemek için). Bitiş zamanı saklanır, kaydedince geri konur.
    'edit-exit': () => leaveEditing('exit'),
    'reopen-workout': async (el) => {
      const w = state.workouts.find((x) => x.id === el.dataset.id);
      const cur = activeWorkout();
      if (cur && cur.id !== w.id) {
        await ask({ title: 'Önce açık antrenmanı bitir', message: cur.name + ' antrenmanı hâlâ açık. Onu bitirip ya da kaydedip tekrar dene.',
          ok: 'Tamam', cancel: null });
        return;
      }
      w.editingEndedAt = w.endedAt;
      // Değişiklikleri göstermek ve gerekirse geri almak için düzenleme başındaki hali
      w.editingSnapshot = JSON.parse(JSON.stringify({ exercises: w.exercises, cardio: w.cardio }));
      w.endedAt = null;
      state.activeWorkoutId = w.id;
      persist();
      ui.view = 'workout';
      ui.focus = null;
      ui.drafts = {};
      ui.sw = null;
      render();
      window.scrollTo(0, 0);
    },
    'delete-workout': async (el) => {
      const w = state.workouts.find((x) => x.id === el.dataset.id);
      const ok = await ask({ title: 'Antrenmanı sil?',
        message: w.name + ' · ' + L.dateTr(w.startedAt) + ' kaydı ve tüm setleri kalıcı olarak silinecek.',
        ok: 'Sil', danger: true });
      if (!ok) return;
      state.workouts = state.workouts.filter((x) => x.id !== w.id);
      persist();
      ui.view = 'history';
      render();
      toast('Antrenman silindi');
    },
    'day-new': () => openSheet({ type: 'day', id: null }),
    'day-edit': (el) => openSheet({ type: 'day', id: el.dataset.t }),
    'day-delete': async () => {
      const t = template(ui.sheet.id);
      const used = state.workouts.filter((w) => w.templateId === t.id && w.endedAt).length;
      const ok = await ask({
        title: t.name + ' günü silinsin mi?',
        message: 'Gün ana ekrandan ve ayarlardan kalkar.' +
          (used ? ' ' + used + ' geçmiş antrenmanın silinmez; Geçmiş ve Özet\'te "' + t.name + '" sekmesinde görünmeye devam eder.' : ''),
        ok: 'Sil', danger: true,
      });
      if (!ok) return;
      state.templates = state.templates.filter((x) => x.id !== t.id);
      persist();
      closeSheet();
      render();
      toast(t.name + ' günü silindi');
    },
    'hist-group': (el) => { ui.histGroup = el.dataset.g; render(); },
    'ov-group': (el) => { ui.ovGroup = el.dataset.g; render(); },
    'cal-day': (el) => { ui.calSel = ui.calSel === el.dataset.key ? null : el.dataset.key; render(); },
    // v50: katalogdan hareket seçildi: ad ve kas haritası eşleşmesi doldurulur (render yok)
    'mv-pick': (el) => {
      const form = el.closest('form');
      const m = Muscles.MOVEMENTS.find((x) => x.id === el.dataset.id);
      if (!form || !m) return;
      form.querySelector('input[name="name"]').value = m.name;
      form.querySelector('#mv-select').value = m.id;
      form.querySelector('#mv-suggest').innerHTML = '';
      updateMovementField(form);
    },
    'stall-sets': (el) => {
      const w = state.workouts.find((x) => x.id === ui.summaryWorkoutId);
      const ex = w && w.exercises[Number(el.dataset.ex)];
      const day = ex && dayItemFor(w, ex);
      if (!day) return;
      const n = day.it.targetSets || 3;
      const m = Math.min(L.PLANNED_SETS_MAX, Math.max(1, n + Number(el.dataset.d)));
      if (m === n) return;
      day.it.targetSets = m;
      const e = exercise(ex.exerciseId);
      e.stallAckAt = w.endedAt;
      persist();
      toast(day.t.name + ' gününde ' + exName(e.id) + ' artık ' + m + ' set');
      render();
    },
    'stall-ack': (el) => {
      const w = state.workouts.find((x) => x.id === ui.summaryWorkoutId);
      const ex = w && w.exercises[Number(el.dataset.ex)];
      if (!ex) return;
      exercise(ex.exerciseId).stallAckAt = w.endedAt;
      persist();
      render();
    },
    'open-move': (el) => {
      ui.mvBack = ui.view === 'summary' ? 'summary' : 'moves';
      ui.mvId = el.dataset.id;
      ui.mvScroll = window.scrollY;
      ui.view = 'move';
      render();
      window.scrollTo(0, 0);
    },
    'move-back': () => {
      ui.view = ui.mvBack === 'summary' && state.workouts.some((x) => x.id === ui.summaryWorkoutId) ? 'summary' : 'moves';
      ui.mvBack = null;
      render();
      window.scrollTo(0, ui.mvScroll || 0);
    },
    'mm-kind': (el) => {
      ui.mmKind = el.dataset.k;
      render();
    },
    'ov-kind': (el) => {
      ui.ovKind = el.dataset.k;
      ui.ovOffset = 0;
      render();
    },
    'ov-shift': (el) => {
      ui.ovOffset = Math.min(0, ui.ovOffset + Number(el.dataset.dir));
      render();
    },

    'exercise-menu': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      openSheet({ type: 'exercise-menu', ex: i, origSets: w.exercises[i].targetSets });
    },
    'edit-exercise': (el) => openSheet({ type: 'exercise', id: el.dataset.id }),
    'plan-freq': (el) => {
      const t = template(el.dataset.t);
      if (!t) return;
      t.perWeek = Math.max(0, Math.min(7, perWeekOf(t) + Number(el.dataset.dir)));
      persist();
      render();
    },
    'mm-sel': (el) => {
      ui.mmSel = ui.mmSel === el.dataset.r ? null : el.dataset.r;
      render();
    },
    'new-exercise': () => {
      const from = ui.sheet;
      if (ui.view === 'workout' && activeWorkout()) {
        openSheet({ type: 'exercise', id: null, addToWorkout: true });
      } else {
        openSheet({ type: 'exercise', id: null, templateId: from && from.type === 'add-to-template' ? from.templateId : null });
      }
    },
    'tpl-add': (el) => openSheet({ type: 'add-to-template', templateId: el.dataset.t }),
    'tpl-pick': (el) => {
      const t = template(ui.sheet.templateId);
      t.items.push({ exerciseId: el.dataset.id, targetSets: 3 });
      persist();
      closeSheet();
      render();
      toast(exercise(el.dataset.id).name + ', ' + t.name + ' gününe eklendi');
    },
    'tpl-move': (el) => {
      const t = template(el.dataset.t);
      const i = Number(el.dataset.i);
      const j = i + Number(el.dataset.dir);
      if (j < 0 || j >= t.items.length) return;
      [t.items[i], t.items[j]] = [t.items[j], t.items[i]];
      persist();
      render();
    },
    'tpl-remove': async (el) => {
      const t = template(el.dataset.t);
      const i = Number(el.dataset.i);
      const e = exercise(t.items[i].exerciseId);
      const ok = await ask({ title: exName(e.id) + ' çıkarılsın mı?',
        message: t.name + ' gününün listesinden çıkar. Geçmiş kayıtların silinmez; istersen sonra tekrar ekleyebilirsin.',
        ok: 'Çıkar', danger: true });
      if (!ok) return;
      t.items.splice(i, 1);
      persist();
      render();
      toast(e.name + ', ' + t.name + ' gününden çıkarıldı');
    },
    'move': async (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const j = i + Number(el.dataset.dir);
      [w.exercises[i], w.exercises[j]] = [w.exercises[j], w.exercises[i]];
      ui.drafts = {};
      ui.sw = null;
      ui.focus = j;
      snapshotPlan(w);
      persist();
      closeSheet();
      render();
      // v34: iki hareket de günün listesindeyse sıra güne de kaydedilebilir (düzenleme modunda sorulmaz)
      const t = template(w.templateId);
      if (!t ||  w.editingEndedAt) return;
      const inDay = (x) => t.items.some((it) => L.machinePrimary(state.exercises, it.exerciseId) === L.machinePrimary(state.exercises, x.exerciseId));
      if (!inDay(w.exercises[i]) || !inDay(w.exercises[j])) { toast('Sadece bu antrenmanda taşındı'); return; }
      const res = await ask({ title: t.name + ' gününde de bu sırayla kalsın mı?',
        message: 'Kalıcı yaparsan bundan sonraki ' + t.name + ' antrenmanları bu sırayla başlar.', ok: 'Kalıcı yap', cancel: 'Sadece bugün' });
      if (res !== true) { toast('Sadece bu antrenmanda taşındı'); return; }
      t.items = L.reorderDayItems(t.items, w.exercises.map((x) => x.exerciseId), state.exercises);
      persist();
      toast(t.name + ' gününün sırası güncellendi');
    },
    'tpl-sets': (el) => openSheet({ type: 'tpl-sets', t: el.dataset.t, i: Number(el.dataset.i) }),
    'tpl-sets-step': (el) => {
      const t = template(ui.sheet.t);
      const it = t && t.items[ui.sheet.i];
      if (!it) return;
      it.targetSets = L.stepPlannedSets(it.targetSets || 3, Number(el.dataset.dir), 1);
      persist();
      render();
      renderSheet();
    },
    'plan-step': (el) => {
      const w = activeWorkout();
      const ex = w.exercises[Number(el.dataset.ex)];
      ex.targetSets = L.stepPlannedSets(ex.targetSets, Number(el.dataset.dir), workDone(ex));
      snapshotPlan(w);
      persist();
      render();
      renderSheet();
    },
    'remove-exercise': async (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const ex = w.exercises[i];
      // v33: hareket bu günün listesindeyse "günden de kalıcı çıkar" seçeneği (düzenleme modunda yok)
      const t = template(w.templateId);
      const primary = L.machinePrimary(state.exercises, ex.exerciseId);
      const inDay = t && !w.editingEndedAt ? t.items.findIndex((it) => L.machinePrimary(state.exercises, it.exerciseId) === primary) : -1;
      const others = w.exercises.some((x, xi) => xi !== i && L.machinePrimary(state.exercises, x.exerciseId) === primary);
      let fromDay = false;
      if (inDay >= 0 && !others) {
        const res = await ask({ title: exName(ex.exerciseId) + ' çıkarılsın mı?',
          message: (ex.sets.length ? 'Bu antrenmanda girdiğin setleri de silinir. ' : '') +
            'Kalıcı çıkarırsan bundan sonraki ' + t.name + ' antrenmanlarında gelmez; geçmiş kayıtların silinmez.',
          ok: 'Sadece bugün', alt: t.name + ' gününden de çıkar', cancel: 'Vazgeç', danger: ex.sets.length > 0 });
        if (!res) return;
        fromDay = res === 'alt';
      } else if (ex.sets.length && !(await ask({ title: 'Hareketi çıkar?', message: 'Bu hareketin girilen setleri de silinecek.',
        ok: 'Çıkar', danger: true }))) return;
      if (fromDay) t.items.splice(inDay, 1);
      w.exercises.splice(i, 1);
      ui.drafts = {};
      ui.sw = null;
      ui.focus = null;
      snapshotPlan(w);
      persist();
      closeSheet();
      render();
      toast(fromDay ? t.name + ' gününden kalıcı çıkarıldı' : 'Sadece bu antrenmandan çıkarıldı');
    },
    'add-exercise': () => openSheet({ type: 'add-exercise' }),
    'pick-exercise': (el) => addExerciseToWorkout(el.dataset.id),

    'pick-machine': (el) => {
      const w = activeWorkout();
      const i = Number(el.dataset.ex);
      const ex = w && w.exercises[i];
      if (!ex) return;
      if (ex.exerciseId === el.dataset.id) { if (ui.focus !== i) { ui.focus = i; render(); } return; }
      // v33: o makinenin kartı zaten varsa ona geç; bu kartta set varsa diğer makine için ayrı kart aç
      // (setler makineye ait, karışmasın). Set yoksa bu kartın makinesi değişir.
      const j = w.exercises.findIndex((x) => x.exerciseId === el.dataset.id);
      if (j >= 0) { ui.focus = j; render(); scrollToCard(j); return; }
      if (ex.sets.length) {
        w.exercises.splice(i + 1, 0, { exerciseId: el.dataset.id, targetSets: Math.max(ex.targetSets - workDone(ex), 1), sets: [] });
        ui.drafts = {};
        ui.sw = null;
        ui.focus = i + 1;
        snapshotPlan(w);
        persist();
        render();
        scrollToCard(i + 1);
        toast(L.machineName(state.exercises, el.dataset.id) + ' için ayrı kart açıldı');
        return;
      }
      ex.exerciseId = el.dataset.id;
      delete ui.drafts[i];
      if (ui.sw && ui.sw.ex === i) ui.sw = null;
      persist();
      render();
    },
    'ex-machine': (el) => { ui.exerciseId = el.dataset.id; ui.chartSel = null; render(); },
    'machine-remove': async () => {
      const id = ui.sheet.id;
      const m = state.exercises[id];
      const primaryId = m.groupOf;
      const used = state.workouts.some((w) => w.exercises.some((x) => x.exerciseId === id && x.sets.length));
      const ok = await ask({ title: exName(id) + ' kaldırılsın mı?',
        message: used ? 'Bu makinedeki geçmiş kayıtların silinmez; Geçmiş ve grafiklerde kalır. Yeni antrenmanlarda seçilemez.' : 'Bu makinede kayıt yok.',
        ok: 'Kaldır', danger: true });
      if (!ok) return;
      const aw = activeWorkout();
      if (aw) aw.exercises.forEach((x, xi) => { if (x.exerciseId === id && !x.sets.length) { x.exerciseId = primaryId; delete ui.drafts[xi]; } });
      if (used) m.retired = true;
      else {
        delete state.exercises[id];
        state.exercises[primaryId].machineIds = (state.exercises[primaryId].machineIds || []).filter((x) => x !== id);
      }
      persist();
      openSheet({ type: 'exercise', id: primaryId });
      toast('Makine kaldırıldı');
    },

    'add-cardio': (el) => openSheet({ type: 'cardio', workoutId: el.dataset.w || null }),
    'add-warmup': () => openSheet({ type: 'cardio', warmup: true }),
    'clear-partials': (el) => {
      draftFor(activeWorkout(), Number(el.dataset.ex)).partials = 0;
      render();
    },
    'add-partial': (el) => {
      if (el.dataset.draft) {
        const d = draftFor(activeWorkout(), Number(el.dataset.ex));
        d.partials = (d.partials || 0) + 1;
        render();
        return;
      }
      const set = activeWorkout().exercises[Number(el.dataset.ex)].sets[Number(el.dataset.si)];
      set.partials = (set.partials || 0) + 1;
      persist();
      render();
      toast(set.partials + ' yarım tekrar eklendi · düzeltmek için sete dokun');
    },
    'add-drop': (el) => openSheet({ type: 'drop', ex: Number(el.dataset.ex), si: Number(el.dataset.si), draft: !!el.dataset.draft, workoutId: el.dataset.w || null }),
    'edit-drop': (el) => openSheet({ type: 'drop', ex: Number(el.dataset.ex), si: Number(el.dataset.si), di: Number(el.dataset.di), draft: !!el.dataset.draft, workoutId: el.dataset.w || null }),
    'delete-drop': () => {
      const set = dropTarget(ui.sheet);
      set.drops.splice(ui.sheet.di, 1);
      if (!set.drops.length) delete set.drops;
      if (!ui.sheet.draft) persist();
      closeSheet();
      render();
      toast('Drop silindi');
    },
    'edit-cardio': (el) => openSheet({ type: 'cardio', i: Number(el.dataset.i), workoutId: el.dataset.w || null }),
    'plan-cardio': (el) => openSheet({ type: 'cardio', plan: Number(el.dataset.p) }),
    'plan-cardio-add': (el) => openSheet({ type: 'cardio', planFor: el.dataset.t }),
    'plan-cardio-edit': (el) => openSheet({ type: 'cardio', planFor: el.dataset.t, pi: Number(el.dataset.pi) }),
    'plan-cardio-delete': () => {
      const day = template(ui.sheet.planFor);
      day.cardio.splice(ui.sheet.pi, 1);
      if (!day.cardio.length) delete day.cardio;
      persist();
      closeSheet();
      render();
    },
    'delete-cardio': () => {
      sheetWorkout().cardio.splice(ui.sheet.i, 1);
      persist();
      closeSheet();
      render();
    },
    'kcal-chart': () => openSheet({ type: 'kcal', sel: null }),
    'tip-ok': (el) => {
      state.settings.tipsSeen = Object.assign({}, state.settings.tipsSeen, { [el.dataset.id]: true });
      persist();
      if (ui.sheet) renderSheet(); else render();
    },
    'tips-reset': () => {
      state.settings.tipsSeen = {};
      persist();
      render();
      toast('İpuçları yeniden gösterilecek');
    },
    'wl-next': () => { ui.welcomeStep = Math.min(welcomeSteps().length, ui.welcomeStep + 1); render(); window.scrollTo(0, 0); },
    'wl-back': () => { ui.welcomeStep = Math.max(1, ui.welcomeStep - 1); render(); window.scrollTo(0, 0); },
    'wl-program': (el) => { ui.welcomeProgram = el.dataset.id; render(); },
    'wl-finish': () => finishWelcome(),
    'kcal-day': (el) => { ui.sheet.sel = Number(el.dataset.i); renderSheet(); },
    'cardio-estimate': () => {
      const form = $sheet.querySelector('form[data-form="cardio"]');
      const est = estimateFromForm(new FormData(form));
      const note = $sheet.querySelector('#kcal-est-note');
      if (!est) { note.textContent = 'Tahmin için kilo kaydı ya da bu makinede kalorili bir kayıt gerekli.'; return; }
      form.querySelector('input[name="calories"]').value = est.kcal;
      form.querySelector('input[name="caloriesEstimated"]').value = '1';
      note.textContent = '~' + est.kcal + ' kcal tahmini · ' + estimateSource(est) + '. Makinedeki değeri yazarsan o kullanılır.';
    },
    'cf-step': (el) => {
      const input = $sheet.querySelector('input[name="' + el.dataset.name + '"]');
      const cur = L.parseNum(input.value);
      const step = Number(el.dataset.step);
      const v = cur === null ? Number(el.dataset.start) || 0
        : Math.max(0, Math.round((cur + step * Number(el.dataset.dir)) * 100) / 100);
      input.value = L.fmtNum(v);
    },
    'minutes-step': (el) => {
      const input = $sheet.querySelector('input[name="minutes"]');
      const v = Math.max(0, (parseInt(input.value, 10) || 0) + Number(el.dataset.dir));
      input.value = v;
    },

    'close-sheet': () => {
      const s = ui.sheet;
      closeSheet();
      if (s && s.type === 'exercise-menu') askKeepPlannedSets(s);
    },
    'whatsnew-ok': () => {
      state.settings.lastSeenVersion = APP_VERSION;
      persist();
      closeSheet();
    },
    'export': exportBackup,
    // Tüm verileri sıfırla: iki onay, ilkinde önce yedek alma seçeneği. Sonra ilk kurulum ekranı.
    'reset-all': async () => {
      const n = state.workouts.filter((w) => w.endedAt).length;
      const last = state.settings.lastBackupAt;
      const first = await ask({
        title: 'Tüm veriler silinsin mi?',
        message: n + ' antrenman, tüm günlerin, hareketlerin ve ayarların silinecek. ' +
          (last ? 'Son yedeğin: ' + L.dateTr(last, { noYear: true }) + '.' : 'Hiç yedek almadın.') + ' Silmeden önce yedek almanı öneririm.',
        ok: 'Sıfırla', danger: true, alt: 'Önce yedek al', cancel: 'Vazgeç',
      });
      if (first === 'alt') { await exportBackup(); return; }
      if (first !== true) return;
      const sure = await ask({
        title: 'Emin misin?', message: 'Bu işlem geri alınamaz. Yedeğin yoksa ' + n + ' antrenman kalıcı olarak gider.',
        ok: 'Evet, hepsini sil', danger: true, cancel: 'Vazgeç',
      });
      if (!sure) return;
      state = Store.initialState();
      persist();
      ui.view = 'welcome';
      ui.welcomeStep = 1;
      ui.welcomeProgram = 'push-pull';
      ui.drafts = {};
      ui.sw = null;
      ui.sheet = null;
      ui.focus = null;
      render();
      window.scrollTo(0, 0);
      toast('Tüm veriler silindi');
    },
    'wu-mode': (el) => {
      state.settings.warmup = Object.assign(L.warmupConfig(state.settings.warmup), { mode: el.dataset.m });
      ui.drafts = {};
      persist();
      render();
    },
    'all-sets': async (el) => {
      const n = Number(el.dataset.n);
      const days = state.templates.filter((t) => (t.items || []).length);
      const count = days.reduce((t, d) => t + d.items.length, 0);
      const ok = await ask({ title: 'Tüm hareketler ' + n + ' set olsun mu?',
        message: days.map((d) => d.name).join(', ') + ' günlerindeki ' + count + ' hareketin planlanan set sayısı ' + n + ' olur. Devam eden antrenman değişmez.',
        ok: 'Kalıcı yap', cancel: 'Vazgeç' });
      if (ok !== true) return;
      days.forEach((d) => d.items.forEach((it) => { it.targetSets = n; }));
      persist();
      render();
      toast('Tüm hareketler ' + n + ' set');
    },
    'rest-adj': (el) => {
      if (!ui.rest) return;
      const st = L.restState(ui.rest.startedAt, ui.rest.seconds, Date.now());
      const d = Number(el.dataset.d) || 0;
      // Süre dolduysa +15 yeni bir 15 sn başlatır
      if (st.done) { if (d > 0) ui.rest = { workoutId: ui.rest.workoutId, startedAt: Date.now(), seconds: d, alerted: false }; }
      else { ui.rest.seconds = Math.max(5, ui.rest.seconds + d); ui.rest.alerted = false; }
      tickRest();
    },
    'rest-stop': () => { ui.rest = null; const bar = document.getElementById('rest-bar'); if (bar) bar.remove(); },
    'rest-on': (el) => {
      const on = el.dataset.v === '1';
      state.settings.rest = Object.assign(L.restConfig(state.settings), { on });
      if (!on) ui.rest = null;
      persist();
      render();
    },
    'rest-set': (el) => {
      state.settings.rest = Object.assign(L.restConfig(state.settings), { seconds: Number(el.dataset.s) });
      persist();
      render();
    },
    'rest-sound': (el) => {
      state.settings.rest = Object.assign(L.restConfig(state.settings), { sound: el.dataset.v === '1' });
      persist();
      if (el.dataset.v === '1') { unlockAudio(); beep(); }
      render();
    },
    'wac': (el) => {
      state.settings.warmupAsCardio = el.dataset.v === '1';
      persist();
      render();
    },
    'rep-preset': (el) => setGeneralRange(Number(el.dataset.min), Number(el.dataset.max)),
    'rep-all': async () => {
      const g = L.generalRepRange(state);
      const own = L.ownRepExercises(state);
      const ok = await ask({ title: 'Tüm hareketler ' + g.min + '–' + g.max + ' olsun mu?',
        message: 'Kendi aralığı olan ' + own.length + ' hareket genel aralığa geçer ve bundan sonra genelle birlikte değişir.',
        list: own.map((e) => e.name + ' ' + L.repRange(e).min + '–' + L.repRange(e).max),
        ok: 'Hepsini ' + g.min + '–' + g.max + ' yap', cancel: 'Vazgeç' });
      if (ok !== true) return;
      L.applyGeneralRepRange(state, g, true);
      ui.drafts = {};
      persist();
      render();
      toast('Tüm hareketler ' + g.min + '–' + g.max);
    },
    'rep-to-general': (el) => {
      const g = L.generalRepRange(state);
      const f = el.closest('form');
      // Panelde yalnızca kutuları genele çek; kaydedince genele bağlanır
      f.querySelector('input[name="repMin"]').value = g.min;
      f.querySelector('input[name="repMax"]').value = g.max;
      el.parentElement.innerHTML = '<span class="muted">Genel aralık (' + g.min + '–' + g.max + '). Kaydet\'e basınca genele bağlanır.</span>';
    },
    'plain-step': (el) => {
      if (el.dataset.field === 'rep-min' || el.dataset.field === 'rep-max') {
        const g = L.generalRepRange(state);
        const d = Number(el.dataset.dir);
        const min = el.dataset.field === 'rep-min' ? Math.min(g.max - 1, Math.max(1, g.min + d)) : g.min;
        const max = el.dataset.field === 'rep-max' ? Math.min(50, Math.max(g.min + 1, g.max + d)) : g.max;
        if (min !== g.min || max !== g.max) setGeneralRange(min, max);
        return;
      }
      if (el.dataset.field === 'bo-steps') {
        state.settings.backoffSteps = Math.min(5, Math.max(1, (state.settings.backoffSteps || 1) + Number(el.dataset.dir)));
        ui.drafts = {};
        persist();
        render();
        return;
      }
      const wu = { 'wu-steps': ['steps', 1, 1, 10], 'wu-pct': ['percent', 5, 10, 90], 'wu-reps': ['reps', 1, 1, 30] }[el.dataset.field];
      if (wu) {
        const c = L.warmupConfig(state.settings.warmup);
        const [k, st, min, max] = wu;
        c[k] = Math.min(max, Math.max(min, c[k] + st * Number(el.dataset.dir)));
        state.settings.warmup = c;
        ui.drafts = {};
        persist();
        render();
        return;
      }
      if (el.dataset.field === 'kcal-goal') {
        state.settings.weeklyKcalGoal = Math.max(100, (state.settings.weeklyKcalGoal || 2000) + 100 * Number(el.dataset.dir));
        persist();
        render();
        return;
      }
      if (el.dataset.field === 'goal') {
        state.settings.weeklyCardioGoal = Math.max(10, (state.settings.weeklyCardioGoal || 150) + 10 * Number(el.dataset.dir));
        persist();
        render();
      }
    },
  };

  // Antrenman içinden hareket ekleme (v31): bu günde yoksa "bu güne kalıcı ekleyeyim mi?" diye sorar
  // (düzenleme modunda sormaz). Set sayısı ve değerler bu hareketin son antrenmanından gelir.
  async function addExerciseToWorkout(id, opts) {
    const w = activeWorkout();
    const primary = L.machinePrimary(state.exercises, id);
    const mid = L.lastUsedMachine(state.workouts, state.exercises, primary, w.id);
    const prev = L.lastPerformance(state.workouts, mid, w.id, w.startedAt);
    const lastWork = prev ? prev.sets.filter((x) => !x.isWarmup).length : 0;
    const targetSets = Math.min(Math.max(lastWork || 3, 1), 10);
    const t = template(w.templateId);
    const canKeep = t && !w.editingEndedAt && !t.items.some((it) => L.machinePrimary(state.exercises, it.exerciseId) === primary);
    closeSheet();
    let keep = false;
    if (canKeep) {
      const done = L.pastDayExtras(state.workouts, state.exercises, t.id, [], w.id).find((x) => x.exerciseId === primary);
      const res = await ask({
        title: t.name + ' gününe kalıcı eklensin mi?',
        message: (done ? 'Bunu daha önce ' + done.count + ' ' + t.name + ' antrenmanında yaptın (son: ' + L.dateTr(done.lastDate, { noYear: true }) + '). ' : '') +
          'Kalıcı eklersen her ' + t.name + ' antrenmanında gelir; istersen Ayarlar\'dan çıkarırsın.',
        ok: 'Kalıcı ekle', cancel: 'Sadece bugün',
      });
      keep = res === true;
    }
    w.exercises.push({ exerciseId: mid, targetSets, sets: [] });
    if (keep) t.items.push({ exerciseId: primary, targetSets });
    ui.focus = w.exercises.length - 1;
    snapshotPlan(w);
    persist();
    render();
    scrollToCard(ui.focus);
    toast(keep ? t.name + ' gününe kalıcı eklendi' : (opts && opts.created ? 'Oluşturuldu, sadece bu antrenmana eklendi' : 'Sadece bu antrenmana eklendi'));
  }

  // v48 (kullanıcı isteği): kas haritasında fareyle gezerken altındaki kasın çerçevesi görünür (render yok)
  document.addEventListener('pointerover', (ev) => {
    if (ev.pointerType === 'touch') return;
    const r = ev.target.closest && ev.target.closest('.mm-r');
    document.querySelectorAll('.mm-ol.hov').forEach((n) => { if (!r || n.dataset.r !== r.dataset.r || n.ownerSVGElement !== r.ownerSVGElement) n.classList.remove('hov'); });
    if (r) r.ownerSVGElement.querySelectorAll('.mm-ol[data-r="' + r.dataset.r + '"]').forEach((n) => n.classList.add('hov'));
  });

  document.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-action]');
    if (!el || el.tagName === 'INPUT') return;
    const fn = actions[el.dataset.action];
    if (fn) { ev.preventDefault(); fn(el, ev); }
  });

  // Ağırlık / tekrar kutusuna elle yazma.
  // Burada bilerek render() çağrılmıyor: klavye kapanırken ekranı yeniden çizmek,
  // aynı anda dokunulan "Seti kaydet" butonunu değiştirip ilk dokunuşu kaybettiriyordu.
  function isDraftInput(el) {
    return el && el.classList && el.classList.contains('step-input') && el.dataset.ex !== undefined && !!activeWorkout();
  }

  function readDraftInput(el) {
    const d = draftFor(activeWorkout(), Number(el.dataset.ex));
    const v = L.parseNum(el.value);
    if (v !== null && v >= 0) {
      if (el.dataset.field === 'weight') d.weight = Math.round(v * 1000) / 1000;
      else if (el.dataset.field === 'seconds') d.seconds = Math.round(v);
      else d.reps = Math.round(v);
    }
    return d;
  }

  document.addEventListener('input', (ev) => {
    if (ev.target.name === 'calories') {
      const flag = ev.target.form && ev.target.form.querySelector('input[name="caloriesEstimated"]');
      if (flag) flag.value = '';
    }
    if (isDraftInput(ev.target)) readDraftInput(ev.target);
    // v50: yeni hareketin adı yazılırken katalog önerileri ve kas haritası eşleşmesi (render yok)
    if (ev.target.name === 'name' && ev.target.form && ev.target.form.dataset.form === 'exercise') {
      const box = ev.target.form.querySelector('#mv-suggest');
      if (box) box.innerHTML = mvSuggestHtml(ev.target.value);
      updateMovementField(ev.target.form);
    }
    if (ev.target.name === 'movementId' && ev.target.form) updateMovementField(ev.target.form);
    // v55: Hareketler aramasi (render yok)
    if (ev.target.dataset && ev.target.dataset.mvFilter) {
      const q = ev.target.value.trim().toLocaleLowerCase('tr');
      let any = false;
      document.querySelectorAll('.mv-group').forEach((g) => {
        let n = 0;
        g.querySelectorAll('.mv-row').forEach((r) => { const ok = !q || r.dataset.s.includes(q); r.hidden = !ok; if (ok) n++; });
        g.hidden = !n; if (n) any = true;
      });
      const none = document.querySelector('.mv-none');
      if (none) none.hidden = any;
    }
    // v39: ağırlık adımı yazılırken önizleme (yalnızca kutunun metni değişir)
    if (ev.target.name === 'weightStep' && ev.target.form) {
      const box = ev.target.form.querySelector('.step-check');
      if (box) box.innerHTML = stepCheckHtml(box.dataset.id, L.parseNum(ev.target.value));
    }
  });

  document.addEventListener('change', (ev) => {
    const el = ev.target;
    if (isDraftInput(el)) {
      const d = readDraftInput(el);
      el.value = el.dataset.field === 'weight' ? L.fmtNum(d.weight) : String(el.dataset.field === 'seconds' ? d.seconds : d.reps);
    }
    if (el.name === 'movementId' && el.form) updateMovementField(el.form);
    if (el.dataset.action === 'import' && el.files && el.files[0]) {
      importBackup(el.files[0]);
      el.value = ''; // aynı dosya tekrar seçilebilsin
    }
  });

  // Kutuya dokununca içeriği seç (hızlı yazmak için)
  document.addEventListener('focusin', (ev) => {
    if (ev.target.classList && ev.target.classList.contains('step-input')) {
      setTimeout(() => { try { ev.target.select(); } catch (e) { /* yok say */ } }, 0);
    }
  });

  document.addEventListener('submit', (ev) => {
    const form = ev.target;
    ev.preventDefault();
    const f = new FormData(form);
    const kind = form.dataset.form;

    if (kind === 'exercise') {
      const name = String(f.get('name') || '').trim();
      if (!name) { toast('Ad boş olamaz'); return; }
      const step = L.parseNum(f.get('weightStep'));
      const isTimed = f.get('type') === 'timed';
      const rMin = parseInt(f.get('repMin'), 10);
      const rMax = parseInt(f.get('repMax'), 10);
      const tStep = parseInt(f.get('timeStep'), 10);
      if (!isTimed && !(rMin > 0 && rMax > rMin && rMax <= 50)) { toast('Tekrar aralığı geçersiz (ör. 6–10)'); return; }
      if (isTimed && !(tStep > 0 && tStep <= 600)) { toast('Süre adımı geçersiz (ör. 5 sn)'); return; }
      let id = form.dataset.id;
      // v50: yeni hareket katalogla eşleşmediyse hangi harekete benzediği sorulur (ya da "Haritaya katma")
      if (!id && f.has('movementId') && !f.get('movementId') && !L.guessMovement(name, Muscles)) {
        const fld = form.querySelector('.mv-field');
        if (fld) { fld.classList.add('need'); fld.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        toast('Bu hangi harekete benziyor? Listeden seç ya da "Haritaya katma" de');
        return;
      }
      let addedTo = null;
      const toWorkout = !id && !!(ui.sheet && ui.sheet.addToWorkout && activeWorkout());
      if (!id) {
        // Ayarlar'dan: gün seçimi zorunlu, kalıcı eklenir. Antrenman içinden: sadece o antrenmana.
        const t = toWorkout ? null : template(f.get('templateId'));
        if (!toWorkout && !t) { toast('Push ya da Pull seç'); return; }
        id = Store.uid('ex');
        state.exercises[id] = { id, name, type: 'weighted', weightStep: 2.5, machineSetting: '',
          repMin: L.generalRepRange(state).min, repMax: L.generalRepRange(state).max, primaryMuscles: [], secondaryMuscles: [], archived: false, isCustom: true };
        if (t) {
          t.items.push({ exerciseId: id, targetSets: 3 });
          addedTo = t;
        }
      }
      const e = state.exercises[id];
      e.name = name;
      if (step && step > 0) e.weightStep = step;
      e.type = f.get('type') || e.type;
      if (isTimed) e.timeStep = tStep;
      else {
        // v40: genelden farklı girilirse harekete özel; genelle aynıysa genele bağlı
        const gr = L.generalRepRange(state);
        if (e.repMin !== rMin || e.repMax !== rMax || e.repOwn === undefined) e.repOwn = !(rMin === gr.min && rMax === gr.max);
        e.repMin = rMin; e.repMax = rMax;
      }
      if (e.type === 'weighted') readMaxField(f, e); else { delete e.maxed; delete e.maxWeight; }
      if (f.has('movementId')) { const mv = String(f.get('movementId') || ''); if (mv) e.movementId = mv; else delete e.movementId; }
      // Makineler (v30): birim ve Makine 1'in adı; ad, tip ve aralıklar diğer makinelere de geçer
      if (f.get('unit')) { if (f.get('unit') === 'lb') e.unit = 'lb'; else delete e.unit; }
      if (f.has('machineName')) { const mn = String(f.get('machineName') || '').trim(); if (mn) e.machineName = mn; else delete e.machineName; }
      L.machineIds(state.exercises, id, true).slice(1).forEach((mid) => {
        Object.assign(state.exercises[mid], { name: e.name, type: e.type, repMin: e.repMin, repMax: e.repMax, repOwn: e.repOwn, timeStep: e.timeStep });
        if (e.timeStep === undefined) delete state.exercises[mid].timeStep;
      });
      const addMachine = ev.submitter && ev.submitter.name === 'addMachine';
      let newMachine = null;
      if (addMachine) {
        newMachine = Store.uid('ex');
        state.exercises[newMachine] = { id: newMachine, name: e.name, type: e.type, weightStep: e.weightStep, machineSetting: '',
          repMin: e.repMin, repMax: e.repMax, repOwn: e.repOwn, primaryMuscles: [], secondaryMuscles: [], archived: false, isCustom: true, groupOf: id };
        if (e.unit) state.exercises[newMachine].unit = e.unit;
        if (e.timeStep) state.exercises[newMachine].timeStep = e.timeStep;
        e.machineIds = (e.machineIds || []).concat(newMachine);
      }
      // Devam eden antrenmanda bu hareketin henüz kaydedilmemiş seti yeni ayarlarla yeniden hesaplansın
      const aw = activeWorkout();
      if (aw) aw.exercises.forEach((x, xi) => { if (x.exerciseId === id) delete ui.drafts[xi]; });
      persist();
      if (newMachine) {
        render();
        openSheet({ type: 'exercise', id: newMachine });
        toast('Makine eklendi: adını, adımını ve birimini ayarla');
        return;
      }
      closeSheet();
      if (toWorkout) {
        addExerciseToWorkout(id, { created: true });
      } else {
        render();
        toast(addedTo ? addedTo.name + ' gününe eklendi' : 'Kaydedildi');
      }
      return;
    }

    if (kind === 'machine') {
      const m = state.exercises[form.dataset.id];
      const step = L.parseNum(f.get('weightStep'));
      if (!(step > 0)) { toast('Ağırlık adımı geçersiz'); return; }
      m.weightStep = step;
      if (f.get('unit') === 'lb') m.unit = 'lb'; else delete m.unit;
      const mn = String(f.get('machineName') || '').trim();
      if (mn) m.machineName = mn; else delete m.machineName;
      readMaxField(f, m);
      const aw = activeWorkout();
      if (aw) aw.exercises.forEach((x, xi) => { if (x.exerciseId === m.id) delete ui.drafts[xi]; });
      persist();
      render();
      openSheet({ type: 'exercise', id: m.groupOf });
      toast('Kaydedildi');
      return;
    }

    if (kind === 'set') {
      const w = sheetWorkout();
      const set = w.exercises[ui.sheet.ex].sets[ui.sheet.si];
      const weight = L.parseNum(f.get('weight'));
      const reps = parseInt(f.get('reps'), 10);
      const seconds = parseInt(f.get('seconds'), 10);
      if (weight !== null && weight >= 0) set.weight = weight;
      if (reps > 0) set.reps = reps;
      if (seconds > 0) set.seconds = seconds;
      if (f.has('partials')) { const pr = parseInt(f.get('partials'), 10); if (pr > 0) set.partials = pr; else delete set.partials; }
      set.isWarmup = f.get('isWarmup') === 'on';
      if (!w.endedAt) delete ui.drafts[ui.sheet.ex];
      persist();
      closeSheet();
      render();
      return;
    }

    if (kind === 'day') {
      const name = String(f.get('name') || '').trim();
      if (!name) { toast('Gün adı boş olamaz'); return; }
      const id = ui.sheet.id;
      const clash = state.templates.some((t) => t.id !== id && t.name.toLocaleLowerCase('tr') === name.toLocaleLowerCase('tr'));
      if (clash) { toast('Bu isimde bir gün zaten var'); return; }
      if (id) {
        template(id).name = name;
        // Bu günün geçmiş antrenmanları da yeni adı alsın (Geçmiş/Özet'te tek isim görünsün)
        for (const w of state.workouts) if (w.templateId === id) w.name = name;
        toast('Kaydedildi');
      } else {
        // Yeni güç günü, "Sadece kardiyo"nun önüne eklenir
        const kindSel = f.get('kind') === 'cardio' ? 'cardio' : 'strength';
        const t = { id: Store.uid('t'), name, kind: kindSel, items: [] };
        const ci = state.templates.findIndex((x) => x.kind === 'cardio');
        if (kindSel === 'cardio' || ci === -1) state.templates.push(t); else state.templates.splice(ci, 0, t);
        toast(name + ' günü eklendi, şimdi hareket ekleyebilirsin');
        ui.view = 'settings';   // ana ekrandan eklendiyse hareket eklemek için Ayarlar'a geç
      }
      persist();
      closeSheet();
      render();
      return;
    }

    if (kind === 'bodyweight') {
      const raw = String(f.get('bodyWeight') || '').trim();
      const bw = raw ? L.parseNum(raw) : null;
      if (raw && !(bw >= 25 && bw <= 350)) { toast('Geçerli bir kilo gir (ör. 88,5)'); return; }
      const s = ui.sheet;
      closeSheet();
      if (s.edit) {
        setWorkoutBodyWeight(activeWorkout(), bw);
        persist();
        render();
        toast('Kilo kaydedildi');
      } else {
        startWorkout(s.templateId, bw);
      }
      return;
    }

    if (kind === 'cardio') saveCardio(f);

    if (kind === 'drop') {
      const weight = L.parseNum(f.get('weight'));
      const reps = parseInt(f.get('reps'), 10);
      if (!(weight !== null && weight >= 0) || !(reps > 0)) { toast('Ağırlık ve tekrar gir'); return; }
      const set = dropTarget(ui.sheet);
      const isEdit = ui.sheet.di !== undefined;
      set.drops = set.drops || [];
      if (isEdit) Object.assign(set.drops[ui.sheet.di], { weight, reps });
      else set.drops.push({ id: Store.uid('d'), weight, reps, completedAt: new Date().toISOString() });
      if (!ui.sheet.draft) persist();
      closeSheet();
      render();
      toast(isEdit ? 'Kaydedildi' : 'Drop eklendi');
      return;
    }

    if (kind === 'welcome-profile') {
      const h = parseInt(f.get('heightCm'), 10);
      const a = parseInt(f.get('age'), 10);
      if (f.get('heightCm') && !(h >= 100 && h <= 250)) { toast('Boy 100–250 cm arası olmalı'); return; }
      if (f.get('age') && !(a >= 10 && a <= 100)) { toast('Yaş 10–100 arası olmalı'); return; }
      if (h || a || f.get('sex')) state.settings.profile = { heightCm: h || null, age: a || null, sex: f.get('sex') || null };
      finishWelcome();
    }

    if (kind === 'profile') {
      const h = parseInt(f.get('heightCm'), 10);
      const a = parseInt(f.get('age'), 10);
      if (f.get('heightCm') && !(h >= 100 && h <= 250)) { toast('Boy 100–250 cm arası olmalı'); return; }
      if (f.get('age') && !(a >= 10 && a <= 100)) { toast('Yaş 10–100 arası olmalı'); return; }
      state.settings.profile = { heightCm: h || null, age: a || null, sex: f.get('sex') || null };
      persist();
      render();
      toast('Profil kaydedildi');
    }
  });

  async function saveCardio(f) {
    const minutes = parseInt(f.get('minutes'), 10);
    if (!(minutes > 0)) { toast('Süre girmelisin'); return; }
    if (ui.sheet.planFor) {   // v59: günün sabit kardiyosu
      const day = template(ui.sheet.planFor);
      const base = cardioFormEntry(f);
      const item = { id: Store.uid('pc'), type: base.type, minutes, settings: base.settings, warmup: f.get('warmup') === 'on' ? true : undefined };
      day.cardio = day.cardio || [];
      if (ui.sheet.pi !== undefined) { item.id = day.cardio[ui.sheet.pi].id; day.cardio[ui.sheet.pi] = item; } else day.cardio.push(item);
      persist();
      closeSheet();
      render();
      toast(day.name + ' gününe sabit kardiyo kaydedildi');
      return;
    }
    const w = sheetWorkout();
    const base = cardioFormEntry(f);
    let kcal = parseInt(f.get('calories'), 10);
    let estimated = kcal > 0 && f.get('caloriesEstimated') === '1';
    // Kalori isteğe bağlı ama boşsa hatırlat; tahmin varsa onu öner
    if (!(kcal > 0)) {
      const est = estimateFromForm(f);
      const r = await ask(est
        ? { title: 'Kalori girmedin', message: 'Makinedeki değeri girebilirsin ya da tahmini kullanabilirsin (' + estimateSource(est) + '). Sonradan düzeltebilirsin.',
          ok: 'Tahmini kullan (~' + est.kcal + ' kcal)', alt: 'Geri dön, gireyim', cancel: 'Boş bırak' }
        : { title: 'Kalori girmedin', message: 'Kalorisiz kaydedilecek; sonradan bu kayda dokunup ekleyebilirsin.',
          ok: 'Boş kaydet', cancel: 'Geri dön, gireyim' });
      if (r === 'alt' || (!est && r !== true)) {
        const input = $sheet.querySelector('input[name="calories"]');
        if (input) input.focus();
        return;
      }
      if (r === true && est) { kcal = est.kcal; estimated = true; }
    }
    const entry = {
      id: Store.uid('c'),
      type: base.type,
      minutes,
      distanceKm: L.parseNum(f.get('distanceKm') || '') || null,
      calories: kcal > 0 ? kcal : null,
      caloriesEstimated: kcal > 0 && estimated ? true : undefined,
      settings: base.settings,
      avgHr: null,
      warmup: f.get('warmup') === 'on' ? true : undefined,
    };
    if (ui.sheet.plan !== undefined && w.plannedCardio && w.plannedCardio[ui.sheet.plan]) entry.planId = w.plannedCardio[ui.sheet.plan].id;
    if (ui.sheet.i !== undefined) {
      const old = w.cardio[ui.sheet.i];
      entry.id = old.id;
      if (old.difficulty) entry.difficulty = old.difficulty; // eski kayıttaki değer kaybolmasın
      if (old.planId) entry.planId = old.planId;
      w.cardio[ui.sheet.i] = entry;
    } else {
      w.cardio.push(entry);
    }
    if (entry.warmup) {
      const lw = state.settings.lastWarmup || {};
      state.settings.lastWarmup = { type: entry.type, minutes: entry.minutes, settings: Object.assign({}, lw.settings, { [entry.type]: entry.settings }) };
    } else {
      state.settings.lastCardioType = entry.type;
      state.settings.lastCardioMinutes = entry.minutes;
      state.settings.lastCardioSettings = Object.assign({}, state.settings.lastCardioSettings, { [entry.type]: entry.settings });
    }
    persist();
    closeSheet();
    render();
    toast(entry.warmup ? 'Isınma kaydedildi' : 'Kardiyo kaydedildi');
  }

  // ---------- Yedekleme ----------

  // iPhone/iPad'de paylaşım penceresi ("Dosyalar'a Kaydet" orada). Bilgisayarda doğrudan indirme;
  // Mac'teki Chrome'un paylaşım penceresinde kaydetme seçeneği yok ve dosya paylaşımı başarısız olabiliyor.
  function isIOS() {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function downloadFile(file) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function markBackedUp(msg) {
    state.settings.lastBackupAt = new Date().toISOString();
    persist();
    render();
    toast(msg);
  }

  async function exportBackup() {
    const text = Store.exportJson(state);
    const name = L.backupFileName(new Date()); // "Progressive 2 Kasım 2026.json"
    const file = new File([text], name, { type: 'application/json' });
    if (isIOS() && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        markBackedUp('Yedek kaydedildi');
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return; // kullanıcı paylaşımı kapattı
        console.warn('Paylaşım başarısız, indirmeye geçiliyor', e);
      }
    }
    try {
      downloadFile(file);
      markBackedUp(isIOS() ? 'Yedek indirildi' : 'Yedek İndirilenler klasörüne kaydedildi');
    } catch (e) {
      console.error(e);
      ask({ title: 'Yedek alınamadı', message: 'Dosya oluşturulurken bir sorun çıktı. Tekrar dener misin?', cancel: null });
    }
  }

  function importBackup(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      let info;
      try {
        info = Store.backupInfo(state, String(reader.result));
      } catch (e) {
        ask({ title: 'Yedek yüklenemedi', message: e.message, cancel: null });
        return;
      }
      const when = info.exportedAt ? L.dateTr(info.exportedAt, { withTime: true }) : 'bilinmiyor';
      const day = (iso) => (iso ? L.dateTr(iso, { noYear: true }) : 'yok');
      const dayTime = (iso) => (iso ? L.dateTr(iso, { noYear: true, withTime: true }) : 'yok');

      if (info.identical) {
        ask({
          title: 'Bu yedek zaten güncel',
          message: 'Yedekteki veriler uygulamadakiyle birebir aynı (' + info.backupCount + ' antrenman, son: ' +
            day(info.backupLatest) + '). Hiçbir şey değiştirilmedi.',
          cancel: null,
        });
        return;
      }

      const opts = info.isOlder
        ? {
          title: 'Bu yedek daha eski',
          message: 'Yedek tarihi: ' + when + '. Yedekteki son antrenman ' + dayTime(info.backupLatest) +
            ', uygulamadaki son antrenman ' + dayTime(info.currentLatest) + '. Yüklersen sonradan girdiğin ' +
            info.newerInCurrent + ' antrenman silinir.',
          ok: 'Yine de yükle', danger: true,
        }
        : {
          title: 'Yedeği geri yükle?',
          message: 'Yedek tarihi: ' + when + ' · ' + info.backupCount + ' antrenman (son: ' + day(info.backupLatest) +
            '). Bu cihazdaki mevcut verinin yerini alacak.',
          ok: 'Geri yükle',
        };
      if (!(await ask(opts))) return;
      // "Son yedek" bilgisi kaybolmasın: bu cihazdaki son yedek ile yüklenen dosyanın tarihinden yenisi
      const prevBackup = state.settings.lastBackupAt;
      state = info.data;
      const latest = [prevBackup, state.settings.lastBackupAt, info.exportedAt].filter(Boolean)
        .sort((a, b) => new Date(b) - new Date(a))[0] || null;
      state.settings.lastBackupAt = latest;
      state.settings.lastSeenVersion = APP_VERSION;
      persist();
      ui.view = state.activeWorkoutId ? 'workout' : 'home';
      ui.drafts = {};
      ui.sw = null;
      render();
      toast('Yedek geri yüklendi');
    };
    reader.readAsText(file);
  }

  // ---------- Başlat ----------

  // Mevcut antrenman için plan anlık görüntüsü yoksa oluştur (şablon önerisi için)
  const aw = activeWorkout();
  if (aw && !aw._plan) {
    const t = template(aw.templateId);
    aw._plan = t ? t.items.map((i) => ({ exerciseId: i.exerciseId, targetSets: i.targetSets })) : null;
  }

  // İpuçlarından önce kullanmaya başlamış olanlar: hepsi görülmüş sayılır (Ayarlar'dan yeniden açılabilir)
  if (state.onboarded && !state.settings.tipsSeen) { state.settings.tipsSeen = { _existing: true }; persist(); }
  render();
  checkWhatsNew();
  // Kayıtlar yalnızca bu cihazda: tarayıcıdan kalıcı depolama iste (yer daralınca otomatik silinmesin)
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* desteklenmiyor */ }

  // Geçen süreyi dakikada bir güncelle
  setInterval(() => {
    const el = document.getElementById('elapsed');
    const w = activeWorkout();
    if (el && w && !w.editingEndedAt) el.textContent = minutesSince(w.startedAt) + ' dk · ' + w.exercises.reduce((t, e) => t + e.sets.length, 0) + ' set';
  }, 30000);

  // Çevrimdışı çalışma (sadece http/https üzerinden açıldığında)
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    // Yeni sürüm devreye girince sayfayı bir kez yenile (eski sürümde takılı kalmamak için).
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch((e) => console.warn('SW kaydı başarısız', e));
  }

  // Testler için
  window.__progressive = { get state() { return state; }, ui, actions, render };
})();
