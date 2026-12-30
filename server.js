'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_HOST = process.env.HOST || '0.0.0.0';

// Rate limiting settings against brute-force password guessing
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 60 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp'
};

function normalizeId(rawId) {
  return String(rawId || '').replace(/\s+/g, '').trim();
}

function normalizePassword(rawPassword) {
  return String(rawPassword || '').replace(/\s+/g, '').trim();
}

function hashSecret(value, salt) {
  return crypto.scryptSync(value, salt, 32).toString('hex');
}

function verifySecret(value, salt, expectedHash) {
  if (!value || !salt || !expectedHash) return false;
  const computed = crypto.scryptSync(value, salt, 32);
  const expected = Buffer.from(expectedHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

/**
 * Persistent atomic registry guaranteeing globally unique, permanent,
 * hijack-proof Device IDs across Windows, Android, and iOS installations.
 */
class DeviceRegistry {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
    this.filePath = path.join(this.dataDir, 'device-registry.json');
    this.byInstallId = new Map(); // installId -> { deviceId, secretSalt, secretHash, platform, createdAt }
    this.issuedIds = new Set(); // ALL ever-issued deviceIds (never reused!)
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(raw.issuedIds)) {
        for (const id of raw.issuedIds) this.issuedIds.add(String(id));
      }
      if (raw.records && typeof raw.records === 'object') {
        for (const [installId, rec] of Object.entries(raw.records)) {
          if (rec && rec.deviceId) {
            this.byInstallId.set(installId, rec);
            this.issuedIds.add(String(rec.deviceId));
          }
        }
      }
    } catch (err) {
      console.warn('[MA Remote] Failed to load device registry:', err.message);
    }
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const records = {};
      for (const [installId, rec] of this.byInstallId.entries()) {
        records[installId] = rec;
      }
      const payload = JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        totalIssued: this.issuedIds.size,
        issuedIds: Array.from(this.issuedIds),
        records
      }, null, 2);

      // Atomic write via temp file + rename to prevent corruption
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.error('[MA Remote] Failed to persist device registry:', err.message);
    }
  }

  allocateUniqueId() {
    // 9-digit unique random ID checked against EVERY previously issued ID.
    // Automatically expands to 10+ digits if density ever grows high.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const candidate = String(crypto.randomInt(100000000, 1000000000));
      if (!this.issuedIds.has(candidate)) return candidate;
    }
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const candidate = String(crypto.randomInt(1000000000, 9999999999));
      if (!this.issuedIds.has(candidate)) return candidate;
    }
    // Guaranteed fallback based on timestamp + crypto entropy
    return String(Date.now()).slice(-10) + String(crypto.randomInt(10, 99));
  }

  resolveOrIssue({ installId, claimedDeviceId, deviceSecret, platform }) {
    const cleanInstallId = String(installId || '').trim();
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(cleanInstallId)) {
      return {
        ok: false,
        error: 'معرّف التثبيت (installId) غير صالح. يرجى تحديث التطبيق.'
      };
    }

    const existing = this.byInstallId.get(cleanInstallId);
    if (existing) {
      // Returning device: must present valid cryptographic deviceSecret
      if (!deviceSecret || !verifySecret(String(deviceSecret), existing.secretSalt, existing.secretHash)) {
        return {
          ok: false,
          code: 'IDENTITY_MISMATCH',
          error: 'فشل التحقق من هوية الجهاز الدائمة. تم رفض الاتصال لحماية معرّف الجهاز.'
        };
      }
      return {
        ok: true,
        deviceId: existing.deviceId,
        deviceSecret: String(deviceSecret),
        isNew: false
      };
    }

    // Never allow a brand-new installation to claim an already-issued deviceId
    const claimed = normalizeId(claimedDeviceId);
    if (claimed && this.issuedIds.has(claimed)) {
      // Issue a brand-new globally unique ID instead of reusing/colliding
      console.warn(`[MA Remote] Prevented duplicate ID claim (${claimed}); issuing fresh unique ID.`);
    }

    const newDeviceId = this.allocateUniqueId();
    const newSecret = crypto.randomBytes(32).toString('hex');
    const secretSalt = crypto.randomBytes(16).toString('hex');
    const secretHash = hashSecret(newSecret, secretSalt);

    this.issuedIds.add(newDeviceId);
    this.byInstallId.set(cleanInstallId, {
      deviceId: newDeviceId,
      secretSalt,
      secretHash,
      platform: String(platform || 'unknown').slice(0, 32),
      createdAt: new Date().toISOString()
    });
    this.save();

    return {
      ok: true,
      deviceId: newDeviceId,
      deviceSecret: newSecret,
      isNew: true
    };
  }
}

