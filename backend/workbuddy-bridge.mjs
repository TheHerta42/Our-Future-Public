import { constants, createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { HubError } from './store.mjs';
import { WorkBuddyDeliveries, pairingPrefix } from './workbuddy-deliveries.mjs';
import { DESKTOP_MEMBERS, isDesktopMember, isDesktopModelId } from './desktop-members.mjs';

const HOST = '127.0.0.1';
const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';
const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const INVITATION_MS = 5 * 60_000;
const DEVICE_FIELDS = {
  '/v1/pair': ['projectId','pairingCode'],
  '/v1/status': ['projectId'],
  '/v1/lease': ['projectId','taskId'],
  '/v1/transition': ['projectId','taskId','handoffId','inputVersion','runId','claimId','requestId','state'],
  '/v1/reply': ['projectId','taskId','handoffId','inputVersion','runId','claimId','requestId','text'],
  '/v1/recovery': ['projectId','taskId','handoffId','turnToken'],
  '/v1/recover-reply': ['projectId','taskId','handoffId','inputVersion','runId','claimId','requestId','text','turnToken'],
};
const PROJECT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const HANDOFF_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fingerprint = cert => createHash('sha256').update(cert.raw).digest('hex');
const digest = code => createHash('sha256').update(code).digest();
const forbidden = () => new HubError(403, 'BRIDGE_DENIED', '本次桥接请求未获授权。');

function validatedCertificate(pem, usage) {
  try {
    if (typeof pem !== 'string' || pem.length > 16_384 ||
        !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\n-----END CERTIFICATE-----$/.test(pem.trim())) throw Error();
    const cert = new X509Certificate(pem);
    const { asymmetricKeyType, asymmetricKeyDetails } = cert.publicKey;
    const strongKey = asymmetricKeyType === 'rsa' && asymmetricKeyDetails.modulusLength >= 2048 ||
      asymmetricKeyType === 'ec' && ['prime256v1', 'secp384r1', 'secp521r1'].includes(asymmetricKeyDetails.namedCurve);
    const now = Date.now();
    if (!strongKey || cert.ca || cert.subject !== cert.issuer || !cert.verify(cert.publicKey) ||
        cert.validFromDate.getTime() > now || cert.validToDate.getTime() <= now ||
        !cert.keyUsage?.includes(usage) || (usage === SERVER_AUTH && !cert.checkIP(HOST))) throw Error();
    return cert;
  } catch {
    throw new HubError(400, 'BRIDGE_CERTIFICATE_INVALID', '请使用有效的桥接专用自签名终端证书。');
  }
}

async function readDeviceRequest(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HubError(415, 'BRIDGE_CONTENT_TYPE', '需要 JSON 请求。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > (['/v1/reply','/v1/recover-reply'].includes(req.url) ? 512 * 1024 : 4096)) throw new HubError(413, 'BRIDGE_BODY_LIMIT', '请求过大。');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.projectId !== 'string' ||
        !PROJECT_ID.test(body.projectId)) throw Error();
    return body;
  } catch {
    throw new HubError(400, 'BRIDGE_BAD_REQUEST', '需要指定有效的项目。');
  }
}

