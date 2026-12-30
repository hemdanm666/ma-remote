'use strict';

(function () {
  // ===== Constants =====
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' }
  ];
  const FILE_CHUNK_SIZE = 64 * 1024; // 64 KB chunks for smooth non-blocking transfer
  const DC_HIGH_WATERMARK = 1024 * 1024; // 1 MB backpressure limit
  const DC_LOW_THRESHOLD = 256 * 1024; // 256 KB resume threshold
  const MOUSEMOVE_THROTTLE_MS = 12; // ~83 Hz smooth low-latency cursor tracking
  const RECENT_KEY = 'ma_remote_recent_ids_v1';

  // ===== State =====
  const state = {
    installId: '',
    deviceId: null,
    deviceSecret: null,
    password: '',
    passwordVisible: false,
    serverUrl: 'http://localhost:3000',
    saveFolder: '',
    autoSaveToFolder: false,
    localServerRunning: false,
    localServerPort: 3000,
    lanUrls: [],
    nutAvailable: true,
    nutError: null,
    version: '1.0.0',

    socket: null,
    serverConnected: false,

    // Active session
    role: null, // 'host' | 'controller' | null
    sessionId: null,
    sessionToken: null,
    peerId: null,
    controlLocked: false,
    transportMode: 'connecting', // 'webrtc' | 'relay' | 'connecting'

    // WebRTC
    pc: null,
    localStream: null,
    dcControlReliable: null,
    dcControlFast: null,
    dcFile: null,
    pendingIceCandidates: [],
    remoteDescSet: false,

    // Timers / Throttling
    lastMouseMoveAt: 0,
    pingTimer: null,
    lastPingMs: null,

    // File Transfers Map<transferId, TransferState>
    transfers: new Map(),
    outgoingCancelFlags: new Set()
  };

  // ===== DOM Helpers =====
  const $ = (id) => document.getElementById(id);

  const el = {
    serverStatusPill: $('serverStatusPill'),
    serverStatusText: $('serverStatusText'),
    dashboardHeader: $('dashboardHeader'),
    dashboardView: $('dashboardView'),
    localIdDisplay: $('localIdDisplay'),
    localPasswordDisplay: $('localPasswordDisplay'),
    btnCopyId: $('btnCopyId'),
    btnTogglePassword: $('btnTogglePassword'),
    btnCopyPassword: $('btnCopyPassword'),
    btnRegeneratePassword: $('btnRegeneratePassword'),
    saveFolderDisplay: $('saveFolderDisplay'),
    btnSelectFolderDashboard: $('btnSelectFolderDashboard'),

    connectForm: $('connectForm'),
    remoteIdInput: $('remoteIdInput'),
    remotePasswordInput: $('remotePasswordInput'),
    btnToggleRemotePass: $('btnToggleRemotePass'),
    connectErrorBanner: $('connectErrorBanner'),
    connectErrorText: $('connectErrorText'),
    btnConnect: $('btnConnect'),
    connectSpinner: $('connectSpinner'),
    btnConnectText: $('btnConnectText'),
    recentSection: $('recentSection'),
    recentChips: $('recentChips'),

    hostActiveBanner: $('hostActiveBanner'),
    hostPeerIdDisplay: $('hostPeerIdDisplay'),
    hostTransportBadge: $('hostTransportBadge'),
    btnHostToggleLock: $('btnHostToggleLock'),
    hostLockBtnText: $('hostLockBtnText'),
    btnHostSendFile: $('btnHostSendFile'),
    btnHostEndSession: $('btnHostEndSession'),

    nutStatusText: $('nutStatusText'),
    appVersionText: $('appVersionText'),

    sessionView: $('sessionView'),
    sessionPeerId: $('sessionPeerId'),
    transportBadge: $('transportBadge'),
    latencyBadge: $('latencyBadge'),
    btnToggleLock: $('btnToggleLock'),
    lockIconUnlocked: $('lockIconUnlocked'),
    lockIconLocked: $('lockIconLocked'),
    lockBtnLabel: $('lockBtnLabel'),
    btnSendFile: $('btnSendFile'),
    btnSelectFolderSession: $('btnSelectFolderSession'),
    btnFullscreen: $('btnFullscreen'),
    fullscreenLabel: $('fullscreenLabel'),
    btnEndSession: $('btnEndSession'),

    videoStage: $('videoStage'),
    remoteVideo: $('remoteVideo'),
    videoWaitingOverlay: $('videoWaitingOverlay'),
    lockedOverlay: $('lockedOverlay'),
    dropOverlay: $('dropOverlay'),

    transferDrawer: $('transferDrawer'),
    transferList: $('transferList'),
    btnOpenSaveFolder: $('btnOpenSaveFolder'),
    btnCloseTransferDrawer: $('btnCloseTransferDrawer'),

    btnOpenSettings: $('btnOpenSettings'),
    settingsModal: $('settingsModal'),
    btnCloseSettings: $('btnCloseSettings'),
    serverUrlInput: $('serverUrlInput'),
    localServerStatusText: $('localServerStatusText'),
    btnToggleLocalServer: $('btnToggleLocalServer'),
    autoSaveCheckbox: $('autoSaveCheckbox'),
    btnSaveSettings: $('btnSaveSettings'),

    btnOpenMobileModal: $('btnOpenMobileModal'),
    mobileModal: $('mobileModal'),
    btnCloseMobileModal: $('btnCloseMobileModal'),
    btnDoneMobileModal: $('btnDoneMobileModal'),
    mobileUrlsList: $('mobileUrlsList'),
    mobileServerHint: $('mobileServerHint'),
    btnMobileStartServer: $('btnMobileStartServer'),

    toastContainer: $('toastContainer'),
    hiddenFileInput: $('hiddenFileInput')
  };

  // ===== Utilities =====
  function formatDeviceId(raw) {
    const clean = String(raw || '').replace(/\s+/g, '');
    if (clean.length === 9) {
      return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6, 9)}`;
    }
    return clean.replace(/(.{3})(?=.)/g, '$1 ').trim();
  }

  function formatBytes(bytes) {
    const num = Number(bytes) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
    return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function showToast(message, type = 'info', durationMs = 4200) {
    const div = document.createElement('div');
    div.className = `toast ${type}`;
    div.textContent = message;
    el.toastContainer.appendChild(div);
    setTimeout(() => {
      div.style.opacity = '0';
      div.style.transform = 'translateY(-6px)';
      div.style.transition = 'all 0.2s ease';
      setTimeout(() => div.remove(), 220);
    }, durationMs);
  }

  function showConnectError(message) {
    el.connectErrorText.textContent = message;
    el.connectErrorBanner.classList.remove('hidden');
  }

  function clearConnectError() {
    el.connectErrorBanner.classList.add('hidden');
    el.connectErrorText.textContent = '';
  }

  function setConnectingUI(isConnecting) {
    el.btnConnect.disabled = isConnecting;
    el.connectSpinner.classList.toggle('hidden', !isConnecting);
    el.btnConnectText.textContent = isConnecting ? 'جارٍ التحقق والاتصال...' : 'اتصال';
  }

  function updateServerStatus(status, text) {
    el.serverStatusPill.classList.remove('online', 'offline');
    if (status === 'online') el.serverStatusPill.classList.add('online');
    if (status === 'offline') el.serverStatusPill.classList.add('offline');
    el.serverStatusText.textContent = text;
  }

  function renderLocalCredentials() {
    el.localIdDisplay.textContent = state.deviceId ? formatDeviceId(state.deviceId) : 'جارٍ التخصيص...';
    el.localPasswordDisplay.textContent = state.passwordVisible
      ? `${state.password.slice(0, 3)} ${state.password.slice(3, 6)}`
      : '••••••';
    el.saveFolderDisplay.textContent = state.saveFolder || 'Downloads';
    el.saveFolderDisplay.title = state.saveFolder || '';
  }

  function updateLocalServerUI() {
    if (state.localServerRunning) {
      el.btnToggleLocalServer.textContent = 'إيقاف السيرفر';
      el.localServerStatusText.textContent = `السيرفر المدمج يعمل حالياً على المنفذ ${state.localServerPort}`;
      el.btnMobileStartServer.textContent = 'إيقاف السيرفر';
      el.mobileServerHint.textContent = `السيرفر المدمج يعمل الآن على المنفذ ${state.localServerPort} وجاهز للجوال.`;
    } else {
      el.btnToggleLocalServer.textContent = 'تشغيل السيرفر';
      el.localServerStatusText.innerHTML = 'يمكنك تشغيل سيرفر Signaling مباشرة من هنا أو عبر <code>node server.js</code>';
      el.btnMobileStartServer.textContent = 'تشغيل السيرفر';
      el.mobileServerHint.innerHTML = 'اضغط تشغيل السيرفر لتمكين الجوال من الدخول فوراً (أو شغّل <code>node server.js</code>).';
    }
  }

  async function renderMobileUrls() {
    const lanUrls = await window.maRemote.getLanUrls();
    state.lanUrls = lanUrls;
    const urls = [...new Set([...lanUrls, state.serverUrl])].filter(Boolean);
    el.mobileUrlsList.innerHTML = '';
    if (urls.length === 0) {
      el.mobileUrlsList.innerHTML = '<div class="hint">لم يتم العثور على عنوان شبكة محلية.</div>';
      return;
    }
    urls.forEach((url) => {
      const row = document.createElement('div');
      row.className = 'mobile-url-item';
      row.innerHTML = `<code dir="ltr">${escapeHtml(url)}</code>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary-sm';
      btn.textContent = 'نسخ';
      btn.addEventListener('click', async () => {
        await window.maRemote.copyText(url);
        showToast('تم نسخ رابط الجوال.', 'success', 2000);
      });
      row.appendChild(btn);
      el.mobileUrlsList.appendChild(row);
    });
  }

  function updateTransportUI() {
    const label = state.transportMode === 'webrtc'
      ? 'WebRTC P2P'
      : (state.transportMode === 'relay' ? 'Socket.io احتياطي' : 'جارٍ الربط...');
    el.transportBadge.textContent = label;
    el.hostTransportBadge.textContent = label;
  }

  function updateLockUI() {
    const locked = state.controlLocked;
    // Controller toolbar
    el.btnToggleLock.classList.toggle('locked', locked);
    el.lockIconUnlocked.classList.toggle('hidden', locked);
    el.lockIconLocked.classList.toggle('hidden', !locked);
    el.lockBtnLabel.textContent = locked ? 'فتح التحكم' : 'قفل التحكم';
    el.lockedOverlay.classList.toggle('hidden', !locked);
    // Host banner
    el.btnHostToggleLock.classList.toggle('warning', locked);
    el.hostLockBtnText.textContent = locked ? 'فتح التحكم' : 'قفل التحكم';
  }

  // Recent IDs (passwords are NEVER stored!)
  function loadRecentIds() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list.slice(0, 5) : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentId(id) {
    const clean = String(id || '').replace(/\s+/g, '');
    if (!clean) return;
    const list = [clean, ...loadRecentIds().filter((item) => item !== clean)].slice(0, 5);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    renderRecentIds();
  }

  function renderRecentIds() {
    const list = loadRecentIds();
    if (list.length === 0) {
      el.recentSection.classList.add('hidden');
      return;
    }
    el.recentSection.classList.remove('hidden');
    el.recentChips.innerHTML = '';
    for (const id of list) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'recent-chip';
      chip.dir = 'ltr';
      chip.textContent = formatDeviceId(id);
      chip.addEventListener('click', () => {
        el.remoteIdInput.value = formatDeviceId(id);
        el.remotePasswordInput.focus();
      });
      el.recentChips.appendChild(chip);
    }
  }

  // ===== Binary Packet Envelope for File Transfer DataChannel =====
  // Format: [4-byte uint32 BE transferIdLen][utf8 transferId][raw chunk bytes]
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  function packFileChunk(transferId, chunkArrayBuffer) {
    const idBytes = textEncoder.encode(transferId);
    const chunkBytes = new Uint8Array(chunkArrayBuffer);
    const packet = new Uint8Array(4 + idBytes.length + chunkBytes.length);
    const view = new DataView(packet.buffer);
    view.setUint32(0, idBytes.length, false);
    packet.set(idBytes, 4);
    packet.set(chunkBytes, 4 + idBytes.length);
    return packet.buffer;
  }

  function unpackFileChunk(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const idLen = view.getUint32(0, false);
    const idBytes = new Uint8Array(arrayBuffer, 4, idLen);
    const transferId = textDecoder.decode(idBytes);
    const chunk = new Uint8Array(arrayBuffer, 4 + idLen);
    return { transferId, chunk };
  }

  // ===== Socket.io Signaling =====
  function connectSignalingServer() {
    if (state.socket) {
      state.socket.removeAllListeners();
      state.socket.disconnect();
      state.socket = null;
    }

    updateServerStatus('connecting', 'جارٍ الاتصال بالسيرفر...');

    const socket = io(state.serverUrl, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1200,
      reconnectionDelayMax: 5000,
      timeout: 8000
    });
    state.socket = socket;

    socket.on('connect', () => {
      state.serverConnected = true;
      updateServerStatus('online', 'متصل بالسيرفر وجاهز');
      socket.emit('register-device', {
        installId: state.installId,
        deviceId: state.deviceId,
        deviceSecret: state.deviceSecret,
        password: state.password,
        platform: 'windows-desktop'
      });
    });

    socket.on('device-registered', async (res) => {
      if (res && res.deviceId) {
        state.deviceId = res.deviceId;
        if (res.deviceSecret) state.deviceSecret = res.deviceSecret;
        await window.maRemote.saveDeviceIdentity({
          deviceId: state.deviceId,
          deviceSecret: state.deviceSecret
        });
        renderLocalCredentials();
        if (res.isNewId) {
          showToast(`تم تخصيص عنوان دائم وفريد لجهازك: ${formatDeviceId(res.deviceId)}`, 'success', 4500);
        }
      }
      updateServerStatus('online', 'متصل بالسيرفر وجاهز');
    });

    socket.on('register-error', (err) => {
      showToast(err?.error || 'تعذر تسجيل الجهاز على السيرفر.', 'error');
    });

    socket.on('connect_error', () => {
      state.serverConnected = false;
      updateServerStatus('offline', 'غير متصل بالسيرفر الوسيط');
    });

    socket.on('disconnect', () => {
      state.serverConnected = false;
      updateServerStatus('offline', 'انقطع الاتصال بالسيرفر');
    });

    // Security Alert on Host when someone submits wrong password
    socket.on('security-alert', (payload) => {
      showToast(payload?.message || 'تم رفض محاولة اتصال بكلمة مرور خاطئة.', 'warning', 6000);
    });

    // Controller: Password verification failed
    socket.on('auth-failed', (payload) => {
      setConnectingUI(false);
      const msg = payload?.message || 'تم رفض الاتصال: كلمة المرور غير مطابقة.';
      showConnectError(msg);
      showToast(msg, 'error', 5500);
    });

    // Controller: Password verified -> create WebRTC offer & DataChannels
    socket.on('auth-success', async (payload) => {
      setConnectingUI(false);
      clearConnectError();
      state.role = 'controller';
      state.sessionId = payload.sessionId;
      state.sessionToken = payload.sessionToken;
      state.peerId = payload.targetId;
      state.controlLocked = false;
      state.transportMode = 'connecting';
      saveRecentId(payload.targetId);

      enterControllerView();
      await startControllerWebRTC();
      startPingMonitor();
    });

    // Host: Incoming authorized session -> verify handshake, enable nut.js, wait for offer
    socket.on('incoming-session', async (payload) => {
      if (!payload || !payload.sessionId || !payload.sessionToken) return;
      state.role = 'host';
      state.sessionId = payload.sessionId;
      state.sessionToken = payload.sessionToken;
      state.peerId = payload.fromId;
      state.controlLocked = false;
      state.transportMode = 'connecting';

      // Authorize Main Process nut.js strictly AFTER server password handshake succeeded
      await window.maRemote.setSessionAuthorized(true, payload.sessionToken);
      await window.maRemote.setControlLocked(false);

      el.hostPeerIdDisplay.textContent = formatDeviceId(payload.fromId);
      el.hostActiveBanner.classList.remove('hidden');
      updateLockUI();
      updateTransportUI();
      showToast(`بدأ اتصال آمن ومصرّح به من الجهاز ${formatDeviceId(payload.fromId)}`, 'success');

      await prepareHostWebRTC();
    });

    // WebRTC Signaling Messages
    socket.on('webrtc-offer', async (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'host') return;
      try {
        if (!state.pc) await prepareHostWebRTC();
        await state.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        state.remoteDescSet = true;
        await flushPendingIceCandidates();

        const answer = await state.pc.createAnswer();
        await state.pc.setLocalDescription(answer);
        state.socket.emit('webrtc-answer', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          sdp: answer
        });
      } catch (err) {
        console.error('[MA Remote] Host offer handling error:', err);
        showToast('تعذر إنشاء اتصال WebRTC المباشر — سيتم الاعتماد على الوضع الاحتياطي.', 'warning');
        state.transportMode = 'relay';
        updateTransportUI();
      }
    });

    socket.on('webrtc-answer', async (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'controller' || !state.pc) return;
      try {
        await state.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        state.remoteDescSet = true;
        await flushPendingIceCandidates();
      } catch (err) {
        console.error('[MA Remote] Controller answer error:', err);
      }
    });

    socket.on('ice-candidate', async (payload) => {
      if (payload.sessionId !== state.sessionId || !payload.candidate) return;
      try {
        if (state.pc && state.remoteDescSet) {
          await state.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          state.pendingIceCandidates.push(payload.candidate);
        }
      } catch (_) {}
    });

    // Socket.io fallback control events (Host side)
    socket.on('control-event', (payload) => {
      if (state.role !== 'host' || payload.sessionId !== state.sessionId) return;
      if (state.controlLocked) return;
      window.maRemote.executeControlEvent(state.sessionToken, payload.event);
    });

    socket.on('control-lock-status', async (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      state.controlLocked = Boolean(payload.locked);
      if (state.role === 'host') {
        await window.maRemote.setControlLocked(state.controlLocked);
      }
      updateLockUI();
      showToast(
        state.controlLocked ? 'تم قفل التحكم بالماوس والكيبورد.' : 'تم فتح التحكم بالماوس والكيبورد.',
        state.controlLocked ? 'warning' : 'success',
        2500
      );
    });

    // Socket.io fallback file relay events
    socket.on('file-relay-meta', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      handleIncomingFileMeta(payload);
    });
    socket.on('file-relay-chunk', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      handleIncomingFileChunk(payload.transferId, new Uint8Array(payload.chunk));
    });
    socket.on('file-relay-complete', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      handleIncomingFileComplete(payload.transferId);
    });
    socket.on('file-relay-cancel', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      handleIncomingFileCancel(payload.transferId);
    });

    // Socket.io ping/pong fallback
    socket.on('session-ping', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      state.socket.emit('session-pong', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken,
        ts: payload.ts
      });
    });

    socket.on('session-pong', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      const rtt = Math.max(1, Math.round(performance.now() - payload.ts));
      el.latencyBadge.textContent = `${rtt} ms`;
    });

    socket.on('session-ended', (payload) => {
      if (payload.sessionId && payload.sessionId !== state.sessionId) return;
      const msg = payload.reason === 'peer-disconnected'
        ? 'انتهت الجلسة: انقطع اتصال الطرف الآخر.'
        : 'تم إنهاء الجلسة من قِبل الطرف الآخر.';
      cleanupSessionState();
      showToast(msg, 'info');
    });
  }

  // ===== WebRTC Setup =====
  function createPeerConnection() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    state.pc = pc;
    state.pendingIceCandidates = [];
    state.remoteDescSet = false;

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
      const s = pc.connectionState;
      if (s === 'connected') {
        state.transportMode = 'webrtc';
        updateTransportUI();
      } else if (s === 'failed' || s === 'disconnected') {
        state.transportMode = 'relay';
        updateTransportUI();
      }
    };

    pc.ontrack = (e) => {
      if (state.role !== 'controller') return;
      const [remoteStream] = e.streams;
      if (remoteStream) {
        el.remoteVideo.srcObject = remoteStream;
        el.videoWaitingOverlay.classList.add('hidden');
      }
    };

    pc.ondatachannel = (e) => {
      wireDataChannel(e.channel);
    };

    return pc;
  }

  async function flushPendingIceCandidates() {
    if (!state.pc || !state.remoteDescSet) return;
    while (state.pendingIceCandidates.length > 0) {
      const c = state.pendingIceCandidates.shift();
      try {
        await state.pc.addIceCandidate(new RTCIceCandidate(c));
      } catch (_) {}
    }
  }

  function wireDataChannel(channel) {
    if (channel.label === 'control-reliable') {
      state.dcControlReliable = channel;
      channel.onopen = () => {
        state.transportMode = 'webrtc';
        updateTransportUI();
      };
      channel.onmessage = (e) => handleControlMessage(e.data);
      channel.onclose = () => {
        if (state.sessionId) {
          state.transportMode = 'relay';
          updateTransportUI();
        }
      };
    } else if (channel.label === 'control-fast') {
      state.dcControlFast = channel;
      channel.onmessage = (e) => handleControlMessage(e.data);
    } else if (channel.label === 'file-transfer') {
      state.dcFile = channel;
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = DC_LOW_THRESHOLD;
      channel.onmessage = (e) => {
        if (typeof e.data === 'string') {
          try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'file-meta') handleIncomingFileMeta(msg);
            else if (msg.type === 'file-complete') handleIncomingFileComplete(msg.transferId);
            else if (msg.type === 'file-cancel') handleIncomingFileCancel(msg.transferId);
          } catch (_) {}
        } else if (e.data instanceof ArrayBuffer) {
          const { transferId, chunk } = unpackFileChunk(e.data);
          handleIncomingFileChunk(transferId, chunk);
        }
      };
    }
  }

  async function startControllerWebRTC() {
    const pc = createPeerConnection();

    // Receive remote desktop video
    pc.addTransceiver('video', { direction: 'recvonly' });

    // Create dedicated low-latency DataChannels
    wireDataChannel(pc.createDataChannel('control-reliable', { ordered: true }));
    wireDataChannel(pc.createDataChannel('control-fast', { ordered: false, maxRetransmits: 0 }));
    wireDataChannel(pc.createDataChannel('file-transfer', { ordered: true }));

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      state.socket.emit('webrtc-offer', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken,
        sdp: offer
      });
    } catch (err) {
      console.error('[MA Remote] Failed to create offer:', err);
      state.transportMode = 'relay';
      updateTransportUI();
    }
  }

  async function prepareHostWebRTC() {
    const pc = createPeerConnection();

    try {
      const sources = await window.maRemote.getScreenSources();
      if (!sources || sources.length === 0) {
        throw new Error('لم يتم العثور على شاشة للبث.');
      }
      const primary = sources[0];
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: primary.id,
            minWidth: 640,
            maxWidth: 1920,
            minHeight: 360,
            maxHeight: 1080,
            maxFrameRate: 30
          }
        }
      });

      state.localStream = stream;
      for (const track of stream.getTracks()) {
        if ('contentHint' in track) {
          track.contentHint = 'motion';
        }
        pc.addTrack(track, stream);
      }
    } catch (err) {
      console.error('[MA Remote] Screen capture error:', err);
      showToast(`تعذر التقاط الشاشة: ${err.message}`, 'error', 6000);
    }
  }

  // ===== Low-Latency Control Events =====
  function handleControlMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (msg.type === 'ping') {
      sendControlPacket({ type: 'pong', ts: msg.ts }, true);
      return;
    }
    if (msg.type === 'pong') {
      const rtt = Math.max(1, Math.round(performance.now() - msg.ts));
      el.latencyBadge.textContent = `${rtt} ms`;
      return;
    }
    if (msg.type === 'lock-status') {
      state.controlLocked = Boolean(msg.locked);
      if (state.role === 'host') {
        window.maRemote.setControlLocked(state.controlLocked);
      }
      updateLockUI();
      return;
    }
    if (state.role === 'host' && !state.controlLocked) {
      window.maRemote.executeControlEvent(state.sessionToken, msg);
    }
  }

  function sendControlPacket(event, reliable = true) {
    if (!state.sessionId) return;

    const channel = reliable ? state.dcControlReliable : (state.dcControlFast || state.dcControlReliable);
    if (channel && channel.readyState === 'open') {
      try {
        channel.send(JSON.stringify(event));
        return;
      } catch (_) {}
    }

    // Fallback to Socket.io low-latency relay
    if (state.socket && state.serverConnected) {
      if (event.type === 'ping') {
        state.socket.emit('session-ping', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          ts: event.ts
        });
      } else if (event.type === 'pong') {
        state.socket.emit('session-pong', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          ts: event.ts
        });
      } else if (event.type === 'lock-status') {
        state.socket.emit('control-lock-status', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          locked: event.locked
        });
      } else if (!state.controlLocked) {
        state.socket.emit('control-event', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          event
        });
      }
    }
  }

  function startPingMonitor() {
    stopPingMonitor();
    state.pingTimer = setInterval(() => {
      if (!state.sessionId) return;
      sendControlPacket({ type: 'ping', ts: performance.now() }, true);
    }, 2000);
  }

  function stopPingMonitor() {
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
  }

  // Letterbox-aware normalized coordinate calculation for <video style="object-fit: contain">
  function getVideoNormalizedCoords(clientX, clientY) {
    const video = el.remoteVideo;
    const rect = video.getBoundingClientRect();
    const vw = video.videoWidth;
    const vh = video.videoHeight;

    if (!vw || !vh || !rect.width || !rect.height) {
      return null;
    }

    const videoAspect = vw / vh;
    const boxAspect = rect.width / rect.height;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (boxAspect > videoAspect) {
      renderW = rect.height * videoAspect;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / videoAspect;
      offsetY = (rect.height - renderH) / 2;
    }

    const relX = (clientX - rect.left - offsetX) / renderW;
    const relY = (clientY - rect.top - offsetY) / renderH;

    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
    return { x: relX, y: relY };
  }

  function bindRemoteInputListeners() {
    const video = el.remoteVideo;
    const stage = el.videoStage;

    video.addEventListener('contextmenu', (e) => e.preventDefault());

    video.addEventListener('mousemove', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      const now = performance.now();
      if (now - state.lastMouseMoveAt < MOUSEMOVE_THROTTLE_MS) return;
      state.lastMouseMoveAt = now;

      const coords = getVideoNormalizedCoords(e.clientX, e.clientY);
      if (!coords) return;
      sendControlPacket({ type: 'mousemove', x: coords.x, y: coords.y }, false);
    });

    video.addEventListener('mousedown', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      e.preventDefault();
      stage.focus();
      const coords = getVideoNormalizedCoords(e.clientX, e.clientY);
      if (!coords) return;
      sendControlPacket({ type: 'mousedown', x: coords.x, y: coords.y, button: e.button }, true);
    });

    video.addEventListener('mouseup', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      e.preventDefault();
      const coords = getVideoNormalizedCoords(e.clientX, e.clientY);
      if (!coords) return;
      sendControlPacket({ type: 'mouseup', x: coords.x, y: coords.y, button: e.button }, true);
    });

    video.addEventListener('dblclick', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      e.preventDefault();
      const coords = getVideoNormalizedCoords(e.clientX, e.clientY);
      if (!coords) return;
      sendControlPacket({ type: 'dblclick', x: coords.x, y: coords.y, button: e.button }, true);
    });

    video.addEventListener('wheel', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      e.preventDefault();
      sendControlPacket({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY }, false);
    }, { passive: false });

    stage.addEventListener('keydown', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      e.preventDefault();
      sendControlPacket({
        type: 'keydown',
        code: e.code,
        key: e.key,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey
      }, true);
    });

    stage.addEventListener('keyup', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      e.preventDefault();
      sendControlPacket({ type: 'keyup', code: e.code, key: e.key }, true);
    });

    // Release stuck keys if window loses focus
    window.addEventListener('blur', () => {
      if (state.role === 'controller' && state.sessionId) {
        sendControlPacket({ type: 'release-all' }, true);
      }
    });

    // Drag & Drop File Transfer directly onto live screen
    stage.addEventListener('dragover', (e) => {
      if (state.role !== 'controller') return;
      e.preventDefault();
      el.dropOverlay.classList.remove('hidden');
    });
    stage.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null || !stage.contains(e.relatedTarget)) {
        el.dropOverlay.classList.add('hidden');
      }
    });
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      el.dropOverlay.classList.add('hidden');
      if (state.role !== 'controller') return;
      const files = Array.from(e.dataTransfer?.files || []);
      for (const file of files) {
        sendFile(file);
      }
    });
  }

  // ===== File Transfer (Chunked WebRTC DataChannel + Socket.io Fallback) =====
  function renderTransferItem(transfer) {
    el.transferDrawer.classList.remove('hidden');
    let item = document.getElementById(`transfer-${transfer.id}`);
    if (!item) {
      item = document.createElement('div');
      item.className = 'transfer-item';
      item.id = `transfer-${transfer.id}`;
      item.innerHTML = `
        <div class="transfer-item-top">
          <span class="transfer-name" title="${transfer.name.replace(/"/g, '&quot;')}">
            ${transfer.direction === 'send' ? '↑ إرسال:' : '↓ استقبال:'} ${escapeHtml(transfer.name)}
          </span>
          <button class="link-btn transfer-action-btn" type="button"></button>
        </div>
        <div class="progress-track">
          <div class="progress-fill"></div>
        </div>
        <div class="transfer-meta">
          <span class="transfer-progress-text">0%</span>
          <span class="transfer-size-text" dir="ltr">0 / ${formatBytes(transfer.size)}</span>
        </div>
      `;
      const actionBtn = item.querySelector('.transfer-action-btn');
      actionBtn.addEventListener('click', () => {
        if (transfer.status === 'active') {
          cancelTransfer(transfer.id);
        } else if (transfer.status === 'done' && transfer.savedPath) {
          window.maRemote.showItemInFolder(transfer.savedPath);
        }
      });
      el.transferList.prepend(item);
    }

    const pct = transfer.size > 0 ? Math.min(100, Math.round((transfer.bytes / transfer.size) * 100)) : (transfer.status === 'done' ? 100 : 0);
    const fill = item.querySelector('.progress-fill');
    const progText = item.querySelector('.transfer-progress-text');
    const sizeText = item.querySelector('.transfer-size-text');
    const actionBtn = item.querySelector('.transfer-action-btn');

    fill.style.width = `${pct}%`;
    fill.classList.toggle('done', transfer.status === 'done');
    fill.classList.toggle('error', transfer.status === 'error' || transfer.status === 'canceled');

    if (transfer.status === 'done') {
      progText.textContent = 'اكتمل النقل ✓';
      actionBtn.textContent = transfer.direction === 'receive' && transfer.savedPath ? 'عرض' : '';
    } else if (transfer.status === 'canceled') {
      progText.textContent = 'تم الإلغاء';
      actionBtn.textContent = '';
    } else if (transfer.status === 'error') {
      progText.textContent = transfer.error || 'فشل النقل';
      actionBtn.textContent = '';
    } else {
      const elapsedSec = Math.max(0.1, (Date.now() - transfer.startedAt) / 1000);
      const speed = transfer.bytes / elapsedSec;
      progText.textContent = `${pct}% · ${formatBytes(speed)}/s`;
      actionBtn.textContent = 'إلغاء';
    }

    sizeText.textContent = `${formatBytes(transfer.bytes)} / ${formatBytes(transfer.size)}`;
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function cancelTransfer(transferId) {
    const t = state.transfers.get(transferId);
    if (!t) return;
    t.status = 'canceled';
    renderTransferItem(t);

    if (t.direction === 'send') {
      state.outgoingCancelFlags.add(transferId);
    } else {
      window.maRemote.fileSaveCancel({ transferId, deletePartial: true });
    }

    if (state.dcFile && state.dcFile.readyState === 'open') {
      state.dcFile.send(JSON.stringify({ type: 'file-cancel', transferId }));
    } else if (state.socket && state.sessionId) {
      state.socket.emit('file-relay-cancel', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken,
        transferId
      });
    }
  }

  function waitForDataChannelDrain(channel) {
    return new Promise((resolve) => {
      if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= DC_HIGH_WATERMARK) {
        resolve();
        return;
      }
      const onLow = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      channel.addEventListener('bufferedamountlow', onLow);
    });
  }

  async function sendFile(file) {
    if (!state.sessionId) {
      showToast('يجب الاتصال بجهاز أولاً قبل إرسال الملفات.', 'warning');
      return;
    }

    const useDataChannel = state.dcFile && state.dcFile.readyState === 'open';
    const transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const transfer = {
      id: transferId,
      name: file.name,
      size: file.size,
      bytes: 0,
      direction: 'send',
      status: 'active',
      startedAt: Date.now(),
      via: useDataChannel ? 'webrtc' : 'relay'
    };
    state.transfers.set(transferId, transfer);
    renderTransferItem(transfer);

    const meta = {
      type: 'file-meta',
      transferId,
      name: file.name,
      size: file.size,
      totalChunks: Math.ceil(file.size / FILE_CHUNK_SIZE)
    };

    try {
      if (useDataChannel) {
        state.dcFile.send(JSON.stringify(meta));
      } else {
        state.socket.emit('file-relay-meta', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          ...meta
        });
      }

      let offset = 0;
      let lastUiUpdate = 0;

      while (offset < file.size) {
        if (state.outgoingCancelFlags.has(transferId) || !state.sessionId) {
          state.outgoingCancelFlags.delete(transferId);
          return;
        }

        const slice = file.slice(offset, offset + FILE_CHUNK_SIZE);
        const buf = await slice.arrayBuffer();

        if (useDataChannel && state.dcFile.readyState === 'open') {
          await waitForDataChannelDrain(state.dcFile);
          state.dcFile.send(packFileChunk(transferId, buf));
        } else if (state.socket && state.serverConnected) {
          state.socket.emit('file-relay-chunk', {
            sessionId: state.sessionId,
            sessionToken: state.sessionToken,
            transferId,
            chunk: buf
          });
          // Small yield to keep UI responsive during relay
          await new Promise((r) => setTimeout(r, 4));
        } else {
          throw new Error('انقطع اتصال نقل الملفات.');
        }

        offset += buf.byteLength;
        transfer.bytes = offset;

        const now = performance.now();
        if (now - lastUiUpdate > 80 || offset >= file.size) {
          lastUiUpdate = now;
          renderTransferItem(transfer);
        }
      }

      if (useDataChannel && state.dcFile.readyState === 'open') {
        state.dcFile.send(JSON.stringify({ type: 'file-complete', transferId }));
      } else if (state.socket && state.serverConnected) {
        state.socket.emit('file-relay-complete', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          transferId
        });
      }

      transfer.status = 'done';
      renderTransferItem(transfer);
      showToast(`تم إرسال الملف بنجاح: ${file.name}`, 'success');
    } catch (err) {
      transfer.status = 'error';
      transfer.error = err.message;
      renderTransferItem(transfer);
      showToast(`فشل إرسال الملف: ${err.message}`, 'error');
    }
  }

  async function handleIncomingFileMeta(meta) {
    const transferId = meta.transferId;
    const transfer = {
      id: transferId,
      name: meta.name,
      size: Number(meta.size) || 0,
      bytes: 0,
      direction: 'receive',
      status: 'active',
      startedAt: Date.now(),
      readyToWrite: false,
      completedPending: false,
      pendingChunks: [],
      writingChain: Promise.resolve(),
      savedPath: null
    };
    state.transfers.set(transferId, transfer);
    renderTransferItem(transfer);

    // Trigger Save Dialog (or auto-save into chosen saveFolder)
    const res = await window.maRemote.fileSaveStart({
      transferId,
      fileName: meta.name,
      fileSize: meta.size,
      useAutoSave: state.autoSaveToFolder
    });

    if (res.canceled) {
      cancelTransfer(transferId);
      return;
    }

    transfer.savedPath = res.filePath;
    transfer.readyToWrite = true;

    // Flush any chunks buffered while dialog was open
    while (transfer.pendingChunks.length > 0) {
      const c = transfer.pendingChunks.shift();
      enqueueChunkWrite(transfer, c);
    }

    if (transfer.completedPending) {
      finalizeIncomingFile(transfer);
    }
  }

  function enqueueChunkWrite(transfer, chunkUint8) {
    transfer.writingChain = transfer.writingChain.then(async () => {
      if (transfer.status !== 'active') return;
      const res = await window.maRemote.fileSaveChunk({
        transferId: transfer.id,
        chunk: chunkUint8
      });
      if (!res.ok) {
        transfer.status = 'error';
        transfer.error = res.error || 'خطأ في حفظ الملف';
        renderTransferItem(transfer);
        return;
      }
      transfer.bytes = res.bytesWritten;
      renderTransferItem(transfer);
    });
  }

  function handleIncomingFileChunk(transferId, chunkUint8) {
    const transfer = state.transfers.get(transferId);
    if (!transfer || transfer.status !== 'active') return;

    if (!transfer.readyToWrite) {
      transfer.pendingChunks.push(chunkUint8);
      transfer.bytes += chunkUint8.byteLength;
      renderTransferItem(transfer);
      return;
    }

    enqueueChunkWrite(transfer, chunkUint8);
  }

  function handleIncomingFileComplete(transferId) {
    const transfer = state.transfers.get(transferId);
    if (!transfer) return;
    if (!transfer.readyToWrite) {
      transfer.completedPending = true;
      return;
    }
    finalizeIncomingFile(transfer);
  }

  async function finalizeIncomingFile(transfer) {
    await transfer.writingChain;
    if (transfer.status !== 'active') return;
    const res = await window.maRemote.fileSaveFinish({ transferId: transfer.id });
    if (res.ok) {
      transfer.status = 'done';
      transfer.bytes = res.bytesWritten;
      transfer.savedPath = res.filePath;
      renderTransferItem(transfer);
      showToast(`تم استقبال وحفظ الملف: ${transfer.name}`, 'success');
    } else {
      transfer.status = 'error';
      transfer.error = res.error;
      renderTransferItem(transfer);
    }
  }

  function handleIncomingFileCancel(transferId) {
    const transfer = state.transfers.get(transferId);
    if (!transfer) return;
    if (transfer.direction === 'send') {
      state.outgoingCancelFlags.add(transferId);
    } else {
      window.maRemote.fileSaveCancel({ transferId, deletePartial: true });
    }
    transfer.status = 'canceled';
    renderTransferItem(transfer);
  }

  // ===== Session Lifecycle =====
  function enterControllerView() {
    el.sessionPeerId.textContent = formatDeviceId(state.peerId);
    el.latencyBadge.textContent = '-- ms';
    el.videoWaitingOverlay.classList.remove('hidden');
    el.sessionView.classList.remove('hidden');
    updateLockUI();
    updateTransportUI();
    el.videoStage.focus();
  }

  async function toggleControlLock() {
    if (!state.sessionId) return;
    state.controlLocked = !state.controlLocked;
    if (state.role === 'host') {
      await window.maRemote.setControlLocked(state.controlLocked);
    }
    sendControlPacket({ type: 'lock-status', locked: state.controlLocked }, true);
    updateLockUI();
    showToast(
      state.controlLocked ? 'تم قفل التحكم بالماوس والكيبورد.' : 'تم فتح التحكم بالماوس والكيبورد.',
      state.controlLocked ? 'warning' : 'success',
      2500
    );
  }

  function requestEndSession() {
    if (state.socket && state.sessionId) {
      state.socket.emit('end-session', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken,
        reason: 'ended-by-user'
      });
    }
    cleanupSessionState();
    showToast('تم إنهاء الجلسة بنجاح.', 'info');
  }

  function cleanupSessionState() {
    stopPingMonitor();

    if (state.role === 'host') {
      window.maRemote.setSessionAuthorized(false, null);
    }

    if (state.localStream) {
      for (const track of state.localStream.getTracks()) {
        track.stop();
      }
      state.localStream = null;
    }

    if (state.dcControlReliable) {
      try { state.dcControlReliable.close(); } catch (_) {}
      state.dcControlReliable = null;
    }
    if (state.dcControlFast) {
      try { state.dcControlFast.close(); } catch (_) {}
      state.dcControlFast = null;
    }
    if (state.dcFile) {
      try { state.dcFile.close(); } catch (_) {}
      state.dcFile = null;
    }
    if (state.pc) {
      try { state.pc.close(); } catch (_) {}
      state.pc = null;
    }

    state.role = null;
    state.sessionId = null;
    state.sessionToken = null;
    state.peerId = null;
    state.controlLocked = false;
    state.transportMode = 'connecting';
    state.remoteDescSet = false;
    state.pendingIceCandidates = [];
    state.outgoingCancelFlags.clear();

    el.remoteVideo.srcObject = null;
    el.sessionView.classList.add('hidden');
    el.hostActiveBanner.classList.add('hidden');
    el.lockedOverlay.classList.add('hidden');
    el.dropOverlay.classList.add('hidden');
    updateLockUI();
  }

  // ===== UI Event Wiring =====
  function bindUIEvents() {
    el.btnCopyId.addEventListener('click', async () => {
      await window.maRemote.copyText(state.deviceId);
      showToast('تم نسخ معرّف الجهاز.', 'success', 2000);
    });

    el.btnTogglePassword.addEventListener('click', () => {
      state.passwordVisible = !state.passwordVisible;
      renderLocalCredentials();
    });

    el.btnCopyPassword.addEventListener('click', async () => {
      await window.maRemote.copyText(state.password);
      showToast('تم نسخ كلمة مرور الجلسة.', 'success', 2000);
    });

    el.btnRegeneratePassword.addEventListener('click', async () => {
      const nextPass = await window.maRemote.regeneratePassword();
      state.password = nextPass;
      state.passwordVisible = true;
      renderLocalCredentials();
      if (state.socket && state.serverConnected) {
        state.socket.emit('update-password', { password: nextPass });
      }
      showToast('تم تجديد كلمة مرور الجلسة بنجاح.', 'success', 2400);
    });

    el.btnToggleRemotePass.addEventListener('click', () => {
      const input = el.remotePasswordInput;
      input.type = input.type === 'password' ? 'text' : 'password';
    });

    // Auto-format remote ID nicely while typing
    el.remoteIdInput.addEventListener('input', () => {
      clearConnectError();
      const digits = el.remoteIdInput.value.replace(/\s+/g, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
      el.remoteIdInput.value = formatDeviceId(digits);
    });

    el.remotePasswordInput.addEventListener('input', () => {
      clearConnectError();
      el.remotePasswordInput.value = el.remotePasswordInput.value.replace(/\D/g, '').slice(0, 6);
    });

    el.connectForm.addEventListener('submit', (e) => {
      e.preventDefault();
      clearConnectError();

      if (!state.serverConnected || !state.socket) {
        showConnectError('غير متصل بالسيرفر الوسيط حالياً. تأكد من تشغيل server.js أو تحقق من إعدادات السيرفر.');
        return;
      }

      const targetId = el.remoteIdInput.value.replace(/\s+/g, '').trim();
      const password = el.remotePasswordInput.value.trim();

      if (targetId.length < 6) {
        showConnectError('يرجى إدخال معرّف جهاز بعيد صحيح (6 خانات على الأقل).');
        return;
      }
      if (!/^\d{6}$/.test(password)) {
        showConnectError('يجب إدخال كلمة مرور الجلسة المكونة من 6 أرقام.');
        return;
      }

      setConnectingUI(true);
      state.socket.emit('connect-request', { targetId, password });
    });

    // Toolbar controls (Controller & Host)
    el.btnToggleLock.addEventListener('click', toggleControlLock);
    el.btnHostToggleLock.addEventListener('click', toggleControlLock);
    el.btnEndSession.addEventListener('click', requestEndSession);
    el.btnHostEndSession.addEventListener('click', requestEndSession);

    el.btnFullscreen.addEventListener('click', async () => {
      await window.maRemote.toggleFullscreen();
    });

    window.maRemote.onFullscreenChanged((isFs) => {
      el.fullscreenLabel.textContent = isFs ? 'إنهاء ملء الشاشة' : 'ملء الشاشة';
    });

    // File Sending
    const triggerPickFile = () => {
      el.hiddenFileInput.value = '';
      el.hiddenFileInput.click();
    };
    el.btnSendFile.addEventListener('click', triggerPickFile);
    el.btnHostSendFile.addEventListener('click', triggerPickFile);
    el.hiddenFileInput.addEventListener('change', () => {
      const files = Array.from(el.hiddenFileInput.files || []);
      for (const file of files) {
        sendFile(file);
      }
    });

    // Save Folder Picker
    const pickSaveFolder = async () => {
      const res = await window.maRemote.selectSaveFolder();
      if (!res.canceled && res.folderPath) {
        state.saveFolder = res.folderPath;
        renderLocalCredentials();
        showToast('تم تحديث مجلد حفظ الملفات المستلمة.', 'success', 2500);
      }
    };
    el.btnSelectFolderDashboard.addEventListener('click', pickSaveFolder);
    el.btnSelectFolderSession.addEventListener('click', pickSaveFolder);
    el.btnOpenSaveFolder.addEventListener('click', () => window.maRemote.openSaveFolder(state.saveFolder));
    el.btnCloseTransferDrawer.addEventListener('click', () => el.transferDrawer.classList.add('hidden'));

    // Settings Modal
    el.btnOpenSettings.addEventListener('click', () => {
      el.serverUrlInput.value = state.serverUrl;
      el.autoSaveCheckbox.checked = state.autoSaveToFolder;
      updateLocalServerUI();
      el.settingsModal.classList.remove('hidden');
    });
    el.btnCloseSettings.addEventListener('click', () => el.settingsModal.classList.add('hidden'));
    el.settingsModal.addEventListener('click', (e) => {
      if (e.target === el.settingsModal) el.settingsModal.classList.add('hidden');
    });

    el.btnSaveSettings.addEventListener('click', async () => {
      const nextUrl = el.serverUrlInput.value.trim().replace(/\/+$/, '');
      if (!nextUrl) {
        showToast('يرجى إدخال عنوان سيرفر صحيح.', 'warning');
        return;
      }
      state.serverUrl = nextUrl;
      state.autoSaveToFolder = el.autoSaveCheckbox.checked;
      await window.maRemote.saveSettings({
        serverUrl: state.serverUrl,
        autoSaveToFolder: state.autoSaveToFolder
      });
      el.settingsModal.classList.add('hidden');
      connectSignalingServer();
      showToast('تم حفظ الإعدادات وإعادة الاتصال بالسيرفر.', 'success', 2600);
    });

    const toggleLocalServer = async () => {
      if (state.localServerRunning) {
        await window.maRemote.stopLocalServer();
        state.localServerRunning = false;
        updateLocalServerUI();
        showToast('تم إيقاف السيرفر المدمج.', 'info');
      } else {
        const res = await window.maRemote.startLocalServer(3000);
        if (res.ok) {
          state.localServerRunning = true;
          state.localServerPort = res.port;
          state.serverUrl = res.url;
          state.lanUrls = res.lanUrls || [];
          el.serverUrlInput.value = res.url;
          await window.maRemote.saveSettings({ serverUrl: res.url });
          updateLocalServerUI();
          await renderMobileUrls();
          connectSignalingServer();
          showToast(`تم تشغيل السيرفر المدمج على المنفذ ${res.port}`, 'success');
        } else {
          showToast(`تعذر تشغيل السيرفر المدمج: ${res.error}`, 'error');
        }
      }
    };

    el.btnToggleLocalServer.addEventListener('click', toggleLocalServer);
    el.btnMobileStartServer.addEventListener('click', toggleLocalServer);

    // Mobile Modal
    el.btnOpenMobileModal.addEventListener('click', async () => {
      updateLocalServerUI();
      await renderMobileUrls();
      el.mobileModal.classList.remove('hidden');
    });
    el.btnCloseMobileModal.addEventListener('click', () => el.mobileModal.classList.add('hidden'));
    el.btnDoneMobileModal.addEventListener('click', () => el.mobileModal.classList.add('hidden'));
    el.mobileModal.addEventListener('click', (e) => {
      if (e.target === el.mobileModal) el.mobileModal.classList.add('hidden');
    });

    window.addEventListener('beforeunload', () => {
      cleanupSessionState();
    });
  }

  // ===== Bootstrap =====
  async function init() {
    const info = await window.maRemote.getInitInfo();
    state.installId = info.installId;
    state.deviceId = info.deviceId;
    state.deviceSecret = info.deviceSecret;
    state.lanUrls = info.lanUrls || [];
    state.password = info.password;
    state.passwordVisible = true; // visible initially on dashboard so host can share it easily
    state.serverUrl = info.serverUrl;
    state.saveFolder = info.saveFolder;
    state.autoSaveToFolder = info.autoSaveToFolder;
    state.nutAvailable = info.nutAvailable;
    state.nutError = info.nutError;
    state.localServerRunning = info.localServerRunning;
    state.localServerPort = info.localServerPort;
    state.version = info.version;

    el.appVersionText.textContent = info.version;
    if (info.nutAvailable) {
      el.nutStatusText.textContent = 'محرك التحكم بالنظام (nut.js) جاهز ومفعّل';
    } else {
      el.nutStatusText.textContent = 'تنبيه: تعذر تفعيل nut.js على هذه البيئة';
    }

    renderLocalCredentials();
    renderRecentIds();
    updateLocalServerUI();
    bindUIEvents();
    bindRemoteInputListeners();
    connectSignalingServer();
  }

  init().catch((err) => {
    console.error('[MA Remote] Initialization error:', err);
    showToast('حدث خطأ أثناء تهيئة التطبيق.', 'error');
  });
})();