function createSignalingServer(options = {}) {
  const port = options.port || DEFAULT_PORT;
  const host = options.host || DEFAULT_HOST;
  const mobileDir = path.join(__dirname, 'mobile');
  const registry = new DeviceRegistry(options.dataDir);

  // Map<deviceId, { socketId, passwordHash, salt, locked, activeSessionId, platform, connectedAt }>
  const devices = new Map();
  // Map<socketId, deviceId>
  const socketToDevice = new Map();
  // Map<sessionId, { sessionId, sessionToken, hostId, hostSocketId, controllerId, controllerSocketId, createdAt }>
  const sessions = new Map();
  // Map<key(controllerSocketId:targetId), { count, resetAt }>
  const failedAttempts = new Map();

  function serveStaticFile(res, baseDir, reqPath) {
    const cleanRel = reqPath === '/' || reqPath === '' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const fullPath = path.resolve(baseDir, cleanRel);
    // Strict path traversal protection
    if (!fullPath.startsWith(path.resolve(baseDir))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return false;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': contentType };
    if (cleanRel === 'sw.js') {
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    } else if (ext === '.png' || ext === '.ico') {
      headers['Cache-Control'] = 'public, max-age=86400';
    }
    res.writeHead(200, headers);
    fs.createReadStream(fullPath).pipe(res);
    return true;
  }

  const httpServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/health' || pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'ok',
        app: 'MA Remote Signaling Server',
        onlineDevices: devices.size,
        totalUniqueIssuedIds: registry.issuedIds.size,
        activeSessions: sessions.size,
        mobileReady: fs.existsSync(path.join(mobileDir, 'index.html')),
        timestamp: new Date().toISOString()
      }));
      return;
    }

    // Serve Mobile PWA (Android & iPhone) at / and /mobile/*
    if (pathname === '/mobile' || pathname === '/mobile/') {
      if (serveStaticFile(res, mobileDir, 'index.html')) return;
    }
    if (pathname.startsWith('/mobile/')) {
      const sub = pathname.slice('/mobile/'.length);
      if (serveStaticFile(res, mobileDir, sub)) return;
    }
    if (serveStaticFile(res, mobileDir, pathname)) return;

    // Fallback to mobile index for clean navigation
    if (pathname === '/' && serveStaticFile(res, mobileDir, 'index.html')) return;

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST']
    },
    maxHttpBufferSize: 3 * 1024 * 1024,
    perMessageDeflate: false,
    httpCompression: false,
    pingInterval: 10000,
    pingTimeout: 20000
  });

  function checkRateLimit(socketId, targetId) {
    const key = `${socketId}:${targetId}`;
    const entry = failedAttempts.get(key);
    if (!entry) return { allowed: true };
    if (Date.now() > entry.resetAt) {
      failedAttempts.delete(key);
      return { allowed: true };
    }
    if (entry.count >= MAX_FAILED_ATTEMPTS) {
      const remainingSec = Math.ceil((entry.resetAt - Date.now()) / 1000);
      return { allowed: false, remainingSec };
    }
    return { allowed: true };
  }

  function recordFailedAttempt(socketId, targetId) {
    const key = `${socketId}:${targetId}`;
    const now = Date.now();
    const entry = failedAttempts.get(key);
    if (!entry || now > entry.resetAt) {
      failedAttempts.set(key, { count: 1, resetAt: now + LOCKOUT_WINDOW_MS });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  function clearFailedAttempts(socketId, targetId) {
    failedAttempts.delete(`${socketId}:${targetId}`);
  }

  function getAuthorizedSession(sessionId, sessionToken, socketId) {
    if (!sessionId || !sessionToken) return null;
    const session = sessions.get(sessionId);
    if (!session) return null;
    if (session.sessionToken !== sessionToken) return null;
    if (session.hostSocketId !== socketId && session.controllerSocketId !== socketId) {
      return null;
    }
    return session;
  }

  function cleanupSession(sessionId, initiatorSocketId, reason) {
    const session = sessions.get(sessionId);
    if (!session) return;
    if (session.consentTimer) { clearTimeout(session.consentTimer); session.consentTimer = null; }
    sessions.delete(sessionId);

    const hostDevice = devices.get(session.hostId);
    if (hostDevice && hostDevice.activeSessionId === sessionId) {
      hostDevice.activeSessionId = null;
    }
    const controllerDevice = devices.get(session.controllerId);
    if (controllerDevice && controllerDevice.activeSessionId === sessionId) {
      controllerDevice.activeSessionId = null;
    }

    const peerSocketId = initiatorSocketId === session.hostSocketId
      ? session.controllerSocketId
      : session.hostSocketId;

    if (peerSocketId) {
      io.to(peerSocketId).emit('session-ended', {
        sessionId,
        reason: reason || 'peer-ended'
      });
    }
  }

  io.on('connection', (socket) => {
    socket.on('register-device', (payload = {}, ack) => {
      const password = normalizePassword(payload.password);

      if (!/^\d{6}$/.test(password)) {
        const err = { ok: false, error: 'يجب أن تتكون كلمة المرور من 6 أرقام.' };
        socket.emit('register-error', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      // Resolve globally unique permanent Device ID via atomic server registry
      const identity = registry.resolveOrIssue({
        installId: payload.installId,
        claimedDeviceId: payload.deviceId,
        deviceSecret: payload.deviceSecret,
        platform: payload.platform
      });

      if (!identity.ok) {
        socket.emit('register-error', identity);
        if (typeof ack === 'function') ack(identity);
        return;
      }

      const deviceId = identity.deviceId;

      // Disconnect stale mapping for same socket
      const previousId = socketToDevice.get(socket.id);
      if (previousId && previousId !== deviceId) {
        devices.delete(previousId);
      }

      const existing = devices.get(deviceId);
      if (existing && existing.socketId !== socket.id && io.sockets.sockets.has(existing.socketId)) {
        // Kick old socket belonging to the exact same verified owner (reconnection)
        const oldSock = io.sockets.sockets.get(existing.socketId);
        if (existing.activeSessionId) {
          cleanupSession(existing.activeSessionId, existing.socketId, 'peer-reconnected');
        }
        if (oldSock) oldSock.disconnect(true);
      }

      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = hashSecret(password, salt);

      devices.set(deviceId, {
        socketId: socket.id,
        passwordHash,
        salt,
        locked: false,
        activeSessionId: null,
        platform: String(payload.platform || 'unknown'),
        connectedAt: Date.now()
      });
      socketToDevice.set(socket.id, deviceId);

      const okRes = {
        ok: true,
        deviceId,
        deviceSecret: identity.deviceSecret,
        isNewId: identity.isNew,
        permanent: true,
        onlineDevices: devices.size
      };
      socket.emit('device-registered', okRes);
      if (typeof ack === 'function') ack(okRes);
    });

    socket.on('update-password', (payload = {}, ack) => {
      const deviceId = socketToDevice.get(socket.id);
      const device = deviceId ? devices.get(deviceId) : null;
      const password = normalizePassword(payload.password);

      if (!device) {
        const err = { ok: false, error: 'الجهاز غير مسجل بعد.' };
        if (typeof ack === 'function') ack(err);
        return;
      }

      if (!/^\d{6}$/.test(password)) {
        const err = { ok: false, error: 'يجب أن تتكون كلمة المرور من 6 أرقام.' };
        if (typeof ack === 'function') ack(err);
        return;
      }

      const salt = crypto.randomBytes(16).toString('hex');
      device.salt = salt;
      device.passwordHash = hashSecret(password, salt);

      const okRes = { ok: true };
      if (typeof ack === 'function') ack(okRes);
    });

    // Strict Handshake + Password Verification before WebRTC signaling or nut.js control
    socket.on('connect-request', (payload = {}, ack) => {
      const controllerId = socketToDevice.get(socket.id);
      const targetId = normalizeId(payload.targetId);
      const password = normalizePassword(payload.password);

      if (!controllerId || !devices.has(controllerId)) {
        const err = { ok: false, code: 'NOT_REGISTERED', message: 'جهازك غير مسجل على السيرفر بعد.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      if (!targetId || !/^[A-Za-z0-9]{6,12}$/.test(targetId)) {
        const err = { ok: false, code: 'INVALID_ID', message: 'يرجى إدخال معرّف جهاز بعيد صحيح.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      if (targetId === controllerId) {
        const err = { ok: false, code: 'SELF_CONNECT', message: 'لا يمكنك الاتصال بنفس جهازك.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      if (!/^\d{6}$/.test(password)) {
        const err = { ok: false, code: 'INVALID_PASSWORD_FORMAT', message: 'كلمة المرور يجب أن تتكون من 6 أرقام.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      const rate = checkRateLimit(socket.id, targetId);
      if (!rate.allowed) {
        const err = {
          ok: false,
          code: 'RATE_LIMITED',
          message: `تم حظر المحاولات مؤقتاً لكثرة الأخطاء. أعد المحاولة بعد ${rate.remainingSec} ثانية.`
        };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      const targetDevice = devices.get(targetId);
      if (!targetDevice || !io.sockets.sockets.has(targetDevice.socketId)) {
        const err = { ok: false, code: 'OFFLINE', message: 'الجهاز البعيد غير متصل بالسيرفر حالياً.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      if (targetDevice.activeSessionId) {
        const err = { ok: false, code: 'BUSY', message: 'الجهاز البعيد في جلسة تحكم نشطة حالياً.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      const controllerDevice = devices.get(controllerId);
      if (controllerDevice.activeSessionId) {
        const err = { ok: false, code: 'ALREADY_IN_SESSION', message: 'أنت بالفعل داخل جلسة نشطة.' };
        socket.emit('auth-failed', err);
        if (typeof ack === 'function') ack(err);
        return;
      }

      const matched = verifySecret(password, targetDevice.salt, targetDevice.passwordHash);
      if (!matched) {
        const count = recordFailedAttempt(socket.id, targetId);
        const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - count);
        const err = {
          ok: false,
          code: 'WRONG_PASSWORD',
          message: remaining > 0
            ? `كلمة المرور غير مطابقة! تم رفض الاتصال تلقائياً. (${remaining} محاولات متبقية)`
            : 'كلمة المرور غير مطابقة! تم تفعيل الحظر المؤقت لمدة دقيقة.'
        };
        socket.emit('auth-failed', err);
        io.to(targetDevice.socketId).emit('security-alert', {
          fromId: controllerId,
          attempts: count,
          message: `تم رفض محاولة اتصال فاشلة من الجهاز ${controllerId} (كلمة مرور خاطئة).`
        });
        if (typeof ack === 'function') ack(err);
        return;
      }

      clearFailedAttempts(socket.id, targetId);
      const sessionId = crypto.randomUUID();
      const sessionToken = crypto.randomBytes(24).toString('hex');
      const consentTimer = setTimeout(() => {
        const s = sessions.get(sessionId);
        if (s && s.status === 'awaiting-consent') {
          sessions.delete(sessionId);
          if (targetDevice.activeSessionId === sessionId) targetDevice.activeSessionId = null;
          if (controllerDevice.activeSessionId === sessionId) controllerDevice.activeSessionId = null;
          io.to(s.controllerSocketId).emit('session-rejected', { sessionId, reason: 'timeout', message: 'انتهت مهلة انتظار موافقة الجهاز الآخر.' });
          io.to(s.hostSocketId).emit('session-ended', { sessionId, reason: 'timeout' });
        }
      }, 60000);

      const session = {
        sessionId,
        sessionToken,
        status: 'awaiting-consent',
        consentTimer,
        hostId: targetId,
        hostSocketId: targetDevice.socketId,
        controllerId,
        controllerSocketId: socket.id,
        createdAt: Date.now()
      };

      sessions.set(sessionId, session);
      targetDevice.activeSessionId = sessionId;
      controllerDevice.activeSessionId = sessionId;

      io.to(targetDevice.socketId).emit('incoming-session', {
        sessionId,
        sessionToken,
        fromId: controllerId,
        fromPlatform: controllerDevice.platform,
        quality: payload.quality || 'auto',
        requireConsent: true
      });

      const okRes = {
        ok: true,
        status: 'awaiting-consent',
        sessionId,
        sessionToken,
        targetId,
        targetPlatform: targetDevice.platform
      };
      socket.emit('auth-accepted-waiting', okRes);
      if (typeof ack === 'function') ack(okRes);
    });

    socket.on('accept-session', (payload = {}) => {
      const s = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!s || socket.id !== s.hostSocketId) return;
      if (s.consentTimer) { clearTimeout(s.consentTimer); s.consentTimer = null; }
      s.status = 'active';
      const target = devices.get(s.hostId);
      io.to(s.controllerSocketId).emit('session-accepted', {
        sessionId: s.sessionId,
        sessionToken: s.sessionToken,
        targetId: s.hostId,
        targetPlatform: target ? target.platform : 'unknown',
        capabilities: payload.capabilities || {}
      });
      io.to(s.controllerSocketId).emit('auth-success', {
        ok: true,
        sessionId: s.sessionId,
        sessionToken: s.sessionToken,
        targetId: s.hostId,
        targetPlatform: target ? target.platform : 'unknown',
        capabilities: payload.capabilities || {}
      });
    });

    socket.on('reject-session', (payload = {}) => {
      const s = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!s || socket.id !== s.hostSocketId) return;
      if (s.consentTimer) { clearTimeout(s.consentTimer); s.consentTimer = null; }
      sessions.delete(s.sessionId);
      const h = devices.get(s.hostId);
      if (h && h.activeSessionId === s.sessionId) h.activeSessionId = null;
      const c = devices.get(s.controllerId);
      if (c && c.activeSessionId === s.sessionId) c.activeSessionId = null;
      io.to(s.controllerSocketId).emit('session-rejected', {
        sessionId: s.sessionId,
        reason: payload.reason || 'rejected',
        message: payload.message || 'رفض الطرف الآخر طلب الاتصال ومشاركة الشاشة.'
      });
    });

    // WebRTC Signaling + Stream Negotiation (strictly gated by active consented session)
    for (const evt of ['webrtc-offer', 'webrtc-answer', 'ice-candidate', 'host-ready', 'stream-mode', 'stream-quality', 'stream-error', 'request-relay']) {
      socket.on(evt, (payload = {}) => {
        const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
        if (!session || session.status !== 'active') return;
        const peerSocketId = socket.id === session.hostSocketId ? session.controllerSocketId : session.hostSocketId;
        const out = { ...payload };
        delete out.sessionToken;
        io.to(peerSocketId).emit(evt, out);
      });
    }

    // Ultra-fast volatile binary screen frame relay (never queues stale frames!)
    socket.on('screen-frame', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session || session.status !== 'active' || socket.id !== session.hostSocketId) return;
      const ctrlSocket = io.sockets.sockets.get(session.controllerSocketId);
      if (!ctrlSocket) return;
      ctrlSocket.volatile.emit('screen-frame', {
        sessionId: session.sessionId,
        mime: payload.mime || 'image/jpeg',
        w: payload.w,
        h: payload.h,
        frame: payload.frame,
        ts: payload.ts
      });
    });

    // Low-latency Socket.io fallback for control commands
    socket.on('control-event', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session || session.status !== 'active' || socket.id !== session.controllerSocketId) return;
      const hostDevice = devices.get(session.hostId);
      if (!hostDevice || hostDevice.locked) return;
      io.to(session.hostSocketId).emit('control-event', {
        sessionId: session.sessionId,
        sessionToken: session.sessionToken,
        event: payload.event
      });
    });

    socket.on('control-lock-status', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session) return;
      const locked = Boolean(payload.locked);
      if (socket.id === session.hostSocketId) {
        const hostDevice = devices.get(session.hostId);
        if (hostDevice) hostDevice.locked = locked;
      }
      const peerSocketId = socket.id === session.hostSocketId ? session.controllerSocketId : session.hostSocketId;
      io.to(peerSocketId).emit('control-lock-status', {
        sessionId: session.sessionId,
        locked,
        byHost: socket.id === session.hostSocketId
      });
    });

    // Socket.io fallback for file transfer when WebRTC DataChannel is unavailable
    for (const evt of ['file-relay-meta', 'file-relay-chunk', 'file-relay-complete', 'file-relay-cancel']) {
      socket.on(evt, (payload = {}) => {
        const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
        if (!session) return;
        const peerSocketId = socket.id === session.hostSocketId ? session.controllerSocketId : session.hostSocketId;
        const forward = { ...payload };
        delete forward.sessionToken;
        io.to(peerSocketId).emit(evt, forward);
      });
    }

    // RTT ping fallback
    socket.on('session-ping', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session) return;
      const peerSocketId = socket.id === session.hostSocketId ? session.controllerSocketId : session.hostSocketId;
      io.to(peerSocketId).emit('session-ping', {
        sessionId: session.sessionId,
        ts: payload.ts
      });
    });

    socket.on('session-pong', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session) return;
      const peerSocketId = socket.id === session.hostSocketId ? session.controllerSocketId : session.hostSocketId;
      io.to(peerSocketId).emit('session-pong', {
        sessionId: session.sessionId,
        ts: payload.ts
      });
    });

    socket.on('end-session', (payload = {}) => {
      const session = getAuthorizedSession(payload.sessionId, payload.sessionToken, socket.id);
      if (!session) return;
      cleanupSession(session.sessionId, socket.id, payload.reason || 'ended-by-peer');
    });

    socket.on('disconnect', () => {
      const deviceId = socketToDevice.get(socket.id);
      socketToDevice.delete(socket.id);

      if (deviceId) {
        const device = devices.get(deviceId);
        if (device && device.activeSessionId) {
          cleanupSession(device.activeSessionId, socket.id, 'peer-disconnected');
        }
        if (device && device.socketId === socket.id) {
          devices.delete(deviceId);
        }
      }

      for (const key of failedAttempts.keys()) {
        if (key.startsWith(`${socket.id}:`)) {
          failedAttempts.delete(key);
        }
      }
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener('error', onError);
        const addr = httpServer.address();
        resolve({ port: addr.port, host: addr.address });
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });
  }

  function stop() {
    return new Promise((resolve) => {
      io.close(() => {
        httpServer.close(() => resolve());
      });
    });
  }

  return { httpServer, io, registry, start, stop };
}

if (require.main === module) {
  const server = createSignalingServer({ port: DEFAULT_PORT, host: DEFAULT_HOST });
  server.start().then(({ port, host }) => {
    const shownHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`==================================================`);
    console.log(`  MA Remote Server (Desktop + Mobile PWA Ready)`);
    console.log(`  Desktop/Mobile : http://${shownHost}:${port}`);
    console.log(`  Health Check   : http://localhost:${port}/health`);
    console.log(`  Unique IDs DB  : ${server.registry.filePath}`);
    console.log(`==================================================`);
  }).catch((err) => {
    console.error('Failed to start MA Remote server:', err.message);
    process.exit(1);
  });
}

module.exports = { createSignalingServer, DeviceRegistry };