export async function startWorkBuddyBridge({ store, execution, keyPath, certPath, port = 0 }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('WorkBuddy 桥接端口无效。');
  const [key, pem] = await Promise.all([readFile(keyPath), readFile(certPath, 'utf8')]);
  const hubCert = validatedCertificate(pem, SERVER_AUTH);
  const hubFingerprint = fingerprint(hubCert);
  const hubValidFrom = hubCert.validFromDate.getTime();
  const hubValidUntil = hubCert.validToDate.getTime();
  const hubValidAt = now => hubValidFrom <= now && now < hubValidUntil;
  const { db } = store;
  // The original table and its durable grants stay in place. Each edition has its own project authorizations.
  const editions = new Map();
  for (const member of DESKTOP_MEMBERS) {
    const prefix = pairingPrefix(member);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${prefix}_pairings (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        device_fingerprint TEXT NOT NULL,
        certificate TEXT NOT NULL,
        valid_until INTEGER NOT NULL,
        code_hash BLOB,
        invite_until INTEGER,
        CHECK ((code_hash IS NULL) = (invite_until IS NULL))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS ${prefix}_revoke_archived_project
        AFTER UPDATE OF archived_at ON projects WHEN NEW.archived_at IS NOT NULL
        BEGIN DELETE FROM ${prefix}_pairings WHERE project_id=NEW.project_id; END;
    `);
    const projectRow = db.prepare(`SELECT * FROM ${prefix}_pairings WHERE project_id=?`);
    const deviceRow = db.prepare(`SELECT b.* FROM ${prefix}_pairings b JOIN projects p USING(project_id)
      WHERE b.project_id=? AND b.device_fingerprint=? AND p.archived_at IS NULL
        AND b.valid_until>? AND (b.invite_until IS NULL OR b.invite_until>?)`);
    const trustedCerts = db.prepare(`SELECT DISTINCT certificate FROM ${prefix}_pairings b JOIN projects p USING(project_id)
      WHERE p.archived_at IS NULL AND b.valid_until>? AND (b.invite_until IS NULL OR b.invite_until>?)`);
    const saveInvite = db.prepare(`INSERT INTO ${prefix}_pairings
      (project_id,device_fingerprint,certificate,valid_until,code_hash,invite_until) VALUES (?,?,?,?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET device_fingerprint=excluded.device_fingerprint,certificate=excluded.certificate,
        valid_until=excluded.valid_until,code_hash=excluded.code_hash,invite_until=excluded.invite_until`);
    const acceptInvite = db.prepare(`UPDATE ${prefix}_pairings SET code_hash=NULL,invite_until=NULL
      WHERE project_id=? AND device_fingerprint=? AND code_hash=? AND invite_until>? AND valid_until>?`);
    const deleteRow = db.prepare(`DELETE FROM ${prefix}_pairings WHERE project_id=?`);
    const deliveries = execution && new WorkBuddyDeliveries(store, execution, { member });
    editions.set(member, { projectRow, deviceRow, trustedCerts, saveInvite, acceptInvite, deleteRow, deliveries });
  }
  // A device private key represents one edition for its lifetime, including after revocation.
  db.exec(`CREATE TABLE IF NOT EXISTS workbuddy_device_keys (key_hash TEXT PRIMARY KEY, member TEXT NOT NULL) STRICT`);
  const keyHash = cert => createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const rememberKey = db.prepare('INSERT INTO workbuddy_device_keys(key_hash,member) VALUES (?,?) ON CONFLICT DO NOTHING');
  const keyMember = db.prepare('SELECT member FROM workbuddy_device_keys WHERE key_hash=?');
  store.transaction(() => {
    for (const member of DESKTOP_MEMBERS) {
      for (const row of db.prepare(`SELECT DISTINCT certificate FROM ${pairingPrefix(member)}_pairings`).all()) {
        rememberKey.run(keyHash(new X509Certificate(row.certificate)), member);
      }
    }
  });
  const secureOptions = () => {
    const now = Date.now();
    return { key, cert: pem, ca: [...editions.values()].flatMap(edition => edition.trustedCerts.all(now, now).map(row => row.certificate)),
      minVersion: 'TLSv1.2', secureOptions: constants.SSL_OP_NO_TICKET };
  };

  let origin;
  const sockets = new Set();
  const server = createServer({ ...secureOptions(), requestCert: true, rejectUnauthorized: true,
    handshakeTimeout: 10_000, headersTimeout: 10_000, requestTimeout: 15_000 }, async (req, res) => {
    let status = 200;
    let response;
    try {
      if (req.headers.host !== new URL(origin).host || Object.hasOwn(req.headers, 'origin') ||
          Object.hasOwn(req.headers, 'authorization') || Object.hasOwn(req.headers, 'cookie')) throw forbidden();
      if (req.method !== 'POST' || !Object.hasOwn(DEVICE_FIELDS, req.url)) {
        throw new HubError(404, 'BRIDGE_UNKNOWN_OPERATION', '没有这个桥接操作。');
      }
      const socket = req.socket;
      const peer = socket.getPeerX509Certificate();
      if (!socket.authorized || !peer) throw forbidden();
      const deviceFingerprint = fingerprint(peer);
      const { member = 'workbuddy', ...body } = await readDeviceRequest(req);
      if (!isDesktopMember(member)) throw forbidden();
      const { deviceRow, acceptInvite, deliveries } = editions.get(member);
      const isPair = req.url === '/v1/pair';
      const fields = DEVICE_FIELDS[req.url];
      const readFailure = req.url === '/v1/transition' && body.state === 'needs_review' && ['reply_read_failed','draft_incomplete'].includes(body.reviewReason);
      const confirmedToken = req.url === '/v1/transition' && body.state === 'awaiting_reply' && typeof body.turnToken === 'string';
      const reportedModel = confirmedToken && Object.hasOwn(body, 'reportedModel');
      const dailyLease = req.url === '/v1/lease' && (Object.hasOwn(body, 'handoffId') || Object.hasOwn(body, 'expectedTextHash'));
      const workflowLease = req.url === '/v1/lease' && Object.hasOwn(body, 'workflowHandoffId');
      const optional = dailyLease ? ['handoffId','expectedTextHash'] : workflowLease ? ['workflowHandoffId'] :
        readFailure ? ['reviewReason'] : confirmedToken ? ['turnToken', ...(reportedModel ? ['reportedModel'] : [])] : [];
      if (Object.keys(body).some(k => !fields.includes(k) && !optional.includes(k)) || [...fields,...optional].some(k => typeof body[k] !== 'string') ||
          dailyLease && (!body.handoffId.trim() || body.handoffId.length > 160 || !/^[0-9a-f]{64}$/.test(body.expectedTextHash)) ||
          workflowLease && (body.workflowHandoffId.length !== 36 || !HANDOFF_UUID.test(body.workflowHandoffId)) ||
          reportedModel && !isDesktopModelId(member, body.reportedModel)) {
        throw new HubError(400, 'BRIDGE_BAD_REQUEST', '请求字段无效。');
      }
      // A trusted TLS handshake alone grants no project access. Recheck after reading the entire request.
      const now = Date.now();
      if (!hubValidAt(now)) throw forbidden();
      const row = deviceRow.get(body.projectId, deviceFingerprint, now, now);
      if (!row) throw forbidden();
      if (isPair) {
        if (typeof body.pairingCode !== 'string' || !/^[\w-]{43}$/.test(body.pairingCode) || !row.code_hash) throw forbidden();
        const hash = digest(body.pairingCode);
        if (!timingSafeEqual(hash, row.code_hash) ||
            !acceptInvite.run(body.projectId, deviceFingerprint, hash, now, now).changes) throw forbidden();
      } else if (row.code_hash !== null) throw forbidden();
      if (isPair || req.url === '/v1/status') response = { projectId: body.projectId, paired: true, deviceFingerprint };
      else if (!deliveries) throw new HubError(503, 'BRIDGE_UNAVAILABLE', '工作台交办服务未就绪。');
      else if (req.url === '/v1/lease') response = deliveries.lease(body.projectId, body.taskId, deviceFingerprint, dailyLease || workflowLease ? body : null);
      else if (req.url === '/v1/recovery') response = deliveries.recovery(body, deviceFingerprint);
      else response = deliveries.act(body.projectId, body, deviceFingerprint, req.url.slice(4));
      if (member !== 'workbuddy') response = { ...response, member };
    } catch (error) {
      status = error instanceof HubError ? error.status : 500;
      response = { code: error instanceof HubError ? error.code : 'BRIDGE_ERROR' };
    }
    if (!res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(response));
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const peers = new Map();
  server.on('secureConnection', socket => {
    const cert = socket.getPeerX509Certificate();
    if (!cert || !socket.authorized) return socket.destroy();
    peers.set(socket, fingerprint(cert));
    socket.once('close', () => peers.delete(socket));
  });
  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen({ port, host: HOST, exclusive: true }, () => {
      origin = `https://${HOST}:${server.address().port}`;
      server.off('error', onError);
      resolve();
    });
  });

  function refreshPeers(oldFingerprint) {
    server.setSecureContext(secureOptions());
    if (oldFingerprint) {
      for (const [socket, peer] of peers) if (peer === oldFingerprint) socket.destroy();
    }
  }

  function view(projectId, member = 'workbuddy') {
    const { projectRow } = editions.get(member);
    const editionTag = member === 'workbuddy' ? {} : { member };
    const project = store.requireProject(projectId);
    const row = projectRow.get(projectId);
    const now = Date.now();
    if (!hubValidAt(now)) return { ...editionTag, available: false, reason: 'bridge_unavailable' };
    if (project.archived_at || !row || row.valid_until <= now || (row.invite_until !== null && row.invite_until <= now)) {
      return { ...editionTag, available: true, enabled: false, state: 'disabled' };
    }
    return { ...editionTag, available: true, enabled: true, state: row.code_hash === null ? 'paired' : 'pending',
      deviceFingerprint: row.device_fingerprint, expiresAt: row.invite_until ? new Date(row.invite_until).toISOString() : null };
  }

  function invite(projectId, body, member = 'workbuddy', replaceDevice) {
    const { deleteRow, saveInvite, projectRow } = editions.get(member);
    store.requireProject(projectId, 'user', { active: true });
    const previous = view(projectId, member);
    if (!previous.available) throw new HubError(503, 'WORKBUDDY_UNAVAILABLE', '本机 Hub 的桥接证书不在有效期内。');
    if (replaceDevice !== undefined && (previous.state !== 'paired' || previous.deviceFingerprint !== replaceDevice)) {
      throw new HubError(409,'BRIDGE_PAIRING_CHANGED','设备已变化，请刷新后重新核对。');
    }
    if (previous.state === 'paired' && !replaceDevice) throw new HubError(409, 'BRIDGE_ALREADY_PAIRED', '请先撤销当前配对，再更换设备。');
    if (previous.state === 'pending') throw new HubError(409, 'BRIDGE_INVITATION_PENDING', '已有待确认的配对码，请先撤销本项目邀请。');
    const device = validatedCertificate(body?.deviceCertificate, CLIENT_AUTH);
    if (hubCert.publicKey.equals(device.publicKey)) throw new HubError(400, 'BRIDGE_KEY_REUSED', '设备须使用独立密钥。');
    const deviceFingerprint = fingerprint(device);
    // Only the local operator's explicitly confirmed replacement supplies replaceDevice.
    // Preserve the old public record until the new device redeems this exact invitation.
    const backup = replaceDevice && projectRow.get(projectId);
    const pairingCode = randomBytes(32).toString('base64url');
    const validUntil = device.validToDate.getTime();
    const inviteUntil = Math.min(validUntil, Date.now() + INVITATION_MS);
    store.transaction(() => {
      const hash = keyHash(device);
      rememberKey.run(hash, member);
      if (keyMember.get(hash).member !== member) {
        throw new HubError(409, 'BRIDGE_DEVICE_EDITION_CONFLICT', '请使用此发行版自己的设备证书。');
      }
      if (backup) {
        if (deviceFingerprint === replaceDevice || backup.device_fingerprint !== replaceDevice ||
            !db.prepare('SELECT 1 FROM workbuddy_local_projects WHERE member=? AND project_id=? AND device=?')
              .get(member, projectId, replaceDevice)) {
          throw new HubError(409,'BRIDGE_PAIRING_CHANGED','只能为本机托管且设备身份已变化的项目换绑。');
        }
        const busy = db.prepare(`SELECT 1 FROM handoffs h LEFT JOIN workbuddy_deliveries d USING(handoff_id)
          WHERE h.project_id=? AND h.recipient=? AND (h.status NOT IN ('completed','cancelled','superseded') OR
          d.state NOT IN ('completed','cancelled')) LIMIT 1`).get(projectId,member);
        if (busy) throw new HubError(409,'BRIDGE_DEVICE_BUSY','有未结束的交办，已保留原配对。请先核对交付状态。');
      } else {
        // Fence old claimed/queued turns on reuse of expired authorizations.
        deleteRow.run(projectId);
      }
      saveInvite.run(projectId, deviceFingerprint, device.toString(), validUntil, digest(pairingCode), inviteUntil);
    });
    refreshPeers(previous.deviceFingerprint);
    const invitation = { ...(member !== 'workbuddy' && { member }), origin, hubFingerprint, projectId, pairingCode, deviceFingerprint, expiresAt: new Date(inviteUntil).toISOString() };
    if (backup) invitation.restorePending = () => {
      // Never undo a later revocation, a redeemed code, a new invitation or an archive.
      const restored = db.prepare(`UPDATE ${pairingPrefix(member)}_pairings SET device_fingerprint=?,certificate=?,
        valid_until=?,code_hash=NULL,invite_until=NULL WHERE project_id=? AND device_fingerprint=? AND code_hash=?`)
        .run(backup.device_fingerprint, backup.certificate, backup.valid_until, projectId, deviceFingerprint, digest(pairingCode));
      if (restored.changes) refreshPeers(deviceFingerprint);
    };
    return invitation;
  }

  function revoke(projectId, member = 'workbuddy') {
    const { projectRow, deleteRow, deliveries } = editions.get(member);
    store.requireProject(projectId);
    const row = projectRow.get(projectId);
    store.transaction(() => {
      const affected = deliveries ? db.prepare(`SELECT DISTINCT h.task_id FROM handoffs h JOIN workbuddy_deliveries d USING(handoff_id)
        WHERE h.project_id=? AND h.recipient=? AND d.state NOT IN ('completed','cancelled')`).all(projectId, member) : [];
      deleteRow.run(projectId);
      for (const task of affected) execution.reconcileTask(projectId, task.task_id);
    });
    refreshPeers(row?.device_fingerprint);
    return view(projectId, member);
  }

  function cancelInvite(projectId, member, code) {
    const removed = db.prepare(`DELETE FROM ${pairingPrefix(member)}_pairings WHERE project_id=? AND code_hash=?`)
      .run(projectId, digest(code));
    if (removed.changes) refreshPeers();
  }

  let closePromise;
  function close() {
    if (!closePromise) {
      closePromise = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
    }
    return closePromise;
  }
  const forMember = (member = 'workbuddy') => editions.get(member)?.deliveries;
  if (execution) {
    store.workBuddyPaired = (projectId, member = 'workbuddy') =>
      isDesktopMember(member) && !closePromise && view(projectId, member).state === 'paired';
    store.canAssignWorkBuddyWorkflow = (projectId, taskId, member = 'workbuddy') =>
      !store.workBuddyBlocked?.(projectId,member) &&
      forMember(member)?.workflowAvailability(projectId, taskId, store.workBuddyPaired(projectId, member)).canAssignWorkflow === true;
    store.registerWorkBuddyDailyHandoff = (projectId, taskId, handoffId, member) => {
      store.requireDesktopPairing(projectId, member);
      forMember(member).registerDaily(projectId, taskId, handoffId, view(projectId, member).deviceFingerprint);
    };
    store.registerWorkBuddyWorkflowHandoff = (projectId, taskId, handoffId, member = 'workbuddy') => {
      if (!isDesktopMember(member)) throw forbidden();
      const pairing = !closePromise && view(projectId, member);
      forMember(member).registerWorkflow(projectId, taskId, handoffId, pairing?.state === 'paired' && pairing.deviceFingerprint);
    };
  }
  return { origin, hubFingerprint, view, invite, cancelInvite, revoke, close, deliveries: forMember(), forMember };
}
