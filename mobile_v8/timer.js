// Таймер встречи: ?min=30 (длительность) и/или ?end=15:30 | 2026-12-06T15:30 (время окончания, местное).
// Отсчёт по ?min начинается, когда пришло видео/звук собеседника; старт хранится в localStorage
// (перезагрузка не сбрасывает) и согласуется с собеседником по data-каналу: берётся более ранний.
// Передаётся «сколько прошло», а не метка времени, чтобы не зависеть от расхождения часов.
// За 5 минут до конца — предупреждение (баннер, звук, вибрация), после конца — счёт сверх времени.
(() => {
  "use strict";
  const TX = {
    ru: { left: "осталось", wait: "мин · отсчёт начнётся, когда подключится собеседник", warn: "Осталось 5 минут", up: "Время встречи истекло", over: "сверх времени", until: "до" },
    ua: { left: "лишилось", wait: "хв · відлік почнеться, коли підключиться співрозмовник", warn: "Лишилось 5 хвилин", up: "Час зустрічі минув", over: "понад час", until: "до" },
    en: { left: "left", wait: "min · countdown starts when the other person joins", warn: "5 minutes left", up: "Meeting time is over", over: "overtime", until: "until" },
    de: { left: "übrig", wait: "Min. · der Countdown startet, sobald die andere Person beitritt", warn: "Noch 5 Minuten", up: "Die Besprechungszeit ist vorbei", over: "Überzogen", until: "bis" },
    el: { left: "απομένουν", wait: "λεπ. · η αντίστροφη μέτρηση ξεκινά όταν συνδεθεί ο άλλος", warn: "Απομένουν 5 λεπτά", up: "Ο χρόνος της συνάντησης έληξε", over: "υπέρβαση", until: "έως" },
    fr: { left: "restant", wait: "min · le compte à rebours démarre quand l'autre personne arrive", warn: "Plus que 5 minutes", up: "Le temps de la réunion est écoulé", over: "dépassement", until: "jusqu'à" }
  };
  const WARN_MS = 5 * 60 * 1000;
  const qs = new URLSearchParams(location.search);
  const room = (qs.get("room") || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
  let durMs = 0, endAt = 0;
  const m = parseInt(qs.get("min") || qs.get("t") || "", 10);
  if (m >= 1 && m <= 600) durMs = m * 60000;
  endAt = parseEnd(qs.get("end"));
  const api = { begin: function () {}, sync: function () {}, elapsed: function () { return null; }, active: false };
  window.VCTimer = api;
  if (!durMs && !endAt) return;
  api.active = true;

  function parseEnd(v) {
    v = String(v || "").trim();
    if (!v) return 0;
    let d;
    const hm = /^(\d{1,2}):(\d{2})$/.exec(v);
    if (hm) {
      d = new Date(); d.setHours(+hm[1], +hm[2], 0, 0);
      if (d.getTime() < Date.now() - 12 * 3600000) d.setDate(d.getDate() + 1);   // 00:30 после полуночи
    } else {
      d = new Date(v);
    }
    const ts = d.getTime();
    return isFinite(ts) && Math.abs(ts - Date.now()) < 7 * 86400000 ? ts : 0;
  }

  const KEY = "vc_timer_" + (room || "x") + "_" + (durMs / 60000);
  let startAt = 0;
  try {
    const s = +localStorage.getItem(KEY);
    // сохранённый старт годится, если встреча ещё не закончилась больше часа назад
    if (s && durMs && Date.now() - s < durMs + 3600000) startAt = s;
  } catch (_) {}
  const restored = !!startAt;
  if (endAt && !startAt) startAt = durMs ? endAt - durMs : Date.now();
  let warned = false, upShown = false;

  function L() {
    const sel = document.getElementById("langSelect");
    return TX[(sel && sel.value) || "en"] || TX.en;
  }
  function fmt(ms) {
    const s = Math.floor(Math.abs(ms) / 1000), h = Math.floor(s / 3600), mm = Math.floor(s / 60) % 60, ss = s % 60;
    return (h ? h + ":" + String(mm).padStart(2, "0") : mm) + ":" + String(ss).padStart(2, "0");
  }
  function hhmm(ts) { return new Date(ts).toTimeString().slice(0, 5); }
  function save() { try { if (durMs && !endAt) localStorage.setItem(KEY, String(startAt)); } catch (_) {} }

  // разметка: полоса над видео + значок внутри окна собеседника (виден и в полноэкранном режиме)
  const bar = document.createElement("div");
  bar.className = "call-timer";
  bar.innerHTML = '<div class="ct-track"><i class="ct-fill"></i></div><span class="ct-text"></span>';
  const stage = document.getElementById("stage");
  if (stage && stage.parentNode) stage.parentNode.insertBefore(bar, stage);
  const badge = document.createElement("span");
  badge.className = "ct-badge";
  const rw = document.getElementById("remoteWrap");
  if (rw) rw.appendChild(badge);
  const fill = bar.querySelector(".ct-fill"), text = bar.querySelector(".ct-text");

  function beep(times) {
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const o = ac.createOscillator(), g = ac.createGain(), t0 = ac.currentTime + i * 0.35;
        o.connect(g); g.connect(ac.destination);
        o.frequency.value = 880; o.type = "sine";
        g.gain.setValueAtTime(0.18, t0); g.gain.exponentialRampToValueAtTime(0.01, t0 + 0.25);
        o.start(t0); o.stop(t0 + 0.26);
      }
      setTimeout(function () { ac.close().catch(function () {}); }, times * 400 + 300);
    } catch (_) {}
  }
  function alertUser(msg, times) {
    beep(times);
    if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
    const st = document.getElementById("status");
    if (st) { st.textContent = "⏱ " + msg; st.className = "status err"; }
    try {
      if (document.hidden && "Notification" in window && Notification.permission === "granted")
        new Notification(msg, { icon: "icon-128.png", tag: "videocall-timer" });
    } catch (_) {}
  }

  function render() {
    const tx = L(), now = Date.now();
    if (!startAt) {
      bar.className = "call-timer idle";
      fill.style.width = "100%";
      text.textContent = "⏱ " + (durMs / 60000) + " " + tx.wait;
      badge.textContent = "";
      return;
    }
    const end = endAt || startAt + durMs, total = Math.max(1, end - startAt), left = end - now;
    let cls = "call-timer";
    if (left <= 0) cls += " over";
    else if (left <= WARN_MS) cls += " warn";
    bar.className = cls;
    badge.className = "ct-badge" + (left <= 0 ? " over" : left <= WARN_MS ? " warn" : "");
    fill.style.width = Math.max(0, Math.min(100, (left / total) * 100)).toFixed(2) + "%";
    if (left > 0) {
      text.textContent = "⏱ " + fmt(left) + " " + tx.left + " · " + tx.until + " " + hhmm(end) + (left <= WARN_MS ? " · " + tx.warn : "");
      badge.textContent = "⏱ " + fmt(left);
    } else {
      text.textContent = "⏱ " + tx.up + " · " + tx.over + " +" + fmt(left);
      badge.textContent = "+" + fmt(left);
    }
    if (left <= WARN_MS && left > 0 && !warned) { warned = true; alertUser(tx.warn, 2); }
    if (left <= 0 && !upShown && left > -60000) { upShown = true; warned = true; alertUser(tx.up, 3); }
    if (left <= 0) upShown = true;
  }

  // звонок установлен (пришёл поток собеседника)
  api.begin = function () {
    if (startAt) return;
    startAt = Date.now(); save(); render();
  };
  // собеседник сообщил, сколько у него прошло: берём более ранний старт
  api.sync = function (elapsedMs) {
    if (endAt || !durMs) return;
    elapsedMs = +elapsedMs;
    if (!(elapsedMs >= 0 && elapsedMs < durMs + 6 * 3600000)) return;
    const s = Date.now() - elapsedMs;
    if (!startAt || s < startAt - 1000) { startAt = s; save(); render(); }
  };
  api.elapsed = function () { return startAt && !endAt ? Date.now() - startAt : null; };

  // если сохранённое время уже ближе 5 мин к концу — без повторного сигнала после перезагрузки
  if (restored) {
    const left = (endAt || startAt + durMs) - Date.now();
    if (left <= WARN_MS) warned = true;
    if (left <= 0) upShown = true;
  }
  render();
  setInterval(render, 1000);
  document.addEventListener("visibilitychange", render);
})();
