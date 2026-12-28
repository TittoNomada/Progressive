/*
 * Saf hesaplama fonksiyonları (arayüzden bağımsız, birim testli).
 * Tarayıcıda window.Logic, Node'da require('./logic.js').
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EPS = 1e-9;
  // Tahmini 1RM (Epley) yalnızca 10 tekrar ve altında güvenilir kabul edilir.
  const E1RM_MAX_REPS = 10;

  // ---------- Biçimlendirme ----------

  // 32.5 -> "32,5", 47 -> "47", 6.25 -> "6,25"
  function fmtNum(n) {
    if (n === null || n === undefined || isNaN(n)) return '–';
    const r = Math.round(n * 100) / 100;
    return String(r).replace('.', ',');
  }

  // Türkçe ondalık virgülü de kabul eden sayı okuma
  function parseNum(text) {
    if (typeof text === 'number') return text;
    const v = parseFloat(String(text).trim().replace(',', '.'));
    return isNaN(v) ? null : v;
  }

  // 45 -> "45 sn", 90 -> "1:30 dk"
  function fmtDuration(sec) {
    const n = Math.max(0, Math.round(Number(sec) || 0));
    if (n < 60) return n + ' sn';
    return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0') + ' dk';
  }

  function formatSet(type, set) {
    if (!set) return '–';
    if (type === 'timed') {
      return (set.weight > 0 ? '+' + fmtNum(set.weight) + ' kg · ' : '') + fmtDuration(set.seconds);
    }
    const reps = set.reps;
    if (type === 'bodyweight') {
      return (set.weight > 0 ? 'VA+' + fmtNum(set.weight) : 'VA') + '×' + reps;
    }
    if (type === 'assisted') {
      return 'destek ' + fmtNum(set.weight) + '×' + reps;
    }
    return fmtNum(set.weight) + '×' + reps;
  }

  // ---------- Makineler (v30) ----------
  // Bir hareketin birden çok makinesi olabilir (farklı ağırlık adımı / birim). Her makine ayrı bir hareket kaydıdır:
  // ana hareket `machineIds: [id2, id3]` tutar, diğerleri `groupOf: anaId`. Günler (şablonlar) yalnızca ana hareketi içerir.
  // Hedef, rekor, grafik makine makine ayrıdır (ağırlıklar makineler arasında karşılaştırılamaz).

  function machinePrimary(exercises, id) {
    const e = exercises[id];
    return e && e.groupOf && exercises[e.groupOf] ? e.groupOf : id;
  }

  // Grubun makineleri sırayla; retired: true olanlar (kaldırılmış) yalnızca includeRetired ile
  function machineIds(exercises, id, includeRetired) {
    const p = machinePrimary(exercises, id);
    const ids = [p].concat(((exercises[p] && exercises[p].machineIds) || []).filter((x) => exercises[x]));
    return includeRetired ? ids : ids.filter((x) => x === p || !exercises[x].retired);
  }

  function hasMachines(exercises, id) {
    return machineIds(exercises, id, true).length > 1;
  }

  function machineName(exercises, id) {
    const ids = machineIds(exercises, id, true);
    const e = exercises[id] || {};
    return e.machineName || 'Makine ' + (ids.indexOf(id) + 1);
  }

  // Görünen ad: makinesi olan harekette "Chest press · Makine 2"
  function exerciseLabel(exercises, id) {
    const p = exercises[machinePrimary(exercises, id)];
    const name = (p && p.name) || (exercises[id] && exercises[id].name) || id;
    return hasMachines(exercises, id) ? name + ' · ' + machineName(exercises, id) : name;
  }

  function unitOf(e) { return e && e.unit === 'lb' ? 'lb' : 'kg'; }

  // Antrenman başında hangi makine: grubun en son kullanılan (seti olan) makinesi, yoksa ana makine
  function lastUsedMachine(workouts, exercises, id, excludeId) {
    const ids = machineIds(exercises, id);
    const p = machinePrimary(exercises, id);
    const done = (workouts || []).filter((w) => w.id !== excludeId).sort(byStartDesc);
    for (const w of done) {
      const hit = (w.exercises || []).find((x) => ids.includes(x.exerciseId) && (x.sets || []).length);
      if (hit) return hit.exerciseId;
    }
    return p;
  }

  // Bu günün (şablonun) geçmiş antrenmanlarında yapılmış ama şablonda olmayan hareketler (v31).
  // Makineler ana harekete toplanır. Dönüş: [{ exerciseId (ana), lastDate, count }] en yeni önce.
  function pastDayExtras(workouts, exercises, templateId, excludePrimaryIds, excludeWorkoutId) {
    const skip = new Set(excludePrimaryIds || []);
    const map = {};
    (workouts || []).filter((w) => w.templateId === templateId && w.endedAt && w.id !== excludeWorkoutId).forEach((w) => {
      const seen = new Set();
      (w.exercises || []).forEach((x) => {
        if (!(x.sets || []).length) return;
        const p = machinePrimary(exercises || {}, x.exerciseId);
        if (skip.has(p) || seen.has(p) || !(exercises || {})[p]) return;
        seen.add(p);
        const m = map[p] || (map[p] = { exerciseId: p, lastDate: w.startedAt, count: 0 });
        m.count += 1;
        if (new Date(w.startedAt) > new Date(m.lastDate)) m.lastDate = w.startedAt;
      });
    });
    return Object.values(map).sort((a, b) => new Date(b.lastDate) - new Date(a.lastDate));
  }

  // Günün hareket sırasını antrenmandaki sıraya göre güncelle (v34). Antrenmanda olmayan hareketler yerinde kalır;
  // antrenmanda olanlar kendi aralarında antrenmandaki sırayı alır. Makineler ana harekete göre eşlenir.
  function reorderDayItems(items, workoutExerciseIds, exercises) {
    const order = [];
    (workoutExerciseIds || []).forEach((id) => { const p = machinePrimary(exercises || {}, id); if (!order.includes(p)) order.push(p); });
    const prim = (it) => machinePrimary(exercises || {}, it.exerciseId);
    const present = (items || []).filter((it) => order.includes(prim(it))).sort((a, b) => order.indexOf(prim(a)) - order.indexOf(prim(b)));
    let k = 0;
    return (items || []).map((it) => (order.includes(prim(it)) ? present[k++] : it));
  }

  // Ağırlık adımı kontrolü (v39): son kayıtlardaki ağırlıklar bu adımın katı mı? Değilse uyan en büyük adımı öner.
  // sets: o hareketin son çalışma setleri (en yeni önce). Dönüş: { lastWeight, mismatched: [ağırlık], suggested }
  const STEP_CANDIDATES = [10, 5, 2.5, 2, 1.25, 1, 0.5];
  function weightStepCheck(sets, step) {
    const st = Number(step) || 0;
    const ws = (sets || []).map((x) => Number(x && x.weight) || 0).filter((v) => v > 0);
    const isMult = (v, d) => Math.abs(v / d - Math.round(v / d)) < 1e-6;
    const distinct = [...new Set(ws)];
    const mismatched = st > 0 ? distinct.filter((v) => !isMult(v, st)) : [];
    const suggested = mismatched.length ? (STEP_CANDIDATES.find((d) => distinct.every((v) => isMult(v, d))) || null) : null;
    return { lastWeight: ws.length ? ws[0] : null, mismatched, suggested };
  }

  // Planlanan çalışma seti sayısını bir adım değiştir (v38, Ayarlar ve antrenman içi −/+).
  // En az max(1, yapılan çalışma seti), en çok 10 (zaten 10'dan fazlaysa artırılmaz, azaltılabilir).
  const PLANNED_SETS_MAX = 10;
  function stepPlannedSets(current, dir, done) {
    const cur = Math.max(1, Math.round(Number(current) || 1));
    const min = Math.max(1, Number(done) || 0);
    const next = cur + (Number(dir) > 0 ? 1 : -1);
    if (next > cur) return Math.max(min, cur >= PLANNED_SETS_MAX ? cur : next);
    return Math.max(min, next);
  }

  // Isınma seti önerisi (v37, Ayarlar → Isınma seti). cfg: { mode: 'steps' | 'percent', steps, percent, reps }.
  // steps: çalışma ağırlığından N ağırlık adımı aşağısı (30 kg, adım 2,5, 2 adım → 25). percent: yüzdesi, adıma aşağı yuvarlanır.
  const WARMUP_DEFAULT = { mode: 'steps', steps: 2, percent: 50, reps: 5 };
  function warmupConfig(cfg) { return Object.assign({}, WARMUP_DEFAULT, cfg || {}); }
  function warmupDraft(weight, step, cfg) {
    const c = warmupConfig(cfg);
    const st = Number(step) || 2.5;
    const w = Number(weight) || 0;
    const v = c.mode === 'percent' ? Math.floor((w * c.percent / 100) / st + 1e-9) * st : w - c.steps * st;
    return { weight: Math.max(0, Math.round(v * 1000) / 1000), reps: c.reps };
  }

  // Drop setleriyle birlikte (v27): "80×8 + drop 60×6 + drop 50×6". Drop'lar ayrı çalışma seti sayılmaz.
  function formatSetFull(type, set) {
    const drops = (set && set.drops) || [];
    // v33: yarım tekrar (zorlanarak, tam açılmadan): "80×8 +2 yarım". Tekrar sayısına, hedefe ve rekora girmez.
    const pr = set && set.partials > 0 ? ' +' + set.partials + ' yarım' : '';
    return formatSet(type, set) + pr + drops.map((d) => ' + drop ' + formatSet(type, d)).join('');
  }

  // Drop seti önerisi: ana setin (ya da son drop'un) ~%20 hafifi, ağırlık adımına aşağı yuvarlanır; tekrar aynı
  function dropDraft(ex, set) {
    const drops = (set && set.drops) || [];
    const base = drops.length ? drops[drops.length - 1] : set;
    const step = (ex && ex.weightStep) || 2.5;
    const w = Number(base && base.weight) || 0;
    return { weight: Math.max(0, Math.floor((w * 0.8) / step + 1e-9) * step), reps: (base && base.reps) || 8 };
  }

  // ---------- Ağırlık adımı ----------

  function stepValue(value, step, direction) {
    const v = (Number(value) || 0) + direction * (Number(step) || 0);
    return Math.max(0, Math.round(v * 1000) / 1000);
  }

  // ---------- En iyi set ----------

  // Epley. 10 tekrarın üstünde formül şişirdiği için 10 tekrar sayılır;
  // böylece aynı ağırlıkta daha çok tekrar asla daha kötü görünmez.
  function e1rm(weight, reps) {
    if (!(reps > 0) || !(weight >= 0)) return 0;
    const r = Math.min(reps, E1RM_MAX_REPS);
    return weight * (1 + r / 30);
  }

  function isWorkingSet(set) {
    return !!set && !set.isWarmup && (set.reps > 0 || set.seconds > 0);
  }

  // Karşılaştırma için skor dizisi (sözlük sırasıyla büyük olan daha iyi).
  function setScore(type, set) {
    // Vücut ağırlığı: asıl ölçüt tekrar; tekrar eşitse ek ağırlık. O günkü kilo karşılaştırmaya girmez.
    if (type === 'bodyweight') return [set.reps, set.weight || 0];
    // Süreli (plank vb.): asıl ölçüt süre; eşitse ek ağırlık
    if (type === 'timed') return [set.seconds || 0, set.weight || 0];
    if (type === 'assisted') return [-(set.weight || 0), set.reps];
    return [e1rm(set.weight, set.reps), set.reps];
  }

  function compareScores(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (a[i] || 0) - (b[i] || 0);
      if (Math.abs(d) > EPS) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  // Vücut ağırlığı hareketinde toplam yük = o günkü kilo + ek ağırlık (kilo girildiyse).
  // Şimdilik sadece kayıt/hacim için; ↑/↓ karşılaştırmasında kullanılmıyor.
  function totalLoad(set) {
    return set && set.bodyWeight > 0 ? set.bodyWeight + (set.weight || 0) : null;
  }

  // a, b'den iyiyse 1, kötüyse -1, eşitse 0.
  function compareSets(type, a, b) {
    return compareScores(setScore(type, a), setScore(type, b));
  }

  function bestSet(type, sets) {
    let best = null;
    for (const s of sets || []) {
      if (!isWorkingSet(s)) continue;
      if (!best || compareSets(type, s, best) > 0) best = s;
    }
    return best;
  }

  // 'up' | 'down' | 'same' | 'new' | null
  function trend(type, prevBest, curBest) {
    if (!curBest) return null;
    if (!prevBest) return 'new';
    const c = compareSets(type, curBest, prevBest);
    return c > 0 ? 'up' : c < 0 ? 'down' : 'same';
  }

  // ---------- Hedef önerisi (çift ilerleme) ----------

  function repRange(ex) {
    const min = ex && ex.repMin > 0 ? ex.repMin : 6;
    const max = ex && ex.repMax > min ? ex.repMax : Math.max(min + 4, 12);
    return { min, max };
  }

  // Genel tekrar aralığı (v40, kullanıcı isteği): ağırlık × tekrar hareketlerinin çoğu bu aralıkla gider,
  // bazı hareketler kendi aralığını tutar. settings.repRange yoksa en sık kullanılan aralık (yoksa 8–12).
  // Hareket genele bağlıysa (repOwn false ya da tanımsız ve aralığı genelle aynı) genel değişince o da değişir.
  const REP_PRESETS = [[5, 9], [6, 10], [8, 12], [10, 15]];
  function rangeOk(r) { return !!r && r.min > 0 && r.max > r.min && r.max <= 50; }
  function repTracked(ex) { return !!ex && ex.type === 'weighted'; }
  function generalRepRange(state) {
    const st = state && state.settings && state.settings.repRange;
    if (rangeOk(st)) return { min: st.min, max: st.max };
    const counts = {};
    let best = null;
    Object.values((state && state.exercises) || {}).forEach((ex) => {
      if (!repTracked(ex) || ex.groupOf || ex.retired || ex.archived) return;
      const r = repRange(ex);
      const k = r.min + '-' + r.max;
      counts[k] = (counts[k] || 0) + 1;
      if (!best || counts[k] > counts[best]) best = k;
    });
    if (!best) return { min: 8, max: 12 };
    const [min, max] = best.split('-').map(Number);
    return { min, max };
  }
  function followsGeneral(ex, general) {
    if (!repTracked(ex) || ex.repOwn === true) return false;
    const r = repRange(ex);
    return ex.repOwn === false ? true : r.min === general.min && r.max === general.max;
  }
  // Genel aralığı değiştir: genele bağlı hareketler (makineleri dahil) yeni aralığa geçer; kendi aralığı olanlar kalır.
  // all: true → hepsi genele çekilir. Dönüş: değişen hareket sayısı (ana hareketler).
  function applyGeneralRepRange(state, range, all) {
    if (!rangeOk(range)) return 0;
    const old = generalRepRange(state);
    let n = 0;
    Object.values(state.exercises).forEach((ex) => {
      if (!repTracked(ex)) return;
      if (all || followsGeneral(ex, old)) {
        const r = repRange(ex);
        if (!ex.groupOf && (r.min !== range.min || r.max !== range.max)) n++;
        ex.repMin = range.min;
        ex.repMax = range.max;
        ex.repOwn = false;
      }
    });
    state.settings.repRange = { min: range.min, max: range.max };
    return n;
  }
  // Genelden farklı aralığı olan ana hareketler (Ayarlar'da liste)
  function ownRepExercises(state) {
    const g = generalRepRange(state);
    return Object.values(state.exercises).filter((ex) => repTracked(ex) && !ex.groupOf && !ex.retired && !ex.archived && !followsGeneral(ex, g));
  }

  function timeStepOf(ex) {
    return ex && ex.timeStep > 0 ? ex.timeStep : 5;
  }

  // Taslak (giriş kutuları) için setin değerleri
  function draftOf(s) {
    return s.seconds > 0 ? { weight: s.weight || 0, seconds: s.seconds } : { weight: s.weight || 0, reps: s.reps };
  }

  // Geçen seferin aynı sıradaki setine göre bu setin hedefi:
  // tekrar aralığının tepesine ulaşılmadıysa +1 tekrar, ulaşıldıysa +1 ağırlık adımı ve aralığın alt ucu.
  // Vücut ağırlığında hep +1 tekrar.
  function nextTarget(ex, prev) {
    if (!prev || prev.isWarmup) return null;
    const type = ex ? ex.type : 'weighted';
    // Süreli: geçen seferki süre + süre adımı, ek ağırlık aynı
    if (type === 'timed') {
      if (!(prev.seconds > 0)) return null;
      return { weight: prev.weight || 0, seconds: prev.seconds + timeStepOf(ex), kind: 'time' };
    }
    if (!(prev.reps > 0)) return null;
    if (type === 'bodyweight' || type === 'assisted') {
      return { weight: prev.weight || 0, reps: prev.reps + 1, kind: 'reps' };
    }
    const r = repRange(ex);
    if (prev.reps < r.max) return { weight: prev.weight, reps: prev.reps + 1, kind: 'reps' };
    return { weight: stepValue(prev.weight, ex.weightStep || 2.5, 1), reps: r.min, kind: 'weight' };
  }

  // Hedef sadece son N sette verilir (tükenişe yakın, ilerlemeyi asıl taşıyan setler).
  // Önceki setler geçen seferki gibi doldurulur. Plandan fazla eklenen setler de "son" sayılır.
  function isTargetSet(index, plannedSets, lastN) {
    const n = lastN > 0 ? lastN : 2;
    return index >= Math.max(0, (plannedSets || 0) - n);
  }

  // Bu setin rolü ve hedefi (Ayarlar → Hedef önerisi):
  //  mode 'top'  : üst set düzeni. İlk çalışma seti = üst set; geçen seferin en iyi setine göre hedef.
  //               Sonraki çalışma setleri düşüş seti: hedef yok, aynı ağırlıkla devam (tekrar alt sınırın
  //               altına düşecekse ağırlık %5–10 azaltılır).
  //  mode 'last1' / 'last2': yükselen piramit. Hedef son 1–2 sette, öncekiler hazırlık seti.
  // Dönüş: { role: 'warmup' | 'top' | 'backoff' | 'target' | 'prep', target, ref, draft, lighter }
  // v41 (kullanıcı isteği): bugünkü bir önceki çalışma seti geçen seferin aynı setinden kötü geçtiyse
  // (yalnızca o zaman), bu setin hedefi/taslağı aynı ya da daha ağır ağırlıkta en çok "o setin tekrarı − 1".
  // Her düzende geçerli (düz set, üst setin düşüş setleri, piramit); süreli ve destekli harekette yok.
  function setPlan(o) {
    return capAfterWeakSet(o, capMaxed(o, setPlanBase(o)));
  }

  // v42 (kullanıcı isteği): makine bitti (ex.maxed, en ağır kademe ex.maxWeight). Ağırlık artışı önerilmez;
  // hedef o ağırlıkta +1 tekrar (aralığın üstüne çıksa da). Düz setlerdeki 'hold' da +1 tekrara döner.
  function capMaxed(o, p) {
    const ex = o.exercise;
    if (!ex || !ex.maxed || ex.type !== 'weighted' || !p || !p.target) return p;
    const pw = (o.prevSets || []).filter(isWorkingSet);
    const maxW = ex.maxWeight > 0 ? ex.maxWeight : Math.max(0, ...pw.map((x) => Number(x.weight) || 0));
    const t = p.target;
    if (!(Number(t.weight) > maxW) && t.kind !== 'hold') return p;
    const atMax = pw.filter((x) => (Number(x.weight) || 0) >= maxW);
    const base = p.ref && (Number(p.ref.weight) || 0) >= maxW ? p.ref.reps
      : atMax.length ? Math.max(...atMax.map((x) => x.reps)) : Math.max(0, (t.reps || 1) - 1);
    const target = { weight: maxW, reps: base + 1, kind: 'reps', maxed: true };
    return Object.assign({}, p, { target, draft: draftOf(target) });
  }

  // Makinede kayıtlı en ağır çalışma seti ağırlığı (makineyi bitirdim işaretlenince en ağır kademe)
  function heaviestWeight(workouts, exerciseId) {
    let m = 0;
    (workouts || []).forEach((w) => (w.exercises || []).forEach((x) => {
      if (x.exerciseId === exerciseId) (x.sets || []).forEach((st) => { if (isWorkingSet(st) && st.weight > m) m = st.weight; });
    }));
    return m || null;
  }

  function capAfterWeakSet(o, p) {
    const ex = o.exercise || { type: 'weighted' };
    if (o.isWarmup || ex.type === 'timed' || ex.type === 'assisted') return p;
    const cw = (o.currentSets || []).filter(isWorkingSet);
    if (!cw.length) return p;
    const last = cw[cw.length - 1];
    const prevSame = (o.prevSets || []).filter(isWorkingSet)[cw.length - 1];
    if (!prevSame) return p;
    // Kötü geçti = geçen seferkinden ağır değil ve daha az tekrar (ağırlık artırılan gün sayılmaz)
    const lw = Number(last.weight) || 0, pw0 = Number(prevSame.weight) || 0;
    const weak = lw <= pw0 && last.reps <= prevSame.reps && (lw < pw0 || last.reps < prevSame.reps);
    if (!weak) return p;
    const cap = Math.max(1, last.reps - 1);
    const fix = (x) => (x && x.reps > cap && (Number(x.weight) || 0) >= (Number(last.weight) || 0) ? Object.assign({}, x, { reps: cap }) : x);
    const target = fix(p.target);
    const draft = fix(p.draft);
    if (target === p.target && draft === p.draft) return p;
    return Object.assign({}, p, { target, draft, capped: { after: last, prev: prevSame, reps: cap, setNo: cw.length } });
  }

  function setPlanBase(o) {
    const ex = o.exercise || { type: 'weighted' };
    const type = ex.type;
    const prev = o.prevSets || [];
    const cur = o.currentSets || [];
    if (o.isWarmup) return { role: 'warmup', target: null, ref: null, draft: null };
    // Süreli hareket (kullanıcı isteği, v17): set düzeninden bağımsız, her çalışma seti
    // geçen seferin aynı sıradaki setinin süresi + süre adımı (o sıra yoksa geçen seferin son seti).
    if (type === 'timed') {
      const pw = prev.filter(isWorkingSet);
      const i = cur.filter(isWorkingSet).length;
      const ref = pw[i] || pw[pw.length - 1] || null;
      const target = nextTarget(ex, ref);
      return { role: 'target', target, ref, draft: target ? draftOf(target) : null };
    }
    // v39 (kullanıcı isteği, 2 setlik düzen): düz setler · hedef her sette. Bütün setler aynı ağırlıkla;
    // her setin hedefi geçen seferin aynı sıradaki seti +1 tekrar. Ağırlık, planlanan setlerin hepsi aralığın
    // tepesine ulaşınca artar (çift ilerleme). Tepeye ulaşmış set, diğerleri gelene kadar orada kalır ('hold').
    if (o.mode === 'straight') {
      const pw = prev.filter(isWorkingSet);
      const i = cur.filter(isWorkingSet).length;
      if (!pw.length) return { role: 'target', target: null, ref: null, draft: null };
      const ref = pw[i] || pw[pw.length - 1];
      if (type !== 'weighted') {
        const target = nextTarget(ex, ref);
        return { role: 'target', target, ref, draft: target ? draftOf(target) : null };
      }
      const r = repRange(ex);
      const planned = Math.max(1, o.plannedSets || pw.length);
      const considered = pw.slice(0, planned);
      const topW = Math.max(...considered.map((x) => Number(x.weight) || 0));
      const allTop = considered.length >= Math.min(planned, pw.length) &&
        considered.every((x) => (Number(x.weight) || 0) >= topW && x.reps >= r.max);
      let target;
      if (allTop) target = { weight: stepValue(topW, ex.weightStep || 2.5, 1), reps: r.min, kind: 'weight' };
      else if (ref.reps < r.max) target = { weight: ref.weight, reps: ref.reps + 1, kind: 'reps' };
      else target = { weight: ref.weight, reps: ref.reps, kind: 'hold' };
      return { role: 'target', target, ref, draft: draftOf(target) };
    }
    if (o.mode === 'top') {
      const working = cur.filter(isWorkingSet);
      if (!working.length) {
        const ref = bestSet(type, prev);
        const target = nextTarget(ex, ref);
        return { role: 'top', target, ref, draft: target ? draftOf(target) : null };
      }
      const top = working[0];
      const last = working[working.length - 1];
      // Geçen seferin aynı sıradaki çalışma seti bugünkü son setten ağır değilse onu, yoksa bugünkü son seti öner
      // (düşüş seti hiçbir zaman bir önceki setten ağır önerilmez)
      // v32 (kullanıcı isteği): düşüş setinin hedefi bu sıradaki setin tüm zamanların en iyisi
      // (geçen sefer bu set kötü geçtiyse öneri onunla düşmesin). Yoksa geçen seferin aynı sıradaki seti.
      const goal = (o.positionBests || [])[working.length] || null;
      const p = goal ? goal.set : prev.filter(isWorkingSet)[working.length];
      const base = p && p.weight <= last.weight ? p : last;
      // v37 (kullanıcı isteği): hafif ağırlık önerisi = bugünkü son setten bir ağırlık adımı aşağı
      // (ör. 2 set en ağırla, 3. set bir alt ağırlıkla tükenişe)
      const lighter = type !== 'weighted' ? null : stepValue(last.weight, (ex.weightStep || 2.5) * (o.backoffSteps || 1), -1);
      return { role: 'backoff', target: null, ref: top, draft: draftOf(base), lighter, goal };
    }
    const n = o.mode === 'last1' ? 1 : 2;
    const i = cur.filter(isWorkingSet).length;          // ısınmalar sayılmaz
    const ref = prev.filter(isWorkingSet)[i] || null;
    if (isTargetSet(i, o.plannedSets, n)) {
      const target = nextTarget(ex, ref);
      return { role: 'target', target, ref, draft: target ? draftOf(target) : null };
    }
    const goal = (o.positionBests || [])[i] || null;
    return { role: 'prep', target: null, ref: ref && !ref.isWarmup ? ref : null, draft: goal ? draftOf(goal.set) : null, goal };
  }

  // Her çalışma seti sırası için (0 = 1. çalışma seti) tüm zamanların en iyisi (v32).
  // Dönüş: dizi; her öğe { set, startedAt, sessionsAgo } ya da undefined. Eşitlikte ilk yapıldığı antrenman.
  function positionBests(workouts, type, exerciseId, before, excludeId) {
    const t = before ? new Date(before) : null;
    const sessions = (workouts || [])
      .filter((w) => w.id !== excludeId && w.endedAt && (!t || new Date(w.startedAt) < t))
      .map((w) => ({ w, sets: (w.exercises || []).filter((e) => e.exerciseId === exerciseId).flatMap((e) => e.sets || []).filter(isWorkingSet) }))
      .filter((x) => x.sets.length)
      .sort((a, b) => byStartDesc(a.w, b.w));
    const out = [];
    sessions.forEach((x, si) => x.sets.forEach((st, i) => {
      if (!out[i] || compareSets(type, st, out[i].set) >= 0) out[i] = { set: st, startedAt: x.w.startedAt, sessionsAgo: si + 1 };
    }));
    return out;
  }

  // ---------- Kişisel rekor ----------

  // Bu antrenmandan önceki (başlangıç zamanına göre) tüm bitmiş antrenmanlardaki en iyi set
  function priorBest(workouts, type, exerciseId, before, excludeId) {
    const t = new Date(before);
    const sets = (workouts || [])
      .filter((w) => w.id !== excludeId && w.endedAt && new Date(w.startedAt) < t)
      .flatMap((w) => (w.exercises || []).filter((e) => e.exerciseId === exerciseId).flatMap((e) => e.sets || []));
    return bestSet(type, sets);
  }

  // Her set için: önceki tüm antrenmanları VE bu antrenmandaki önceki setleri geçiyor mu?
  // Hareket ilk kez yapılıyorsa rekor sayılmaz (kıyaslanacak geçmiş yok).
  function recordFlags(type, sets, prior) {
    let bar = prior;
    return (sets || []).map((s) => {
      if (!bar || !isWorkingSet(s)) return false;
      const rec = compareSets(type, s, bar) > 0;
      if (rec) bar = s;
      return rec;
    });
  }

  // ---------- Hareket geçmişi (detay sayfası ve grafik) ----------

  function exerciseHistory(state, exerciseId) {
    const ex = (state.exercises || {})[exerciseId] || { type: 'weighted' };
    const type = ex.type;
    const chronological = (state.workouts || []).filter(isFinished)
      .sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    const sessions = [];
    let runningBest = null;
    for (const w of chronological) {
      const sets = (w.exercises || []).filter((e) => e.exerciseId === exerciseId).flatMap((e) => e.sets || []);
      const best = bestSet(type, sets);
      if (!best) continue;
      const isPR = !!runningBest && compareSets(type, best, runningBest) > 0;
      if (!runningBest || compareSets(type, best, runningBest) > 0) runningBest = best;
      sessions.push({
        workoutId: w.id, workoutName: w.name, date: w.startedAt,
        sets: sets.filter((s) => s.reps > 0 || s.seconds > 0), best, score: sessionScore(type, sets), isPR,
      });
    }
    const first = sessions[0] || null;
    const last = sessions[sessions.length - 1] || null;
    const bestSession = sessions.reduce((m, s) => (!m || compareSets(type, s.best, m.best) > 0 ? s : m), null);
    return {
      type,
      metric: metricOf(type),
      sessions,
      first,
      last,
      bestSession,
      prCount: sessions.filter((s) => s.isPR).length,
      changePct: first && last && first !== last && first.score
        ? Math.round(((last.score - first.score) / first.score) * 1000) / 10 : null,
    };
  }

  // ---------- Geçen sefer ve ön doldurma ----------

  function byStartDesc(a, b) {
    return new Date(b.startedAt) - new Date(a.startedAt);
  }

  // Bu hareketin en son yapıldığı (başka) antrenman ve setleri.
  // before verilirse yalnızca o andan önce başlamış antrenmanlar (geçmiş bir antrenmanı düzenlerken).
  // v41 (kullanıcı isteği): makineler arası ilerleme. Bu makineyi en son kullandığından beri grubun başka bir
  // makinesinde güç puanın (en iyi setin tahmini 1RM'i) arttıysa, bu makinenin son setleri o oranla büyütülür
  // (ağırlık bu makinenin adımına aşağı yuvarlanır, kalan fark tekrarla) ve hedef bunun üstüne kurulur.
  // Makara/birim farkı oranı etkilemez. Dönüş: null ya da { ratio, from, base, latest, latestDate, mine, sets }
  function machineCarry(workouts, exercises, id, before, excludeWorkoutId) {
    const e = exercises && exercises[id];
    if (!e || e.type !== 'weighted') return null;
    const ids = machineIds(exercises, id, true);
    if (ids.length < 2) return null;
    const t = before ? new Date(before) : null;
    const pool = (workouts || []).filter((w) => w.id !== excludeWorkoutId && (!t || new Date(w.startedAt) < t))
      .slice().sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    const sessions = (mid) => pool.map((w) => {
      const x = (w.exercises || []).find((z) => z.exerciseId === mid);
      const b = x && bestSet('weighted', x.sets);
      return b ? { date: new Date(w.startedAt), best: b, sets: x.sets } : null;
    }).filter(Boolean);
    const mine = sessions(id);
    if (!mine.length) return null;
    const myLast = mine[mine.length - 1];
    let best = null;
    for (const oid of ids) {
      if (oid === id) continue;
      const os = sessions(oid);
      const base = os.filter((x) => x.date <= myLast.date).pop();
      const after = os.filter((x) => x.date > myLast.date);
      if (!base || !after.length) continue;
      const latest = after[after.length - 1];
      const b0 = e1rm(base.best.weight, base.best.reps);
      if (!(b0 > 0)) continue;
      const ratio = e1rm(latest.best.weight, latest.best.reps) / b0;
      if (ratio > 1.005 && (!best || ratio > best.ratio)) best = { ratio, from: oid, base: base.best, latest: latest.best, latestDate: latest.date.toISOString() };
    }
    if (!best) return null;
    const step = Number(e.weightStep) || 2.5;
    const r = repRange(e);
    const scale = (x) => {
      if (!isWorkingSet(x) || !(x.weight > 0)) return x;
      const goal = e1rm(x.weight, x.reps) * best.ratio;
      let w = Math.floor((x.weight * best.ratio) / step + 1e-9) * step;
      w = Math.max(x.weight, Math.round(w * 1000) / 1000);
      let reps = Math.round((goal / w - 1) * 30);
      reps = w > x.weight ? Math.max(1, reps) : Math.max(x.reps, reps);
      reps = Math.min(reps, Math.max(r.max, x.reps));
      return Object.assign({}, x, { weight: w, reps });
    };
    return Object.assign(best, { mine: myLast.best, sets: myLast.sets.map(scale) });
  }

  function lastPerformance(workouts, exerciseId, excludeWorkoutId, before) {
    const t = before ? new Date(before) : null;
    const sorted = (workouts || []).filter((w) => w.id !== excludeWorkoutId && (!t || new Date(w.startedAt) < t)).sort(byStartDesc);
    for (const w of sorted) {
      const ex = (w.exercises || []).find((e) => e.exerciseId === exerciseId);
      if (ex && ex.sets && ex.sets.length) return { workout: w, sets: ex.sets };
    }
    return null;
  }

  // index. setin varsayılan değerleri: geçen seferin aynı sıradaki seti,
  // yoksa bu antrenmanda girilen son set, yoksa geçen seferin son seti.
  function prefill(prevSets, currentSets, index, exercise) {
    const prev = prevSets || [];
    const cur = currentSets || [];
    const pick = (s, warm) => Object.assign(draftOf(s), { isWarmup: !!warm });
    if (prev[index]) return pick(prev[index], prev[index].isWarmup);
    if (cur.length) return pick(cur[cur.length - 1], false);
    if (prev.length) return pick(prev[prev.length - 1], false);
    const type = exercise && exercise.type;
    if (type === 'timed') return { weight: 0, seconds: 30, isWarmup: false };
    return { weight: 0, reps: type === 'weighted' ? 8 : 10, isWarmup: false };
  }

  // ---------- Kalori (tahmini) ----------
  // Kardiyo: kullanıcının makineden girdiği kalori esas. Girilmediyse önce kendi geçmiş kayıtlarından
  // (aynı makine, benzer ayarlar → dakika başı kalori) tahmin edilir; geçmiş yoksa MET formülüyle.
  // Ağırlık: set sayısından süre (çalışma seti ≈ 2 dk dinlenme dahil, ısınma ≈ 1 dk) × MET 5 (orta-yoğun direnç antrenmanı).
  // Boy, yaş ve cinsiyet girildiyse 1 MET = kişinin dinlenme metabolizması (Mifflin-St Jeor), yoksa 1 MET = 1 kcal/kg/saat.

  const STRENGTH_MET = 5;
  const MIN_PER_WORK_SET = 2;
  const MIN_PER_WARMUP_SET = 1;
  const MIN_PER_DROP = 1;
  // Ayar benzerliği için ölçek: bu kadar fark = 1 birim uzaklık
  const SETTING_SCALE = { speed: 1, incline: 2, level: 2, setting: 2 };

  // Dinlenme metabolizması, kcal/dk (boy, yaş, cinsiyet ve kilo gerekli)
  function restingKcalPerMin(profile, kg) {
    const p = profile || {};
    if (!(kg > 0 && p.heightCm > 0 && p.age > 0 && (p.sex === 'm' || p.sex === 'f'))) return null;
    const bmr = 10 * kg + 6.25 * p.heightCm - 5 * p.age + (p.sex === 'm' ? 5 : -161);
    return bmr / 1440;
  }

  function kcalFromMet(met, minutes, kg, profile) {
    if (!(met > 0) || !(minutes > 0) || !(kg > 0)) return null;
    const rmr = restingKcalPerMin(profile, kg);
    return rmr !== null ? met * rmr * minutes : (met * kg * minutes) / 60;
  }

  // Makine ve ayarlara göre MET (genel formül; geçmiş kayıt yoksa)
  function cardioMet(type, st) {
    const s = st || {};
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    if (type === 'treadmill' || type === 'walk') {
      // ACSM: yürüme/koşu oksijen tüketimi (hız m/dk, eğim oran)
      const kmh = s.speed > 0 ? s.speed : type === 'walk' ? 5 : 8;
      const v = (kmh * 1000) / 60;
      const g = (s.incline || 0) / 100;
      const vo2 = kmh >= 8 ? 0.2 * v + 0.9 * v * g + 3.5 : 0.1 * v + 1.8 * v * g + 3.5;
      return vo2 / 3.5;
    }
    if (type === 'bike') return s.level > 0 ? clamp(3.5 + 0.35 * s.level, 3.5, 12) : 6.8;
    if (type === 'elliptical') return s.level > 0 ? clamp(4 + 0.3 * s.level, 4, 10) : 5;
    if (type === 'rower') return s.level > 0 ? clamp(4.8 + 0.3 * s.level, 4.8, 12) : 7;
    if (type === 'stairs') return s.level > 0 ? clamp(5 + 0.45 * s.level, 5, 12) : 9;
    return 5;
  }

  function settingDistance(a, b) {
    const keys = new Set(Object.keys(a || {}).concat(Object.keys(b || {})));
    let d = 0;
    for (const k of keys) {
      const x = a && a[k], y = b && b[k];
      if (x === undefined || x === null || y === undefined || y === null) { d += 0.5; continue; }
      d += Math.abs(x - y) / (SETTING_SCALE[k] || 2);
    }
    return d;
  }

  // entry: { type, minutes, settings }. past: önceki kardiyo kayıtları (elle girilmiş kalorisi olanlar kullanılır).
  // Dönüş: { kcal, source: 'history' | 'formula', basedOn } ya da null
  function estimateCardioCalories(entry, past, kg, profile) {
    if (!entry || !(entry.minutes > 0)) return null;
    const same = (past || []).filter((c) => c && c !== entry && c.type === entry.type && c.calories > 0 && c.minutes > 0 && !c.caloriesEstimated);
    if (same.length) {
      const ranked = same.map((c) => ({ c, d: settingDistance(entry.settings, c.settings) }))
        .sort((x, y) => x.d - y.d).slice(0, 5);
      let wSum = 0, rate = 0;
      for (const r of ranked) {
        const w = 1 / Math.pow(1 + r.d, 2);
        wSum += w;
        rate += w * (r.c.calories / r.c.minutes);
      }
      return { kcal: Math.round((rate / wSum) * entry.minutes), source: 'history', basedOn: ranked.length };
    }
    const kcal = kcalFromMet(cardioMet(entry.type, entry.settings), entry.minutes, kg, profile);
    return kcal === null ? null : { kcal: Math.round(kcal), source: 'formula', basedOn: 0 };
  }

  // Ağırlık antrenmanının tahmini kalorisi (kardiyo hariç)
  function strengthCalories(w, kg, profile) {
    let minutes = 0;
    for (const e of (w && w.exercises) || []) {
      for (const st of e.sets || []) {
        if (!(st.reps > 0 || st.seconds > 0)) continue;
        minutes += st.isWarmup ? MIN_PER_WARMUP_SET : MIN_PER_WORK_SET;
        minutes += ((st.drops || []).filter((d) => d.reps > 0).length) * MIN_PER_DROP;
      }
    }
    if (!minutes) return 0;
    const k = kcalFromMet(STRENGTH_MET, minutes, kg, profile);
    return k === null ? null : Math.round(k);
  }

  // O tarihteki (ya da öncesindeki en yakın) kilo; hiç yoksa en eski ölçüm
  function bodyWeightAt(workouts, at) {
    const t = new Date(at);
    const measured = (workouts || []).filter((w) => w.bodyWeight > 0)
      .sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    if (!measured.length) return null;
    let kg = measured[0].bodyWeight;
    for (const w of measured) { if (new Date(w.startedAt) <= t) kg = w.bodyWeight; else break; }
    return kg;
  }

  // Bir antrenmanın kalorisi: ağırlık (tahmini) + kardiyo (girilen ya da tahmini)
  function workoutCalories(state, w) {
    const profile = (state.settings && state.settings.profile) || {};
    const kg = w.bodyWeight > 0 ? w.bodyWeight : bodyWeightAt(state.workouts, w.startedAt);
    const strength = strengthCalories(w, kg, profile);
    const wac = !!(state.settings && state.settings.warmupAsCardio);
    let cardio = 0, entered = 0, estimated = 0, missing = 0, warmup = 0, warmupMissing = 0, cardioEntries = 0;
    for (const c of w.cardio || []) {
      if (!countsAsCardio(c, wac)) {
        // v39: ısınma yürüyüşü kardiyo sayılmıyorsa kalorisi antrenmana eklenir
        if (c.calories > 0) warmup += c.calories; else warmupMissing++;
        continue;
      }
      cardioEntries++;
      if (c.calories > 0) {
        cardio += c.calories;
        if (c.caloriesEstimated) estimated++; else entered++;
      } else {
        missing++;
      }
    }
    return {
      strength,                       // null: kilo bilinmiyor
      warmup,                         // v39: kardiyo sayılmayan ısınma yürüyüşlerinin kalorisi (antrenmana dahil)
      warmupMissing,
      cardio,
      cardioEntries,
      cardioMissing: missing,         // kalorisi girilmemiş kardiyo kaydı
      cardioEstimated: estimated,
      total: (strength || 0) + warmup + cardio,
    };
  }

  // Dönemin günlük kalori dizisi (Özet → kalori grafiği). week: 7 gün, month: ayın günleri.
  function calorieSeries(state, kind, ref, group) {
    const range = periodRange(kind, ref, 0);
    const done = (state.workouts || []).filter(isFinished).filter((w) => inRange(w, range) && inGroup(w, group));
    const days = [];
    for (let d = new Date(range.start); d < range.end; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      days.push({ date: d, strength: 0, cardio: 0, total: 0, workouts: 0 });
    }
    let strengthUnknown = 0, cardioMissing = 0, warmup = 0;
    for (const w of done) {
      const day = days.find((x) => dayKey(x.date) === dayKey(w.startedAt));
      if (!day) continue;
      const c = workoutCalories(state, w);
      if (c.strength === null && hasStrengthSets(w)) strengthUnknown++;
      cardioMissing += c.cardioMissing + c.warmupMissing;
      warmup += c.warmup;
      day.strength += (c.strength || 0) + c.warmup;   // v39: ısınma yürüyüşü antrenman (ağırlık) tarafında
      day.cardio += c.cardio;
      day.total = day.strength + day.cardio;
      day.workouts++;
    }
    const sum = (k) => days.reduce((t, x) => t + x[k], 0);
    return { range, days, strength: sum('strength'), cardio: sum('cardio'), total: sum('total'), warmup, strengthUnknown, cardioMissing };
  }

  // Son kardiyo antrenmanı (geçen seferki kardiyo özeti için)
  // warmup (v27): true → yalnızca ısınma yürüyüşleri, false → yalnızca normal kardiyo, verilmezse hepsi.
  // Dönüş: { startedAt, cardio: [...] } ya da null
  // match (v36): isteğe bağlı antrenman süzgeci — ör. yalnızca kardiyo günleri ya da yalnızca güç günleri
  function lastCardioSession(workouts, excludeId, before, warmup, match) {
    const t = before ? new Date(before) : null;
    const pick = (w) => (w.cardio || []).filter((c) => warmup === undefined || !!c.warmup === warmup);
    const w = (workouts || []).filter((x) => x.id !== excludeId && pick(x).length && (!t || new Date(x.startedAt) < t) && (!match || match(x)))
      .sort(byStartDesc)[0];
    return w ? { id: w.id, startedAt: w.startedAt, cardio: pick(w) } : null;
  }

  // Her makinenin en son kardiyo kaydı (v36), aynı süzgeçle: { [type]: entry }. Ön doldurma için.
  function lastCardioByType(workouts, excludeId, before, warmup, match) {
    const t = before ? new Date(before) : null;
    const out = {};
    (workouts || []).filter((x) => x.id !== excludeId && (!t || new Date(x.startedAt) < t) && (!match || match(x)))
      .sort(byStartDesc)
      .forEach((w) => (w.cardio || []).forEach((c) => {
        if ((warmup === undefined || !!c.warmup === warmup) && !out[c.type]) out[c.type] = c;
      }));
    return out;
  }

  // Bu hareketin tüm zamanların en iyi seti (before'dan önceki bitmiş antrenmanlar) ve kaç antrenman önce yapıldığı.
  // sessionsAgo: 1 = bu hareketin geçen antrenmanı. Dönüş: { set, startedAt, sessionsAgo } ya da null
  function bestEver(workouts, type, exerciseId, before, excludeId) {
    const t = before ? new Date(before) : null;
    const sessions = (workouts || [])
      .filter((w) => w.id !== excludeId && w.endedAt && (!t || new Date(w.startedAt) < t))
      .map((w) => ({ w, sets: (w.exercises || []).filter((e) => e.exerciseId === exerciseId).flatMap((e) => e.sets || []).filter(isWorkingSet) }))
      .filter((x) => x.sets.length)
      .sort((a, b) => byStartDesc(a.w, b.w));
    let best = null;
    sessions.forEach((x, i) => {
      const b = bestSet(type, x.sets);
      // Eşitlikte daha eski olan kalır (rekoru ilk kez yaptığın an)
      if (b && (!best || compareSets(type, b, best.set) >= 0)) best = { set: b, startedAt: x.w.startedAt, sessionsAgo: i + 1 };
    });
    return best;
  }

  // ---------- Sürüm notu ----------
  // Görülen sürümden sonraki (şu ana kadarki) notlar, en yeni üstte, en çok max adet.
  // seen yoksa (bu özellikten önceki kullanıcı) yalnızca son sürümün notu.
  function changesSince(changelog, seen, current, max) {
    const from = seen > 0 ? seen : current - 1;
    return (changelog || []).filter((c) => c.v > from && c.v <= current)
      .sort((a, b) => b.v - a.v).slice(0, max || 5);
  }

  // ---------- Düzenleme: değişiklik listesi ----------
  // before/after: { exercises, cardio } (düzenleme başındaki kopya ve şimdiki hali). Setler ve kardiyo id ile eşlenir.
  function workoutChanges(before, after, exercises, cardioName) {
    const ex = exercises || {};
    const nameOf = (id) => exerciseLabel(ex || {}, id);
    const typeOf = (id) => (ex[id] && ex[id].type) || 'weighted';
    const sets = (w) => {
      const m = new Map();
      for (const e of (w && w.exercises) || []) {
        (e.sets || []).forEach((st) => m.set(st.id, { exerciseId: e.exerciseId, set: st }));
      }
      return m;
    };
    const a = sets(before), b = sets(after);
    const out = [];
    const fmt = (x) => (x.set.isWarmup ? 'ısınma ' : '') + formatSetFull(typeOf(x.exerciseId), x.set);
    const dropsKey = (st) => JSON.stringify([(st.drops || []).map((d) => [d.weight, d.reps]), st.partials || 0]);
    for (const [id, x] of b) {
      const old = a.get(id);
      if (!old) out.push({ kind: 'add', text: nameOf(x.exerciseId) + ': set eklendi (' + fmt(x) + ')' });
      else if (old.set.weight !== x.set.weight || old.set.reps !== x.set.reps || old.set.seconds !== x.set.seconds || !!old.set.isWarmup !== !!x.set.isWarmup || dropsKey(old.set) !== dropsKey(x.set)) {
        out.push({ kind: 'change', text: nameOf(x.exerciseId) + ': ' + fmt(old) + ' → ' + fmt(x) });
      }
    }
    for (const [id, x] of a) if (!b.has(id)) out.push({ kind: 'remove', text: nameOf(x.exerciseId) + ': set silindi (' + fmt(x) + ')' });
    const cn = (c) => (c.warmup ? 'ısınma ' : '') + (cardioName ? cardioName(c.type) : c.type) + ' ' + c.minutes + ' dk';
    const ca = new Map(((before && before.cardio) || []).map((c) => [c.id, c]));
    const cb = new Map(((after && after.cardio) || []).map((c) => [c.id, c]));
    for (const [id, c] of cb) {
      const old = ca.get(id);
      if (!old) out.push({ kind: 'add', text: 'Kardiyo eklendi: ' + cn(c) });
      else if (JSON.stringify([old.type, old.minutes, old.distanceKm, old.calories, old.settings, !!old.warmup]) !== JSON.stringify([c.type, c.minutes, c.distanceKm, c.calories, c.settings, !!c.warmup])) {
        out.push({ kind: 'change', text: 'Kardiyo değişti: ' + cn(old) + (old.minutes !== c.minutes || old.type !== c.type ? ' → ' + cn(c) : '') });
      }
    }
    for (const [id, c] of ca) if (!cb.has(id)) out.push({ kind: 'remove', text: 'Kardiyo silindi: ' + cn(c) });
    return out;
  }

  // ---------- Kas haritası (v43, kullanıcı isteği) ----------
  // catalog = Muscles (REGIONS, MOVEMENTS, ALIASES). Hareket bir ana harekete (movement) bağlanır:
  // ex.movementId (Ayarlar'dan elle; 'none' = haritaya girmez) yoksa addan otomatik eşleme. Makineler ana hareketinkini alır.
  function normName(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9ğüşıöç]+/g, ' ').trim();
  }

  // Ekipman kelimeleri eşlemede yok sayılır ("Dumbell Lateral Raise" → lateral raise)
  const EQUIPMENT_WORDS = /\b(dumbbell|dumbell|db|cable|barbell|bb|machine|makine|smith|ez|bar|one arm|single arm|tek kol)\b/g;

  function guessMovement(name, catalog) {
    const n = normName(name);
    if (!n || !catalog) return null;
    const find = (q) => {
      const direct = catalog.MOVEMENTS.find((m) => normName(m.name) === q || m.id === q.replace(/ /g, '-'));
      if (direct) return direct;
      const a = catalog.ALIASES && catalog.ALIASES[q];
      return a ? catalog.MOVEMENTS.find((m) => m.id === a) || null : null;
    };
    const bare = n.replace(EQUIPMENT_WORDS, ' ').replace(/\s+/g, ' ').trim();
    return find(n) || (bare && bare !== n ? find(bare) : null);
  }

  // v50 (kullanıcı isteği): yeni hareket adı yazılırken katalogdan öneri. Ad ve otomatik eşleme adlarında (ALIASES)
  // arar (kelime başından); ekipman kelimeleri yok sayılır. Puan: adın başı 3, adda kelime 2,5, eşleme adında 1,5, tüm kelimeler 1.
  function searchMovements(query, catalog, limit) {
    const n = normName(query).replace(EQUIPMENT_WORDS, ' ').replace(/\s+/g, ' ').trim();
    if (!n || !catalog) return [];
    const words = n.split(' ');
    const aliases = {};
    for (const [a, id] of Object.entries(catalog.ALIASES || {})) (aliases[id] = aliases[id] || []).push(normName(a));
    const out = [];
    for (const m of catalog.MOVEMENTS) {
      const nm = normName(m.name);
      const al = aliases[m.id] || [];
      const ws = (t, q) => (' ' + t).includes(' ' + q); // kelime başında
      let score = 0;
      if (nm.startsWith(n)) score = 3;
      else if (ws(nm, n)) score = 2.5;
      else if (al.some((a) => ws(a, n))) score = 1.5;
      else if (words.every((w) => ws(nm, w) || al.some((a) => ws(a, w)))) score = 1;
      if (score) out.push({ m, score });
    }
    out.sort((a, b) => b.score - a.score || a.m.name.length - b.m.name.length);
    return out.slice(0, limit || 6).map((x) => x.m);
  }

  function movementOf(exercises, exerciseId, catalog) {
    const pid = machinePrimary(exercises || {}, exerciseId);
    const e = (exercises || {})[pid] || (exercises || {})[exerciseId];
    if (!e || !catalog) return null;
    if (e.movementId === 'none') return null;
    if (e.movementId) return catalog.MOVEMENTS.find((m) => m.id === e.movementId) || null;
    return guessMovement(e.name, catalog);
  }

  // v55 (kullanıcı isteği): Hareketler sekmesi. Hareketin çalıştırdığı bölgeler paya göre üç kademe:
  // ana (≥ 0,75), yardımcı (0,4–0,75), az (< 0,4). Büyükten küçüğe.
  function movementTiers(movement) {
    return Object.entries((movement && movement.shares) || {}).filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([region, share]) => ({ region, share, tier: share >= 0.75 ? 3 : share >= 0.4 ? 2 : 1 }));
  }

  // Bu harekete bağlı (ana) hareketlerin ve son `days` günde yapılan çalışma seti sayıları (makineler dahil).
  // ---------- İlerleme durması (v59, kullanıcı isteği) ----------
  // Bir antrenmandaki "üst set" anahtarı: ağırlıklı/süreli harekette önce ağırlık (süreli: süre), sonra tekrar;
  // vücut ağırlığında önce tekrar, sonra ek ağırlık. Çift ilerlemeye uygun: 40×12 → 42,5×8 ilerlemedir
  // (tahmini 1RM düşse de). Isınma setleri sayılmaz.
  function stallKey(type, sets) {
    const work = (sets || []).filter((s) => !s.isWarmup);
    if (!work.length) return null;
    const k = (s) => type === 'bodyweight' ? [s.reps || 0, s.weight || 0]
      : type === 'timed' ? [s.seconds || 0, s.weight || 0]
      : [s.weight || 0, s.reps || 0];
    return work.map(k).reduce((a, b) => (cmpKey(b, a) > 0 ? b : a));
  }
  function cmpKey(a, b) { return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]; }
  // Hareket (makine) son STALL_N antrenmanda, bunlardan önceki en iyisini geçemediyse durmuş sayılır.
  // workouts: bitmiş antrenmanlar + bugünkü (bitirilen); ackAt: kullanıcının en son "tamam / set azalttım" dediği an,
  // ondan sonra yeniden STALL_N antrenman gerekir. Destekli (assisted) harekette yok.
  const STALL_N = 3;
  function stallInfo(workouts, exerciseId, type, ackAt) {
    if (type === 'assisted') return null;
    const sessions = (workouts || []).filter((w) => w.endedAt)
      .map((w) => {
        const x = (w.exercises || []).find((e) => e.exerciseId === exerciseId);
        const key = x ? stallKey(type, x.sets) : null;
        return key ? { at: w.startedAt, key, sets: x.sets.filter((s) => !s.isWarmup) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => new Date(a.at) - new Date(b.at));
    if (sessions.length < STALL_N + 1) return null;
    const win = sessions.slice(-STALL_N);
    if (ackAt && new Date(win[0].at) <= new Date(ackAt)) return null;
    const before = sessions.slice(0, -STALL_N);
    const best = before.map((s) => s.key).reduce((a, b) => (cmpKey(b, a) > 0 ? b : a));
    const stalled = win.every((s) => cmpKey(s.key, best) <= 0);
    if (!stalled) return null;
    const bestSession = before.filter((s) => cmpKey(s.key, best) === 0).pop();
    return { best, bestAt: bestSession.at, sessions: win, n: STALL_N };
  }
  // Durmuş hareket için öneri (kaynaklar: docs/ilerleme-durmasi-arastirma.md).
  // weekly: hareketin ana kaslarının son 4 haftadaki haftalık ortalama seti (bölge → set).
  // Haftalık set yüksekse (≥ 10) önce hacmi azalt (getirisi azalan bölge; düşük hacim kazanımı korur);
  // değilse hareketi değiştir ya da bir set ekle.
  const STALL_HIGH_VOLUME = 10;
  function stallAdvice(weekly) {
    const vals = Object.values(weekly || {});
    const max = vals.length ? Math.max(...vals) : 0;
    return { high: max >= STALL_HIGH_VOLUME, maxWeekly: Math.round(max * 10) / 10,
      first: max >= STALL_HIGH_VOLUME ? 'reduce' : 'swap' };
  }

  // ---------- Dinlenme sayacı (v57) ----------
  // settings.rest = { on, seconds, sound }; on: false = kapalı (süre saklı kalır). Eski seconds: 0 = kapalı.
  // Isınma setinden sonra en çok 60 sn.
  const REST_DEFAULT = { on: true, seconds: 120, sound: true };
  const REST_PRESETS = [60, 90, 120, 180];
  function restConfig(settings) {
    const r = (settings && settings.rest) || {};
    const sec = Number.isFinite(r.seconds) ? Math.max(0, r.seconds) : REST_DEFAULT.seconds;
    return { on: r.on !== false && sec > 0, seconds: sec || REST_DEFAULT.seconds, sound: r.sound !== false };
  }
  function restSecondsFor(settings, isWarmup) {
    const c = restConfig(settings);
    if (!c.on) return 0;
    return isWarmup ? Math.min(60, c.seconds) : c.seconds;
  }
  // Kalan süre (sn, aşağı yuvarlanmaz: 0,4 sn kaldıysa 1) ve süre dolduysa kaç sn geçti
  function restState(startedAt, seconds, now) {
    const el = Math.max(0, (now - startedAt) / 1000);
    const left = seconds - el;
    return left > 0 ? { remaining: Math.ceil(left), over: 0, done: false } : { remaining: 0, over: Math.floor(-left), done: true };
  }
  function fmtClock(sec) { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }

  function movementUsage(state, movementId, catalog, now, days) {
    const ex = state.exercises || {};
    const out = [];
    const since = new Date(now || Date.now()).getTime() - (days || 28) * 86400000;
    for (const e of Object.values(ex)) {
      if (e.groupOf || e.archived) continue;
      const m = movementOf(ex, e.id, catalog);
      if (!m || m.id !== movementId) continue;
      const ids = new Set(machineIds(ex, e.id));
      let sets = 0;
      for (const w of state.workouts || []) {
        if (!w.endedAt || new Date(w.startedAt).getTime() < since) continue;
        for (const x of w.exercises) if (ids.has(x.exerciseId)) sets += x.sets.filter(isWorkingSet).length;
      }
      out.push({ exerciseId: e.id, sets });
    }
    return out.sort((a, b) => b.sets - a.sets);
  }

  // Bölge başına çalışma seti × pay. Isınma ve drop sayılmaz. contrib: bölge → { exerciseId (ana hareket): set }
  function muscleVolume(workouts, exercises, catalog) {
    const byRegion = {};
    const contrib = {};
    const unmapped = [];
    let sets = 0;
    for (const w of workouts || []) {
      for (const x of w.exercises || []) {
        const work = (x.sets || []).filter(isWorkingSet).length;
        if (!work) continue;
        const pid = machinePrimary(exercises || {}, x.exerciseId);
        const m = movementOf(exercises, x.exerciseId, catalog);
        if (!m) { if (!unmapped.includes(pid)) unmapped.push(pid); continue; }
        sets += work;
        for (const [r, share] of Object.entries(m.shares)) {
          const v = work * share;
          byRegion[r] = Math.round(((byRegion[r] || 0) + v) * 100) / 100;
          contrib[r] = contrib[r] || {};
          contrib[r][pid] = Math.round(((contrib[r][pid] || 0) + v) * 100) / 100;
        }
      }
    }
    return { byRegion, contrib, unmapped, sets };
  }

  // Programın haftalık planı (v44, kullanıcı isteği): her güç günü haftada perWeek kez, her hareket planlanan set sayısıyla.
  // muscleVolume'a verilecek sanal antrenmanlar döner (gün × haftalık sıklık kadar ağırlıkla).
  function planWorkouts(templates, perWeekOf) {
    const out = [];
    for (const t of templates || []) {
      if (!(t.items || []).length) continue; // v59: kardiyo gününe eklenen hareketler de (ör. karın)
      const n = Math.max(0, Number(perWeekOf(t)) || 0);
      if (!n) continue;
      out.push({ templateId: t.id, exercises: t.items.map((it) => ({
        exerciseId: it.exerciseId,
        sets: Array.from({ length: Math.round((it.targetSets || 3) * n) }, () => ({ isWarmup: false, reps: 1, weight: 0 })),
      })) });
    }
    return out;
  }

  // Bir günün son 4 haftada haftada kaç kez yapıldığı (yuvarlanmış); plan girilmemişse başlangıç değeri
  function templateFrequency(workouts, templateId, now, days) {
    const d = days || 28;
    const from = new Date(new Date(now).getTime() - d * 86400000);
    const n = (workouts || []).filter((w) => w.endedAt && w.templateId === templateId && new Date(w.startedAt) >= from && new Date(w.startedAt) <= new Date(now)).length;
    // v49: dönemde en az bir kez yapıldıysa en az 1 (4 haftada 1 kez = 0,25 → 0 olmasın)
    return n ? Math.max(1, Math.round(n / (d / 7))) : 0;
  }

  // Renk kademesi: 0 = hiç, 1..n = eşiklerden kaçını geçtiği (eşikler artan)
  function muscleLevel(value, thresholds) {
    if (!(value > 0)) return 0;
    let lv = 1;
    for (let i = 1; i < thresholds.length; i++) if (value >= thresholds[i]) lv = i + 1;
    return lv;
  }

  // ---------- Dönemler ve genel bakış ----------

  // Pazartesi başlayan hafta veya takvim ayı. offset = -1 bir önceki dönem.
  function periodRange(kind, ref, offset) {
    const d = new Date(ref);
    d.setHours(0, 0, 0, 0);
    let start, end;
    if (kind === 'month') {
      start = new Date(d.getFullYear(), d.getMonth() + (offset || 0), 1);
      end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    } else {
      const dow = (d.getDay() + 6) % 7; // Pazartesi = 0
      start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow + 7 * (offset || 0));
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
    }
    return { start, end };
  }

  function inRange(w, range) {
    const t = new Date(w.startedAt);
    return t >= range.start && t < range.end;
  }

  function isFinished(w) {
    return !!w.endedAt;
  }

  function hasStrengthSets(w) {
    return (w.exercises || []).some((e) => (e.sets || []).some(isWorkingSet));
  }

  // v39 (kullanıcı isteği): ısınma yürüyüşü varsayılan olarak kardiyo sayılmaz (Ayarlar → "Isınma yürüyüşü kardiyoya sayılsın").
  // Sayılmazsa antrenmanda ve Özet'te "ısınma" olarak ayrı görünür, kalorisi antrenmana (ağırlık tarafına) eklenir.
  function countsAsCardio(c, warmupAsCardio) {
    return !c.warmup || !!warmupAsCardio;
  }

  function cardioMinutes(w, warmupAsCardio) {
    return (w.cardio || []).filter((c) => countsAsCardio(c, warmupAsCardio)).reduce((t, c) => t + (Number(c.minutes) || 0), 0);
  }

  // Birden çok makinenin toplamı. Mesafe/kalori girilmeyen kayıtlar toplama katılmaz;
  // hiç girilmediyse null (arayüzde gösterilmez).
  function cardioTotals(all, warmupAsCardio) {
    const list = (all || []).filter((c) => countsAsCardio(c, warmupAsCardio));
    const warm = (all || []).filter((c) => c.warmup);
    const sum = (key) => {
      const vals = (list || []).map((c) => Number(c[key])).filter((v) => v > 0);
      return vals.length ? Math.round(vals.reduce((t, v) => t + v, 0) * 100) / 100 : null;
    };
    return {
      count: (list || []).length, minutes: sum('minutes') || 0, distanceKm: sum('distanceKm'), calories: sum('calories'),
      caloriesMissing: (list || []).filter((c) => !(Number(c.calories) > 0)).length,
      caloriesEstimated: (list || []).filter((c) => Number(c.calories) > 0 && c.caloriesEstimated).length,
      // Isınma yürüyüşleri (v27): ayrıca gösterilir; v39: toplama yalnızca warmupAsCardio ise dahil
      warmupCount: warm.length,
      warmupMinutes: warm.reduce((t, c) => t + (Number(c.minutes) || 0), 0),
      warmupIncluded: !!warmupAsCardio,
    };
  }

  // Bir antrenmandaki hareketin "güç puanı" = o antrenmandaki en iyi setinin değeri.
  // Ağırlıklı: tahmini 1RM (kg). Vücut ağırlığı: tekrar. Destekli: destek ağırlığı (az olan iyi).
  function metricOf(type) {
    return type === 'bodyweight' ? 'reps' : type === 'assisted' ? 'assist' : type === 'timed' ? 'seconds' : 'e1rm';
  }

  function sessionScore(type, sets) {
    const b = bestSet(type, sets);
    if (!b) return null;
    if (type === 'bodyweight') return b.reps;
    if (type === 'timed') return b.seconds;
    if (type === 'assisted') return b.weight || 0;
    return e1rm(b.weight, b.reps);
  }

  // Ortalama karşılaştırması. Çok küçük oynamalar "=" sayılır:
  // 1RM'de %0,5'ten az, tekrarda 0,1'den az fark.
  function compareAverages(metric, prev, cur) {
    if (cur === null || cur === undefined) return null;
    if (prev === null || prev === undefined) return 'new';
    const diff = metric === 'assist' ? prev - cur : cur - prev;
    const same = metric === 'e1rm' ? Math.abs(diff) < prev * 0.005
      : metric === 'seconds' ? Math.abs(diff) < 0.5 - EPS : Math.abs(diff) < 0.1 - EPS;
    return same ? 'same' : diff > 0 ? 'up' : 'down';
  }

  function mean(list) {
    return list.length ? list.reduce((t, v) => t + v, 0) / list.length : null;
  }

  // Antrenman türü grupları (Geçmiş/Özet sekmeleri): şablon sırasıyla, sonra silinmiş şablonlardan kalan kayıtlar.
  function workoutGroups(state) {
    const groups = (state.templates || []).map((t) => ({ id: t.id, name: t.name, kind: t.kind }));
    const known = new Set(groups.map((g) => g.id));
    for (const w of state.workouts || []) {
      if (w.templateId && !known.has(w.templateId)) {
        groups.push({ id: w.templateId, name: w.name, kind: 'other' });
        known.add(w.templateId);
      }
    }
    return groups;
  }

  function inGroup(w, group) {
    return !group || group === 'all' || w.templateId === group;
  }

  // Takvim (v35): dönemin günleri ve her günün antrenmanları. Ay görünümünde ızgara Pazartesi'den başlar,
  // dönem dışındaki günler inPeriod: false. trainingDays / totalDays: "22/30"; elapsedDays: bugüne kadar geçen gün.
  function periodCalendar(state, kind, ref, group, now) {
    const range = periodRange(kind, ref, 0);
    const today = dayKey(now || new Date());
    const t0 = new Date(now || new Date()); t0.setHours(0, 0, 0, 0);
    const done = (state.workouts || []).filter((w) => isFinished(w) && inGroup(w, group));
    const byDay = {};
    done.forEach((w) => { (byDay[dayKey(w.startedAt)] = byDay[dayKey(w.startedAt)] || []).push(w); });
    const dow = (d) => (d.getDay() + 6) % 7;
    const first = new Date(range.start.getFullYear(), range.start.getMonth(), range.start.getDate() - dow(range.start));
    const lastDay = new Date(range.end.getFullYear(), range.end.getMonth(), range.end.getDate() - 1);
    const last = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() + (6 - dow(lastDay)));
    const cells = [];
    for (let d = new Date(first); d <= last; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const key = dayKey(d);
      const list = (byDay[key] || []).slice().sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
      cells.push({
        date: new Date(d), key, inPeriod: d >= range.start && d < range.end, isToday: key === today, future: d > t0,
        workouts: list.map((w) => ({ id: w.id, name: w.name, templateId: w.templateId,
          strength: (w.exercises || []).some((e) => (e.sets || []).some(isWorkingSet)), cardio: (w.cardio || []).length > 0 })),
      });
    }
    const inP = cells.filter((c) => c.inPeriod);
    return {
      cells,
      totalDays: inP.length,
      trainingDays: inP.filter((c) => c.workouts.length).length,
      elapsedDays: inP.filter((c) => !c.future).length,
    };
  }

  // group: 'all' (veya boş) ya da şablon id'si (ör. 'push') → sadece o türün antrenmanları
  function summarize(state, kind, ref, group) {
    const range = periodRange(kind, ref, 0);
    const prevRange = periodRange(kind, ref, -1);
    const done = (state.workouts || []).filter((w) => isFinished(w) && inGroup(w, group));
    const cur = done.filter((w) => inRange(w, range));
    const prev = done.filter((w) => inRange(w, prevRange));
    const before = done.filter((w) => new Date(w.startedAt) < range.start).sort(byStartDesc);
    const wac = !!(state.settings && state.settings.warmupAsCardio);

    const setsIn = (w, id) => (w.exercises || []).filter((e) => e.exerciseId === id).flatMap((e) => e.sets || []);
    const scores = (list, type, id) => list.map((w) => sessionScore(type, setsIn(w, id))).filter((v) => v !== null);

    const exerciseIds = [];
    for (const w of cur.slice().sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt))) {
      for (const e of w.exercises || []) {
        if ((e.sets || []).some(isWorkingSet) && !exerciseIds.includes(e.exerciseId)) exerciseIds.push(e.exerciseId);
      }
    }

    const exerciseProgress = exerciseIds.map((id) => {
      const ex = state.exercises[id] || { type: 'weighted', name: id };
      const metric = metricOf(ex.type);
      const curScores = scores(cur, ex.type, id);
      let prevScores = scores(prev, ex.type, id);
      let comparedTo = prevScores.length ? 'previous' : null;
      if (!prevScores.length) {
        // Önceki dönemde yapılmadıysa, bu dönemden önceki son antrenmanla karşılaştır
        const last = before.find((w) => sessionScore(ex.type, setsIn(w, id)) !== null);
        if (last) { prevScores = [sessionScore(ex.type, setsIn(last, id))]; comparedTo = 'earlier'; }
      }
      const avg = mean(curScores);
      const prevAvg = mean(prevScores);
      return {
        exerciseId: id,
        metric,
        sessions: curScores.length,
        prevSessions: prevScores.length,
        avg,
        prevAvg,
        pct: prevAvg ? Math.round(((avg - prevAvg) / prevAvg) * 1000) / 10 : null,
        best: bestSet(ex.type, cur.flatMap((w) => setsIn(w, id))),
        comparedTo,
        trend: compareAverages(metric, prevAvg, avg),
      };
    });

    // Hafta görünümü için 7 günlük şerit (Pazartesi → Pazar)
    let days = null;
    if (kind === 'week') {
      days = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(range.start.getFullYear(), range.start.getMonth(), range.start.getDate() + i);
        const same = cur.filter((w) => dayKey(w.startedAt) === dayKey(d));
        days.push({ date: d, strength: same.some(hasStrengthSets), cardio: same.some((w) => cardioMinutes(w, wac) > 0) });
      }
    }

    return {
      kind,
      range,
      workoutCount: cur.length,
      strengthCount: cur.filter(hasStrengthSets).length,
      cardioOnlyCount: cur.filter((w) => !hasStrengthSets(w) && cardioMinutes(w, wac) > 0).length,
      cardioMinutes: cur.reduce((t, w) => t + cardioMinutes(w, wac), 0),
      cardio: cardioTotals(cur.flatMap((w) => w.cardio || []), wac),
      totalSets: cur.reduce((t, w) => t + workingSetCount(w), 0),
      trainingDays: new Set(cur.map((w) => dayKey(w.startedAt))).size,
      days,
      upCount: exerciseProgress.filter((p) => p.trend === 'up').length,
      downCount: exerciseProgress.filter((p) => p.trend === 'down').length,
      exerciseProgress,
    };
  }

  function dayKey(d) {
    const x = new Date(d);
    return x.getFullYear() + '-' + x.getMonth() + '-' + x.getDate();
  }

  function workingSetCount(w) {
    return (w.exercises || []).reduce((t, e) => t + (e.sets || []).filter(isWorkingSet).length, 0);
  }

  // Geçmiş listesindeki tek satır için özet
  function workoutStats(w, warmupAsCardio) {
    const t = cardioTotals(w.cardio, warmupAsCardio);
    return {
      exercises: (w.exercises || []).filter((e) => (e.sets || []).some(isWorkingSet)).length,
      sets: workingSetCount(w),
      cardioMinutes: cardioMinutes(w, warmupAsCardio),
      warmupMinutes: t.warmupIncluded ? 0 : t.warmupMinutes,
      calories: t.calories,
      caloriesMissing: t.caloriesMissing,
      durationMin: w.endedAt ? Math.max(0, Math.round((new Date(w.endedAt) - new Date(w.startedAt)) / 60000)) : null,
    };
  }

  // Bitmiş antrenmanlar, en yeni önce
  function history(workouts) {
    return (workouts || []).filter(isFinished).sort(byStartDesc);
  }

  // "Bu hafta", "Geçen hafta", "19 – 25 Ekim", "Kasım 2026"
  function periodLabel(kind, offset, range) {
    if (kind === 'month') {
      return (offset === 0 ? 'Bu ay · ' : '') + MONTHS_TR[range.start.getMonth()] + ' ' + range.start.getFullYear();
    }
    if (offset === 0) return 'Bu hafta';
    if (offset === -1) return 'Geçen hafta';
    const a = range.start;
    const b = new Date(range.end.getFullYear(), range.end.getMonth(), range.end.getDate() - 1);
    return a.getMonth() === b.getMonth()
      ? a.getDate() + ' – ' + b.getDate() + ' ' + MONTHS_TR[b.getMonth()]
      : a.getDate() + ' ' + MONTHS_TR[a.getMonth()] + ' – ' + b.getDate() + ' ' + MONTHS_TR[b.getMonth()];
  }

  function daysSince(iso, now) {
    if (!iso) return Infinity;
    return Math.floor((new Date(now) - new Date(iso)) / 86400000);
  }

  // ---------- Kilo ----------

  // En son girilen kilo ve bu dönemden (hafta/ay) önceki son ölçüm.
  function bodyWeightStatus(workouts, kind, ref) {
    const range = periodRange(kind, ref, 0);
    const measured = (workouts || []).filter((w) => w.bodyWeight > 0)
      .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    const latest = measured[0] || null;
    const before = measured.find((w) => new Date(w.startedAt) < range.start) || null;
    return {
      current: latest ? latest.bodyWeight : null,
      currentAt: latest ? latest.startedAt : null,
      previous: before && before !== latest ? before.bodyWeight : null,
      change: latest && before && before !== latest ? Math.round((latest.bodyWeight - before.bodyWeight) * 10) / 10 : null,
    };
  }

  // Haftalık kilo karşılaştırması: en son ölçüm ve ondan yaklaşık 1 hafta önceki ölçüm
  // (son ölçümden 5–10 gün önceki ölçümler arasından 7 güne en yakın olanı).
  function weeklyBodyWeight(workouts) {
    const DAY = 86400000;
    const measured = (workouts || []).filter((w) => w.bodyWeight > 0)
      .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    const latest = measured[0];
    if (!latest) return null;
    const t = new Date(latest.startedAt).getTime();
    let ref = null;
    for (const w of measured) {
      const ago = (t - new Date(w.startedAt).getTime()) / DAY;
      if (ago < 5 || ago > 10) continue;
      if (!ref || Math.abs(ago - 7) < Math.abs((t - new Date(ref.startedAt).getTime()) / DAY - 7)) ref = w;
    }
    return {
      current: latest.bodyWeight,
      currentAt: latest.startedAt,
      weekAgo: ref ? ref.bodyWeight : null,
      weekAgoAt: ref ? ref.startedAt : null,
      change: ref ? Math.round((latest.bodyWeight - ref.bodyWeight) * 10) / 10 : null,
    };
  }

  // ---------- Tarih metinleri (Node'da da aynı çıksın diye yerel ayara bağlı değil) ----------

  const MONTHS_TR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos',
    'Eylül', 'Ekim', 'Kasım', 'Aralık'];

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // "2 Kasım 2026" · withTime → "2 Kasım 2026, 16:43" · noYear → "2 Kasım"
  function dateTr(iso, opts) {
    const d = new Date(iso);
    const o = opts || {};
    let s = d.getDate() + ' ' + MONTHS_TR[d.getMonth()];
    if (!o.noYear) s += ' ' + d.getFullYear();
    if (o.withTime) s += ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return s;
  }

  function backupFileName(date) {
    return 'Progressive ' + dateTr(date) + '.json';
  }

  // Takvim günü farkı: "bugün", "dün", "3 gün önce"
  function relativeDay(iso, now) {
    if (!iso) return '';
    const a = new Date(iso); a.setHours(0, 0, 0, 0);
    const b = new Date(now); b.setHours(0, 0, 0, 0);
    const days = Math.round((b - a) / 86400000);
    return days <= 0 ? 'bugün' : days === 1 ? 'dün' : days + ' gün önce';
  }

  return {
    E1RM_MAX_REPS, fmtNum, parseNum, formatSet, formatSetFull, dropDraft, bestEver, stepValue,
    positionBests, reorderDayItems, stepPlannedSets, guessMovement, searchMovements, movementOf, movementTiers, movementUsage, STALL_N, STALL_HIGH_VOLUME, stallKey, stallCmp: cmpKey, stallInfo, stallAdvice, REST_DEFAULT, REST_PRESETS, restConfig, restSecondsFor, restState, fmtClock, muscleVolume, muscleLevel, planWorkouts, templateFrequency, heaviestWeight, machineCarry, REP_PRESETS, generalRepRange, followsGeneral, applyGeneralRepRange, ownRepExercises, weightStepCheck, countsAsCardio, PLANNED_SETS_MAX, WARMUP_DEFAULT, warmupConfig, warmupDraft, lastCardioByType, periodCalendar, machinePrimary, machineIds, hasMachines, machineName, exerciseLabel, unitOf, lastUsedMachine, pastDayExtras, e1rm, isWorkingSet, setScore,
    compareScores, totalLoad, compareSets, bestSet, trend, lastPerformance, prefill, periodRange,
    hasStrengthSets, cardioMinutes, summarize, daysSince, bodyWeightStatus, weeklyBodyWeight, MONTHS_TR, dateTr,
    backupFileName, relativeDay, dayKey, workingSetCount, workoutStats, history, periodLabel,
    metricOf, sessionScore, compareAverages, workoutGroups, inGroup,
    fmtDuration, timeStepOf, cardioTotals,
    restingKcalPerMin, kcalFromMet, cardioMet, estimateCardioCalories, strengthCalories, bodyWeightAt,
    workoutCalories, calorieSeries, lastCardioSession, workoutChanges, changesSince,
    repRange, nextTarget, isTargetSet, setPlan, priorBest, recordFlags, exerciseHistory,
  };
});
