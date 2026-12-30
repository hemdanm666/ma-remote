'use strict';

(function () {
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' }
  ];
  const CHUNK_SIZE = 64 * 1024;
  const DC_HIGH_WATERMARK = 1024 * 1024;
  const DC_LOW_THRESHOLD = 256 * 1024;
  const IDENTITY_KEY = 'ma_remote_identity_v2';
  const SERVER_KEY = 'ma_remote_server_url_v1';
  const RECENT_KEY = 'ma_remote_mobile_recent_v1';

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  function genUuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'mob-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function genPass() {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return String(100000 + (arr[0] % 900000));
  }

  function loadIdentity() {
    try {
      const saved = JSON.parse(localStorage.getItem(IDENTITY_KEY) || '{}');
      if (saved.installId && saved.installId.length >= 12) return saved;
    } catch (_) {}
    const fresh = { installId: genUuid(), deviceId: null, deviceSecret: null };
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(fresh));
    return fresh;
  }

  function saveIdentity(identity) {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
  }

  function formatId(raw) {
    const c = String(raw || '').replace(/\s+/g, '');
    if (c.length === 9) return `${c.slice(0, 3)} ${c.slice(3, 6)} ${c.slice(6, 9)}`;
    return c.replace(/(.{3})(?=.)/g, '$1 ').trim();
  }

  function formatBytes(b) {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  const DEFAULT_CLOUD_SERVER = 'https://ma-remote.cloud.run';
  function getDefaultServerUrl() {
    const saved = localStorage.getItem(SERVER_KEY);
    if (saved) return saved;
    const isNative = Boolean(window.Capacitor) || Boolean(window.AndroidBridge) || window.location.protocol === 'capacitor:' || window.location.protocol === 'file:';
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (isNative || (isLocalhost && !window.location.port)) {
      return DEFAULT_CLOUD_SERVER;
    }
    return window.location.origin;
  }

  const identity = loadIdentity();
  const state = {
    serverUrl: getDefaultServerUrl(),
    password: genPass(),
    socket: null,
    connected: false,
    sessionId: null,
    sessionToken: null,
    peerId: null,
    locked: false,
    rightClickMode: false,
    zoom: 1,
    pc: null,
    dcReliable: null,
    dcFast: null,
    dcFile: null,
    remoteDescSet: false,
    pendingIce: [],
    pingTimer: null,
    transfers: new Map(),
    cancelFlags: new Set(),
    deferredInstallPrompt: null
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    statusBadge: $('statusBadge'),
    statusText: $('statusText'),
    installBanner: $('installBanner'),
    installHintText: $('installHintText'),
    btnInstallApp: $('btnInstallApp'),
    connectForm: $('connectForm'),
    remoteIdInput: $('remoteIdInput'),
    remotePasswordInput: $('remotePasswordInput'),
    btnToggleRemotePass: $('btnToggleRemotePass'),
    connectError: $('connectError'),
    btnConnect: $('btnConnect'),
    btnConnectText: $('btnConnectText'),
    recentRow: $('recentRow'),
    localIdText: $('localIdText'),
    localPassText: $('localPassText'),
    btnCopyId: $('btnCopyId'),
    btnCopyPass: $('btnCopyPass'),
    btnRegenPass: $('btnRegenPass'),
    iosShareNote: $('iosShareNote'),
    sessionView: $('sessionView'),
    sessionPeerId: $('sessionPeerId'),
    transportPill: $('transportPill'),
    latencyPill: $('latencyPill'),
    btnToggleLock: $('btnToggleLock'),
    btnSendFile: $('btnSendFile'),
    btnFullscreen: $('btnFullscreen'),
    btnEndSession: $('btnEndSession'),
    touchStage: $('touchStage'),
    videoZoomWrap: $('videoZoomWrap'),
    remoteVideo: $('remoteVideo'),
    videoWaiting: $('videoWaiting'),
    lockBanner: $('lockBanner'),
    kbdDrawer: $('kbdDrawer'),
    kbdInput: $('kbdInput'),
    btnSendText: $('btnSendText'),
    btnCloseKbd: $('btnCloseKbd'),
    btnModeKeyboard: $('btnModeKeyboard'),
    btnRightClick: $('btnRightClick'),
    btnZoomOut: $('btnZoomOut'),
    btnZoomIn: $('btnZoomIn'),
    btnZoomReset: $('btnZoomReset'),
    transferCard: $('transferCard'),
    transferList: $('transferList'),
    btnCloseTransfers: $('btnCloseTransfers'),
    btnOpenServerModal: $('btnOpenServerModal'),
    serverModal: $('serverModal'),
    serverUrlInput: $('serverUrlInput'),
    btnCloseServerModal: $('btnCloseServerModal'),
    btnSaveServerUrl: $('btnSaveServerUrl'),
    toastBox: $('toastBox'),
    fileInput: $('fileInput')
  };

  function toast(msg, type = 'info') {
    const d = document.createElement('div');
    d.className = `m-toast ${type}`;
    d.textContent = msg;
    el.toastBox.appendChild(d);
    setTimeout(() => d.remove(), 3800);
  }

  function renderLocal() {
    el.localIdText.textContent = identity.deviceId ? formatId(identity.deviceId) : 'جارٍ التخصيص...';
    el.localPassText.textContent = `${state.password.slice(0, 3)} ${state.password.slice(3, 6)}`;
  }

  function setStatus(kind, txt) {
    el.statusBadge.classList.remove('online', 'offline');
    if (kind === 'online') el.statusBadge.classList.add('online');
    if (kind === 'offline') el.statusBadge.classList.add('offline');
    el.statusText.textContent = txt;
  }

  function renderRecent() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (_) {}
    el.recentRow.classList.toggle('hidden', list.length === 0);
    el.recentRow.innerHTML = '';
    list.slice(0, 4).forEach((id) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-chip';
      btn.dir = 'ltr';
      btn.textContent = formatId(id);
      btn.onclick = () => {
        el.remoteIdInput.value = formatId(id);
        el.remotePasswordInput.focus();
      };
      el.recentRow.appendChild(btn);
    });
  }

  function saveRecent(id) {
    const clean = String(id).replace(/\s+/g, '');
    let list = [];
    try { list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (_) {}
    list = [clean, ...list.filter((x) => x !== clean)].slice(0, 4);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    renderRecent();
  }

  // ===== Binary Chunk Envelope =====
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  function packChunk(id, buf) {
    const idBytes = enc.encode(id);
    const data = new Uint8Array(buf);
    const out = new Uint8Array(4 + idBytes.length + data.length);
    new DataView(out.buffer).setUint32(0, idBytes.length, false);
    out.set(idBytes, 4);
    out.set(data, 4 + idBytes.length);
    return out.buffer;
  }
  function unpackChunk(buf) {
    const len = new DataView(buf).getUint32(0, false);
    const id = dec.decode(new Uint8Array(buf, 4, len));
    return { transferId: id, chunk: new Uint8Array(buf, 4 + len) };
  }

  // ===== Socket.io =====
  function connectSocket() {
    if (state.socket) {
      state.socket.removeAllListeners();
      state.socket.disconnect();
    }
    setStatus('connecting', 'جارٍ الاتصال...');
    const socket = io(state.serverUrl, {
      transports: ['websocket', 'polling'],
      reconnection: true
    });
    state.socket = socket;

    socket.on('connect', () => {
      state.connected = true;
      setStatus('online', 'متصل');
      socket.emit('register-device', {
        installId: identity.installId,
        deviceId: identity.deviceId,
        deviceSecret: identity.deviceSecret,
        password: state.password,
        platform: isIOS ? 'ios' : 'android'
      });
    });

    socket.on('device-registered', (res) => {
      if (res && res.deviceId) {
        identity.deviceId = res.deviceId;
        if (res.deviceSecret) identity.deviceSecret = res.deviceSecret;
        saveIdentity(identity);
        renderLocal();
        if (res.isNewId) toast(`تم تخصيص عنوان فريد لجوالك: ${formatId(res.deviceId)}`, 'success');
      }
    });

    socket.on('register-error', (err) => {
      toast(err?.error || 'تعذر تسجيل الجهاز', 'error');
    });

    socket.on('disconnect', () => {
      state.connected = false;
      setStatus('offline', 'غير متصل');
    });

    socket.on('connect_error', () => {
      state.connected = false;
      setStatus('offline', 'خطأ اتصال');
    });

    socket.on('auth-failed', (err) => {
      el.btnConnect.disabled = false;
      el.btnConnectText.textContent = 'اتصال الآن';
      el.connectError.textContent = err?.message || 'كلمة المرور غير مطابقة.';
      el.connectError.classList.remove('hidden');
      toast(err?.message || 'تم رفض الاتصال', 'error');
    });

    socket.on('auth-success', async (res) => {
      el.btnConnect.disabled = false;
      el.btnConnectText.textContent = 'اتصال الآن';
      el.connectError.classList.add('hidden');
      state.sessionId = res.sessionId;
      state.sessionToken = res.sessionToken;
      state.peerId = res.targetId;
      state.locked = false;
      state.zoom = 1;
      applyZoom();
      saveRecent(res.targetId);

      el.sessionPeerId.textContent = formatId(res.targetId);
      el.videoWaiting.classList.remove('hidden');
      el.sessionView.classList.remove('hidden');
      await startWebRTC();
      startPing();
    });

    socket.on('webrtc-answer', async (p) => {
      if (p.sessionId !== state.sessionId || !state.pc) return;
      await state.pc.setRemoteDescription(new RTCSessionDescription(p.sdp));
      state.remoteDescSet = true;
      while (state.pendingIce.length) {
        try { await state.pc.addIceCandidate(new RTCIceCandidate(state.pendingIce.shift())); } catch (_) {}
      }
    });

    socket.on('ice-candidate', async (p) => {
      if (p.sessionId !== state.sessionId || !p.candidate) return;
      try {
        if (state.pc && state.remoteDescSet) await state.pc.addIceCandidate(new RTCIceCandidate(p.candidate));
        else state.pendingIce.push(p.candidate);
      } catch (_) {}
    });

    socket.on('control-lock-status', (p) => {
      if (p.sessionId !== state.sessionId) return;
      state.locked = Boolean(p.locked);
      updateLockUI();
    });

    socket.on('session-pong', (p) => {
      if (p.sessionId !== state.sessionId) return;
      el.latencyPill.textContent = `${Math.max(1, Math.round(performance.now() - p.ts))}ms`;
    });

    socket.on('file-relay-meta', (p) => { if (p.sessionId === state.sessionId) onIncomingMeta(p); });
    socket.on('file-relay-chunk', (p) => { if (p.sessionId === state.sessionId) onIncomingChunk(p.transferId, new Uint8Array(p.chunk)); });
    socket.on('file-relay-complete', (p) => { if (p.sessionId === state.sessionId) onIncomingComplete(p.transferId); });
    socket.on('file-relay-cancel', (p) => { if (p.sessionId === state.sessionId) onIncomingCancel(p.transferId); });

    socket.on('session-ended', () => {
      cleanupSession();
      toast('تم إنهاء الجلسة.', 'info');
    });
  }

  // ===== WebRTC =====
  async function startWebRTC() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    state.pc = pc;
    state.remoteDescSet = false;
    state.pendingIce = [];

    pc.onicecandidate = (e) => {
      if (e.candidate && state.socket && state.sessionId) {
        state.socket.emit('ice-candidate', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          candidate: e.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') el.transportPill.textContent = 'WebRTC P2P';
      else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') el.transportPill.textContent = 'Relay';
    };

    pc.ontrack = (e) => {
      const [stream] = e.streams;
      if (stream) {
        el.remoteVideo.srcObject = stream;
        el.remoteVideo.play().catch(() => {});
        el.videoWaiting.classList.add('hidden');
      }
    };

    pc.addTransceiver('video', { direction: 'recvonly' });

    const reliable = pc.createDataChannel('control-reliable', { ordered: true });
    reliable.onopen = () => { el.transportPill.textContent = 'WebRTC P2P'; };
    reliable.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'pong') el.latencyPill.textContent = `${Math.max(1, Math.round(performance.now() - m.ts))}ms`;
        if (m.type === 'lock-status') { state.locked = Boolean(m.locked); updateLockUI(); }
      } catch (_) {}
    };
    state.dcReliable = reliable;

    state.dcFast = pc.createDataChannel('control-fast', { ordered: false, maxRetransmits: 0 });

    const fileCh = pc.createDataChannel('file-transfer', { ordered: true });
    fileCh.binaryType = 'arraybuffer';
    fileCh.bufferedAmountLowThreshold = DC_LOW_THRESHOLD;
    fileCh.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          const m = JSON.parse(e.data);
          if (m.type === 'file-meta') onIncomingMeta(m);
          else if (m.type === 'file-complete') onIncomingComplete(m.transferId);
          else if (m.type === 'file-cancel') onIncomingCancel(m.transferId);
        } catch (_) {}
      } else if (e.data instanceof ArrayBuffer) {
        const { transferId, chunk } = unpackChunk(e.data);
        onIncomingChunk(transferId, chunk);
      }
    };
    state.dcFile = fileCh;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    state.socket.emit('webrtc-offer', {
      sessionId: state.sessionId,
      sessionToken: state.sessionToken,
      sdp: offer
    });
  }

  function sendControl(event, reliable = true) {
    if (!state.sessionId) return;
    const ch = reliable ? state.dcReliable : (state.dcFast || state.dcReliable);
    if (ch && ch.readyState === 'open') {
      try { ch.send(JSON.stringify(event)); return; } catch (_) {}
    }
    if (state.socket && state.connected) {
      if (event.type === 'ping') {
        state.socket.emit('session-ping', { sessionId: state.sessionId, sessionToken: state.sessionToken, ts: event.ts });
      } else if (event.type === 'lock-status') {
        state.socket.emit('control-lock-status', { sessionId: state.sessionId, sessionToken: state.sessionToken, locked: event.locked });
      } else if (!state.locked) {
        state.socket.emit('control-event', { sessionId: state.sessionId, sessionToken: state.sessionToken, event });
      }
    }
  }

  function startPing() {
    clearInterval(state.pingTimer);
    state.pingTimer = setInterval(() => sendControl({ type: 'ping', ts: performance.now() }, true), 2000);
  }

  function updateLockUI() {
    el.btnToggleLock.textContent = state.locked ? '🔒' : '🔓';
    el.btnToggleLock.classList.toggle('locked', state.locked);
    el.lockBanner.classList.toggle('hidden', !state.locked);
  }

  function applyZoom() {
    el.videoZoomWrap.style.transform = `scale(${state.zoom})`;
  }

  // ===== Touch -> Remote Windows Mouse Mapping =====
  function getNormCoords(clientX, clientY) {
    const v = el.remoteVideo;
    const rect = v.getBoundingClientRect();
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    if (!vw || !vh || !rect.width || !rect.height) return null;

    const va = vw / vh;
    const ba = rect.width / rect.height;
    let rw = rect.width, rh = rect.height, ox = 0, oy = 0;
    if (ba > va) { rw = rect.height * va; ox = (rect.width - rw) / 2; }
    else { rh = rect.width / va; oy = (rect.height - rh) / 2; }

    const x = (clientX - rect.left - ox) / rw;
    const y = (clientY - rect.top - oy) / rh;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  let longPressTimer = null;
  let lastTapAt = 0;
  let touchMoved = false;
  let lastMoveSent = 0;
  let startTouch = null;

  el.touchStage.addEventListener('touchstart', (e) => {
    if (!state.sessionId || state.locked || e.touches.length !== 1) return;
    const t = e.touches[0];
    startTouch = { x: t.clientX, y: t.clientY };
    touchMoved = false;
    const c = getNormCoords(t.clientX, t.clientY);
    if (!c) return;
    sendControl({ type: 'mousemove', x: c.x, y: c.y }, false);

    clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      if (!touchMoved) {
        if (navigator.vibrate) navigator.vibrate(25);
        sendControl({ type: 'mousedown', x: c.x, y: c.y, button: 2 }, true);
        sendControl({ type: 'mouseup', x: c.x, y: c.y, button: 2 }, true);
        toast('نقرة يمين ✓', 'info');
      }
    }, 520);
  }, { passive: true });

  el.touchStage.addEventListener('touchmove', (e) => {
    if (!state.sessionId || state.locked || e.touches.length !== 1) return;
    e.preventDefault();
    const t = e.touches[0];
    if (startTouch && Math.hypot(t.clientX - startTouch.x, t.clientY - startTouch.y) > 8) {
      touchMoved = true;
      clearTimeout(longPressTimer);
    }
    const now = performance.now();
    if (now - lastMoveSent < 18) return;
    lastMoveSent = now;
    const c = getNormCoords(t.clientX, t.clientY);
    if (c) sendControl({ type: 'mousemove', x: c.x, y: c.y }, false);
  }, { passive: false });

  el.touchStage.addEventListener('touchend', (e) => {
    clearTimeout(longPressTimer);
    if (!state.sessionId || state.locked || touchMoved) return;
    const t = e.changedTouches[0];
    const c = getNormCoords(t.clientX, t.clientY);
    if (!c) return;

    const btn = state.rightClickMode ? 2 : 0;
    const now = Date.now();
    if (now - lastTapAt < 280 && btn === 0) {
      sendControl({ type: 'dblclick', x: c.x, y: c.y, button: 0 }, true);
    } else {
      sendControl({ type: 'mousedown', x: c.x, y: c.y, button: btn }, true);
      sendControl({ type: 'mouseup', x: c.x, y: c.y, button: btn }, true);
    }
    lastTapAt = now;
    if (state.rightClickMode) {
      state.rightClickMode = false;
      el.btnRightClick.classList.remove('active');
    }
  });

  // ===== File Transfer (Mobile Download + Chunked Send) =====
  function renderTransfer(tr) {
    el.transferCard.classList.remove('hidden');
    let node = document.getElementById(`mtr-${tr.id}`);
    if (!node) {
      node = document.createElement('div');
      node.className = 'tr-item';
      node.id = `mtr-${tr.id}`;
      node.innerHTML = `<div class="tr-name"></div><div class="tr-bar"><div class="tr-fill"></div></div><div class="tr-meta"></div>`;
      el.transferList.prepend(node);
    }
    const pct = tr.size > 0 ? Math.min(100, Math.round((tr.bytes / tr.size) * 100)) : 100;
    node.querySelector('.tr-name').textContent = `${tr.dir === 'send' ? '↑' : '↓'} ${tr.name}`;
    const fill = node.querySelector('.tr-fill');
    fill.style.width = `${pct}%`;
    fill.classList.toggle('done', tr.status === 'done');
    node.querySelector('.tr-meta').textContent = tr.status === 'done'
      ? `مكتمل ✓ (${formatBytes(tr.size)})`
      : `${pct}% · ${formatBytes(tr.bytes)} / ${formatBytes(tr.size)}`;
  }

  function waitDrain(ch) {
    return new Promise((res) => {
      if (!ch || ch.readyState !== 'open' || ch.bufferedAmount <= DC_HIGH_WATERMARK) return res();
      const fn = () => { ch.removeEventListener('bufferedamountlow', fn); res(); };
      ch.addEventListener('bufferedamountlow', fn);
    });
  }

  async function sendFile(file) {
    if (!state.sessionId) return;
    const useDc = state.dcFile && state.dcFile.readyState === 'open';
    const transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const tr = { id: transferId, name: file.name, size: file.size, bytes: 0, dir: 'send', status: 'active' };
    state.transfers.set(transferId, tr);
    renderTransfer(tr);

    const meta = { type: 'file-meta', transferId, name: file.name, size: file.size };
    if (useDc) state.dcFile.send(JSON.stringify(meta));
    else state.socket.emit('file-relay-meta', { sessionId: state.sessionId, sessionToken: state.sessionToken, ...meta });

    let offset = 0;
    while (offset < file.size) {
      if (state.cancelFlags.has(transferId) || !state.sessionId) return;
      const buf = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      if (useDc && state.dcFile.readyState === 'open') {
        await waitDrain(state.dcFile);
        state.dcFile.send(packChunk(transferId, buf));
      } else {
        state.socket.emit('file-relay-chunk', { sessionId: state.sessionId, sessionToken: state.sessionToken, transferId, chunk: buf });
        await new Promise((r) => setTimeout(r, 6));
      }
      offset += buf.byteLength;
      tr.bytes = offset;
      renderTransfer(tr);
    }

    if (useDc && state.dcFile.readyState === 'open') state.dcFile.send(JSON.stringify({ type: 'file-complete', transferId }));
    else state.socket.emit('file-relay-complete', { sessionId: state.sessionId, sessionToken: state.sessionToken, transferId });
    tr.status = 'done';
    renderTransfer(tr);
    toast(`تم إرسال: ${file.name}`, 'success');
  }

  function onIncomingMeta(m) {
    const tr = { id: m.transferId, name: m.name, size: Number(m.size) || 0, bytes: 0, dir: 'recv', status: 'active', chunks: [] };
    state.transfers.set(m.transferId, tr);
    renderTransfer(tr);
  }
  function onIncomingChunk(id, u8) {
    const tr = state.transfers.get(id);
    if (!tr || tr.status !== 'active') return;
    tr.chunks.push(u8);
    tr.bytes += u8.byteLength;
    renderTransfer(tr);
  }
  function onIncomingComplete(id) {
    const tr = state.transfers.get(id);
    if (!tr) return;
    tr.status = 'done';
    renderTransfer(tr);
    const blob = new Blob(tr.chunks);
    if (window.AndroidBridge && window.AndroidBridge.saveBase64File) {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const b64 = res.includes(',') ? res.split(',')[1] : res;
        const ok = window.AndroidBridge.saveBase64File(tr.name, b64, blob.type || 'application/octet-stream');
        toast(ok ? `تم حفظ الملف في Downloads/MA Remote: ${tr.name}` : `تعذر حفظ الملف: ${tr.name}`, ok ? 'success' : 'error');
      };
      reader.readAsDataURL(blob);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = tr.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`تم تنزيل: ${tr.name}`, 'success');
  }
  function onIncomingCancel(id) {
    const tr = state.transfers.get(id);
    if (tr) { tr.status = 'canceled'; renderTransfer(tr); }
  }

  function cleanupSession() {
    clearInterval(state.pingTimer);
    if (state.pc) { try { state.pc.close(); } catch (_) {} state.pc = null; }
    state.dcReliable = state.dcFast = state.dcFile = null;
    state.sessionId = state.sessionToken = state.peerId = null;
    state.locked = false;
    el.remoteVideo.srcObject = null;
    el.sessionView.classList.add('hidden');
  }

  // ===== UI Bindings =====
  el.btnToggleRemotePass.onclick = () => {
    el.remotePasswordInput.type = el.remotePasswordInput.type === 'password' ? 'text' : 'password';
  };
  el.remoteIdInput.oninput = () => {
    el.connectError.classList.add('hidden');
    el.remoteIdInput.value = formatId(el.remoteIdInput.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12));
  };
  el.remotePasswordInput.oninput = () => {
    el.connectError.classList.add('hidden');
    el.remotePasswordInput.value = el.remotePasswordInput.value.replace(/\D/g, '').slice(0, 6);
  };
  el.connectForm.onsubmit = (e) => {
    e.preventDefault();
    const targetId = el.remoteIdInput.value.replace(/\s+/g, '');
    const password = el.remotePasswordInput.value.trim();
    if (!state.connected) {
      el.connectError.textContent = 'غير متصل بالسيرفر حالياً.';
      el.connectError.classList.remove('hidden');
      return;
    }
    el.btnConnect.disabled = true;
    el.btnConnectText.textContent = 'جارٍ التحقق...';
    state.socket.emit('connect-request', { targetId, password });
  };

  function copyStr(text) {
    if (window.AndroidBridge && window.AndroidBridge.copyText) {
      window.AndroidBridge.copyText(String(text));
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(String(text));
    }
  }

  el.btnCopyId.onclick = () => {
    if (!identity.deviceId) return;
    copyStr(identity.deviceId);
    toast('تم نسخ المعرّف الفريد.', 'success');
  };
  el.btnCopyPass.onclick = () => {
    copyStr(state.password);
    toast('تم نسخ كلمة المرور.', 'success');
  };
  el.btnRegenPass.onclick = () => {
    state.password = genPass();
    renderLocal();
    if (state.socket && state.connected) state.socket.emit('update-password', { password: state.password });
    toast('تم تجديد كلمة المرور.', 'success');
  };

  el.btnToggleLock.onclick = () => {
    state.locked = !state.locked;
    updateLockUI();
    sendControl({ type: 'lock-status', locked: state.locked }, true);
  };
  el.btnEndSession.onclick = () => {
    if (state.socket && state.sessionId) {
      state.socket.emit('end-session', { sessionId: state.sessionId, sessionToken: state.sessionToken });
    }
    cleanupSession();
  };
  el.btnFullscreen.onclick = () => {
    if (!document.fullscreenElement) el.sessionView.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  };
  el.btnSendFile.onclick = () => { el.fileInput.value = ''; el.fileInput.click(); };
  el.fileInput.onchange = () => Array.from(el.fileInput.files || []).forEach(sendFile);
  el.btnCloseTransfers.onclick = () => el.transferCard.classList.add('hidden');

  el.btnModeKeyboard.onclick = () => {
    el.kbdDrawer.classList.toggle('hidden');
    if (!el.kbdDrawer.classList.contains('hidden')) el.kbdInput.focus();
  };
  el.btnCloseKbd.onclick = () => el.kbdDrawer.classList.add('hidden');
  el.btnSendText.onclick = () => {
    const text = el.kbdInput.value;
    if (text) {
      sendControl({ type: 'type', text }, true);
      el.kbdInput.value = '';
    }
  };
  el.kbdInput.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); el.btnSendText.click(); sendControl({ type: 'keydown', code: 'Enter', key: 'Enter' }, true); sendControl({ type: 'keyup', code: 'Enter', key: 'Enter' }, true); }
  };

  el.btnRightClick.onclick = () => {
    state.rightClickMode = !state.rightClickMode;
    el.btnRightClick.classList.toggle('active', state.rightClickMode);
    if (state.rightClickMode) toast('اضغط على الشاشة لتنفيذ نقرة يمين', 'info');
  };

  document.querySelectorAll('.dock-btn[data-key]').forEach((btn) => {
    btn.onclick = () => {
      const code = btn.getAttribute('data-key');
      sendControl({ type: 'keydown', code, key: code }, true);
      sendControl({ type: 'keyup', code, key: code }, true);
    };
  });

  el.btnZoomIn.onclick = () => { state.zoom = Math.min(3, +(state.zoom + 0.35).toFixed(2)); applyZoom(); };
  el.btnZoomOut.onclick = () => { state.zoom = Math.max(1, +(state.zoom - 0.35).toFixed(2)); applyZoom(); };
  el.btnZoomReset.onclick = () => { state.zoom = 1; applyZoom(); };

  el.btnOpenServerModal.onclick = () => { el.serverUrlInput.value = state.serverUrl; el.serverModal.classList.remove('hidden'); };
  el.btnCloseServerModal.onclick = () => el.serverModal.classList.add('hidden');
  el.btnSaveServerUrl.onclick = () => {
    const url = el.serverUrlInput.value.trim().replace(/\/+$/, '');
    if (!url) return;
    state.serverUrl = url;
    localStorage.setItem(SERVER_KEY, url);
    el.serverModal.classList.add('hidden');
    connectSocket();
  };

  // PWA Install Prompt (Android Chrome + iOS Safari guide)
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el.installBanner.classList.remove('hidden');
  });
  if (isIOS && !isStandalone) {
    el.installBanner.classList.remove('hidden');
    el.installHintText.textContent = 'اضغط زر المشاركة (Share) ← إضافة إلى الشاشة الرئيسية';
    el.btnInstallApp.textContent = 'طريقة التثبيت';
  }
  el.btnInstallApp.onclick = async () => {
    if (state.deferredInstallPrompt) {
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      el.installBanner.classList.add('hidden');
    } else if (isIOS) {
      toast('في Safari: اضغط زر المشاركة بالأسفل ثم "إضافة إلى الشاشة الرئيسية"', 'info');
    }
  };

  if ('serviceWorker' in navigator && !window.Capacitor && !window.AndroidBridge) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (window.Capacitor || window.AndroidBridge) {
    el.installBanner.classList.add('hidden');
  }

  el.iosShareNote.classList.remove('hidden');
  renderLocal();
  renderRecent();
  connectSocket();
})();
