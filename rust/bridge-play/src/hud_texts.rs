// Written by native-mobile/tools/strings.mjs from prototypes/gpui-client/app/src/i18n/catalog.rs. Do not edit.
// The lines the games write, in the order of the catalogue: tr, en, es, ru, ja, ko, zh, pt, de, fr.

#[rustfmt::skip]
pub(crate) const HUD: [[&str; 10]; 78] = [
    // HudSpectating
    ["İzliyorsun", "Spectating", "Estás mirando", "Вы наблюдаете", "観戦中", "관전 중", "观战中", "Você está assistindo", "Du schaust zu", "Tu regardes"],
    // HudTime
    ["Süre {s} sn", "Time {s} s", "Tiempo {s} s", "Время: {s} с", "経過 {s} 秒", "시간 {s}초", "用时 {s} 秒", "Tempo {s} s", "Zeit {s} s", "Temps {s} s"],
    // HudDodgeScore
    ["Mavi {a}, Turuncu {b} · {s} sn", "Blue {a} vs Orange {b} · {s} s", "Azul {a} contra Naranja {b} · {s} s", "Синие {a} : {b} Оранжевые · {s} с", "青 {a} 対 オレンジ {b} · {s} 秒", "파랑 {a} 대 주황 {b} · {s}초", "蓝队 {a} 对 橙队 {b} · {s} 秒", "Azul {a} x {b} Laranja · {s} s", "Blau {a} gegen Orange {b} · {s} s", "Bleus {a} contre Orange {b} · {s} s"],
    // HudDodgeOut
    ["Elendin, takımını destekle", "You are out — cheer your team", "Estás fuera: anima a tu equipo", "Вы выбыли — болейте за свою команду", "アウトです。チームを応援しよう", "아웃입니다. 팀을 응원하세요", "你已出局，为队友加油", "Você saiu: torça pelo seu time", "Du bist raus, feuere dein Team an", "Tu es éliminé : encourage ton équipe"],
    // HudDodgeHolding
    ["Topun var: eylem tuşu atar", "Holding a ball: action throws", "Tienes una pelota: la acción la lanza", "Мяч у вас: действие — бросок", "ボールを持っています。アクションで投げる", "공을 들고 있음: 동작 키로 던지기", "你拿着球：动作键投出", "Você tem a bola: a ação arremessa", "Du hast einen Ball: Aktion wirft", "Tu tiens un ballon : action pour lancer"],
    // HudDodgeAction
    ["Eylem: topu al veya yakala", "Action: pick up / catch", "Acción: recoger o atrapar", "Действие: поднять или поймать", "アクション: 拾う・キャッチ", "동작: 줍기 / 잡기", "动作键：捡球或接球", "Ação: pegar ou agarrar", "Aktion: aufheben oder fangen", "Action : ramasser ou attraper"],
    // HudDodgeStart
    ["toplara koş!", "rush for the balls!", "¡corre a por las pelotas!", "бегите к мячам!", "ボールへ走れ！", "공을 향해 달려!", "快去抢球！", "corra até as bolas!", "lauf zu den Bällen!", "cours vers les ballons !"],
    // HudDodgeCaught
    ["{who}, {whom} atışını yakaladı!", "{who} caught {whom}'s throw!", "¡{who} atrapó el tiro de {whom}!", "{who}: пойман бросок ({whom})!", "{who} が {whom} の投球をキャッチ！", "{who} 님이 {whom} 님의 공을 잡았습니다!", "{who} 接住了 {whom} 的球！", "{who} agarrou o arremesso de {whom}!", "{who} hat den Wurf von {whom} gefangen!", "{who} a attrapé le tir de {whom} !"],
    // HudDodgeHit
    ["{who}, {whom} oyuncusunu vurdu", "{who} hit {whom}", "{who} le dio a {whom}", "{who}: попадание ({whom})", "{who} が {whom} に命中", "{who} 님이 {whom} 님을 맞혔습니다", "{who} 击中了 {whom}", "{who} acertou {whom}", "{who} hat {whom} getroffen", "{who} a touché {whom}"],
    // HudEscapeLocked
    ["Kalan süre {time} · tuş takımı {s} sn kilitli", "Time left {time} · keypad locked {s} s", "Quedan {time} · teclado bloqueado {s} s", "Осталось {time} · кодовый замок заблокирован на {s} с", "残り {time} · キーパッドのロック {s} 秒", "남은 시간 {time} · 키패드 잠김 {s}초", "剩余 {time} · 键盘锁定 {s} 秒", "Restam {time} · teclado bloqueado {s} s", "Noch {time} · Tastenfeld gesperrt {s} s", "Reste {time} · clavier bloqué {s} s"],
    // HudEscapeTime
    ["Kalan süre {time}", "Time left {time}", "Quedan {time}", "Осталось {time}", "残り {time}", "남은 시간 {time}", "剩余 {time}", "Restam {time}", "Noch {time}", "Reste {time}"],
    // HudEscapeExamine
    ["Notları ve tabloyu incele (eylem / E)", "Examine notes and the painting (action / E)", "Examina las notas y el cuadro (acción / E)", "Осмотрите записки и картину (действие / E)", "メモと絵を調べよう (アクション / E)", "쪽지와 그림을 살펴보세요 (동작 / E)", "查看便条和画（动作键 / E）", "Examine os bilhetes e o quadro (ação / E)", "Sieh dir die Zettel und das Gemälde an (Aktion / E)", "Examine les notes et le tableau (action / E)"],
    // HudEscapeClues
    ["İpuçların: {clues}", "Your clues: {clues}", "Tus pistas: {clues}", "Ваши подсказки: {clues}", "手がかり: {clues}", "단서: {clues}", "你的线索：{clues}", "Suas pistas: {clues}", "Deine Hinweise: {clues}", "Tes indices : {clues}"],
    // HudEscapeNote
    ["Not {n}: kodun {n}. hanesi {digit}", "Note {n}: position {n} of the keypad code is {digit}", "Nota {n}: la posición {n} del código es {digit}", "Записка {n}: цифра на месте {n} — {digit}", "メモ {n}: 暗証番号の {n} 桁目は {digit}", "쪽지 {n}: 비밀번호의 {n}번째 자리는 {digit}", "便条 {n}：密码第 {n} 位是 {digit}", "Bilhete {n}: a posição {n} do código é {digit}", "Zettel {n}: Stelle {n} des Codes ist {digit}", "Note {n} : la position {n} du code est {digit}"],
    // HudEscapePainting
    ["Tablo: kollar {levers}", "Painting: levers {levers}", "Cuadro: palancas {levers}", "Картина: рычаги {levers}", "絵: レバー {levers}", "그림: 레버 {levers}", "画：拉杆 {levers}", "Quadro: alavancas {levers}", "Gemälde: Hebel {levers}", "Tableau : leviers {levers}"],
    // HudLeverUp
    ["YUKARI", "UP", "ARRIBA", "ВВЕРХ", "上", "위", "上", "CIMA", "OBEN", "HAUT"],
    // HudLeverDown
    ["aşağı", "down", "abajo", "вниз", "下", "아래", "下", "baixo", "unten", "bas"],
    // HudEscapeStart
    ["çıkış yolunu bulun", "find the way out", "encontrad la salida", "найдите выход", "出口を見つけよう", "나갈 길을 찾으세요", "找到出路", "encontrem a saída", "findet den Weg hinaus", "trouvez la sortie"],
    // HudEscapeUnlocked
    ["{who} iç kapının kilidini açtı", "{who} unlocked the inner door", "{who} abrió la puerta interior", "{who}: внутренняя дверь открыта", "{who} が内側の扉を開けた", "{who} 님이 안쪽 문을 열었습니다", "{who} 打开了内门", "{who} abriu a porta interna", "{who} hat die Innentür geöffnet", "{who} a déverrouillé la porte intérieure"],
    // HudEscapeWrong
    ["{who} yanlış kod girdi", "{who} entered a wrong code", "{who} introdujo un código erróneo", "{who}: неверный код", "{who} の暗証番号は間違い", "{who} 님이 잘못된 비밀번호를 입력했습니다", "{who} 输入了错误的密码", "{who} digitou um código errado", "{who} hat einen falschen Code eingegeben", "{who} a saisi un mauvais code"],
    // HudEscapeLever
    ["{who} {n}. kolu çekti", "{who} pulled lever {n}", "{who} accionó la palanca {n}", "{who}: переключён рычаг {n}", "{who} がレバー {n} を引いた", "{who} 님이 {n}번 레버를 당겼습니다", "{who} 拉动了拉杆 {n}", "{who} puxou a alavanca {n}", "{who} hat Hebel {n} gezogen", "{who} a tiré le levier {n}"],
    // HudEscapeOpen
    ["çıkış açıldı!", "the exit is open!", "¡la salida está abierta!", "выход открыт!", "出口が開いた！", "출구가 열렸습니다!", "出口打开了！", "a saída está aberta!", "der Ausgang ist offen!", "la sortie est ouverte !"],
    // HudEscapeDone
    ["kaçtınız!", "escaped!", "¡habéis escapado!", "вы выбрались!", "脱出成功！", "탈출했습니다!", "成功逃脱！", "vocês escaparam!", "entkommen!", "évadés !"],
    // HudBlue
    ["Mavi", "Blue", "Azul", "Синие", "青", "파랑", "蓝队", "Azul", "Blau", "Bleus"],
    // HudOrange
    ["Turuncu", "Orange", "Naranja", "Оранжевые", "オレンジ", "주황", "橙队", "Laranja", "Orange", "Orange"],
    // HudFootballScore
    ["Mavi {a} – {b} Turuncu · {time}", "Blue {a} – {b} Orange · {time}", "Azul {a} – {b} Naranja · {time}", "Синие {a} – {b} Оранжевые · {time}", "青 {a} – {b} オレンジ · {time}", "파랑 {a} – {b} 주황 · {time}", "蓝队 {a} – {b} 橙队 · {time}", "Azul {a} – {b} Laranja · {time}", "Blau {a} – {b} Orange · {time}", "Bleus {a} – {b} Orange · {time}"],
    // HudFootballTeam
    ["Takımın: {team} · gollerin {n}", "You play for {team} · goals {n}", "Juegas con {team} · goles {n}", "Ваша команда: {team} · голы: {n}", "あなたのチーム: {team} · ゴール {n}", "내 팀: {team} · 골 {n}", "你的队伍：{team} · 进球 {n}", "Seu time: {team} · gols {n}", "Dein Team: {team} · Tore {n}", "Ton équipe : {team} · buts {n}"],
    // HudFootballRestart
    ["{event} · {s} sn sonra devam", "{event} — restart in {s} s", "{event} · se reanuda en {s} s", "{event} · продолжение через {s} с", "{event} · {s} 秒後に再開", "{event} · {s}초 후 재개", "{event} · {s} 秒后继续", "{event} · recomeça em {s} s", "{event} · weiter in {s} s", "{event} · reprise dans {s} s"],
    // HudFootballGoalBy
    ["GOL: {team} ({who})", "GOAL for {team} ({who})", "GOL de {team} ({who})", "ГОЛ: {team} ({who})", "ゴール！ {team} ({who})", "골! {team} ({who})", "进球！{team}（{who}）", "GOL: {team} ({who})", "TOR für {team} ({who})", "BUT : {team} ({who})"],
    // HudFootballGoal
    ["GOL: {team}", "GOAL for {team}", "GOL de {team}", "ГОЛ: {team}", "ゴール！ {team}", "골! {team}", "进球！{team}", "GOL: {team}", "TOR für {team}", "BUT : {team}"],
    // HudFootballStart
    ["başlama vuruşu", "kick-off", "saque inicial", "начало игры", "キックオフ", "킥오프", "开球", "pontapé inicial", "Anstoß", "coup d'envoi"],
    // HudGolfHole
    ["Delik {n}/{of}: {name} (par {par})", "Hole {n}/{of} — {name} (par {par})", "Hoyo {n}/{of}: {name} (par {par})", "Лунка {n}/{of}: {name} (пар {par})", "ホール {n}/{of}: {name} (パー {par})", "{n}/{of}번 홀: {name} (파 {par})", "第 {n}/{of} 洞：{name}（标准杆 {par}）", "Buraco {n}/{of}: {name} (par {par})", "Loch {n}/{of}: {name} (Par {par})", "Trou {n}/{of} : {name} (par {par})"],
    // HudGolfYours
    ["Sıra sende: nişan al ve bırak", "Your shot: aim and release", "Tu golpe: apunta y suelta", "Ваш удар: прицельтесь и отпустите", "あなたの番: 狙って放す", "내 차례: 조준하고 놓으세요", "轮到你：瞄准并松开", "Sua tacada: mire e solte", "Dein Schlag: zielen und loslassen", "À toi : vise et relâche"],
    // HudTurn
    ["Sıra: {who}", "Turn: {who}", "Turno: {who}", "Ход: {who}", "番: {who}", "차례: {who}", "轮到：{who}", "Vez de {who}", "Am Zug: {who}", "Tour : {who}"],
    // HudGolfNext
    ["delik {n}: {name}", "hole {n}: {name}", "hoyo {n}: {name}", "лунка {n}: {name}", "ホール {n}: {name}", "{n}번 홀: {name}", "第 {n} 洞：{name}", "buraco {n}: {name}", "Loch {n}: {name}", "trou {n} : {name}"],
    // HudGolfShot
    ["{who} vurdu", "{who} shot", "{who} golpeó", "{who}: удар", "{who} が打った", "{who} 님이 쳤습니다", "{who} 击球", "{who} deu a tacada", "{who} hat geschlagen", "{who} a joué"],
    // HudGolfHoled
    ["{who} deliği {n} vuruşta bitirdi", "{who} holed out in {n}", "{who} embocó en {n}", "{who}: мяч в лунке, ударов: {n}", "{who} が {n} 打でカップイン", "{who} 님이 {n}타 만에 넣었습니다", "{who} 用 {n} 杆进洞", "{who} embocou em {n}", "{who} hat mit {n} Schlägen eingelocht", "{who} a rentré la balle en {n}"],
    // HudGolfLimit
    ["{who} vuruş sınırına ulaştı", "{who} reached the stroke limit", "{who} llegó al límite de golpes", "{who}: достигнут предел ударов", "{who} が打数の上限に達した", "{who} 님이 타수 제한에 도달했습니다", "{who} 达到了杆数上限", "{who} atingiu o limite de tacadas", "{who} hat das Schlaglimit erreicht", "{who} a atteint la limite de coups"],
    // HudHide
    ["Saklanma · {s} sn", "Hide phase · {s} s", "Esconderse · {s} s", "Прятки · {s} с", "隠れる時間 · {s} 秒", "숨는 시간 · {s}초", "躲藏阶段 · {s} 秒", "Hora de se esconder · {s} s", "Verstecken · {s} s", "Cachette · {s} s"],
    // HudSeek
    ["Arama · {s} sn", "Seek phase · {s} s", "Buscar · {s} s", "Поиск · {s} с", "探す時間 · {s} 秒", "찾는 시간 · {s}초", "寻找阶段 · {s} 秒", "Hora de procurar · {s} s", "Suchen · {s} s", "Recherche · {s} s"],
    // HudSeeker
    ["ARIYORSUN: gördüğün birinin yanında eyleme bas", "You are SEEKING: press action next to a hider you can see", "BUSCAS: pulsa acción junto a alguien que veas", "ВЫ ИЩЕТЕ: нажмите действие рядом с тем, кого видите", "あなたは鬼: 見えている人のそばでアクション", "술래입니다: 보이는 사람 옆에서 동작 키를 누르세요", "你来找人：在看得见的人旁边按动作键", "VOCÊ PROCURA: aperte ação ao lado de quem você vê", "DU SUCHST: drück Aktion neben jemandem, den du siehst", "TU CHERCHES : appuie sur action près de quelqu'un que tu vois"],
    // HudHider
    ["SAKLANIYORSUN: gözden uzak dur", "You are HIDING: stay out of sight", "TE ESCONDES: que no te vean", "ВЫ ПРЯЧЕТЕСЬ: не попадайтесь на глаза", "隠れています: 見つからないように", "숨는 중입니다: 눈에 띄지 마세요", "你在躲藏：别被看见", "VOCÊ SE ESCONDE: fique fora de vista", "DU VERSTECKST DICH: bleib außer Sicht", "TU TE CACHES : reste hors de vue"],
    // HudHidersLeft
    ["Saklanan {n} kişi kaldı · {event}", "{n} hiders left · {event}", "Quedan {n} escondidos · {event}", "Ещё прячутся: {n} · {event}", "残り {n} 人 · {event}", "숨은 사람 {n}명 남음 · {event}", "还有 {n} 人躲着 · {event}", "Faltam {n} escondidos · {event}", "Noch {n} versteckt · {event}", "Encore {n} cachés · {event}"],
    // HudHideStart
    ["{who} arıyor, saklanın!", "{who} is seeking — hide!", "¡{who} busca, escondeos!", "{who} ищет — прячьтесь!", "{who} が鬼です。隠れて！", "{who} 님이 술래입니다. 숨으세요!", "{who} 来找人，快躲起来！", "{who} procura, escondam-se!", "{who} sucht, versteckt euch!", "{who} cherche, cachez-vous !"],
    // HudHideFound
    ["{who}, {whom} oyuncusunu buldu", "{who} found {whom}", "{who} encontró a {whom}", "{who}: найден игрок {whom}", "{who} が {whom} を見つけた", "{who} 님이 {whom} 님을 찾았습니다", "{who} 找到了 {whom}", "{who} achou {whom}", "{who} hat {whom} gefunden", "{who} a trouvé {whom}"],
    // HudKartStart
    ["Başlamaya {s}…", "Starting in {s}…", "Empieza en {s}…", "Старт через {s}…", "スタートまで {s}…", "출발까지 {s}…", "{s} 秒后开始…", "Começa em {s}…", "Start in {s}…", "Départ dans {s}…"],
    // HudKartStatus
    ["Tur {n}/{of} · Sıra {pos}/{all} · {speed} b/sn", "Lap {n}/{of} · Position {pos}/{all} · {speed} u/s", "Vuelta {n}/{of} · Posición {pos}/{all} · {speed} u/s", "Круг {n}/{of} · Место {pos}/{all} · {speed} ед/с", "ラップ {n}/{of} · 順位 {pos}/{all} · {speed} u/s", "랩 {n}/{of} · 순위 {pos}/{all} · {speed} u/s", "第 {n}/{of} 圈 · 第 {pos}/{all} 名 · {speed} u/s", "Volta {n}/{of} · Posição {pos}/{all} · {speed} u/s", "Runde {n}/{of} · Platz {pos}/{all} · {speed} E/s", "Tour {n}/{of} · Position {pos}/{all} · {speed} u/s"],
    // HudKartLeader
    ["Önde: {who}", "Leader: {who}", "En cabeza: {who}", "Лидер: {who}", "首位: {who}", "선두: {who}", "领先：{who}", "Líder: {who}", "Vorn: {who}", "En tête : {who}"],
    // HudLastStanding
    ["{n} kişi ayakta · {s} sn", "{n} standing · {s} s", "{n} en pie · {s} s", "На ногах: {n} · {s} с", "残り {n} 人 · {s} 秒", "{n}명 남음 · {s}초", "还剩 {n} 人 · {s} 秒", "{n} de pé · {s} s", "Noch {n} dabei · {s} s", "{n} debout · {s} s"],
    // HudLastFell
    ["Düştün, izliyorsun", "You fell — spectating", "Te caíste: ahora miras", "Вы упали и наблюдаете", "落ちました。観戦中", "떨어졌습니다. 관전 중", "你掉下去了，正在观战", "Você caiu: agora assiste", "Du bist gefallen und schaust zu", "Tu es tombé : tu regardes"],
    // HudLastKeys
    ["Boşluk: zıpla · eylem: it", "Space: jump · action: shove", "Espacio: saltar · acción: empujar", "Пробел: прыжок · действие: толчок", "スペース: ジャンプ · アクション: 押す", "스페이스: 점프 · 동작: 밀기", "空格：跳 · 动作键：推", "Espaço: pular · ação: empurrar", "Leertaste: springen · Aktion: schubsen", "Espace : sauter · action : pousser"],
    // HudLastStart
    ["hareket et!", "keep moving!", "¡no te pares!", "не стойте на месте!", "動き続けて！", "계속 움직이세요!", "别停下！", "não pare!", "bleib in Bewegung!", "ne t'arrête pas !"],
    // HudLastShoved
    ["{who}, {whom} oyuncusunu itti", "{who} shoved {whom}", "{who} empujó a {whom}", "{who}: толчок ({whom})", "{who} が {whom} を押した", "{who} 님이 {whom} 님을 밀었습니다", "{who} 推了 {whom}", "{who} empurrou {whom}", "{who} hat {whom} geschubst", "{who} a poussé {whom}"],
    // HudLastOut
    ["{who} düştü!", "{who} fell!", "¡{who} se cayó!", "{who}: падение!", "{who} が落ちた！", "{who} 님이 떨어졌습니다!", "{who} 掉下去了！", "{who} caiu!", "{who} ist gefallen!", "{who} est tombé !"],
    // HudParkourDone
    ["{s} saniyede bitirdin", "Finished in {s} s", "Terminaste en {s} s", "Финиш за {s} с", "{s} 秒でゴール", "{s}초 만에 완주", "用 {s} 秒完成", "Você terminou em {s} s", "Im Ziel nach {s} s", "Terminé en {s} s"],
    // HudParkourStatus
    ["Kontrol noktası {n} · düşüş {falls}", "Checkpoint {n} · falls {falls}", "Punto de control {n} · caídas {falls}", "Контрольная точка {n} · падений: {falls}", "チェックポイント {n} · 落下 {falls}", "체크포인트 {n} · 추락 {falls}", "检查点 {n} · 掉落 {falls}", "Ponto de controle {n} · quedas {falls}", "Kontrollpunkt {n} · Stürze {falls}", "Point de contrôle {n} · chutes {falls}"],
    // HudParkourPodium
    ["Kürsü: {names}", "Podium: {names}", "Podio: {names}", "Подиум: {names}", "表彰台: {names}", "시상대: {names}", "领奖台：{names}", "Pódio: {names}", "Podest: {names}", "Podium : {names}"],
    // HudPoolShooterYou
    ["Vuran: {who} (sen)", "Shooter: {who} (you)", "Tira: {who} (tú)", "Бьёт: {who} (вы)", "ショット: {who} (あなた)", "샷: {who} (나)", "击球：{who}（你）", "Tacada de {who} (você)", "Am Stoß: {who} (du)", "Tire : {who} (toi)"],
    // HudPoolShooter
    ["Vuran: {who}", "Shooter: {who}", "Tira: {who}", "Бьёт: {who}", "ショット: {who}", "샷: {who}", "击球：{who}", "Tacada de {who}", "Am Stoß: {who}", "Tire : {who}"],
    // HudPoolGroup
    ["Grubun: {group}", "Your group: {group}", "Tu grupo: {group}", "Ваша группа: {group}", "あなたのグループ: {group}", "내 그룹: {group}", "你的花色：{group}", "Seu grupo: {group}", "Deine Gruppe: {group}", "Ton groupe : {group}"],
    // HudPoolOpen
    ["henüz yok", "open table", "mesa abierta", "стол открыт", "未定", "미정", "未定", "mesa aberta", "noch offen", "table ouverte"],
    // HudPoolSolids
    ["düz", "solids", "lisas", "сплошные", "ソリッド", "솔리드", "全色", "lisas", "Volle", "pleines"],
    // HudPoolStripes
    ["çizgili", "stripes", "rayadas", "полосатые", "ストライプ", "스트라이프", "半色", "listradas", "Halbe", "rayées"],
    // HudPoolPlace
    ["Top elinde: koymak için masaya tıkla, sonra vur", "Ball in hand: click the cloth to place, then shoot", "Bola en mano: haz clic en el paño para ponerla y tira", "Биток в руке: щёлкните по столу, затем бейте", "手球を自由に置けます: 台をクリックして置き、ショット", "프리볼: 테이블을 클릭해 놓은 뒤 치세요", "自由球：点击台面摆球，然后击球", "Bola na mão: clique no pano para colocar e jogue", "Ball in Hand: auf das Tuch klicken, dann stoßen", "Bille en main : clique sur le tapis pour la placer, puis tire"],
    // HudPoolBreak
    ["açılış vuruşu", "break", "saque", "разбой", "ブレイク", "브레이크", "开球", "abertura", "Anstoß", "casse"],
    // HudWins
    ["{who} kazandı", "{who} wins", "{who} gana", "{who}: победа", "{who} の勝ち", "{who} 님 승리", "{who} 获胜", "{who} venceu", "{who} gewinnt", "{who} gagne"],
    // HudPoolFoul
    ["{who} faul yaptı: top {whom} oyuncusunun elinde", "foul by {who}: {whom} has ball in hand", "falta de {who}: {whom} tiene bola en mano", "фол ({who}): биток в руке у {whom}", "{who} のファウル: {whom} が手球を置く", "{who} 님 파울: {whom} 님 프리볼", "{who} 犯规：{whom} 获得自由球", "falta de {who}: {whom} tem bola na mão", "Foul von {who}: {whom} hat Ball in Hand", "faute de {who} : {whom} a la bille en main"],
    // HudPoolContinues
    ["{who} devam ediyor", "{who} continues", "{who} continúa", "{who}: ход продолжается", "{who} が続行", "{who} 님이 계속합니다", "{who} 继续", "{who} continua", "{who} spielt weiter", "{who} continue"],
    // HudPoolNext
    ["sıra {who} oyuncusunda", "{who} to shoot", "le toca a {who}", "следующий удар: {who}", "次は {who}", "다음은 {who} 님", "轮到 {who} 击球", "vez de {who}", "{who} ist dran", "à {who} de tirer"],
    // HudLeft
    ["{who} ayrıldı", "{who} left", "{who} se fue", "{who}: выход из игры", "{who} が退出", "{who} 님이 나갔습니다", "{who} 离开了", "{who} saiu", "{who} ist gegangen", "{who} est parti"],
    // HudTowerYours
    ["Yükseklik {n} · sıra sende ({s} sn)", "Height {n} — your drop ({s} s)", "Altura {n} · te toca soltar ({s} s)", "Высота {n} · ваш бросок ({s} с)", "高さ {n} · あなたの番 ({s} 秒)", "높이 {n} · 내 차례 ({s}초)", "高度 {n} · 轮到你放下（{s} 秒）", "Altura {n} · sua vez de soltar ({s} s)", "Höhe {n} · du lässt fallen ({s} s)", "Hauteur {n} · à toi de lâcher ({s} s)"],
    // HudTowerOther
    ["Yükseklik {n} · {who} bırakıyor", "Height {n} — {who} is dropping", "Altura {n} · suelta {who}", "Высота {n} · бросает {who}", "高さ {n} · {who} が落とす番", "높이 {n} · {who} 님 차례", "高度 {n} · {who} 正在放下", "Altura {n} · {who} vai soltar", "Höhe {n} · {who} lässt fallen", "Hauteur {n} · {who} lâche"],
    // HudTowerLivesYou
    ["{who} (sen): {lives}", "{who} (you): {lives}", "{who} (tú): {lives}", "{who} (вы): {lives}", "{who} (あなた): {lives}", "{who} (나): {lives}", "{who}（你）：{lives}", "{who} (você): {lives}", "{who} (du): {lives}", "{who} (toi) : {lives}"],
    // HudTowerLives
    ["{who}: {lives}", "{who}: {lives}", "{who}: {lives}", "{who}: {lives}", "{who}: {lives}", "{who}: {lives}", "{who}：{lives}", "{who}: {lives}", "{who}: {lives}", "{who} : {lives}"],
    // HudTowerStart
    ["inşa et!", "build!", "¡a construir!", "стройте!", "積み上げよう！", "쌓아 올리세요!", "开始搭建！", "construam!", "baut!", "construisez !"],
    // HudTowerPlaced
    ["{who} {n}. bloğu koydu", "{who} placed block {n}", "{who} colocó el bloque {n}", "{who}: блок {n} на месте", "{who} がブロック {n} を置いた", "{who} 님이 {n}번 블록을 놓았습니다", "{who} 放好了第 {n} 块", "{who} colocou o bloco {n}", "{who} hat Block {n} gesetzt", "{who} a posé le bloc {n}"],
    // HudTowerMissed
    ["{who} kuleyi ıskaladı", "{who} missed the tower", "{who} no acertó en la torre", "{who}: мимо башни", "{who} は塔を外した", "{who} 님이 탑을 빗나갔습니다", "{who} 没放到塔上", "{who} errou a torre", "{who} hat den Turm verfehlt", "{who} a manqué la tour"],
    // HudTowerToppled
    ["{who} kuleyi devirdi!", "{who} toppled the tower!", "¡{who} derribó la torre!", "{who}: башня рухнула!", "{who} が塔を倒した！", "{who} 님이 탑을 무너뜨렸습니다!", "{who} 弄倒了塔！", "{who} derrubou a torre!", "{who} hat den Turm umgeworfen!", "{who} a renversé la tour !"],
];
