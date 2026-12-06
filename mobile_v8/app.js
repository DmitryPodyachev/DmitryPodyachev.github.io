(() => {
  "use strict";

  const SUPPORTED = Object.keys(I18N);
  const $ = (id) => document.getElementById(id);
  const CONTACTS_KEY = "vc_contacts";
  const CHAT_HISTORY_KEY = "vc_chat_history";
  const CHUNK_SIZE = 16384;           // 16KB - safe for WebRTC Data Channel
  const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB limit
  const CHUNK_DELAY_MS = 10;          // Throttle to avoid overwhelming

  const SCREEN_QUALITY = {
    ultra: { w: 1920, h: 1080, fps: 30, bitrate: 5000000 },
    high: { w: 1280, h: 720, fps: 30, bitrate: 2500000 },
    medium: { w: 960, h: 540, fps: 24, bitrate: 1500000 },
    low: { w: 640, h: 360, fps: 15, bitrate: 800000 }
  };

  let lang = "en", t = I18N.en;
  let peer, cameraStream, localStream, currentCall, dataConn;
  let audioEnabled = true, videoEnabled = true, isScreenSharing = false;
  let remoteVideoVisible = true;
  let qualityLevel = localStorage.getItem("vc_quality") || "medium";
  if (!QUALITY[qualityLevel]) qualityLevel = "medium";
  let screenQualityLevel = localStorage.getItem("vc_screenQuality") || "medium";
  if (!SCREEN_QUALITY[screenQualityLevel] && screenQualityLevel !== "auto") screenQualityLevel = "medium";
  let autoScreenQuality = screenQualityLevel === "auto";
  let blurEnabled = false, blurCanvas, blurCtx, blurRAF, blurTrack, blurVideoElement = null;
  let myGeo = null, peerGeo = null;
  let currentUpload = null;           // { fileId, name, total, sent }
  const incomingFiles = new Map();    // fileId -> { meta, chunks[], received }
  let ringtoneStop = null;            // Function to stop ringtone
  let pendingCall = null;             // Pending incoming call
  let connectionStats = { rtt: 0, packetsLost: 0, jitter: 0, lastUpdate: 0 };
  let screenTrackForceSync = false;

  const el = {
    status: $("status"), myId: $("myId"), roomLink: $("roomLink"), remoteId: $("remoteId"),
    callBtn: $("callBtn"), hangupBtn: $("hangupBtn"), copyIdBtn: $("copyIdBtn"), copyLinkBtn: $("copyLinkBtn"),
    muteBtn: $("muteBtn"), camBtn: $("camBtn"), screenBtn: $("screenBtn"),
    shotLocalBtn: $("shotLocalBtn"), shotRemoteBtn: $("shotRemoteBtn"),
    remoteVideoBtn: $("remoteVideoBtn"), qualitySelect: $("qualitySelect"), blurBtn: $("blurBtn"),
    screenQualitySelect: $("screenQualitySelect"), syncScreenBtn: $("syncScreenBtn"), connectionStatus: $("connectionStatus"),
    localVideo: $("localVideo"), remoteVideo: $("remoteVideo"),
    localLabel: $("localLabel"), remoteLabel: $("remoteLabel"),
    langSelect: $("langSelect"), myGeo: $("myGeo"), peerGeo: $("peerGeo"),
    chatLog: $("chatLog"), chatInput: $("chatInput"), chatSendBtn: $("chatSendBtn"), exportChatBtn: $("exportChatBtn"),
    contactName: $("contactName"), contactPeerId: $("contactPeerId"),
    contactAddBtn: $("contactAddBtn"), contactList: $("contactList"), stage: $("stage"),
    fileInput: $("fileInput"), attachBtn: $("attachBtn"),
    fileProgress: $("fileProgress"), fileProgressName: $("fileProgressName"),
    fileProgressSize: $("fileProgressSize"), fileProgressBar: $("fileProgressBar"),
    fileProgressPercent: $("fileProgressPercent"), fileCancelBtn: $("fileCancelBtn"),
    incomingCall: $("incomingCall"), incomingTitle: $("incomingTitle"),
    incomingFrom: $("incomingFrom"), acceptCallBtn: $("acceptCallBtn"), rejectCallBtn: $("rejectCallBtn")
  };
  function setStatus(text, type) {
    el.status.textContent = text;
    el.status.className = "status" + (type ? " " + type : "");
  }
  // Короткие ID: на сервере PeerJS – "vc8-<код>", пользователю показываем только код.
  const ID_PREFIX = "vc8-";
  const CODE_ABC = "abcdefghjkmnpqrstuvwxyz23456789";      // без 0/o/1/l/i
  function newCode() {
    const a = new Uint32Array(6); crypto.getRandomValues(a);
    return Array.from(a, function (x) { return CODE_ABC[x % CODE_ABC.length]; }).join("");
  }
  function isCode(v) { return /^[a-z0-9]{3,16}$/i.test(v || ""); }
  function toPeerId(v) { v = String(v || "").trim(); return isCode(v) ? ID_PREFIX + v.toLowerCase() : v; }
  function fromPeerId(id) { return id && id.indexOf(ID_PREFIX) === 0 ? id.slice(ID_PREFIX.length) : (id || ""); }
  let roomCode = null;                                    // комната (код хоста) для ссылки
  function keepTimerParams(qs) {        // ?min / ?end таймера встречи переходят в ссылку и в URL
    qs = qs || new URLSearchParams(location.search);
    let r = "";
    ["min", "end"].forEach(function (k) { const v = qs.get(k); if (v && /^[0-9T:.\-+Z]{1,32}$/.test(v)) r += "&" + k + "=" + encodeURIComponent(v); });
    return r;
  }
  function updateRoomLink(id) {
    el.roomLink.textContent = location.origin + location.pathname + "?room=" + encodeURIComponent(fromPeerId(id)) + keepTimerParams();
  }
  function flagEmoji(code) {
    if (!code || code.length !== 2) return "";
    return [...code.toUpperCase()].map((c) => String.fromCodePoint(127397 + c.charCodeAt(0))).join("");
  }
  function formatGeo(g) {
    if (!g) return t.countryUnknown;
    return [flagEmoji(g.country_code), g.country_name || g.country, g.city].filter(Boolean).join(" ") || t.countryUnknown;
  }
  function renderGeo() {
    if (el.myGeo) el.myGeo.innerHTML = "<strong>" + t.myCountry + "</strong> " + (myGeo ? formatGeo(myGeo) : t.countryLoading);
    if (el.peerGeo) el.peerGeo.innerHTML = peerGeo ? "<strong>" + t.peerCountry + "</strong> " + formatGeo(peerGeo) : "";
  }
  async function detectCountry() {
    for (const url of ["https://ipapi.co/json/", "https://ipwho.is/"]) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) continue;
        const d = await res.json();
        if (d.error || d.success === false) continue;
        return {
          country_code: (d.country_code || d.country || "").toString().slice(0, 2),
          country_name: d.country_name || d.country || "",
          city: d.city || "", ip: d.ip || "",
          org: d.org || (d.connection && (d.connection.org || d.connection.isp)) || "",
          asn: String(d.asn || (d.connection && d.connection.asn) || "").replace(/^AS/i, "")
        };
      } catch (_) {}
    }
    return null;
  }
  function detectLang() {
    const saved = localStorage.getItem("vc_lang");
    if (saved && SUPPORTED.includes(saved)) return saved;
    for (const p of navigator.languages || [navigator.language || "en"]) {
      const c = (p || "").toLowerCase().split("-")[0];
      if (c === "uk") return "ua";
      if (c === "gr") return "el";
      if (SUPPORTED.includes(c)) return c;
    }
    return "en";
  }
  function applyI18n() {
    t = I18N[lang] || I18N.en;
    document.documentElement.lang = lang === "ua" ? "uk" : lang;
    document.title = t.title + " · WebRTC";
    const set = (id, val) => { const n = $(id); if (n) n.textContent = val; };
    set("tTitle", t.title); set("tSubtitle", t.subtitle); set("tYourId", t.yourId);
    set("tLink", t.link); set("langLabel", t.lang); set("tChat", t.chat); set("tHint", t.hint);
    set("tQuality", t.quality); set("tScreenQuality", t.screenQuality || "Screen"); set("tContacts", t.contacts);
    if (el.copyIdBtn) el.copyIdBtn.textContent = t.copyId;
    if (el.copyLinkBtn) el.copyLinkBtn.textContent = t.copyLink;
    if (el.remoteId) el.remoteId.placeholder = t.remotePlaceholder;
    if (el.callBtn) el.callBtn.textContent = t.call;
    if (el.hangupBtn) el.hangupBtn.textContent = t.hangup;
    if (el.muteBtn) el.muteBtn.textContent = audioEnabled ? t.mic : t.micOff;
    if (el.camBtn) el.camBtn.textContent = videoEnabled ? t.cam : t.camOff;
    if (el.screenBtn) el.screenBtn.textContent = isScreenSharing ? t.screenStop : t.screen;
    if (el.shotLocalBtn) el.shotLocalBtn.textContent = t.shotMe;
    if (el.shotRemoteBtn) el.shotRemoteBtn.textContent = t.shotThem;
    if (el.remoteVideoBtn) el.remoteVideoBtn.textContent = remoteVideoVisible ? t.remoteVideoOn : t.remoteVideoOff;
    if (el.blurBtn) el.blurBtn.textContent = blurEnabled ? t.blurOn : t.blurOff;
    if (el.localLabel) el.localLabel.textContent = isScreenSharing ? t.screenLabel : t.you;
    if (el.remoteLabel) el.remoteLabel.textContent = peerGeo ? t.peer + " · " + formatGeo(peerGeo) : t.peer;
    if (el.chatInput) el.chatInput.placeholder = t.chatPlaceholder;
    if (el.chatSendBtn) el.chatSendBtn.textContent = t.send;
    if (el.attachBtn) el.attachBtn.title = t.attachFile;
    if (el.syncScreenBtn) el.syncScreenBtn.title = t.syncScreen || "Force screen sync";
    if (el.acceptCallBtn) el.acceptCallBtn.textContent = t.accept;
    if (el.rejectCallBtn) el.rejectCallBtn.textContent = t.reject;
    if (el.incomingTitle) el.incomingTitle.textContent = t.incomingCallTitle;
    if (el.contactName) el.contactName.placeholder = t.contactName;
    if (el.contactPeerId) el.contactPeerId.placeholder = t.contactId;
    if (el.langSelect) el.langSelect.value = lang;
    if (el.qualitySelect) {
      el.qualitySelect.value = qualityLevel;
      const o = el.qualitySelect.options;
      if (o[0]) o[0].text = t.qHigh;
      if (o[1]) o[1].text = t.qMedium;
      if (o[2]) o[2].text = t.qLow;
    }
    renderGeo();
    renderContacts();
  }
  function getQuality() { return QUALITY[qualityLevel] || QUALITY.medium; }
  async function applyCameraConstraints() {
    const q = getQuality();
    const track = cameraStream && cameraStream.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({
        width: { ideal: q.w }, height: { ideal: q.h },
        frameRate: { ideal: q.fps, max: q.fps }
      });
    } catch (e) { console.warn(e); }
  }
  async function applySenderBitrate() {
    if (!currentCall || !currentCall.peerConnection) return;
    const q = getQuality();
    const sender = currentCall.peerConnection.getSenders().find((s) => s.track && s.track.kind === "video");
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = q.bitrate;
      params.encodings[0].maxFramerate = q.fps;
      await sender.setParameters(params);
    } catch (e) { console.warn(e); }
  }
  function getScreenQuality() {
    if (autoScreenQuality) {
      const rtt = connectionStats.rtt || 0;
      const packetsLost = connectionStats.packetsLost || 0;
      if (rtt > 300 || packetsLost > 5) return SCREEN_QUALITY.low;
      if (rtt > 150 || packetsLost > 2) return SCREEN_QUALITY.medium;
      if (rtt > 80) return SCREEN_QUALITY.high;
      return SCREEN_QUALITY.ultra;
    }
    return SCREEN_QUALITY[screenQualityLevel] || SCREEN_QUALITY.medium;
  }
  async function applyScreenBitrate(bitrate, fps) {
    if (!currentCall || !currentCall.peerConnection || !isScreenSharing) return;
    const sender = currentCall.peerConnection.getSenders().find((s) => s.track && s.track.kind === "video");
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = bitrate;
      params.encodings[0].maxFramerate = fps;
      await sender.setParameters(params);
    } catch (e) { console.warn(e); }
  }
  async function updateConnectionStats() {
    if (!currentCall || !currentCall.peerConnection) return;
    try {
      const stats = await currentCall.peerConnection.getStats();
      let candidatePair = null;
      stats.forEach(report => {
        if (report.type === "candidate-pair" && report.state === "succeeded") {
          candidatePair = report;
        }
      });
      if (candidatePair) {
        connectionStats.rtt = Math.round(candidatePair.currentRoundTripTime * 1000);
        connectionStats.packetsLost = candidatePair.packetsLost || 0;
        connectionStats.jitter = Math.round(candidatePair.jitter * 1000);
        connectionStats.lastUpdate = Date.now();
        updateConnectionIndicator();
        if (autoScreenQuality && isScreenSharing) {
          const prevQuality = screenQualityLevel;
          const q = getScreenQuality();
          const currentQ = SCREEN_QUALITY[screenQualityLevel];
          if (currentQ && (q.bitrate !== currentQ.bitrate || q.fps !== currentQ.fps)) {
            await applyScreenBitrate(q.bitrate, q.fps);
          }
        }
      }
    } catch (e) { console.warn("Stats error:", e); }
  }
  function updateConnectionIndicator() {
    if (!el.connectionStatus) return;
    const rtt = connectionStats.rtt;
    if (rtt === 0) return;
    el.connectionStatus.className = "connection-status";
    if (rtt < 80) el.connectionStatus.classList.add("good");
    else if (rtt < 150) el.connectionStatus.classList.add("fair");
    else el.connectionStatus.classList.add("poor");
    el.connectionStatus.title = `RTT: ${rtt}ms, Packets lost: ${connectionStats.packetsLost}`;
  }
  async function setQuality(level) {
    if (!QUALITY[level]) return;
    qualityLevel = level;
    localStorage.setItem("vc_quality", level);
    if (!isScreenSharing) {
      await applyCameraConstraints();
      if (blurEnabled) {
        stopBlur();
        localStream = startBlurFrom(cameraStream);
        el.localVideo.srcObject = localStream;
        const vt = localStream.getVideoTracks()[0];
        if (vt) { vt.enabled = videoEnabled; replaceTrackInCall(vt); }
      }
    }
    await applySenderBitrate();
    setStatus(t.qualityApplied + t[QUALITY[level].labelKey], "ok");
  }
  function stopBlur() {
    if (blurRAF) cancelAnimationFrame(blurRAF);
    blurRAF = null;
    if (blurTrack) { try { blurTrack.stop(); } catch (_) {} blurTrack = null; }
    if (blurVideoElement) {
      blurVideoElement.pause();
      blurVideoElement.srcObject = null;
      blurVideoElement = null;
    }
    blurCanvas = null; blurCtx = null;
  }
  function startBlurFrom(sourceStream) {
    stopBlur();
    const vTrack = sourceStream.getVideoTracks()[0];
    if (!vTrack) return sourceStream;
    blurVideoElement = document.createElement("video");
    blurVideoElement.playsInline = true;
    blurVideoElement.muted = true;
    blurVideoElement.srcObject = new MediaStream([vTrack]);
    blurVideoElement.play().catch(function () {});
    const q = getQuality();
    blurCanvas = document.createElement("canvas");
    blurCanvas.width = q.w; blurCanvas.height = q.h;
    blurCtx = blurCanvas.getContext("2d", { alpha: false });
    const draw = function () {
      if (!blurEnabled || !blurCtx || !blurVideoElement) return;
      try {
        if (blurVideoElement.videoWidth) {
          blurCanvas.width = blurVideoElement.videoWidth;
          blurCanvas.height = blurVideoElement.videoHeight;
          blurCtx.filter = "blur(12px)";
          blurCtx.drawImage(blurVideoElement, 0, 0, blurCanvas.width, blurCanvas.height);
          blurCtx.filter = "none";
        }
      } catch (_) {}
      blurRAF = requestAnimationFrame(draw);
    };
    draw();
    const out = blurCanvas.captureStream(Math.min(q.fps, 30));
    blurTrack = out.getVideoTracks()[0];
    return new MediaStream([blurTrack].concat(sourceStream.getAudioTracks()));
  }
  async function setBlur(on) {
    if (isScreenSharing) return;
    blurEnabled = on;
    if (el.blurBtn) {
      el.blurBtn.textContent = blurEnabled ? t.blurOn : t.blurOff;
      el.blurBtn.classList.toggle("btn-active", blurEnabled);
    }
    if (!cameraStream) return;
    if (blurEnabled) localStream = startBlurFrom(cameraStream);
    else { stopBlur(); localStream = cameraStream; }
    el.localVideo.srcObject = localStream;
    const vt = localStream.getVideoTracks()[0];
    if (vt) { vt.enabled = videoEnabled; replaceTrackInCall(vt); }
  }
  // Нет камеры/микрофона (запрет, webview, нет устройства) – всё равно даём звонить:
  // недостающие дорожки заменяем заглушками (картинка «камера выкл.», тишина), чат и показ экрана работают.
  let mediaNote = "", mediaInfo = "";
  const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }];
  // Сигнализация: свой сервер (доступен из России; 0.peerjs.com отвечает российским IP 403), запасной – 0.peerjs.com.
  // Для тестов: localStorage vc_signal_host = "127.0.0.1:8833:http" | "cloud".
  const OWN_SIGNAL = (function () {
    let h = "static.137.100.245.188.clients.your-server.de:443:https";
    try { h = localStorage.getItem("vc_signal_host") || h; } catch (_) {}
    if (h === "cloud") return null;
    const p = h.split(":");
    return { host: p[0], port: Number(p[1] || 443), secure: (p[2] || "https") === "https", path: "/zoom/peerjs/",
      base: ((p[2] || "https") + "://" + p[0] + (p[1] && p[1] !== "443" ? ":" + p[1] : "")) };
  })();
  let signalMode = OWN_SIGNAL ? "own" : "cloud", signalEverOpen = false;
  function signalName() { return signalMode === "own" ? OWN_SIGNAL.host + OWN_SIGNAL.path : "0.peerjs.com"; }
  async function loadTurn() {
    if (!OWN_SIGNAL) return;
    try {
      const ctrl = new AbortController(); const tm = setTimeout(function () { ctrl.abort(); }, 4000);
      const r = await fetch(OWN_SIGNAL.base + "/zoom/turn", { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(tm);
      const j = await r.json();
      (j.iceServers || []).forEach(function (s) { ICE_SERVERS.push(s); });
    } catch (_) {}
    if (window.VCDiag && window.VCDiag.testTurn) window.VCDiag.testTurn(ICE_SERVERS);
  }
  const D = window.VCDiag || { init: function () {}, set: function () {}, event: function () {}, ping: function () {}, watchCall: function () {} };
  function diagState() {
    const id = peer && peer.open ? peer.id : "";
    return {
      code: fromPeerId(id), room: roomCode || "", role: id && roomCode && id === toPeerId(roomCode) ? "host" : (id ? "guest" : ""),
      state: currentCall ? "incall" : (id ? "idle" : "offline"), peerWith: currentCall ? fromPeerId(currentCall.peer) : "",
      lang: lang, media: mediaInfo, signal: signalMode,
      geo: myGeo ? { country: myGeo.country_code || "", city: myGeo.city || "", org: myGeo.org || "", asn: myGeo.asn || "" } : null
    };
  }
  let placeholderTimer = null;
  function placeholderVideoTrack() {
    const c = document.createElement("canvas"); c.width = 640; c.height = 360;
    const ctx = c.getContext("2d");
    const draw = function () {
      ctx.fillStyle = "#1f2430"; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = "#8a93a6"; ctx.font = "64px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("📷✕", c.width / 2, c.height / 2);
    };
    draw();
    if (placeholderTimer) clearInterval(placeholderTimer);
    placeholderTimer = setInterval(draw, 1000);          // иначе статичный canvas не шлёт кадры
    return c.captureStream(1).getVideoTracks()[0];
  }
  function silentAudioTrack() {
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      return ac.createMediaStreamDestination().stream.getAudioTracks()[0];
    } catch (_) { return null; }
  }
  async function tryMedia(c) {
    try { return await navigator.mediaDevices.getUserMedia(c); } catch (e) { return e; }
  }
  async function initCamera() {
    const q = getQuality();
    const vc = { facingMode: "user", width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps } };
    let got = null, firstErr = null;
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      for (const c of [{ video: vc, audio: true }, { audio: true }, { video: vc }]) {
        const r = await tryMedia(c);
        if (r instanceof MediaStream) { got = r; break; }
        if (!firstErr) firstErr = r;
      }
    } else {
      firstErr = new Error("getUserMedia unavailable");
    }
    cameraStream = got || new MediaStream();
    const hasVideo = cameraStream.getVideoTracks().length > 0, hasAudio = cameraStream.getAudioTracks().length > 0;
    if (!hasVideo) { const v = placeholderVideoTrack(); if (v) cameraStream.addTrack(v); }
    if (!hasAudio) { const a = silentAudioTrack(); if (a) cameraStream.addTrack(a); }
    mediaNote = (!hasVideo || !hasAudio)
      ? (t.noMedia + (firstErr && firstErr.message ? firstErr.message : "") + " – " + (t.noMediaFallback || "call still possible: chat and screen sharing work."))
      : "";
    mediaInfo = hasVideo && hasAudio ? "video+audio" : hasVideo ? "video only" : hasAudio ? "audio only" : "none";
    D.set("media", hasVideo && hasAudio ? "ok" : (hasVideo || hasAudio ? "warn" : "fail"),
      mediaInfo + (firstErr && (!hasVideo || !hasAudio) ? " – " + (firstErr.name || "") + ": " + (firstErr.message || "") : ""));
    if (!hasVideo) blurEnabled = false;
    localStream = blurEnabled ? startBlurFrom(cameraStream) : cameraStream;
    el.localVideo.srcObject = localStream;
    el.screenBtn.disabled = false;
    el.muteBtn.disabled = !hasAudio;
    el.camBtn.disabled = el.shotLocalBtn.disabled = !hasVideo;
    if (el.blurBtn) el.blurBtn.disabled = !hasVideo;
    if (el.qualitySelect) el.qualitySelect.disabled = !hasVideo;
    if (mediaNote) setStatus(mediaNote, "err");
    return true;
  }
  function replaceTrackInCall(track) {
    if (!currentCall || !currentCall.peerConnection || !track) return;
    const sender = currentCall.peerConnection.getSenders().find((s) => s.track && s.track.kind === "video");
    if (sender) sender.replaceTrack(track).catch(console.warn);
  }
  function setChatEnabled(on) {
    if (el.chatInput) el.chatInput.disabled = !on;
    if (el.chatSendBtn) el.chatSendBtn.disabled = !on;
    if (el.attachBtn) el.attachBtn.disabled = !on;
    if (el.exportChatBtn) el.exportChatBtn.disabled = !on;
  }
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  } // /"
  function saveChatHistory() {
    if (!el.chatLog) return;
    const messages = [];
    el.chatLog.querySelectorAll(".chat-msg").forEach(function (msg) {
      const who = msg.querySelector(".who");
      const time = msg.querySelector(".time");
      const text = msg.textContent.replace((who ? who.textContent : "") + (time ? time.textContent : ""), "").trim();
      if (who && time && text) {
        messages.push({
          from: who.textContent.includes("Вы") || who.textContent.includes("You") ? "me" : "peer",
          text: text,
          time: time.textContent
        });
      }
    });
    if (messages.length > 0) {
      const history = JSON.stringify(messages);
      localStorage.setItem(CHAT_HISTORY_KEY, history);
    }
  }
  function getChatHistory() {
    try { return JSON.parse(localStorage.getItem(CHAT_HISTORY_KEY) || "[]"); } catch (_) { return []; }
  }
  function exportChatAsFile(format) {
    if (!el.chatLog) return;
    const messages = getChatHistory();
    let content = "";
    if (format === "txt") {
      content = messages.map(m => `[${m.time}] ${m.from === "me" ? t.chatYou : t.chatPeer}: ${m.text}`).join("\n");
    } else if (format === "json") {
      content = JSON.stringify(messages, null, 2);
    } else if (format === "csv") {
      content = "Time,From,Message\n";
      messages.forEach(m => {
        const from = m.from === "me" ? t.chatYou : t.chatPeer;
        const text = m.text.replace(/"/g, '""');
        content += `"${m.time}","${from}","${text}"\n`;
      });
    }
    if (content) {
      const blob = new Blob([content], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "chat_" + new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "." + format;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 100);
    }
  }
  function appendChat(text, fromMe) {
    if (!el.chatLog || !text) return;
    const div = document.createElement("div");
    div.className = "chat-msg " + (fromMe ? "me" : "peer");
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    div.innerHTML = '<span class="who">' + (fromMe ? t.chatYou : t.chatPeer) + "</span>" + escapeHtml(text) + '<span class="time">' + time + "</span>";
    el.chatLog.appendChild(div);
    el.chatLog.scrollTop = el.chatLog.scrollHeight;
    saveChatHistory();
  }
  function sendChat() {
    const text = ((el.chatInput && el.chatInput.value) || "").trim();
    if (!text) return;
    if (!dataConn || !dataConn.open) return setStatus(t.chatNeedCall, "err");
    dataConn.send({ type: "chat", text: text.slice(0, 500) });
    appendChat(text, true);
    el.chatInput.value = "";
    el.chatInput.focus();
  }
  function formatBytes(bytes) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return Math.round(bytes / Math.pow(k, i) * 10) / 10 + " " + sizes[i];
  }
  function getFileIcon(filename) {
    const ext = (filename.split(".").pop() || "").toLowerCase();
    if (["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(ext)) return "🖼️";
    if (["mp4", "webm", "mov", "avi", "mkv"].includes(ext)) return "🎥";
    if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "🎵";
    if (["pdf"].includes(ext)) return "📄";
    if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "📦";
    if (["doc", "docx", "txt", "rtf", "odt"].includes(ext)) return "📝";
    if (["xls", "xlsx", "csv", "ods"].includes(ext)) return "📊";
    return "📎";
  }
  function showFileProgress(name, size, isSending) {
    if (!el.fileProgress) return;
    el.fileProgress.hidden = false;
    el.fileProgressName.textContent = (isSending ? t.fileSending : t.fileReceiving) + ": " + name;
    el.fileProgressSize.textContent = formatBytes(size);
    el.fileProgressBar.value = 0;
    el.fileProgressPercent.textContent = "0%";
  }
  function updateFileProgress(current, total) {
    if (!el.fileProgressBar) return;
    const percent = Math.round((current / total) * 100);
    el.fileProgressBar.value = percent;
    el.fileProgressPercent.textContent = percent + "%";
  }
  function hideFileProgress() {
    if (el.fileProgress) el.fileProgress.hidden = true;
  }
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 100);
  }
  function appendFileToChat(name, size, fromMe, blob = null) {
    if (!el.chatLog) return;
    const msg = document.createElement("div");
    msg.className = "chat-msg chat-" + (fromMe ? "me" : "peer");
    const card = document.createElement("div");
    card.className = "file-card";
    const icon = document.createElement("span");
    icon.className = "file-icon";
    icon.textContent = getFileIcon(name);
    const details = document.createElement("div");
    details.className = "file-details";
    const nameEl = document.createElement("div");
    nameEl.className = "file-name";
    nameEl.textContent = name;
    const sizeEl = document.createElement("div");
    sizeEl.className = "file-size";
    sizeEl.textContent = size;
    details.appendChild(nameEl);
    details.appendChild(sizeEl);
    card.appendChild(icon);
    card.appendChild(details);
    if (blob && !fromMe) {
      const btn = document.createElement("button");
      btn.className = "btn btn-primary btn-sm";
      btn.textContent = t.download;
      btn.onclick = () => downloadBlob(blob, name);
      card.appendChild(btn);
    }
    msg.appendChild(card);
    el.chatLog.appendChild(msg);
    el.chatLog.scrollTop = el.chatLog.scrollHeight;
  }
  function handleFileSelect(e) {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > MAX_FILE_SIZE) {
      setStatus(t.fileTooLarge, "err");
      return;
    }
    if (!dataConn || !dataConn.open) {
      setStatus(t.chatNeedCall, "err");
      return;
    }
    sendFile(file);
    if (el.fileInput) el.fileInput.value = "";
  }
  async function sendFile(file) {
    const fileId = Date.now().toString();
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    currentUpload = { fileId, name: file.name, total: totalChunks, sent: 0 };
    showFileProgress(file.name, file.size, true);
    dataConn.send({
      type: "file-meta",
      fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks
    });
    for (let i = 0; i < totalChunks; i++) {
      if (!currentUpload) break;
      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const chunk = file.slice(start, end);
      const buffer = await chunk.arrayBuffer();
      dataConn.send({
        type: "file-chunk",
        fileId,
        index: i,
        data: buffer
      });
      currentUpload.sent = i + 1;
      updateFileProgress(i + 1, totalChunks);
      if (CHUNK_DELAY_MS > 0) await new Promise(resolve => setTimeout(resolve, CHUNK_DELAY_MS));
    }
    if (currentUpload) {
      dataConn.send({ type: "file-complete", fileId });
      hideFileProgress();
      appendFileToChat(file.name, formatBytes(file.size), true);
      currentUpload = null;
    }
  }
  function handleFileData(msg) {
    if (msg.type === "file-meta") {
      const fileId = msg.fileId;
      incomingFiles.set(fileId, {
        meta: msg,
        chunks: new Array(msg.totalChunks),
        received: 0
      });
      showFileProgress(msg.name, msg.size, false);
    }
    if (msg.type === "file-chunk") {
      const file = incomingFiles.get(msg.fileId);
      if (!file) return;
      file.chunks[msg.index] = msg.data;
      file.received++;
      updateFileProgress(file.received, file.meta.totalChunks);
    }
    if (msg.type === "file-complete") {
      const file = incomingFiles.get(msg.fileId);
      if (!file) return;
      const blob = new Blob(file.chunks, { type: file.meta.mimeType });
      hideFileProgress();
      appendFileToChat(file.meta.name, formatBytes(file.meta.size), false, blob);
      incomingFiles.delete(msg.fileId);
    }
    if (msg.type === "file-cancel") {
      incomingFiles.delete(msg.fileId);
      hideFileProgress();
      setStatus(t.fileCancelledByPeer, "err");
    }
  }
  function cancelFileTransfer() {
    if (currentUpload && dataConn && dataConn.open) {
      dataConn.send({ type: "file-cancel", fileId: currentUpload.fileId });
    }
    currentUpload = null;
    hideFileProgress();
    setStatus(t.fileCancelled, "ok");
  }
  function playRingtone() {
    try {
      const audioContext = new (window.AudioContext || window.webkitAudioContext)();
      let isPlaying = true;
      function beep() {
        if (!isPlaying) return;
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        oscillator.frequency.value = 800;
        oscillator.type = "sine";
        gainNode.gain.value = 0.15;
        oscillator.start();
        gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.4);
        oscillator.stop(audioContext.currentTime + 0.4);
        setTimeout(() => {
          if (!isPlaying) return;
          const osc2 = audioContext.createOscillator();
          const gain2 = audioContext.createGain();
          osc2.connect(gain2);
          gain2.connect(audioContext.destination);
          osc2.frequency.value = 600;
          osc2.type = "sine";
          gain2.gain.value = 0.15;
          osc2.start();
          gain2.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.4);
          osc2.stop(audioContext.currentTime + 0.4);
          setTimeout(beep, 2000);
        }, 500);
      }
      beep();
      return () => { isPlaying = false; };
    } catch (e) {
      console.warn("Ringtone failed:", e);
      return () => {};
    }
  }
  function vibrate() {
    if (navigator.vibrate) {
      navigator.vibrate([200, 100, 200, 100, 200]);
    }
  }
  function showNotification(title, body) {
    if (!("Notification" in window)) return;
    if (Notification.permission === "granted") {
      new Notification(title, { body, icon: "icon-128.png", tag: "videocall" });
    } else if (Notification.permission !== "denied") {
      Notification.requestPermission().then(permission => {
        if (permission === "granted") {
          new Notification(title, { body, icon: "icon-128.png", tag: "videocall" });
        }
      });
    }
  }
  function showIncomingCall(call) {
    pendingCall = call;
    if (el.incomingCall) el.incomingCall.hidden = false;
    if (el.incomingTitle) el.incomingTitle.textContent = t.incomingCallTitle;
    if (el.incomingFrom) el.incomingFrom.textContent = call.peer || "";
    ringtoneStop = playRingtone();
    vibrate();
    showNotification(t.incomingCallTitle, call.peer || t.incoming);
  }
  function hideIncomingCall() {
    if (el.incomingCall) el.incomingCall.hidden = true;
    if (ringtoneStop) { ringtoneStop(); ringtoneStop = null; }
    pendingCall = null;
  }
  function acceptCall() {
    const call = pendingCall;
    if (!call) return;
    hideIncomingCall();          // обнуляет pendingCall – поэтому берём ссылку заранее
    call.answer(localStream);
    attachCall(call);
    setStatus(t.connected, "ok");
  }
  function rejectCall() {
    const call = pendingCall;
    hideIncomingCall();
    if (!call) return;
    try { call.close(); } catch (_) {}
    setStatus(t.callRejected, "ok");
  }
  function setupDataConn(conn) {
    dataConn = conn;
    conn.on("open", function () {
      setChatEnabled(true);
      if (myGeo) conn.send({ type: "geo", geo: myGeo });
      const el0 = window.VCTimer && window.VCTimer.elapsed();
      if (el0 !== null && el0 !== undefined) conn.send({ type: "timer", elapsed: el0 });
    });
    conn.on("data", function (msg) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "geo" && msg.geo) {
        peerGeo = msg.geo; renderGeo();
        if (el.remoteLabel) el.remoteLabel.textContent = t.peer + " · " + formatGeo(peerGeo);
      }
      if (msg.type === "timer" && window.VCTimer) window.VCTimer.sync(msg.elapsed);
      if (msg.type === "chat" && msg.text) appendChat(String(msg.text).slice(0, 500), false);
      if (msg.type === "file-meta" || msg.type === "file-chunk" || msg.type === "file-complete" || msg.type === "file-cancel") {
        handleFileData(msg);
      }
    });
    conn.on("close", function () { dataConn = null; setChatEnabled(false); });
  }
  function openDataTo(remoteId) {
    if (!peer || (dataConn && dataConn.open)) return;
    setupDataConn(peer.connect(remoteId, { reliable: true }));
  }
  function endCall() {
    try { if (currentCall) currentCall.close(); } catch (_) {}
    try { if (dataConn) dataConn.close(); } catch (_) {}
    currentCall = null; dataConn = null;
    el.remoteVideo.pause();
    el.remoteVideo.srcObject = null;
    el.shotRemoteBtn.disabled = true;
    if (el.remoteVideoBtn) {
      el.remoteVideoBtn.disabled = true;
      el.remoteVideoBtn.classList.remove("btn-active");
      el.remoteVideoBtn.textContent = t.remoteVideoOn;
    }
    remoteVideoVisible = true;
    el.remoteVideo.style.visibility = "visible";
    el.hangupBtn.hidden = true;
    el.callBtn.disabled = false;
    peerGeo = null; renderGeo();
    if (el.remoteLabel) el.remoteLabel.textContent = t.peer;
    setChatEnabled(false);
    if (el.chatLog) el.chatLog.innerHTML = "";
    setStatus(t.callEnded, "ok");
    setTimeout(D.ping, 0);
  }
  function attachCall(call) {
    currentCall = call;
    el.hangupBtn.hidden = false;
    el.callBtn.disabled = true;
    setStatus(t.connectingCall, "");
    openDataTo(call.peer);
    const statsInterval = setInterval(updateConnectionStats, 2000);
    D.watchCall(call, function (msg) { setStatus(msg, "err"); });
    D.ping();

    call.on("stream", function (rs) {
      if (el.remoteVideo.srcObject !== rs) el.remoteVideo.srcObject = rs;   // stream приходит дважды (audio+video)
      rs.getVideoTracks().forEach(function (tr) { tr.enabled = remoteVideoVisible; });
      if (el.remoteVideo.paused) el.remoteVideo.play().catch(function (e) { console.warn("Remote video play failed:", e); });
      el.shotRemoteBtn.disabled = false;
      if (el.remoteVideoBtn) el.remoteVideoBtn.disabled = false;
      el.remoteVideo.style.visibility = remoteVideoVisible ? "visible" : "hidden";
      setStatus(t.connected, "ok");
      if (window.VCTimer) {
        const had = window.VCTimer.elapsed();
        window.VCTimer.begin();
        const el1 = window.VCTimer.elapsed();
        if (had === null && el1 !== null && dataConn && dataConn.open) dataConn.send({ type: "timer", elapsed: el1 });
      }
      applySenderBitrate();
      offerSavePeer(call.peer);   // ← сохранить контакт
    });
    call.on("close", function () { clearInterval(statsInterval); endCall(); });
    call.on("error", function (err) { clearInterval(statsInterval); setStatus(t.callErr + err, "err"); endCall(); });
  }
  function makePeer(id) {
    const opts = { debug: 1, config: { iceServers: ICE_SERVERS } };
    if (signalMode === "own") Object.assign(opts, { host: OWN_SIGNAL.host, port: OWN_SIGNAL.port, path: OWN_SIGNAL.path, secure: OWN_SIGNAL.secure, key: "peerjs" });
    return id ? new Peer(id, opts) : new Peer(opts);
  }
  // Ссылка ?room=<код>: кто первый занял код – хост (ждёт звонка), второй – гость и звонит хосту сам.
  // Без ссылки: свой постоянный код (localStorage) и он же в URL, чтобы перезагрузка не меняла ID.
  async function startPeer() {
    el.myId.textContent = t.connecting;
    setStatus(t.init, "");
    if (!(await initCamera())) return;
    if (typeof window.Peer !== "function") {
      const m = (window.VCDiag ? window.VCDiag.TX : null);
      setStatus("PeerJS: " + ((m && (m[lang] || m.en).libFail) || "library not loaded"), "err");
      el.myId.textContent = "—";
      return;
    }
    const qs = new URLSearchParams(location.search);
    const fromUrl = (qs.get("room") || qs.get("call") || "").trim();
    let wantHost, callTo = null;
    if (fromUrl && !isCode(fromUrl)) {                    // старая ссылка с длинным UUID
      wantHost = null; callTo = fromUrl;
    } else {
      roomCode = (fromUrl || localStorage.getItem("vc_myCode") || newCode()).toLowerCase();
      if (!fromUrl) localStorage.setItem("vc_myCode", roomCode);
      wantHost = toPeerId(roomCode);
      if (!fromUrl || qs.get("call")) history.replaceState(null, "", location.pathname + "?room=" + roomCode + keepTimerParams(qs) + location.hash);
    }
    await loadTurn();
    connectPeer(wantHost, callTo, 0);
  }
  function fallbackToCloud(wantId, callTo, why) {
    if (signalMode !== "own" || signalEverOpen) return false;
    D.event("signal-fallback", signalName() + " – " + why);
    try { peer.destroy(); } catch (_) {}
    signalMode = "cloud";
    connectPeer(wantId, callTo, 0);
    return true;
  }
  function connectPeer(wantId, callTo, attempt) {
    peer = makePeer(wantId);
    const thisPeer = peer;
    const sigTimer = setTimeout(function () {
      if (peer !== thisPeer || peer.open) return;
      if (fallbackToCloud(wantId, callTo, "timeout 10 s")) return;
      D.set("signal", "fail", "timeout – " + signalName());
    }, signalMode === "own" ? 10000 : 15000);
    peer.on("open", function (id) {
      clearTimeout(sigTimer);
      signalEverOpen = true;
      D.set("signal", "ok", signalName());
      D.ping();
      el.myId.textContent = fromPeerId(id);
      if (!callTo) sessionStorage.setItem("vc_host", id);
      updateRoomLink(roomCode ? toPeerId(roomCode) : id);
      el.callBtn.disabled = false;
      if (callTo) {
        el.remoteId.value = fromPeerId(callTo);
        setStatus(t.idFromLink, "ok");
        el.callBtn.click();                              // гость звонит хосту сразу
      } else {
        setStatus(mediaNote ? t.ready + " · " + mediaNote : t.ready, mediaNote ? "err" : "ok");
      }
    });
    peer.on("call", function (call) {
      setStatus(t.incoming, "");
      showIncomingCall(call);
    });
    peer.on("connection", setupDataConn);
    peer.on("error", function (err) {
      if (err && err.type === "unavailable-id" && wantId) {
        try { peer.destroy(); } catch (_) {}
        if (callTo) return connectPeer(null, callTo, 0);  // свой код занят (другая вкладка) – гость со случайным ID
        // После перезагрузки сервер ещё пару секунд держит старое соединение – сначала пробуем снова,
        // потом считаем, что хост уже есть, и заходим гостем под своим постоянным кодом.
        const wasHost = sessionStorage.getItem("vc_host") === wantId;   // только своя перезагрузка
        if (wasHost && attempt < 4) { setTimeout(function () { connectPeer(wantId, callTo, attempt + 1); }, 2000); return; }
        let mine = localStorage.getItem("vc_myCode");
        if (!mine) { mine = newCode(); localStorage.setItem("vc_myCode", mine); }
        const guestId = toPeerId(mine) === wantId ? null : toPeerId(mine);
        return connectPeer(guestId, wantId, 0);
      }
      if (err && /network|server-error|socket-error|socket-closed/.test(err.type || "") && peer === thisPeer) {
        clearTimeout(sigTimer);
        if (fallbackToCloud(wantId, callTo, err.type)) return;
      }
      setStatus(t.peerErr + (err.type || err.message || err), "err");
      if (err && /network|server-error|socket-error|socket-closed|browser-incompatible/.test(err.type || "")) D.set("signal", "fail", (err.type || "") + ": " + (err.message || ""));
      else D.event("peer-error", (err && (err.type + ": " + err.message)) || String(err));
    });
    peer.on("disconnected", function () { setStatus(t.disconnected, "err"); });
  }

  function loadContacts() {
    try { return JSON.parse(localStorage.getItem(CONTACTS_KEY) || "[]"); } catch (_) { return []; }
  }
  function saveContacts(list) { localStorage.setItem(CONTACTS_KEY, JSON.stringify(list)); }
  function renderContacts() {
    if (!el.contactList) return;
    el.contactList.innerHTML = "";
    loadContacts().forEach(function (c, i) {
      const li = document.createElement("li");
      const name = document.createElement("span"); name.className = "name"; name.textContent = c.name;
      const pid = document.createElement("span"); pid.className = "pid"; pid.textContent = fromPeerId(c.peerId);
      const callB = document.createElement("button"); callB.type = "button"; callB.className = "btn btn-primary"; callB.textContent = "\u260E";
      callB.addEventListener("click", function () {
        if (el.remoteId) el.remoteId.value = fromPeerId(c.peerId);
        if (el.callBtn && !el.callBtn.disabled) el.callBtn.click();
      });
      const delB = document.createElement("button"); delB.type = "button"; delB.className = "btn btn-secondary"; delB.textContent = "\u00D7";
      delB.addEventListener("click", function () {
        saveContacts(loadContacts().filter(function (_, j) { return j !== i; }));
        renderContacts();
      });
      li.appendChild(name); li.appendChild(pid); li.appendChild(callB); li.appendChild(delB);
      el.contactList.appendChild(li);
    });
  }
  function offerSavePeer(peerId) {
    if (!peerId) return;
    if (loadContacts().some(function (c) { return c.peerId === peerId; })) return;
    var name = window.prompt((t.peer || "Peer") + " — " + (t.contactName || "name") + "?", fromPeerId(peerId).slice(0, 8));
    if (!name || !name.trim()) return;
    var list = loadContacts();
    list.push({ name: name.trim(), peerId: peerId });
    saveContacts(list);
    renderContacts();
    setStatus(t.contactSaved || "OK", "ok");
  }
  if (el.contactAddBtn) {
    el.contactAddBtn.addEventListener("click", function () {
      const name = ((el.contactName && el.contactName.value) || "").trim();
      const peerId = toPeerId((el.contactPeerId && el.contactPeerId.value) || "");
      if (!name || !peerId) return;
      const list = loadContacts();
      if (list.some(function (c) { return c.peerId === peerId; })) return;
      list.push({ name: name, peerId: peerId });
      saveContacts(list);
      if (el.contactName) el.contactName.value = "";
      if (el.contactPeerId) el.contactPeerId.value = "";
      renderContacts();
      setStatus(t.contactSaved, "ok");
    });
  }

  function showChatPanel(on) { if (el.stage) el.stage.classList.toggle("show-chat", !!on); }

  var toChat = $("stageToChat");
  var toVideo = $("stageToVideo");
  if (toChat) toChat.addEventListener("click", function () { showChatPanel(true); });
  if (toVideo) toVideo.addEventListener("click", function () { showChatPanel(false); });

  (function () {
    if (!el.stage) return;
    var x0 = 0, y0 = 0;
    el.stage.addEventListener("touchstart", function (e) {
      x0 = e.changedTouches[0].clientX; y0 = e.changedTouches[0].clientY;
    }, { passive: true });
    el.stage.addEventListener("touchend", function (e) {
      if (document.querySelector(".video-wrap.zoom-on")) return;   // в полноэкранном режиме жесты = зум/сдвиг
      var dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) return;
      if (dx < 0) showChatPanel(true); else showChatPanel(false);
    }, { passive: true });
    document.addEventListener("keydown", function (e) {
      if (e.key === "ArrowLeft") showChatPanel(true);
      if (e.key === "ArrowRight") showChatPanel(false);
    });
  })();

  el.callBtn.addEventListener("click", function () {
    const remoteId = toPeerId(el.remoteId.value);
    if (!remoteId) return setStatus(t.enterId, "err");
    if (!localStream) return setStatus(t.noStream, "err");
    if (peer && remoteId === peer.id) return setStatus(t.selfCall, "err");
    const call = peer.call(remoteId, localStream);
    if (!call) return setStatus(t.callFail, "err");
    attachCall(call);
  });
  el.hangupBtn.addEventListener("click", endCall);
  async function copyText(text, ok) {
    try { await navigator.clipboard.writeText(text); setStatus(ok, "ok"); }
    catch (_) { setStatus(text, ""); }
  }
  el.copyIdBtn.addEventListener("click", function () {
    const id = el.myId.textContent;
    if (id && id !== t.connecting) copyText(id, t.idCopied);
  });
  el.copyLinkBtn.addEventListener("click", function () {
    const link = el.roomLink.textContent;
    if (link && link !== "—") copyText(link, t.linkCopied);
  });
  el.muteBtn.addEventListener("click", function () {
    if (!localStream) return;
    audioEnabled = !audioEnabled;
    localStream.getAudioTracks().forEach(function (tr) { tr.enabled = audioEnabled; });
    if (cameraStream) cameraStream.getAudioTracks().forEach(function (tr) { tr.enabled = audioEnabled; });
    el.muteBtn.textContent = audioEnabled ? t.mic : t.micOff;
  });
  el.camBtn.addEventListener("click", function () {
    if (!localStream) return;
    videoEnabled = !videoEnabled;
    localStream.getVideoTracks().forEach(function (tr) { tr.enabled = videoEnabled; });
    el.camBtn.textContent = videoEnabled ? t.cam : t.camOff;
  });
  el.screenBtn.addEventListener("click", async function () {
    if (isScreenSharing) {
      localStream.getVideoTracks().forEach(function (tr) {
        const cam = cameraStream && cameraStream.getVideoTracks()[0];
        if (tr !== cam && tr !== blurTrack) tr.stop();
      });
      isScreenSharing = false;
      el.screenBtn.textContent = t.screen;
      el.screenBtn.classList.remove("btn-active");
      if (el.blurBtn) el.blurBtn.disabled = false;
      localStream = blurEnabled ? startBlurFrom(cameraStream) : cameraStream;
      el.localVideo.srcObject = localStream;
      el.localLabel.textContent = t.you;
      const vt = localStream.getVideoTracks()[0];
      if (vt) { vt.enabled = videoEnabled; replaceTrackInCall(vt); }
      setStatus(t.backCam, "ok");
      return;
    }
    try {
      if (blurEnabled) {
        blurEnabled = false; stopBlur();
        if (el.blurBtn) { el.blurBtn.textContent = t.blurOff; el.blurBtn.classList.remove("btn-active"); }
      }
      const ss = await navigator.mediaDevices.getDisplayMedia({ video: { cursor: "always" }, audio: false });
      const screenTrack = ss.getVideoTracks()[0];
      const audioTracks = cameraStream ? cameraStream.getAudioTracks() : [];
      localStream = new MediaStream([screenTrack].concat(audioTracks));
      el.localVideo.srcObject = localStream;
      el.localLabel.textContent = t.screenLabel;
      isScreenSharing = true;
      el.screenBtn.textContent = t.screenStop;
      el.screenBtn.classList.add("btn-active");
      if (el.screenQualitySelect) el.screenQualitySelect.disabled = false;
      if (el.syncScreenBtn) el.syncScreenBtn.disabled = false;
      if (el.blurBtn) el.blurBtn.disabled = true;
      replaceTrackInCall(screenTrack);
      const q = getScreenQuality();
      await applyScreenBitrate(q.bitrate, q.fps);
      screenTrack.onended = function () {
        if (!isScreenSharing) return;
        isScreenSharing = false;
        el.screenBtn.textContent = t.screen;
        el.screenBtn.classList.remove("btn-active");
        if (el.screenQualitySelect) el.screenQualitySelect.disabled = true;
        if (el.syncScreenBtn) el.syncScreenBtn.disabled = true;
        if (el.blurBtn) el.blurBtn.disabled = false;
        localStream = cameraStream;
        el.localVideo.srcObject = localStream;
        el.localLabel.textContent = t.you;
        const camTrack = cameraStream && cameraStream.getVideoTracks()[0];
        if (camTrack) replaceTrackInCall(camTrack);
        setStatus(t.screenOff, "ok");
      };
      setStatus(t.screenOn, "ok");
    } catch (err) {
      if (err.name !== "NotAllowedError") setStatus(t.screenFail + err.message, "err");
    }
  });
  function takeScreenshot(videoEl, prefix) {
    if (!videoEl || !videoEl.videoWidth) return setStatus(t.noFrame, "err");
    const canvas = document.createElement("canvas");
    canvas.width = videoEl.videoWidth;
    canvas.height = videoEl.videoHeight;
    canvas.getContext("2d").drawImage(videoEl, 0, 0);
    canvas.toBlob(function (blob) {
      if (!blob) return setStatus(t.shotFail, "err");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = prefix + "-" + new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + ".png";
      a.click();
      URL.revokeObjectURL(url);
      setStatus(t.shotOk, "ok");
    }, "image/png");
  }
  el.shotLocalBtn.addEventListener("click", function () { takeScreenshot(el.localVideo, "local"); });
  el.shotRemoteBtn.addEventListener("click", function () { takeScreenshot(el.remoteVideo, "remote"); });
  if (el.remoteVideoBtn) {
    el.remoteVideoBtn.addEventListener("click", function () {
      if (!el.remoteVideo.srcObject) return;
      remoteVideoVisible = !remoteVideoVisible;
      el.remoteVideo.style.visibility = remoteVideoVisible ? "visible" : "hidden";
      el.remoteVideo.srcObject.getVideoTracks().forEach(function (tr) { tr.enabled = remoteVideoVisible; });
      el.remoteVideoBtn.textContent = remoteVideoVisible ? t.remoteVideoOn : t.remoteVideoOff;
      el.remoteVideoBtn.classList.toggle("btn-active", !remoteVideoVisible);
    });
  }
  if (el.qualitySelect) el.qualitySelect.addEventListener("change", function () { setQuality(el.qualitySelect.value); });
  if (el.screenQualitySelect) {
    el.screenQualitySelect.addEventListener("change", function () {
      const val = el.screenQualitySelect.value;
      autoScreenQuality = (val === "auto");
      if (!autoScreenQuality) {
        screenQualityLevel = val;
        localStorage.setItem("vc_screenQuality", val);
        if (isScreenSharing) {
          const q = getScreenQuality();
          applyScreenBitrate(q.bitrate, q.fps).catch(console.warn);
        }
      } else {
        localStorage.setItem("vc_screenQuality", "auto");
      }
    });
  }
  if (el.syncScreenBtn) {
    el.syncScreenBtn.addEventListener("click", function () {
      if (!isScreenSharing) return;
      screenTrackForceSync = true;
      const q = getScreenQuality();
      applyScreenBitrate(q.bitrate, q.fps).catch(console.warn);
      setStatus("Screen sync forced", "ok");
      setTimeout(() => { screenTrackForceSync = false; }, 1000);
    });
  }
  if (el.blurBtn) el.blurBtn.addEventListener("click", function () { setBlur(!blurEnabled); });
  if (el.chatSendBtn) el.chatSendBtn.addEventListener("click", sendChat);
  if (el.chatInput) {
    el.chatInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
    });
  }
  if (el.exportChatBtn) {
    el.exportChatBtn.addEventListener("click", function () {
      const format = confirm("Export as JSON? (OK=JSON, Cancel=TXT)") ? "json" : "txt";
      exportChatAsFile(format);
      setStatus(t.chatExported || "Chat exported", "ok");
    });
  }
  if (el.attachBtn) el.attachBtn.addEventListener("click", function () {
    if (el.fileInput) el.fileInput.click();
  });
  if (el.fileInput) el.fileInput.addEventListener("change", handleFileSelect);
  if (el.fileCancelBtn) el.fileCancelBtn.addEventListener("click", cancelFileTransfer);
  if (el.acceptCallBtn) el.acceptCallBtn.addEventListener("click", acceptCall);
  if (el.rejectCallBtn) el.rejectCallBtn.addEventListener("click", rejectCall);
  // ---- Полноэкранный режим + зум/сдвиг (пальцы, колесо, двойной клик, кнопки) ----
  // iPhone не умеет fullscreen для div – тогда «псевдо-fullscreen» классом .fs-fake.
  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  function setupZoom(wrap) {
    const video = wrap.querySelector("video");
    if (!video) return null;
    let s = 1, tx = 0, ty = 0;
    const pts = new Map();
    let pinch0 = null, pan0 = null, lastTap = 0;
    const bar = document.createElement("div");
    bar.className = "zoom-bar";
    bar.innerHTML = '<button type="button" data-z="out">−</button><span class="zoom-val">100%</span><button type="button" data-z="in">+</button><button type="button" data-z="reset">1:1</button>';
    wrap.appendChild(bar);
    const val = bar.querySelector(".zoom-val");
    function apply() {
      const w = wrap.clientWidth, h = wrap.clientHeight;
      s = Math.min(8, Math.max(1, s));
      tx = Math.min(0, Math.max(w - w * s, tx));
      ty = Math.min(0, Math.max(h - h * s, ty));
      if (s === 1) { tx = 0; ty = 0; }
      video.style.transform = s === 1 ? "" : "translate(" + tx + "px," + ty + "px) scale(" + s + ")";
      val.textContent = Math.round(s * 100) + "%";
      wrap.classList.toggle("zoomed", s > 1);
    }
    function zoomAt(ns, px, py) {
      ns = Math.min(8, Math.max(1, ns));
      tx = px - (px - tx) * (ns / s); ty = py - (py - ty) * (ns / s); s = ns; apply();
    }
    function local(e) { const r = wrap.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
    function active() { return wrap.classList.contains("zoom-on"); }
    bar.addEventListener("click", function (e) {
      const b = e.target.closest("button"); if (!b) return;
      e.stopPropagation();
      const cx = wrap.clientWidth / 2, cy = wrap.clientHeight / 2;
      if (b.dataset.z === "in") zoomAt(s * 1.5, cx, cy);
      else if (b.dataset.z === "out") zoomAt(s / 1.5, cx, cy);
      else { s = 1; apply(); }
    });
    wrap.addEventListener("wheel", function (e) {
      if (!active()) return;
      e.preventDefault();
      const [x, y] = local(e);
      zoomAt(s * Math.exp(-e.deltaY * 0.0015), x, y);
    }, { passive: false });
    wrap.addEventListener("dblclick", function (e) {
      if (!active() || e.target.closest("button")) return;
      const [x, y] = local(e);
      if (s > 1) { s = 1; apply(); } else zoomAt(2.5, x, y);
    });
    wrap.addEventListener("pointerdown", function (e) {
      if (!active() || e.target.closest("button")) return;
      pts.set(e.pointerId, local(e));
      try { wrap.setPointerCapture(e.pointerId); } catch (_) {}
      if (pts.size === 2) {
        const [a, b] = Array.from(pts.values());
        pinch0 = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, s: s, tx: tx, ty: ty, mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2 };
        pan0 = null;
      } else if (pts.size === 1) {
        pan0 = { x: e.clientX, y: e.clientY, tx: tx, ty: ty };
        // двойной тап на телефоне (dblclick там не приходит)
        const now = Date.now();
        if (e.pointerType === "touch" && now - lastTap < 300) {
          const [x, y] = local(e);
          if (s > 1) { s = 1; apply(); } else zoomAt(2.5, x, y);
          lastTap = 0;
        } else lastTap = now;
      }
    });
    wrap.addEventListener("pointermove", function (e) {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, local(e));
      if (pts.size >= 2 && pinch0) {
        const [a, b] = Array.from(pts.values());
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
        const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
        const ns = Math.min(8, Math.max(1, pinch0.s * d / pinch0.d));
        // точка под центром пальцев остаётся под ними (и двигается вместе с ними)
        tx = mx - (pinch0.mx - pinch0.tx) * (ns / pinch0.s);
        ty = my - (pinch0.my - pinch0.ty) * (ns / pinch0.s);
        s = ns; apply();
      } else if (pan0 && s > 1) {
        tx = pan0.tx + (e.clientX - pan0.x); ty = pan0.ty + (e.clientY - pan0.y); apply();
      }
    });
    function up(e) {
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch0 = null;
      if (pts.size === 1) { const p = Array.from(pts.values())[0]; const r = wrap.getBoundingClientRect(); pan0 = { x: p[0] + r.left, y: p[1] + r.top, tx: tx, ty: ty }; }
      if (pts.size === 0) pan0 = null;
    }
    wrap.addEventListener("pointerup", up);
    wrap.addEventListener("pointercancel", up);
    window.addEventListener("resize", apply);
    return { reset: function () { s = 1; pts.clear(); pinch0 = pan0 = null; apply(); } };
  }
  const zoomers = {};
  function syncZoomMode() {
    document.querySelectorAll(".video-wrap").forEach(function (w) {
      const on = fsElement() === w || w.classList.contains("fs-fake");
      w.classList.toggle("zoom-on", on);
      if (!on && zoomers[w.id]) zoomers[w.id].reset();
    });
  }
  document.querySelectorAll(".video-wrap").forEach(function (w) { if (w.id) zoomers[w.id] = setupZoom(w); });
  document.addEventListener("fullscreenchange", syncZoomMode);
  document.addEventListener("webkitfullscreenchange", syncZoomMode);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") document.querySelectorAll(".video-wrap.fs-fake").forEach(function (w) { w.classList.remove("fs-fake"); syncZoomMode(); });
  });
  function toggleFakeFs(wrap) {
    wrap.classList.toggle("fs-fake");
    document.body.classList.toggle("fs-fake-open", !!document.querySelector(".fs-fake"));
    syncZoomMode();
  }
  document.querySelectorAll("[data-fs]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const wrap = $(btn.getAttribute("data-fs"));
      if (!wrap) return;
      if (wrap.classList.contains("fs-fake")) return toggleFakeFs(wrap);
      if (fsElement() === wrap) {
        (document.exitFullscreen ? document.exitFullscreen() : Promise.resolve(document.webkitExitFullscreen && document.webkitExitFullscreen())).catch(function () {});
        return;
      }
      if (wrap.requestFullscreen) wrap.requestFullscreen().catch(function () { toggleFakeFs(wrap); });
      else if (wrap.webkitRequestFullscreen) wrap.webkitRequestFullscreen();
      else toggleFakeFs(wrap);
    });
  });
  if (el.langSelect) {
    el.langSelect.addEventListener("change", function () {
      lang = el.langSelect.value;
      localStorage.setItem("vc_lang", lang);
      applyI18n();
    });
  }
  async function boot() {
    lang = detectLang();
    applyI18n();
    if (el.qualitySelect) { el.qualitySelect.value = qualityLevel; el.qualitySelect.disabled = true; }
    if (el.blurBtn) el.blurBtn.disabled = true;
    myGeo = await detectCountry();
    renderGeo();
    D.init(diagState, ICE_SERVERS);
    startPeer();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
