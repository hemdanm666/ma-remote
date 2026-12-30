'use strict';

(function () {
  // ===== Constants =====
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];
  const FILE_CHUNK_SIZE = 64 * 1024;
  const DC_HIGH_WATERMARK = 1024 * 1024;
  const DC_LOW_THRESHOLD = 256 * 1024;
  const RELAY_FALLBACK_DELAY_MS = 1800; // Auto-show screen via Fast Relay if P2P takes > 1.8s
  const RECENT_KEY = 'ma_remote_recent_ids_v1';
  const CLOUD_SERVER_URL = 'https://ma-remote.cloud.run';

  const QUALITY_PROFILES = {
    fast: { maxW: 960, quality: 0.48, relayIntervalMs: 42, maxBitrate: 1200000, maxFps: 30 },
    auto: { maxW: 1280, quality: 0.60, relayIntervalMs: 55, maxBitrate: 2500000, maxFps: 30 },
    hq:   { maxW: 1600, quality: 0.78, relayIntervalMs: 75, maxBitrate: 5500000, maxFps: 60 }
  };

  // ===== State =====
  const state = {
    installId: '',
    deviceId: null,
    deviceSecret: null,
    password: '',
    passwordVisible: true,
    serverUrl: CLOUD_SERVER_URL,
    saveFolder: '',
    autoSaveToFolder: false,
    localServerRunning: false,
    localServerPort: 3000,
    lanUrls: [],
    nutAvailable: true,
    version: '1.1.0',

    socket: null,
    serverConnected: false,

    role: null, // 'host' | 'controller' | null
    sessionId: null,
    sessionToken: null,
    peerId: null,
    controlLocked: false,
    quality: 'auto',
    activeViewMode: 'connecting', // 'connecting' | 'p2p' | 'relay'
    firstFrameReceived: false,

    // WebRTC
    pc: null,
    localStream: null,
    hostPrepPromise: null,
    dcControlReliable: null,
    dcControlFast: null,
    dcFile: null,
    pendingIceCandidates: [],
    remoteDescSet: false,

    // Host Fast Relay Loop
    relayActive: false,
    relayTimer: null,
    relayVideoEl: null,
    relayCanvasOff: null,
    relayCtxOff: null,
    relayEncoding: false,

    // Controller Timers & Metrics
    relayFallbackTimer: null,
    pingTimer: null,
    fpsTimer: null,
    frameCounter: 0,
    lastMouseMoveAt: 0,
    relayWidth: 0,
    relayHeight: 0,

    // File Transfers
    transfers: new Map(),
    outgoingCancelFlags: new Set()
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    tabHome: $('tabHome'),
    tabSession: $('tabSession'),
    tabSessionLabel: $('tabSessionLabel'),
    tabSessionClose: $('tabSessionClose'),
    serverStatusPill: $('serverStatusPill'),
    serverStatusText: $('serverStatusText'),
    serverHostLabel: $('serverHostLabel'),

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
    qualitySelect: $('qualitySelect'),
    connectErrorBanner: $('connectErrorBanner'),
    connectErrorText: $('connectErrorText'),
    btnConnect: $('btnConnect'),
    connectSpinner: $('connectSpinner'),
    btnConnectText: $('btnConnectText'),
    recentChips: $('recentChips'),
    recentEmptyState: $('recentEmptyState'),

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
    fpsBadge: $('fpsBadge'),
    sessionQualitySelect: $('sessionQualitySelect'),
    btnQuickActions: $('btnQuickActions'),
    quickActionsMenu: $('quickActionsMenu'),
    btnSendTextPrompt: $('btnSendTextPrompt'),
    btnToggleLock: $('btnToggleLock'),
    lockBtnLabel: $('lockBtnLabel'),
    btnSendFile: $('btnSendFile'),
    btnSelectFolderSession: $('btnSelectFolderSession'),
    btnFullscreen: $('btnFullscreen'),
    fullscreenLabel: $('fullscreenLabel'),
    btnEndSession: $('btnEndSession'),

    videoStage: $('videoStage'),
    remoteVideo: $('remoteVideo'),
    relayCanvas: $('relayCanvas'),
    videoWaitingOverlay: $('videoWaitingOverlay'),
    connectStageTitle: $('connectStageTitle'),
    stepAuth: $('stepAuth'),
    stepConsent: $('stepConsent'),
    stepP2P: $('stepP2P'),
    stepStream: $('stepStream'),
    consentModal: $('consentModal'),
    consentFromId: $('consentFromId'),
    consentPlatform: $('consentPlatform'),
    btnConsentAccept: $('btnConsentAccept'),
    btnConsentReject: $('btnConsentReject'),
    connectStageNote: $('connectStageNote'),
    btnForceRelay: $('btnForceRelay'),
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
    btnUseCloudServer: $('btnUseCloudServer'),
    btnUseLocalUrl: $('btnUseLocalUrl'),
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
    if (clean.length === 9) return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6, 9)}`;
    return clean.replace(/(.{3})(?=.)/g, '$1 ').trim();
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function showToast(message, type = 'info', durationMs = 3800) {
    const div = document.createElement('div');
    div.className = `toast ${type}`;
    div.textContent = message;
    el.toastContainer.appendChild(div);
    setTimeout(() => {
      div.style.opacity = '0';
      div.style.transition = 'opacity 0.2s ease';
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
    el.btnConnectText.textContent = isConnecting ? 'جارٍ التحقق...' : 'اتصال';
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
    el.serverHostLabel.textContent = state.serverUrl;
  }

  function updateLocalServerUI() {
    if (state.localServerRunning) {
      el.btnToggleLocalServer.textContent = 'إيقاف السيرفر';
      el.localServerStatusText.textContent = `السيرفر المحلي يعمل على المنفذ ${state.localServerPort}`;
      el.btnMobileStartServer.textContent = 'إيقاف';
      el.mobileServerHint.textContent = `السيرفر المحلي يعمل على المنفذ ${state.localServerPort}`;
    } else {
      el.btnToggleLocalServer.textContent = 'تشغيل محلي';
      el.localServerStatusText.innerHTML = 'السيرفر السحابي يعمل 24/7. شغّل محلياً فقط عند الحاجة لشبكة مغلقة.';
      el.btnMobileStartServer.textContent = 'تشغيل محلي';
      el.mobileServerHint.textContent = 'السيرفر السحابي يعمل 24/7 ولا تحتاج لسيرفر محلي إلا للشبكة المغلقة.';
    }
  }

  function updateTransportUI() {
    el.transportBadge.classList.remove('p2p', 'relay');
    if (state.activeViewMode === 'p2p') {
      el.transportBadge.textContent = 'P2P مباشر';
      el.transportBadge.classList.add('p2p');
      el.hostTransportBadge.textContent = 'P2P مباشر';
    } else if (state.activeViewMode === 'relay') {
      el.transportBadge.textContent = 'Relay سريع';
      el.transportBadge.classList.add('relay');
      el.hostTransportBadge.textContent = 'Relay سريع';
    } else {
      el.transportBadge.textContent = 'جارٍ الربط...';
      el.hostTransportBadge.textContent = 'جارٍ الربط...';
    }
  }

  function updateLockUI() {
    const locked = state.controlLocked;
    el.btnToggleLock.classList.toggle('locked', locked);
    el.lockBtnLabel.textContent = locked ? '🔒 فتح' : '🔓 قفل';
    el.lockedOverlay.classList.toggle('hidden', !locked);
    el.btnHostToggleLock.classList.toggle('warning', locked);
    el.hostLockBtnText.textContent = locked ? '🔒 فتح التحكم' : '🔓 قفل التحكم';
  }

  function setProgressStep(step, text, note = '') {
    if (step === 'p2p') {
      el.stepP2P.className = 'active';
      el.stepP2P.textContent = `● ${text}`;
    } else if (step === 'relay') {
      el.stepP2P.className = 'done';
      el.stepP2P.textContent = '✓ تم التحويل التلقائي للبث السريع (Relay)';
      el.stepStream.className = 'active';
      el.stepStream.textContent = `● ${text}`;
    } else if (step === 'error') {
      el.connectStageTitle.textContent = 'تعذر عرض الشاشة';
      el.connectStageNote.textContent = note || text;
      el.connectStageNote.classList.remove('hidden');
    }
  }

  // Recent Devices as AnyDesk-style Tiles (NO passwords stored!)
  function loadRecentIds() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list.slice(0, 8) : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentId(id) {
    const clean = String(id || '').replace(/\s+/g, '');
    if (!clean) return;
    const list = [clean, ...loadRecentIds().filter((x) => x !== clean)].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    renderRecentIds();
  }

  function renderRecentIds() {
    const list = loadRecentIds();
    el.recentChips.querySelectorAll('.ad-tile').forEach((n) => n.remove());
    if (list.length === 0) {
      el.recentEmptyState.classList.remove('hidden');
      return;
    }
    el.recentEmptyState.classList.add('hidden');
    for (const id of list) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'ad-tile';
      tile.innerHTML = `
        <div class="ad-tile-screen">🖥️</div>
        <div class="ad-tile-body">
          <div>
            <div class="ad-tile-id mono" dir="ltr">${formatDeviceId(id)}</div>
            <div class="ad-tile-sub">اضغط للاتصال السريع</div>
          </div>
          <span>←</span>
        </div>
      `;
      tile.addEventListener('click', () => {
        el.remoteIdInput.value = formatDeviceId(id);
        el.remotePasswordInput.focus();
      });
      el.recentChips.appendChild(tile);
    }
  }

  async function renderMobileUrls() {
    const lanUrls = await window.maRemote.getLanUrls();
    const urls = [...new Set([CLOUD_SERVER_URL, `${CLOUD_SERVER_URL}/apk`, ...lanUrls])];
    el.mobileUrlsList.innerHTML = '';
    urls.forEach((url) => {
      const row = document.createElement('div');
      row.className = 'mobile-url-item';
      row.innerHTML = `<code dir="ltr">${escapeHtml(url)}</code>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ad-mini-btn';
      btn.textContent = 'نسخ';
      btn.addEventListener('click', async () => {
        await window.maRemote.copyText(url);
        showToast('تم نسخ الرابط.', 'success', 1800);
      });
      row.appendChild(btn);
      el.mobileUrlsList.appendChild(row);
    });
  }

  // ===== Binary Chunk Envelope for File Transfer DataChannel =====
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  function packFileChunk(transferId, chunkArrayBuffer) {
    const idBytes = textEncoder.encode(transferId);
    const chunkBytes = new Uint8Array(chunkArrayBuffer);
    const packet = new Uint8Array(4 + idBytes.length + chunkBytes.length);
    new DataView(packet.buffer).setUint32(0, idBytes.length, false);
    packet.set(idBytes, 4);
    packet.set(chunkBytes, 4 + idBytes.length);
    return packet.buffer;
  }

  function unpackFileChunk(arrayBuffer) {
    const idLen = new DataView(arrayBuffer).getUint32(0, false);
    const transferId = textDecoder.decode(new Uint8Array(arrayBuffer, 4, idLen));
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
      reconnectionDelay: 700,
      reconnectionDelayMax: 4000,
      timeout: 8000
    });
    state.socket = socket;

    socket.on('connect', () => {
      state.serverConnected = true;
      updateServerStatus('online', 'متصل وجاهز');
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
          showToast(`تم تخصيص عنوان فريد لجهازك: ${formatDeviceId(res.deviceId)}`, 'success', 4000);
        }
      }
      updateServerStatus('online', 'متصل وجاهز');
    });

    socket.on('register-error', (err) => {
      showToast(err?.error || 'تعذر تسجيل الجهاز على السيرفر.', 'error');
    });

    socket.on('connect_error', () => {
      state.serverConnected = false;
      updateServerStatus('offline', 'غير متصل بالسيرفر');
    });

    socket.on('disconnect', () => {
      state.serverConnected = false;
      updateServerStatus('offline', 'انقطع الاتصال بالسيرفر');
    });

    socket.on('security-alert', (payload) => {
      showToast(payload?.message || 'تم رفض محاولة اتصال بكلمة مرور خاطئة.', 'warning', 5500);
    });

    socket.on('auth-failed', (payload) => {
      setConnectingUI(false);
      const msg = payload?.message || 'تم رفض الاتصال: كلمة المرور غير مطابقة.';
      showConnectError(msg);
      showToast(msg, 'error', 5000);
    });

    // Controller: Password matched -> wait for peer trust/consent approval!
    socket.on('auth-accepted-waiting', (payload) => {
      setConnectingUI(false);
      clearConnectError();
      state.role = 'controller';
      state.sessionId = payload.sessionId;
      state.sessionToken = payload.sessionToken;
      state.peerId = payload.targetId;
      state.controlLocked = false;
      state.activeViewMode = 'connecting';
      state.firstFrameReceived = false;
      saveRecentId(payload.targetId);

      enterControllerView();
      el.stepConsent.className = 'active';
      el.stepConsent.textContent = '● بانتظار موافقة الجهاز الآخر على عرض الشاشة...';
      el.stepP2P.className = '';
      el.stepP2P.textContent = '○ انتظار ربط الشاشة...';
      el.connectStageTitle.textContent = 'تم التحقق — بانتظار موافقة الطرف الآخر...';
    });

    socket.on('session-rejected', (payload) => {
      cleanupSessionState();
      const msg = payload?.message || 'رفض الطرف الآخر طلب الاتصال ومشاركة الشاشة.';
      showConnectError(msg);
      showToast(msg, 'error', 5000);
    });

    // Controller: Peer approved trust/consent -> start WebRTC + Fast Relay immediately!
    socket.on('session-accepted', async (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      el.stepConsent.className = 'done';
      el.stepConsent.textContent = '✓ وافق الطرف الآخر على عرض الشاشة';
      el.stepP2P.className = 'active';
      el.stepP2P.textContent = '● جارٍ التفاوض عبر WebRTC P2P';
      el.connectStageTitle.textContent = 'جارٍ عرض الشاشة المباشرة...';

      if (payload.targetPlatform === 'android-apk') {
        requestFastRelay();
        startPingAndFpsMonitor();
        return;
      }
      if (payload.targetPlatform === 'ios') {
        setProgressStep('error', 'الطرف الآخر يعمل على iPhone — نقل الملفات متاح مباشرة بينما بث شاشة iOS يتطلب تطبيق ReplayKit أصلي.');
        startPingAndFpsMonitor();
        return;
      }

      await startControllerWebRTC();
      startRelayFallbackTimer();
      startPingAndFpsMonitor();
    });

    socket.on('auth-success', () => {});

    // Host: Incoming connection request -> show Trust / Consent Modal BEFORE enabling nut.js or streaming!
    socket.on('incoming-session', (payload) => {
      if (!payload || !payload.sessionId || !payload.sessionToken) return;
      state.pendingIncoming = payload;
      state.role = 'host';
      state.sessionId = payload.sessionId;
      state.sessionToken = payload.sessionToken;
      state.peerId = payload.fromId;
      state.quality = payload.quality || 'auto';
      state.controlLocked = false;
      state.activeViewMode = 'connecting';

      const plat = String(payload.fromPlatform || '');
      const platLabel = plat.includes('win') ? 'كمبيوتر Windows' : (plat.includes('android') ? 'هاتف Android' : (plat.includes('ios') ? 'iPhone / iPad' : 'جهاز بعيد'));
      el.consentFromId.textContent = formatDeviceId(payload.fromId);
      el.consentPlatform.textContent = platLabel;
      el.consentModal.classList.remove('hidden');
      showToast(`طلب اتصال وارد من ${formatDeviceId(payload.fromId)}`, 'warning', 6000);
    });

    // Host: WebRTC Offer (FIXED: ALWAYS awaits state.hostPrepPromise so video track is included!)
    socket.on('webrtc-offer', async (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'host') return;
      try {
        if (!state.hostPrepPromise) {
          state.hostPrepPromise = prepareHostWebRTC();
        }
        await state.hostPrepPromise;
        if (!state.pc) return;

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
        console.error('[MA Remote] Host offer error:', err);
        startHostRelayStream();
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
        requestFastRelay();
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

    // Host: Controller explicitly requested fast frame relay (or WebRTC took > 1.8s)
    socket.on('request-relay', async (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'host') return;
      if (state.hostPrepPromise) await state.hostPrepPromise;
      startHostRelayStream();
    });

    // Stream mode sync (stop relay when P2P wins!)
    socket.on('stream-mode', (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      if (state.role === 'host') {
        if (payload.mode === 'p2p') {
          stopHostRelayStream();
          state.activeViewMode = 'p2p';
          updateTransportUI();
        } else if (payload.mode === 'relay') {
          startHostRelayStream();
          state.activeViewMode = 'relay';
          updateTransportUI();
        }
      }
    });

    // Host: Live quality adjustment from controller
    socket.on('stream-quality', (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'host') return;
      if (QUALITY_PROFILES[payload.quality]) {
        state.quality = payload.quality;
        applyWebRTCQualityParams();
      }
    });

    // Controller: Host reported a screen capture failure (never spin forever!)
    socket.on('stream-error', (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'controller') return;
      clearRelayFallbackTimer();
      setProgressStep('error', payload.message || 'تعذر التقاط الشاشة على الجهاز البعيد.');
    });

    // Controller: Instant binary WebP/JPEG screen frame relay!
    socket.on('screen-frame', (payload) => {
      if (payload.sessionId !== state.sessionId || state.role !== 'controller') return;
      if (state.activeViewMode === 'p2p') return; // P2P already live, ignore stray frames
      renderRelayFrame(payload);
    });

    socket.on('control-event', (payload) => {
      if (state.role !== 'host' || payload.sessionId !== state.sessionId || state.controlLocked) return;
      window.maRemote.executeControlEvent(state.sessionToken, payload.event);
    });

    socket.on('control-lock-status', async (payload) => {
      if (payload.sessionId !== state.sessionId) return;
      state.controlLocked = Boolean(payload.locked);
      if (state.role === 'host') {
        await window.maRemote.setControlLocked(state.controlLocked);
      }
      updateLockUI();
    });

    socket.on('file-relay-meta', (p) => { if (p.sessionId === state.sessionId) handleIncomingFileMeta(p); });
    socket.on('file-relay-chunk', (p) => { if (p.sessionId === state.sessionId) handleIncomingFileChunk(p.transferId, new Uint8Array(p.chunk)); });
    socket.on('file-relay-complete', (p) => { if (p.sessionId === state.sessionId) handleIncomingFileComplete(p.transferId); });
    socket.on('file-relay-cancel', (p) => { if (p.sessionId === state.sessionId) handleIncomingFileCancel(p.transferId); });

    socket.on('session-ping', (p) => {
      if (p.sessionId !== state.sessionId) return;
      state.socket.emit('session-pong', { sessionId: state.sessionId, sessionToken: state.sessionToken, ts: p.ts });
    });

    socket.on('session-pong', (p) => {
      if (p.sessionId !== state.sessionId) return;
      el.latencyBadge.textContent = `${Math.max(1, Math.round(performance.now() - p.ts))} ms`;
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

  // ===== WebRTC + Ultra-Fast Frame Relay =====
  function createPeerConnection() {
    const pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      iceCandidatePoolSize: 4,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    });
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

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (state.role === 'controller' && (s === 'failed' || s === 'disconnected')) {
        requestFastRelay();
      }
    };

    pc.ontrack = (e) => {
      if (state.role !== 'controller') return;
      const stream = (e.streams && e.streams[0]) ? e.streams[0] : new MediaStream([e.track]);
      el.remoteVideo.srcObject = stream;
      el.remoteVideo.play().catch(() => {});
      watchWebRTCFirstFrame();
    };

    pc.ondatachannel = (e) => {
      wireDataChannel(e.channel);
    };

    return pc;
  }

  function watchWebRTCFirstFrame() {
    const video = el.remoteVideo;
    const onLive = () => {
      if (state.role !== 'controller' || !state.sessionId) return;
      if (video.videoWidth > 0) {
        clearRelayFallbackTimer();
        state.firstFrameReceived = true;
        state.activeViewMode = 'p2p';
        el.relayCanvas.classList.add('hidden');
        el.remoteVideo.classList.remove('hidden');
        el.videoWaitingOverlay.classList.add('hidden');
        updateTransportUI();

        // Tell host to stop relay frames immediately (0 wasted bandwidth!)
        state.socket?.emit('stream-mode', {
          sessionId: state.sessionId,
          sessionToken: state.sessionToken,
          mode: 'p2p'
        });

        // Count real decoded frames for FPS meter
        if (video.requestVideoFrameCallback) {
          const tick = () => {
            if (state.activeViewMode !== 'p2p' || !state.sessionId) return;
            state.frameCounter += 1;
            video.requestVideoFrameCallback(tick);
          };
          video.requestVideoFrameCallback(tick);
        }
      }
    };

    video.addEventListener('loadeddata', onLive, { once: true });
    video.addEventListener('playing', onLive, { once: true });
    video.addEventListener('resize', onLive, { once: true });
  }

  function startRelayFallbackTimer() {
    clearRelayFallbackTimer();
    el.btnForceRelay.classList.add('hidden');
    state.relayFallbackTimer = setTimeout(() => {
      if (state.role === 'controller' && state.sessionId && !state.firstFrameReceived) {
        el.btnForceRelay.classList.remove('hidden');
        requestFastRelay();
      }
    }, RELAY_FALLBACK_DELAY_MS);
  }

  function clearRelayFallbackTimer() {
    if (state.relayFallbackTimer) {
      clearTimeout(state.relayFallbackTimer);
      state.relayFallbackTimer = null;
    }
  }

  function requestFastRelay() {
    if (state.role !== 'controller' || !state.sessionId || state.activeViewMode === 'p2p') return;
    setProgressStep('relay', 'جارٍ عرض الشاشة عبر البث السريع...');
    state.socket?.emit('request-relay', {
      sessionId: state.sessionId,
      sessionToken: state.sessionToken
    });
  }

  let renderingRelay = false;
  async function renderRelayFrame(payload) {
    if (renderingRelay) return;
    renderingRelay = true;
    try {
      const blob = new Blob([payload.frame], { type: payload.mime || 'image/webp' });
      const bitmap = await createImageBitmap(blob);
      const canvas = el.relayCanvas;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      state.relayWidth = bitmap.width;
      state.relayHeight = bitmap.height;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();

      if (!state.firstFrameReceived || state.activeViewMode !== 'relay') {
        state.firstFrameReceived = true;
        state.activeViewMode = 'relay';
        el.remoteVideo.classList.add('hidden');
        el.relayCanvas.classList.remove('hidden');
        el.videoWaitingOverlay.classList.add('hidden');
        updateTransportUI();
      }
      state.frameCounter += 1;
    } catch (_) {
    } finally {
      renderingRelay = false;
    }
  }

  function applyWebRTCQualityParams() {
    if (!state.pc) return;
    const prof = QUALITY_PROFILES[state.quality] || QUALITY_PROFILES.auto;
    for (const sender of state.pc.getSenders()) {
      if (sender.track && sender.track.kind === 'video') {
        try {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
          params.encodings[0].maxBitrate = prof.maxBitrate;
          params.encodings[0].maxFramerate = prof.maxFps;
          params.degradationPreference = 'maintain-framerate';
          sender.setParameters(params).catch(() => {});
        } catch (_) {}
      }
    }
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
      channel.onmessage = (e) => handleControlMessage(e.data);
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
    pc.addTransceiver('video', { direction: 'recvonly' });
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
      requestFastRelay();
    }
  }

  async function prepareHostWebRTC() {
    const pc = createPeerConnection();
    try {
      const sources = await window.maRemote.getScreenSources();
      if (!sources || sources.length === 0) {
        throw new Error('لم يتم العثور على شاشة للبث على هذا الجهاز.');
      }
      const primary = sources[0];

      // Safe unconstrained desktop capture — NEVER throws OverconstrainedError on 1366x768/4K/DPI-scaled displays!
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: primary.id
          }
        }
      });

      state.localStream = stream;
      for (const track of stream.getTracks()) {
        if ('contentHint' in track) track.contentHint = 'motion';
        pc.addTrack(track, stream);
      }
      applyWebRTCQualityParams();

      state.socket?.emit('host-ready', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken
      });
    } catch (err) {
      console.error('[MA Remote] Screen capture error:', err);
      showToast(`تعذر التقاط الشاشة: ${err.message}`, 'error', 6000);
      state.socket?.emit('stream-error', {
        sessionId: state.sessionId,
        sessionToken: state.sessionToken,
        message: `تعذر التقاط الشاشة على الجهاز البعيد: ${err.message}`
      });
    }
  }

  // Host Fast Binary WebP/JPEG Frame Streamer (fallback when P2P is NAT-blocked!)
  function startHostRelayStream() {
    if (state.relayActive || !state.localStream || state.role !== 'host') return;
    state.relayActive = true;
    state.activeViewMode = 'relay';
    updateTransportUI();

    if (!state.relayVideoEl) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.srcObject = state.localStream;
      v.play().catch(() => {});
      state.relayVideoEl = v;
    }
    if (!state.relayCanvasOff) {
      const c = document.createElement('canvas');
      state.relayCanvasOff = c;
      state.relayCtxOff = c.getContext('2d', { alpha: false });
    }

    const sendNextFrame = () => {
      if (!state.relayActive || !state.sessionId || !state.localStream) return;
      const prof = QUALITY_PROFILES[state.quality] || QUALITY_PROFILES.auto;
      const v = state.relayVideoEl;

      if (!state.relayEncoding && v.readyState >= 2 && v.videoWidth > 0 && state.socket?.connected) {
        state.relayEncoding = true;
        const scale = Math.min(1, prof.maxW / v.videoWidth);
        const tw = Math.max(320, Math.round(v.videoWidth * scale));
        const th = Math.max(180, Math.round(v.videoHeight * scale));
        const c = state.relayCanvasOff;
        if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }
        state.relayCtxOff.drawImage(v, 0, 0, tw, th);

        c.toBlob(async (blob) => {
          try {
            if (blob && state.relayActive && state.sessionId) {
              const buf = await blob.arrayBuffer();
              state.socket.emit('screen-frame', {
                sessionId: state.sessionId,
                sessionToken: state.sessionToken,
                mime: blob.type || 'image/webp',
                w: tw,
                h: th,
                frame: buf,
                ts: Date.now()
              });
            }
          } finally {
            state.relayEncoding = false;
          }
        }, 'image/webp', prof.quality);
      }

      state.relayTimer = setTimeout(sendNextFrame, prof.relayIntervalMs);
    };

    sendNextFrame();
  }

  function stopHostRelayStream() {
    state.relayActive = false;
    state.relayEncoding = false;
    if (state.relayTimer) {
      clearTimeout(state.relayTimer);
      state.relayTimer = null;
    }
    if (state.relayVideoEl) {
      state.relayVideoEl.srcObject = null;
      state.relayVideoEl = null;
    }
  }

  // ===== Low-Latency Control =====
  function handleControlMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.type === 'ping') { sendControlPacket({ type: 'pong', ts: msg.ts }, true); return; }
    if (msg.type === 'pong') {
      el.latencyBadge.textContent = `${Math.max(1, Math.round(performance.now() - msg.ts))} ms`;
      return;
    }
    if (msg.type === 'lock-status') {
      state.controlLocked = Boolean(msg.locked);
      if (state.role === 'host') window.maRemote.setControlLocked(state.controlLocked);
      updateLockUI();
      return;
    }
    if (state.role === 'host' && !state.controlLocked) {
      window.maRemote.executeControlEvent(state.sessionToken, msg);
    }
  }

  function sendControlPacket(event, reliable = true) {
    if (!state.sessionId) return;
    const ch = reliable ? state.dcControlReliable : (state.dcControlFast || state.dcControlReliable);
    if (ch && ch.readyState === 'open') {
      try { ch.send(JSON.stringify(event)); return; } catch (_) {}
    }
    if (state.socket && state.serverConnected) {
      if (event.type === 'ping') {
        state.socket.emit('session-ping', { sessionId: state.sessionId, sessionToken: state.sessionToken, ts: event.ts });
      } else if (event.type === 'pong') {
        state.socket.emit('session-pong', { sessionId: state.sessionId, sessionToken: state.sessionToken, ts: event.ts });
      } else if (event.type === 'lock-status') {
        state.socket.emit('control-lock-status', { sessionId: state.sessionId, sessionToken: state.sessionToken, locked: event.locked });
      } else if (!state.controlLocked) {
        state.socket.emit('control-event', { sessionId: state.sessionId, sessionToken: state.sessionToken, event });
      }
    }
  }

  function sendKeyCombo(codes) {
    for (const c of codes) sendControlPacket({ type: 'keydown', code: c, key: c }, true);
    setTimeout(() => {
      for (const c of [...codes].reverse()) sendControlPacket({ type: 'keyup', code: c, key: c }, true);
    }, 45);
  }

  function startPingAndFpsMonitor() {
    stopPingAndFpsMonitor();
    state.frameCounter = 0;
    state.pingTimer = setInterval(() => {
      if (!state.sessionId) return;
      sendControlPacket({ type: 'ping', ts: performance.now() }, true);
    }, 1800);
    state.fpsTimer = setInterval(() => {
      el.fpsBadge.textContent = `${state.frameCounter} fps`;
      state.frameCounter = 0;
    }, 1000);
  }

  function stopPingAndFpsMonitor() {
    if (state.pingTimer) { clearInterval(state.pingTimer); state.pingTimer = null; }
    if (state.fpsTimer) { clearInterval(state.fpsTimer); state.fpsTimer = null; }
  }

  function getActiveNormalizedCoords(clientX, clientY) {
    const surface = state.activeViewMode === 'relay' ? el.relayCanvas : el.remoteVideo;
    const rect = surface.getBoundingClientRect();
    const vw = state.activeViewMode === 'relay' ? state.relayWidth : el.remoteVideo.videoWidth;
    const vh = state.activeViewMode === 'relay' ? state.relayHeight : el.remoteVideo.videoHeight;
    if (!vw || !vh || !rect.width || !rect.height) return null;

    const va = vw / vh;
    const ba = rect.width / rect.height;
    let rw = rect.width, rh = rect.height, ox = 0, oy = 0;
    if (ba > va) { rw = rect.height * va; ox = (rect.width - rw) / 2; }
    else { rh = rect.width / va; oy = (rect.height - rh) / 2; }

    const relX = (clientX - rect.left - ox) / rw;
    const relY = (clientY - rect.top - oy) / rh;
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
    return { x: relX, y: relY };
  }

  function bindRemoteInputListeners() {
    const stage = el.videoStage;
    const handlePointer = (e, type) => {
      if (state.role !== 'controller' || state.controlLocked || !state.firstFrameReceived) return;
      if (type === 'mousemove') {
        const minGap = state.activeViewMode === 'p2p' ? 8 : 16;
        const now = performance.now();
        if (now - state.lastMouseMoveAt < minGap) return;
        state.lastMouseMoveAt = now;
        const coords = getActiveNormalizedCoords(e.clientX, e.clientY);
        if (coords) sendControlPacket({ type: 'mousemove', x: coords.x, y: coords.y }, false);
        return;
      }
      e.preventDefault();
      if (type === 'mousedown') stage.focus();
      const coords = getActiveNormalizedCoords(e.clientX, e.clientY);
      if (coords) sendControlPacket({ type, x: coords.x, y: coords.y, button: e.button }, true);
    };

    for (const surface of [el.remoteVideo, el.relayCanvas]) {
      surface.addEventListener('contextmenu', (e) => e.preventDefault());
      surface.addEventListener('mousemove', (e) => handlePointer(e, 'mousemove'));
      surface.addEventListener('mousedown', (e) => handlePointer(e, 'mousedown'));
      surface.addEventListener('mouseup', (e) => handlePointer(e, 'mouseup'));
      surface.addEventListener('dblclick', (e) => handlePointer(e, 'dblclick'));
      surface.addEventListener('wheel', (e) => {
        if (state.role !== 'controller' || state.controlLocked) return;
        e.preventDefault();
        sendControlPacket({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY }, false);
      }, { passive: false });
    }

    stage.addEventListener('keydown', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      e.preventDefault();
      sendControlPacket({ type: 'keydown', code: e.code, key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey }, true);
    });
    stage.addEventListener('keyup', (e) => {
      if (state.role !== 'controller' || state.controlLocked) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      e.preventDefault();
      sendControlPacket({ type: 'keyup', code: e.code, key: e.key }, true);
    });
    window.addEventListener('blur', () => {
      if (state.role === 'controller' && state.sessionId) sendControlPacket({ type: 'release-all' }, true);
    });

    stage.addEventListener('dragover', (e) => {
      if (state.role !== 'controller') return;
      e.preventDefault();
      el.dropOverlay.classList.remove('hidden');
    });
    stage.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null || !stage.contains(e.relatedTarget)) el.dropOverlay.classList.add('hidden');
    });
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      el.dropOverlay.classList.add('hidden');
      if (state.role !== 'controller') return;
      Array.from(e.dataTransfer?.files || []).forEach(sendFile);
    });
  }

  // ===== File Transfer =====
  function renderTransferItem(tr) {
    el.transferDrawer.classList.remove('hidden');
    let item = document.getElementById(`transfer-${tr.id}`);
    if (!item) {
      item = document.createElement('div');
      item.className = 'transfer-item';
      item.id = `transfer-${tr.id}`;
      item.innerHTML = `
        <div class="transfer-item-top">
          <span class="transfer-name" title="${escapeHtml(tr.name)}">${tr.direction === 'send' ? '↑ إرسال:' : '↓ استقبال:'} ${escapeHtml(tr.name)}</span>
          <button class="link-btn transfer-action-btn" type="button"></button>
        </div>
        <div class="progress-track"><div class="progress-fill"></div></div>
        <div class="transfer-meta"><span class="transfer-progress-text">0%</span><span class="transfer-size-text" dir="ltr">0 / ${formatBytes(tr.size)}</span></div>
      `;
      item.querySelector('.transfer-action-btn').addEventListener('click', () => {
        if (tr.status === 'active') cancelTransfer(tr.id);
        else if (tr.status === 'done' && tr.savedPath) window.maRemote.showItemInFolder(tr.savedPath);
      });
      el.transferList.prepend(item);
    }
    const pct = tr.size > 0 ? Math.min(100, Math.round((tr.bytes / tr.size) * 100)) : (tr.status === 'done' ? 100 : 0);
    const fill = item.querySelector('.progress-fill');
    fill.style.width = `${pct}%`;
    fill.classList.toggle('done', tr.status === 'done');
    fill.classList.toggle('error', tr.status === 'error' || tr.status === 'canceled');
    const prog = item.querySelector('.transfer-progress-text');
    const act = item.querySelector('.transfer-action-btn');
    if (tr.status === 'done') { prog.textContent = 'اكتمل ✓'; act.textContent = tr.direction === 'receive' && tr.savedPath ? 'عرض' : ''; }
    else if (tr.status === 'canceled') { prog.textContent = 'ملغى'; act.textContent = ''; }
    else if (tr.status === 'error') { prog.textContent = tr.error || 'خطأ'; act.textContent = ''; }
    else { prog.textContent = `${pct}% · ${formatBytes(tr.bytes / Math.max(0.1, (Date.now() - tr.startedAt) / 1000))}/s`; act.textContent = 'إلغاء'; }
    item.querySelector('.transfer-size-text').textContent = `${formatBytes(tr.bytes)} / ${formatBytes(tr.size)}`;
  }

  function cancelTransfer(id) {
    const t = state.transfers.get(id);
    if (!t) return;
    t.status = 'canceled';
    renderTransferItem(t);
    if (t.direction === 'send') state.outgoingCancelFlags.add(id);
    else window.maRemote.fileSaveCancel({ transferId: id, deletePartial: true });
    if (state.dcFile && state.dcFile.readyState === 'open') state.dcFile.send(JSON.stringify({ type: 'file-cancel', transferId: id }));
    else if (state.socket && state.sessionId) state.socket.emit('file-relay-cancel', { sessionId: state.sessionId, sessionToken: state.sessionToken, transferId: id });
  }

  function waitDrain(ch) {
    return new Promise((res) => {
      if (!ch || ch.readyState !== 'open' || ch.bufferedAmount <= DC_HIGH_WATERMARK) return res();
      const fn = () => { ch.removeEventListener('bufferedamountlow', fn); res(); };
      ch.addEventListener('bufferedamountlow', fn);
    });
  }

  async function sendFile(file) {
    if (!state.sessionId) { showToast('يجب الاتصال بجهاز أولاً.', 'warning'); return; }
    const useDc = state.dcFile && state.dcFile.readyState === 'open';
    const transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tr = { id: transferId, name: file.name, size: file.size, bytes: 0, direction: 'send', status: 'active', startedAt: Date.now() };
    state.transfers.set(transferId, tr);
    renderTransferItem(tr);

    const meta = { type: 'file-meta', transferId, name: file.name, size: file.size };
    if (useDc) state.dcFile.send(JSON.stringify(meta));
    else state.socket.emit('file-relay-meta', { sessionId: state.sessionId, sessionToken: state.sessionToken, ...meta });

    let offset = 0;
    let lastUi = 0;
    while (offset < file.size) {
      if (state.outgoingCancelFlags.has(transferId) || !state.sessionId) { state.outgoingCancelFlags.delete(transferId); return; }
      const buf = await file.slice(offset, offset + FILE_CHUNK_SIZE).arrayBuffer();
      if (useDc && state.dcFile.readyState === 'open') { await waitDrain(state.dcFile); state.dcFile.send(packFileChunk(transferId, buf)); }
      else if (state.socket && state.serverConnected) { state.socket.emit('file-relay-chunk', { sessionId: state.sessionId, sessionToken: state.sessionToken, transferId, chunk: buf }); await new Promise((r) => setTimeout(r, 4)); }
      else { tr.status = 'error'; tr.error = 'انقطع الاتصال'; renderTransferItem(tr); return; }
      offset += buf.byteLength; tr.bytes = offset;
      const now = performance.now();
      if (now - lastUi > 80 || offset >= file.size) { lastUi = now; renderTransferItem(tr); }
    }
    if (useDc && state.dcFile.readyState === 'open') state.dcFile.send(JSON.stringify({ type: 'file-complete', transferId }));
    else state.socket.emit('file-relay-complete', { sessionId: state.sessionId, sessionToken: state.sessionToken, transferId });
    tr.status = 'done'; renderTransferItem(tr);
    showToast(`تم إرسال الملف: ${file.name}`, 'success');
  }

  async function handleIncomingFileMeta(meta) {
    const tr = { id: meta.transferId, name: meta.name, size: Number(meta.size) || 0, bytes: 0, direction: 'receive', status: 'active', startedAt: Date.now(), readyToWrite: false, completedPending: false, pendingChunks: [], writingChain: Promise.resolve(), savedPath: null };
    state.transfers.set(meta.transferId, tr);
    renderTransferItem(tr);
    const res = await window.maRemote.fileSaveStart({ transferId: meta.transferId, fileName: meta.name, fileSize: meta.size, useAutoSave: state.autoSaveToFolder });
    if (res.canceled) { cancelTransfer(meta.transferId); return; }
    tr.savedPath = res.filePath; tr.readyToWrite = true;
    while (tr.pendingChunks.length) enqueueChunkWrite(tr, tr.pendingChunks.shift());
    if (tr.completedPending) finalizeIncomingFile(tr);
  }
  function enqueueChunkWrite(tr, chunk) {
    tr.writingChain = tr.writingChain.then(async () => {
      if (tr.status !== 'active') return;
      const res = await window.maRemote.fileSaveChunk({ transferId: tr.id, chunk });
      if (!res.ok) { tr.status = 'error'; tr.error = res.error; renderTransferItem(tr); return; }
      tr.bytes = res.bytesWritten; renderTransferItem(tr);
    });
  }
  function handleIncomingFileChunk(id, u8) {
    const tr = state.transfers.get(id);
    if (!tr || tr.status !== 'active') return;
    if (!tr.readyToWrite) { tr.pendingChunks.push(u8); tr.bytes += u8.byteLength; renderTransferItem(tr); return; }
    enqueueChunkWrite(tr, u8);
  }
  function handleIncomingFileComplete(id) {
    const tr = state.transfers.get(id);
    if (!tr) return;
    if (!tr.readyToWrite) { tr.completedPending = true; return; }
    finalizeIncomingFile(tr);
  }
  async function finalizeIncomingFile(tr) {
    await tr.writingChain;
    if (tr.status !== 'active') return;
    const res = await window.maRemote.fileSaveFinish({ transferId: tr.id });
    if (res.ok) { tr.status = 'done'; tr.bytes = res.bytesWritten; tr.savedPath = res.filePath; renderTransferItem(tr); showToast(`تم حفظ الملف: ${tr.name}`, 'success'); }
    else { tr.status = 'error'; tr.error = res.error; renderTransferItem(tr); }
  }
  function handleIncomingFileCancel(id) {
    const tr = state.transfers.get(id);
    if (!tr) return;
    if (tr.direction === 'send') state.outgoingCancelFlags.add(id);
    else window.maRemote.fileSaveCancel({ transferId: id, deletePartial: true });
    tr.status = 'canceled'; renderTransferItem(tr);
  }

  // ===== Session Lifecycle =====
  function enterControllerView() {
    el.sessionPeerId.textContent = formatDeviceId(state.peerId);
    el.tabSessionLabel.textContent = formatDeviceId(state.peerId);
    el.tabSession.classList.remove('hidden');
    el.tabHome.classList.remove('active');
    el.tabSession.classList.add('active');
    el.latencyBadge.textContent = '-- ms';
    el.fpsBadge.textContent = '-- fps';
    el.sessionQualitySelect.value = state.quality;
    el.connectStageTitle.textContent = 'جارٍ إنشاء الاتصال السريع...';
    el.connectStageNote.classList.add('hidden');
    el.stepP2P.className = 'active';
    el.stepP2P.textContent = '● جارٍ التفاوض عبر WebRTC P2P';
    el.stepStream.className = '';
    el.stepStream.textContent = '○ انتظار أول إطار من الشاشة...';
    el.videoWaitingOverlay.classList.remove('hidden');
    el.relayCanvas.classList.add('hidden');
    el.remoteVideo.classList.remove('hidden');
    el.sessionView.classList.remove('hidden');
    updateLockUI();
    updateTransportUI();
    el.videoStage.focus();
  }

  async function toggleControlLock() {
    if (!state.sessionId) return;
    state.controlLocked = !state.controlLocked;
    if (state.role === 'host') await window.maRemote.setControlLocked(state.controlLocked);
    sendControlPacket({ type: 'lock-status', locked: state.controlLocked }, true);
    updateLockUI();
  }

  function requestEndSession() {
    if (state.socket && state.sessionId) {
      state.socket.emit('end-session', { sessionId: state.sessionId, sessionToken: state.sessionToken, reason: 'ended-by-user' });
    }
    cleanupSessionState();
    showToast('تم إنهاء الجلسة.', 'info');
  }

  function cleanupSessionState() {
    clearRelayFallbackTimer();
    stopPingAndFpsMonitor();
    stopHostRelayStream();
    if (state.role === 'host') window.maRemote.setSessionAuthorized(false, null);
    if (state.localStream) { state.localStream.getTracks().forEach((t) => t.stop()); state.localStream = null; }
    if (state.dcControlReliable) { try { state.dcControlReliable.close(); } catch (_) {} state.dcControlReliable = null; }
    if (state.dcControlFast) { try { state.dcControlFast.close(); } catch (_) {} state.dcControlFast = null; }
    if (state.dcFile) { try { state.dcFile.close(); } catch (_) {} state.dcFile = null; }
    if (state.pc) { try { state.pc.close(); } catch (_) {} state.pc = null; }

    state.role = state.sessionId = state.sessionToken = state.peerId = state.hostPrepPromise = null;
    state.controlLocked = state.firstFrameReceived = state.remoteDescSet = false;
    state.activeViewMode = 'connecting';
    state.pendingIceCandidates = [];
    state.outgoingCancelFlags.clear();

    el.remoteVideo.srcObject = null;
    el.sessionView.classList.add('hidden');
    el.quickActionsMenu.classList.add('hidden');
    state.pendingIncoming = null;
    el.consentModal.classList.add('hidden');
    el.hostActiveBanner.classList.add('hidden');
    el.tabSession.classList.add('hidden');
    el.tabSession.classList.remove('active');
    el.tabHome.classList.add('active');
    el.lockedOverlay.classList.add('hidden');
    el.dropOverlay.classList.add('hidden');
    updateLockUI();
  }

  // ===== UI Events =====
  function bindUIEvents() {
    el.tabHome.addEventListener('click', () => {
      if (!el.sessionView.classList.contains('hidden')) {
        el.sessionView.classList.add('hidden');
        el.tabSession.classList.remove('active');
        el.tabHome.classList.add('active');
      }
    });
    el.tabSession.addEventListener('click', (e) => {
      if (e.target === el.tabSessionClose) return;
      if (state.sessionId && state.role === 'controller') {
        el.sessionView.classList.remove('hidden');
        el.tabHome.classList.remove('active');
        el.tabSession.classList.add('active');
        el.videoStage.focus();
      }
    });
    el.tabSessionClose.addEventListener('click', (e) => { e.stopPropagation(); requestEndSession(); });

    el.btnCopyId.addEventListener('click', async () => {
      if (!state.deviceId) return;
      await window.maRemote.copyText(state.deviceId);
      showToast('تم نسخ معرّف الجهاز.', 'success', 1800);
    });
    el.btnTogglePassword.addEventListener('click', () => { state.passwordVisible = !state.passwordVisible; renderLocalCredentials(); });
    el.btnCopyPassword.addEventListener('click', async () => {
      await window.maRemote.copyText(state.password);
      showToast('تم نسخ كلمة المرور.', 'success', 1800);
    });
    el.btnRegeneratePassword.addEventListener('click', async () => {
      const next = await window.maRemote.regeneratePassword();
      state.password = next; state.passwordVisible = true; renderLocalCredentials();
      if (state.socket && state.serverConnected) state.socket.emit('update-password', { password: next });
      showToast('تم تجديد كلمة المرور.', 'success', 2000);
    });

    el.btnToggleRemotePass.addEventListener('click', () => {
      el.remotePasswordInput.type = el.remotePasswordInput.type === 'password' ? 'text' : 'password';
    });
    el.remoteIdInput.addEventListener('input', () => {
      clearConnectError();
      el.remoteIdInput.value = formatDeviceId(el.remoteIdInput.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12));
    });
    el.remotePasswordInput.addEventListener('input', () => {
      clearConnectError();
      el.remotePasswordInput.value = el.remotePasswordInput.value.replace(/\D/g, '').slice(0, 6);
    });
    el.qualitySelect.addEventListener('change', () => { state.quality = el.qualitySelect.value; });
    el.sessionQualitySelect.addEventListener('change', () => {
      state.quality = el.sessionQualitySelect.value;
      el.qualitySelect.value = state.quality;
      state.socket?.emit('stream-quality', { sessionId: state.sessionId, sessionToken: state.sessionToken, quality: state.quality });
      showToast(`تم تغيير الجودة: ${el.sessionQualitySelect.selectedOptions[0].textContent}`, 'info', 1800);
    });

    el.connectForm.addEventListener('submit', (e) => {
      e.preventDefault();
      clearConnectError();
      if (!state.serverConnected || !state.socket) {
        showConnectError('غير متصل بالسيرفر حالياً. تحقق من الإنترنت أو إعدادات السيرفر.');
        return;
      }
      const targetId = el.remoteIdInput.value.replace(/\s+/g, '').trim();
      const password = el.remotePasswordInput.value.trim();
      if (targetId.length < 6) { showConnectError('يرجى إدخال معرّف جهاز بعيد صحيح.'); return; }
      if (!/^\d{6}$/.test(password)) { showConnectError('كلمة المرور يجب أن تتكون من 6 أرقام.'); return; }
      setConnectingUI(true);
      state.socket.emit('connect-request', { targetId, password, quality: state.quality });
    });

    el.btnForceRelay.addEventListener('click', requestFastRelay);
    el.btnToggleLock.addEventListener('click', toggleControlLock);
    el.btnHostToggleLock.addEventListener('click', toggleControlLock);
    el.btnEndSession.addEventListener('click', requestEndSession);
    el.btnHostEndSession.addEventListener('click', requestEndSession);
    el.btnFullscreen.addEventListener('click', () => window.maRemote.toggleFullscreen());
    window.maRemote.onFullscreenChanged((fs) => { el.fullscreenLabel.textContent = fs ? '⛶ إنهاء' : '⛶ ملء'; });

    el.btnQuickActions.addEventListener('click', () => el.quickActionsMenu.classList.toggle('hidden'));
    el.quickActionsMenu.querySelectorAll('button[data-combo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        el.quickActionsMenu.classList.add('hidden');
        const map = {
          'alt-tab': ['AltLeft', 'Tab'],
          'win-d': ['MetaLeft', 'KeyD'],
          'task-mgr': ['ControlLeft', 'ShiftLeft', 'Escape'],
          copy: ['ControlLeft', 'KeyC'],
          paste: ['ControlLeft', 'KeyV'],
          win: ['MetaLeft']
        };
        if (map[btn.dataset.combo]) sendKeyCombo(map[btn.dataset.combo]);
      });
    });
    el.btnSendTextPrompt.addEventListener('click', () => {
      el.quickActionsMenu.classList.add('hidden');
      const txt = window.prompt('أدخل النص لإرساله إلى الجهاز البعيد:');
      if (txt) sendControlPacket({ type: 'type', text: txt }, true);
    });

    const triggerPickFile = () => { el.hiddenFileInput.value = ''; el.hiddenFileInput.click(); };
    el.btnSendFile.addEventListener('click', triggerPickFile);
    el.btnHostSendFile.addEventListener('click', triggerPickFile);
    el.hiddenFileInput.addEventListener('change', () => Array.from(el.hiddenFileInput.files || []).forEach(sendFile));

    const pickSaveFolder = async () => {
      const res = await window.maRemote.selectSaveFolder();
      if (!res.canceled && res.folderPath) { state.saveFolder = res.folderPath; renderLocalCredentials(); showToast('تم تحديث مجلد الحفظ.', 'success', 2000); }
    };
    el.btnSelectFolderDashboard.addEventListener('click', pickSaveFolder);
    el.btnSelectFolderSession.addEventListener('click', pickSaveFolder);
    el.btnOpenSaveFolder.addEventListener('click', () => window.maRemote.openSaveFolder(state.saveFolder));
    el.btnCloseTransferDrawer.addEventListener('click', () => el.transferDrawer.classList.add('hidden'));

    // Settings
    el.btnOpenSettings.addEventListener('click', () => {
      el.serverUrlInput.value = state.serverUrl;
      el.autoSaveCheckbox.checked = state.autoSaveToFolder;
      updateLocalServerUI();
      el.settingsModal.classList.remove('hidden');
    });
    el.btnCloseSettings.addEventListener('click', () => el.settingsModal.classList.add('hidden'));
    el.btnUseCloudServer.addEventListener('click', () => { el.serverUrlInput.value = CLOUD_SERVER_URL; });
    el.btnUseLocalUrl.addEventListener('click', () => { el.serverUrlInput.value = 'http://localhost:3000'; });
    el.btnSaveSettings.addEventListener('click', async () => {
      const nextUrl = el.serverUrlInput.value.trim().replace(/\/+$/, '');
      if (!nextUrl) return;
      state.serverUrl = nextUrl;
      state.autoSaveToFolder = el.autoSaveCheckbox.checked;
      await window.maRemote.saveSettings({ serverUrl: state.serverUrl, autoSaveToFolder: state.autoSaveToFolder });
      el.settingsModal.classList.add('hidden');
      renderLocalCredentials();
      connectSignalingServer();
      showToast('تم حفظ الإعدادات وإعادة الاتصال.', 'success');
    });

    const toggleLocalServer = async () => {
      if (state.localServerRunning) {
        await window.maRemote.stopLocalServer();
        state.localServerRunning = false;
        updateLocalServerUI();
      } else {
        const res = await window.maRemote.startLocalServer(3000);
        if (res.ok) {
          state.localServerRunning = true; state.localServerPort = res.port; state.serverUrl = res.url;
          el.serverUrlInput.value = res.url;
          await window.maRemote.saveSettings({ serverUrl: res.url });
          updateLocalServerUI(); renderLocalCredentials(); await renderMobileUrls(); connectSignalingServer();
          showToast(`تم تشغيل السيرفر المحلي على ${res.port}`, 'success');
        } else showToast(res.error || 'تعذر تشغيل السيرفر المحلي', 'error');
      }
    };
    el.btnToggleLocalServer.addEventListener('click', toggleLocalServer);
    el.btnMobileStartServer.addEventListener('click', toggleLocalServer);

    el.btnOpenMobileModal.addEventListener('click', async () => {
      updateLocalServerUI();
      await renderMobileUrls();
      el.mobileModal.classList.remove('hidden');
    });
    el.btnCloseMobileModal.addEventListener('click', () => el.mobileModal.classList.add('hidden'));
    el.btnDoneMobileModal.addEventListener('click', () => el.mobileModal.classList.add('hidden'));

    // Trust / Consent Modal buttons (Host side)
    el.btnConsentAccept.addEventListener('click', async () => {
      const inc = state.pendingIncoming;
      if (!inc) return;
      state.pendingIncoming = null;
      el.consentModal.classList.add('hidden');

      await window.maRemote.setSessionAuthorized(true, inc.sessionToken);
      await window.maRemote.setControlLocked(false);
      el.hostPeerIdDisplay.textContent = formatDeviceId(inc.fromId);
      el.hostActiveBanner.classList.remove('hidden');
      updateLockUI();
      updateTransportUI();

      // Prepare screen capture FIRST, then emit accept-session so caller receives frames immediately!
      state.hostPrepPromise = prepareHostWebRTC();
      await state.hostPrepPromise;
      state.socket?.emit('accept-session', {
        sessionId: inc.sessionId,
        sessionToken: inc.sessionToken,
        capabilities: { screen: true, control: true, files: true }
      });
      showToast(`وافقت على الاتصال من ${formatDeviceId(inc.fromId)}`, 'success');
    });

    el.btnConsentReject.addEventListener('click', () => {
      const inc = state.pendingIncoming;
      state.pendingIncoming = null;
      el.consentModal.classList.add('hidden');
      if (inc && state.socket) {
        state.socket.emit('reject-session', {
          sessionId: inc.sessionId,
          sessionToken: inc.sessionToken,
          reason: 'user-rejected',
          message: 'رفض الطرف الآخر طلب الاتصال ومشاركة الشاشة.'
        });
      }
      cleanupSessionState();
      showToast('تم رفض طلب الاتصال.', 'info');
    });

    window.addEventListener('beforeunload', cleanupSessionState);
  }

  async function init() {
    const info = await window.maRemote.getInitInfo();
    state.installId = info.installId;
    state.deviceId = info.deviceId;
    state.deviceSecret = info.deviceSecret;
    state.password = info.password;
    state.serverUrl = info.serverUrl || CLOUD_SERVER_URL;
    state.saveFolder = info.saveFolder;
    state.autoSaveToFolder = info.autoSaveToFolder;
    state.nutAvailable = info.nutAvailable;
    state.localServerRunning = info.localServerRunning;
    state.localServerPort = info.localServerPort;
    state.version = info.version;

    el.appVersionText.textContent = info.version;
    el.nutStatusText.textContent = info.nutAvailable
      ? 'محرك التحكم الأصلي (nut.js) مفعّل وجاهز'
      : 'تنبيه: nut.js غير متاح على هذه البيئة';

    renderLocalCredentials();
    renderRecentIds();
    updateLocalServerUI();
    bindUIEvents();
    bindRemoteInputListeners();
    connectSignalingServer();
  }

  init().catch((err) => {
    console.error('[MA Remote] Init error:', err);
    showToast('حدث خطأ أثناء تهيئة التطبيق.', 'error');
  });
})();
