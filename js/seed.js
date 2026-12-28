/*
 * Başlangıç verisi: hareket katalogu, şablonlar ve 1 Kasım 2026 Push kaydı.
 * Tarayıcıda window.Seed, Node'da require('./seed.js') olarak kullanılır.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Seed = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // type: 'weighted' (ağırlık × tekrar) | 'bodyweight' (tekrar, ağırlık = ek yük) |
  //       'assisted' (ağırlık = karşı/destek ağırlığı, azalması ilerlemedir)
  // repMin / repMax: çift ilerleme için tekrar aralığı (hedef önerisi). Ayarlar'dan değiştirilebilir.
  // 'timed' (plank vb.): set.seconds = süre, weight = ek ağırlık; timeStep = süre adımı (sn), hedef her seferinde +timeStep.
  // primaryMuscles / secondaryMuscles: şimdilik arayüzde kullanılmıyor (ileride hacim hesabı için).
  const EXERCISES = [
    { id: 'chest-press', repMin: 6, repMax: 10, name: 'Chest press', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['chest'], secondaryMuscles: ['triceps', 'front-delt'] },
    { id: 'fly', repMin: 6, repMax: 10, name: 'Fly', type: 'weighted', weightStep: 7,
      primaryMuscles: ['chest'], secondaryMuscles: ['front-delt'] },
    { id: 'dips', repMin: 6, repMax: 15, name: 'Dips', type: 'bodyweight', weightStep: 2.5,
      primaryMuscles: ['chest', 'triceps'], secondaryMuscles: ['front-delt'] },
    { id: 'shoulder-press', repMin: 6, repMax: 10, name: 'Shoulder press', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['front-delt'], secondaryMuscles: ['side-delt', 'triceps'] },
    { id: 'lateral-cable-raise', repMin: 8, repMax: 12, name: 'Lateral cable raise', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['side-delt'], secondaryMuscles: [] },
    { id: 'pull-up', repMin: 4, repMax: 12, name: 'Pull up', type: 'bodyweight', weightStep: 2.5,
      primaryMuscles: ['lats'], secondaryMuscles: ['biceps', 'upper-back'] },
    { id: 'lat-pulldown', repMin: 6, repMax: 10, name: 'Lat pulldown', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['lats'], secondaryMuscles: ['biceps', 'upper-back'] },
    { id: 'seated-row', repMin: 6, repMax: 10, name: 'Seated row', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['upper-back', 'lats'], secondaryMuscles: ['biceps', 'rear-delt'] },
    { id: 'face-pull', repMin: 10, repMax: 15, name: 'Face pull', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['rear-delt'], secondaryMuscles: ['upper-back'] },
    { id: 'reverse-crunch', repMin: 8, repMax: 20, name: 'Ters mekik', type: 'bodyweight', weightStep: 2.5,
      primaryMuscles: ['abs'], secondaryMuscles: [] },
    { id: 'dumbbell-curl', repMin: 8, repMax: 12, name: 'Dumbbell curl', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['biceps'], secondaryMuscles: ['forearms'] },
    // Bacak ve diğer programlar için (v19)
    { id: 'leg-press', repMin: 8, repMax: 12, name: 'Leg press', type: 'weighted', weightStep: 5,
      primaryMuscles: ['quads', 'glutes'], secondaryMuscles: ['hamstrings'] },
    { id: 'romanian-deadlift', repMin: 6, repMax: 10, name: 'Romanian deadlift', type: 'weighted', weightStep: 2.5,
      primaryMuscles: ['hamstrings', 'glutes'], secondaryMuscles: ['lower-back'] },
    { id: 'leg-extension', repMin: 10, repMax: 15, name: 'Leg extension', type: 'weighted', weightStep: 5,
      primaryMuscles: ['quads'], secondaryMuscles: [] },
    { id: 'leg-curl', repMin: 10, repMax: 15, name: 'Leg curl', type: 'weighted', weightStep: 5,
      primaryMuscles: ['hamstrings'], secondaryMuscles: [] },
    { id: 'calf-raise', repMin: 10, repMax: 15, name: 'Calf raise', type: 'weighted', weightStep: 5,
      primaryMuscles: ['calves'], secondaryMuscles: [] },
    { id: 'plank', name: 'Plank', type: 'timed', weightStep: 2.5, timeStep: 5, repMin: 6, repMax: 12,
      primaryMuscles: ['abs'], secondaryMuscles: [] },
  ];

  const TEMPLATES = [
    { id: 'push', name: 'Push', kind: 'strength', items: [
      { exerciseId: 'chest-press', targetSets: 3 },
      { exerciseId: 'fly', targetSets: 3 },
      { exerciseId: 'dips', targetSets: 3 },
      { exerciseId: 'shoulder-press', targetSets: 3 },
      { exerciseId: 'lateral-cable-raise', targetSets: 3 },
    ] },
    { id: 'pull', name: 'Pull', kind: 'strength', items: [
      { exerciseId: 'pull-up', targetSets: 3 },
      { exerciseId: 'lat-pulldown', targetSets: 3 },
      { exerciseId: 'seated-row', targetSets: 3 },
      { exerciseId: 'face-pull', targetSets: 3 },
      { exerciseId: 'reverse-crunch', targetSets: 3 },
      { exerciseId: 'dumbbell-curl', targetSets: 3 },
    ] },
    { id: 'cardio', name: 'Sadece kardiyo', kind: 'cardio', items: [] },
  ];

  // Kardiyo makineleri ve her birinde sorulan ayarlar (hepsinde ayrıca süre, mesafe, kalori var).
  // Ayarlar kayıtta cardio.settings içinde: { speed, incline, level, setting }. Üst sınır yok.
  const CARDIO_FIELDS = {
    // start: alan boşken −/+ ilk dokunuşta gelinen başlangıç değeri
    speed: { label: 'Hız', unit: 'km/s', step: 0.5, decimal: true, start: 6 },
    incline: { label: 'Eğim', unit: '%', step: 0.5, decimal: true, start: 1 },
    level: { label: 'Seviye', unit: '', step: 1, decimal: false, start: 5 },
    setting: { label: 'Ayar', unit: '', step: 1, decimal: true, start: 1 },
  };

  // İlk kurulumda seçilen hazır programlar (v19). Her program kendi günlerini (güç şablonları) ekler;
  // "Sadece kardiyo" her kullanıcıda vardır. Hareketler EXERCISES katalogundan, 3'er set.
  const T = (id, name, ids) => ({ id, name, kind: 'strength', items: ids.map((exerciseId) => ({ exerciseId, targetSets: 3 })) });
  const DAY_PUSH = ['chest-press', 'fly', 'dips', 'shoulder-press', 'lateral-cable-raise'];
  const DAY_PULL = ['pull-up', 'lat-pulldown', 'seated-row', 'face-pull', 'reverse-crunch', 'dumbbell-curl'];
  const DAY_LEGS = ['leg-press', 'romanian-deadlift', 'leg-extension', 'leg-curl', 'calf-raise', 'plank'];
  const PROGRAMS = [
    { id: 'push-pull', name: 'Push / Pull', desc: '2 gün: itme (göğüs, omuz, arka kol) ve çekme (sırt, ön kol)',
      templates: [T('push', 'Push', DAY_PUSH), T('pull', 'Pull', DAY_PULL)] },
    { id: 'ppl', name: 'Push / Pull / Legs', desc: '3 gün: itme, çekme ve bacak',
      templates: [T('push', 'Push', DAY_PUSH), T('pull', 'Pull', DAY_PULL), T('legs', 'Legs', DAY_LEGS)] },
    { id: 'upper-lower', name: 'Üst / Alt vücut', desc: '2 gün: üst vücut ve bacak',
      templates: [
        T('upper', 'Üst vücut', ['chest-press', 'lat-pulldown', 'shoulder-press', 'seated-row', 'lateral-cable-raise', 'dumbbell-curl']),
        T('lower', 'Alt vücut', ['leg-press', 'romanian-deadlift', 'leg-curl', 'leg-extension', 'calf-raise', 'plank'])] },
    { id: 'full-body', name: 'Tüm vücut', desc: '1 gün: her antrenmanda tüm vücut, haftada 2–3 kez',
      templates: [T('full', 'Tüm vücut', ['leg-press', 'chest-press', 'lat-pulldown', 'shoulder-press', 'seated-row', 'leg-curl', 'plank'])] },
    { id: 'custom', name: 'Kendim oluşturacağım', desc: 'Boş başla; günlerini ve hareketlerini Ayarlar\'dan ekle', templates: [] },
  ];

  const CARDIO_TYPES = [
    { id: 'treadmill', name: 'Koşu bandı', fields: ['speed', 'incline'] },
    { id: 'bike', name: 'Bisiklet', fields: ['level'] },
    { id: 'elliptical', name: 'Eliptik', fields: ['level', 'speed'] },
    { id: 'rower', name: 'Kürek', fields: ['level'] },
    { id: 'stairs', name: 'Merdiven', fields: ['level'] },
    { id: 'walk', name: 'Yürüyüş', fields: ['speed'] },
    { id: 'other', name: 'Diğer', fields: ['setting'] },
  ];

  // 1 Kasım 2026 Push antrenmanı (kullanıcının ilk kaydı). Dips 2. set bilinmiyor.
  // v19'dan beri yeni kullanıcılara yüklenmez; yalnızca testlerde (Store.initialState({ withSeed: true })).
  function seedWorkouts() {
    const start = new Date(2026, 10, 1, 18, 0, 0); // ay 0'dan başlar: 10 = Kasım
    const end = new Date(2026, 10, 1, 19, 15, 0);
    const s = (weight, reps) => ({ weight, reps });
    const data = [
      ['chest-press', [s(32.5, 10), s(35, 8), s(37.5, 6)]],
      ['fly', [s(47, 7), s(54, 7), s(61, 7)]],
      ['dips', [s(0, 10), s(0, 7)]],
      ['shoulder-press', [s(20, 8), s(22.5, 7), s(25, 7)]],
      ['lateral-cable-raise', [s(6.25, 7), s(8.75, 5), s(8.75, 7)]],
    ];
    let n = 0;
    return [{
      id: 'seed-2026-11-01-push',
      templateId: 'push',
      name: 'Push',
      startedAt: start.toISOString(),
      endedAt: end.toISOString(),
      sessionRpe: null,
      notes: 'İlk kayıt (elle girildi). Dips 2. set bilinmiyor.',
      exercises: data.map(([exerciseId, sets]) => ({
        exerciseId,
        sets: sets.map((x) => ({
          id: 'seed-set-' + (++n),
          weight: x.weight,
          reps: x.reps,
          isWarmup: false,
          isFailure: null,
          rir: null,
          completedAt: start.toISOString(),
        })),
      })),
      cardio: [],
    }];
  }

  // Sürüm notları (v21): yeni sürüm gelince açılışta bir kez gösterilir (settings.lastSeenVersion).
  // Kullanıcıya dönük, kısa; en yeni üstte. Yeni sürümde buraya bir satır ekle.
  const CHANGELOG = [
    { v: 59, items: ['Sabit kardiyo: Ayarlar\'da her güne makine, süre ve ayarlarıyla kardiyo eklenir; gün açılınca "planlı" satır hazır gelir, dokunup kaydedersin.', 'Kardiyo günü: yeni gün eklerken Ağırlık / Kardiyo seç; kardiyo gününe hareket (ör. karın) da eklenir.', 'İlerleme durdu uyarısı: bir hareket 3 antrenman üst üste ilerlemezse bitişte kırmızı uyarı ve öneri (1 set azalt / ekle, benzer hareketler).'] },
    { v: 58, items: ['Hareketler\'e muscle-up eklendi: kanat ana kas; triceps, göğüs ve ön omuz yardımcı. Pazu pull-up\'tan az sayılır, çünkü kipping\'li muscle-up\'ta pazu daha az çalışıyor (EMG çalışması).', 'Görünüm sekmesinin adı artık Kas haritası.'] },
    { v: 57, items: ['Dinlenme sayacı: set kaydedince kendiliğinden başlar, süre dolunca ses ve titreşimle haber verir. −15/+15 ile ayarla. İstemezsen Ayarlar → Dinlenme sayacı → Kapalı; süre ve ses de oradan.'] },
    { v: 56, items: ['Kas payları makalelerin tam metinleriyle yeniden kontrol edildi: leg press ve squat kalçayı daha çok, seated calf raise baldırın üst kasını daha az sayıyor; row ve pulldown pazuya daha çok katkı veriyor.'] },
    { v: 55, items: ['Yeni Hareketler sekmesi: 64 hareketin hangi kasları ne kadar çalıştırdığı. Harekete dokununca kaslar figürün üstünde kırmızıyla parlıyor, altında kas kas liste.', 'Ararken hareket ya da kas adı yazabilirsin (ör. göğüs, row).'] },
    { v: 54, items: ['Görünüm sekmesinde seviyelerin neye göre belirlendiği yazıyor: haftada ~6 set işe yarar, ~10 iyi, 15 üstü az kazandırır.'] },
    { v: 53, items: ['Kas haritasının sınırları araştırmaya göre ayarlandı: haftada 3 setin altı yetersiz, 3–6 orta, 6–15 yeterli, 15 ve üstü aşırı fazla. Tek antrenmanda: 2 altı yetersiz, 2–3 orta, 3–7 yeterli, 7+ aşırı fazla.'] },
    { v: 52, items: ['Kas haritasında seviyelerin adı değişti: Hiç, Yetersiz, Orta, Yeterli, Aşırı fazla.'] },
    { v: 51, items: ['Bel kası (erector spinae) artık belin tamamını kaplıyor; kanatların arasından kalçaya kadar.'] },
    { v: 50, items: ['Yeni hareket eklerken adı yazmaya başlayınca katalogdan öneriler çıkıyor; seçince kas haritası doğru eşleşiyor.', 'Katalogda olmayan bir ad yazarsan hangi harekete benzediği soruluyor, böylece hiçbir hareket haritadan sessizce düşmüyor.'] },
    { v: 49, items: ['Programın kas haritası: henüz yapmadığın günler haftada 1 kez sayılıyor, ayda bir yaptığın gün de artık 0 görünmüyor.'] },
    { v: 48, items: ['Kas haritasında fareyle gezerken altındaki kasın çerçevesi beyaz görünüyor; seçtiğin kas kırmızı çerçeveyle işaretli.', 'Göğsün üst kısmı köprücük kemiğine ve göğüs ortasına taşmıyor; önden üst trapez düzeltildi.', 'Baldırlar yalnızca arkadan görünüşte, önden basılmıyor.', 'Büyük figürler ekrana tam sığıyor, eller artık kesilmiyor.'] },
    { v: 47, items: ['Kas haritasında bölgeler kasların gerçek şekline daha iyi oturdu: boyun, omuz, göğüs, kol, ön kol, ön bacak, kalça ve arka bacak.'] },
    { v: 46, items: ['Yeni Görünüm sekmesi: kas haritası büyük figürlerle, önden üstte arkadan altta. Program ve Bu ay arasında geçebilirsin.', 'Bir kasa dokununca adı ve set sayısı ekranın üstünde sabit duruyor.', 'Kanat (lat) ve boyun bölgeleri figüre daha iyi oturdu; seçilen kas artık beyaz çerçeveyle gösteriliyor.'] },
    { v: 45, items: ['Kas haritası artık gerçekçi bir anatomi figürü üzerinde: çalıştığın kaslar figürün üstünde renkleniyor.'] },
    { v: 44, items: ['Kas haritasının çizimi yenilendi: daha gerçekçi kas biçimleri.', 'Gerçekleşen kas haritası artık Özet\'te ay görünümünde; tek haftanın haritası yanıltıcı olduğu için haftada gösterilmiyor.', 'Yeni: Programın kas haritası. Her günü haftada kaç kez yaptığını gir (ör. Push 2, Pull 2), program kağıt üstünde hangi kası ne kadar çalıştırıyor görürsün.'] },
    { v: 43, items: ['Kas haritası: Özet\'te dönemin, Geçmiş\'te her antrenmanın hangi kasları ne kadar çalıştırdığı önden ve arkadan figürde. Gri hiç, mavi az, kırmızı çok.', 'Kasa dokununca kaç set aldığı ve hangi hareketlerden geldiği çıkar; altta eksik kalan kaslar listelenir.', 'Hareketler 64 ana harekete otomatik bağlanır; yanlışsa hareketin ayarlarında "Kas haritası"ndan değiştir.'] },
    { v: 42, items: ['Makineyi bitirdiysen hareketin (ya da makinenin) ayarlarında "Makineyi bitirdim" kutusunu işaretle: ağırlık artışı önerilmez, hedef tekrarla artar.', 'Bitmiş makineler hareket listelerinde, antrenman kartında ve makine seçiminde kırmızı MAX ile görünür.'] },
    { v: 41, items: ['Bir sette geçen seferden az yaptıysan sonraki setin hedefi o setin bir tekrar altında gelir (aynı ya da daha ağır ağırlıkta).', 'Birden çok makinesi olan harekette makine değiştirince diğer makinedeki ilerleme taşınır: orada güç puanın ne kadar arttıysa hedef de o oranla gelir ve kartta yazar.'] },
    { v: 40, items: ['Genel tekrar aralığı: Ayarlar → Tekrar aralığı (genel)\'den 5–9, 6–10, 8–12, 10–15 ya da en az / en çok ile kendin seç. Ağırlık hareketlerinin hepsi buna göre değişir.', 'Bir hareketin aralığını kendi ayarlarından farklı girersen o harekete özel olur ve genel değişince değişmez; "Genele bağla" ile geri bağlarsın.'] },
    { v: 39, items: ['Isınma yürüyüşü artık kardiyoya sayılmıyor: antrenmanın içinde ayrıca görünür, kalorisi antrenmana eklenir (Ayarlar\'dan değiştirilebilir).', 'Yeni set düzeni "Düz setler · hedef her sette" ve "Tüm hareketlerin set sayısı" (2/3/4 set): Ayarlar → Set düzeni ve hedef.', 'Drop set ve yarım tekrar artık girdiğin setin içinde, "Seti kaydet"in hemen üstünde.', 'Hareket ayarlarında ağırlık adımının altında ısınma ve öneri örneği; kayıtlarınla uyuşmazsa uyarı. Planlanan seti değiştirip menüyü kapatınca "tüm günlerde kalıcı olsun mu?" sorusu.'] },
    { v: 38, items: ['Planlanan set sayısını değiştirebilirsin: Ayarlar\'da günün hareket listesinde "3 set" kutusuna dokun.', 'Antrenmanda hareketin ⋯ menüsünde planlanan set −/+; "Kalıcı yap" ile günde de o sayı kalır.', 'Set düzeni örneği ve açıklaması güncel ayarlarını gösterir (ısınma ve düşüş setindeki hafif ağırlık).'] },
    { v: 37, items: ['Isınma önerisi değişti: çalışma ağırlığından 2 ağırlık adımı aşağı × 5 tekrar (ör. 30 kg → 25 kg × 5).', 'Ayarlar → Isınma seti: ağırlık adımıyla ya da yüzdeyle, kaç adım / yüzde kaç ve kaç tekrar olacağını sen seç.', 'Düşüş setinde "bir alt ağırlık" önerisi artık son setinden ağırlık adımıyla aşağı (varsayılan 1 adım, Ayarlar → Set düzeni ve hedef\'ten değişir); dokununca kutuya yazılır.'] },
    { v: 36, items: ['Kardiyo artık aynı tür günden gelir: kardiyo gününde bir önceki kardiyo günü, itiş/çekiş sonunda bir önceki güç gününün kardiyosu.', 'Her sette rekor o sıradaki setten: 2. set için "2. sette rekorun" gösterilir (üst set hariç).'] },
    { v: 35, items: ['Özet\'te "spor günü": haftada 5/7, ayda 22/30 gibi.', 'Özet\'te takvim: hangi gün hangi antrenmanı yaptığın görünür; güne dokunup o antrenmanı açabilirsin.'] },
    { v: 34, items: ['Antrenmanda hareketi yukarı/aşağı taşıyınca "günde de bu sırayla kalsın mı?" diye sorar.', 'Hareket menüsünde not: planlanan set sayısı ve günler kalıcı olarak Ayarlar\'dan değişir.'] },
    { v: 33, items: ['Antrenmanda hareketi çıkarırken "gününden de çıkar" seçeneği: bir sonraki antrenmanlarda gelmez.', 'Set girdikten sonra da başka makineye geçebilirsin: o makine için ayrı kart açılır, geçen seferki değerleri görünür.', 'Setin altında "+ Yarım tekrar": zorlanarak yaptığın yarım tekrarları ekle (her dokunuş +1). Drop set de aynı yerde.'] },
    { v: 32, items: ['Düşüş setlerinde öneri artık o sıradaki setin en iyisinden gelir ("🎯 Bu setteki rekorun"). Geçen sefer o set kötü geçtiyse öneri onunla düşmez.'] },
    { v: 31, items: ['Antrenmanda hareket eklerken "bu güne kalıcı eklensin mi?" diye sorar.', 'Ekleme listesinin üstünde o günde daha önce yaptığın hareketler (kaç kez, son tarih) görünür; eklenen hareket son yaptığın set sayısı ve değerlerle gelir.'] },
    { v: 30, items: ['Makineler: bir harekete farklı makineler ekleyebilirsin (Ayarlar → hareket → "+ Makine ekle"). Her makinenin ağırlık adımı ve birimi (kg / lb) ayrı.', 'Antrenmanda kartın üstünden makineyi seç: geçen sefer, hedef ve rekor o makineye göre gelir. Varsayılan olarak geçen sefer kullandığın makine seçili.'] },
    { v: 29, items: ['"Neler değişti" paneli artık sen "Anladım"a basana kadar açık kalır.'] },
    { v: 28, items: ['Hedefin altındaki satırın adı "Rekorun" oldu.'] },
    { v: 27, items: ['Antrenman başında "🚶 Isınma yürüyüşü ekle": kardiyoya sayılır, Özet\'te ısınma olarak ayrı görünür.', 'Drop set: bir setin ardından "+ Drop set" ile daha hafif ağırlıkla devamını ekle (ayrı set sayılmaz).', 'Hedefin altında "Rekorun": tüm zamanların en iyi setin ve kaç antrenman önce yaptığın.', 'Daha fazla 💡 ipucu: özellikler ilk kullandığında bir kez tanıtılır.'] },
    { v: 26, items: ['Yeni kullanıcılar için kısa karşılama ve ekranlarda bir kez çıkan 💡 ipuçları. Ayarlar → İpuçlarını yeniden göster ile sen de görebilirsin.'] },
    { v: 25, items: ['Ana ekrana ekleme sayfasında "Zaten ekledim" butonu; Android\'de de iPhone\'daki gibi adım adım anlatım.'] },
    { v: 24, items: ['Ana ekrana ekleme adımlarına "bu sayfayı kapat, simgeden aç" eklendi; Android açıklaması netleşti.', 'Kayıtların telefonda kalıcı tutulması için depolama izni isteniyor.'] },
    { v: 23, items: ['İlk kurulumda ana ekrana ekleme artık ayrı bir adım; başlangıç ekranında kısa özeti var.'] },
    { v: 22, items: ['Ana ekrana ekleme rehberinde "Neden önemli?": iPhone\'da Safari\'de kayıtların silinebilmesi ve ana ekran uygulamasına taşınmaması.'] },
    { v: 21, items: ['Yeni sürüm gelince açılışta bu "Neler yeni" notu çıkıyor.', 'İlk açılışta ve Ayarlar\'da telefonda ana ekrana ekleme rehberi.'] },
    { v: 20, items: ['Ayarlar → Baştan başla: tüm verileri sıfırlama (önce yedek alma seçeneğiyle).'] },
    { v: 19, items: ['Yeni kullanıcılar için ilk kurulum: program seçimi (Push/Pull, PPL, Üst/Alt, Tüm vücut) ve profil.', 'Kataloğa bacak hareketleri ve plank eklendi.'] },
    { v: 18, items: ['Geçmiş listesinde kalorisi girilmemiş kardiyo belirtiliyor.', 'Düzenlemeden çıkarken sade pencere: Düzenle / Değişiklikleri sil.'] },
    { v: 17, items: ['Kalori: kardiyo tahmini, ağırlık antrenmanı kalorisi, Özet\'te günlük kalori grafiği ve hedef.', 'Geçmiş salt okunur; değişiklikler "Antrenmanı düzenle" ile ve onaylı.', 'Süreli hareketlerde her set geçen seferin aynı setine +5 sn.'] },
    { v: 16, items: ['Süreli hareketler (plank) ve kronometre.', 'Makineye özel kardiyo ayarları (hız, eğim, seviye), kalori ve toplamlar.', 'Bitmiş antrenmanı düzenleme.'] },
  ];

  return { EXERCISES, TEMPLATES, PROGRAMS, CARDIO_TYPES, CARDIO_FIELDS, CHANGELOG, seedWorkouts };
});
