import { randomUUID } from 'node:crypto';
import { databaseDeadlineMs } from './databaseDeadline.js';
import { membershipTransaction, transactionOutcomeUnknown } from './workspaceMembership.js';
import { newAttachmentReservation, resourceTypes, sameAttachmentIdentity, validProviderAssetId } from './attachmentStorage.js';

const databaseOptions = (ms = databaseDeadlineMs) => ({ signal: AbortSignal.timeout(ms) });
const writeOptions = (ms = databaseDeadlineMs) => ({
  ...databaseOptions(ms), writeConcern: { w: 'majority', wtimeoutMS: ms },
});
const deliveryTypes = ['authenticated', 'upload'];
const knownOutcomes = new Set([
  'account-cooldown', 'account-unavailable', 'active-reference', 'ambiguous-timeout', 'asset-absence-unverified', 'asset-absent',
  'authentication-failed', 'deleted', 'identity-mismatch', 'invalid-identity', 'malformed-response',
  'missing-immutable-identity', 'permission-denied', 'provider-error', 'rate-limited', 'reservation-unresolved',
  'tag-lookup-unresolved', 'transport-error', 'unknown-endpoint', 'unknown-response', 'verify-absence',
]);

export function createAttachmentCleanup({ mongoose, AttachmentCleanupJob: Job, Upload, Message, provider }, {
  now = Date.now, random = Math.random, baseDelay = 60_000, maxDelay = 6 * 60 * 60_000, maxAttempts = 8,
  maxInterruptions = maxAttempts, reservationWriteTimeoutMs = databaseDeadlineMs,
  reservationMs = 120_000, leaseMs = 120_000, intervalMs = 30_000, cycleLimit = 1, report = console.warn,
} = {}) {
  let timer;
  let running;
  let scheduled = false;
  let stopped = false;
  let localCooldownUntil = 0;
  const abort = new AbortController();
  const cooldownId = 'cooldown:' + provider.account;

  async function reserve(file) {
    if (!provider.account) throw new Error('Attachment provider account is unavailable');
    const reservation = newAttachmentReservation(file.mimetype);
    const uploadId = new mongoose.Types.ObjectId();
    const reservationToken = randomUUID();
    // An interrupted acknowledgement leaves the reservation discoverable by the worker.
    // Without a confirmed reservation, this request never starts the provider upload.
    await Job.insertMany([{
      _id: String(uploadId), uploadId, providerAccount: provider.account, state: 'reserved',
      reservationToken, reservationTag: reservation.reservationTag, candidates: reservation.candidates,
      nextAttemptAt: new Date(now() + reservationMs),
    }], writeOptions(reservationWriteTimeoutMs));
    return { ...reservation, uploadId, reservationToken };
  }

  async function finalize(reservation, asset, fields) {
    if (!validProviderAssetId(asset.assetId) ||
        !reservation.candidates.some((candidate) => sameAttachmentIdentity(candidate, asset))) {
      throw new Error('Attachment upload identity does not match its reservation');
    }
    return membershipTransaction(mongoose, async (session) => {
      const { assetId, publicId, resourceType, deliveryType, ...metadata } = asset;
      const result = await Job.updateOne({
        _id: String(reservation.uploadId), providerAccount: provider.account, state: 'reserved',
        reservationToken: reservation.reservationToken, nextAttemptAt: { $gt: new Date(now()) },
      }, {
        $set: { state: 'active', assetId, publicId, resourceType, deliveryType },
        $unset: { reservationToken: 1, nextAttemptAt: 1 },
      }, { session });
      if (!result.modifiedCount) throw new Error('Attachment upload reservation expired');
      const [upload] = await Upload.create([{
        ...metadata, publicId, resourceType, deliveryType, ...fields, _id: reservation.uploadId,
      }], { session });
      return upload;
    }).catch(async (error) => {
      if (error.code !== transactionOutcomeUnknown) throw error;
      // Finalization writes the upload and its active job atomically. A majority
      // read of this reservation's exact upload can confirm a lost commit reply.
      const upload = await Upload.findOne({
        _id: reservation.uploadId, ownerId: fields.ownerId, publicId: asset.publicId,
        resourceType: asset.resourceType, deliveryType: asset.deliveryType, attachedAt: null,
      }).read('primary').readConcern('majority').setOptions(databaseOptions()).catch(() => null);
      if (upload) return upload;
      error.uploadId = String(reservation.uploadId);
      throw error;
    });
  }

  async function enqueue(asset, { sourceId, slot, pending }, session) {
    const uploadId = pending ? asset._id : asset.uploadId;
    const recorded = {
      publicId: asset.publicId,
      resourceType: asset.$isDefault('resourceType') ? undefined : asset.resourceType,
      deliveryType: asset.deliveryType,
    };
    const managed = uploadId && await Job.findById(String(uploadId)).session(session).lean();
    if (managed && !managed.reservationToken && managed.candidates?.some((entry) => sameAttachmentIdentity(entry, recorded)) &&
        sameAttachmentIdentity(managed, recorded)) {
      await Job.updateOne({ _id: managed._id, state: 'active' }, {
        $set: { state: 'queued', nextAttemptAt: new Date(now()), sourceId, attachmentId: pending ? undefined : asset._id },
      }, { session });
      return;
    }
    // A historical tuple alone cannot prove the account or generation that owned the record.
    const id = pending ? 'pending:' + sourceId : 'message:' + sourceId + ':' + (asset._id || slot);
    await Job.updateOne({ _id: id }, { $setOnInsert: {
      state: 'needsReview', lastOutcome: 'unverified-provenance', sourceId, uploadId,
      attachmentId: pending ? undefined : asset._id,
      ...recorded,
      createdAt: new Date(now()), updatedAt: new Date(now()),
    } }, { upsert: true, session, timestamps: false, setDefaultsOnInsert: true });
  }

  async function removePending(uploadId, ownerId) {
    return membershipTransaction(mongoose, async (session) => {
      const upload = await Upload.findOneAndDelete({ _id: uploadId, ownerId, attachedAt: null }, { session });
      if (!upload) return false;
      await enqueue(upload, { sourceId: upload._id, pending: true }, session);
      return true;
    });
  }

  async function enqueueMessage(message, session) {
    for (const [slot, attachment] of message.attachments.entries()) {
      await enqueue(attachment, { sourceId: message._id, slot }, session);
    }
  }

  async function claim() {
    const current = new Date(now());
    const expiry = new Date(current.getTime() + leaseMs);
    const expired = { $eq: ['$state', 'leased'] };
    const exhausted = { $gte: ['$interruptions', maxInterruptions] };
    // Both fresh and recovered work share a due-time order. A new lease moves the job to its expiry.
    return Job.findOneAndUpdate({ $or: [
      { state: { $in: ['reserved', 'queued'] }, nextAttemptAt: { $lte: current } },
      { state: 'leased', leaseExpiresAt: { $lte: current } },
    ] }, [
      { $set: {
        interruptions: { $add: [{ $ifNull: ['$interruptions', 0] }, { $cond: [expired, 1, 0] }] },
        lastOutcome: { $cond: [expired, 'interrupted-lease', '$lastOutcome'] },
      } },
      { $set: {
        state: { $cond: [exhausted, 'needsReview', 'leased'] },
        leaseToken: { $cond: [exhausted, '$$REMOVE', randomUUID()] },
        leaseExpiresAt: { $cond: [exhausted, '$$REMOVE', expiry] },
        nextAttemptAt: { $cond: [exhausted, '$$REMOVE', expiry] },
      } },
    ], { ...writeOptions(), updatePipeline: true, returnDocument: 'after', sort: { nextAttemptAt: 1, _id: 1 } }).lean();
  }

  const lease = (job) => ({
    _id: job._id, state: 'leased', leaseToken: job.leaseToken, leaseExpiresAt: { $gt: new Date(now()) },
  });

  const backoff = (attempts) => {
    const ceiling = Math.min(maxDelay, baseDelay * 2 ** Math.max(0, attempts - 1));
    return Math.max(baseDelay, Math.floor(ceiling * (0.5 + 0.5 * random())));
  };

  async function cooldown() {
    if (!provider.account) return 0;
    if (localCooldownUntil > now()) return localCooldownUntil;
    const row = await Job.findById(cooldownId).select('nextAttemptAt')
      .read('primary').readConcern('majority').setOptions(databaseOptions()).lean();
    return row?.nextAttemptAt?.getTime() || 0;
  }

  async function providerRequest(job, request) {
    const retryAt = await cooldown();
    if (stopped || job.leaseExpiresAt.getTime() <= now()) return { outcome: 'lease-lost' };
    if (retryAt > now()) return { outcome: 'account-cooldown', retryAt };
    const result = await request(abort.signal);
    if (result.outcome !== 'rate-limited') return result;
    const resume = Math.max(result.retryAt || 0, now() + backoff(job.attempts + 1));
    localCooldownUntil = Math.max(localCooldownUntil, resume);
    await Job.updateOne({ _id: cooldownId }, {
      $setOnInsert: { state: 'cooldown', providerAccount: provider.account },
      $max: { nextAttemptAt: new Date(localCooldownUntil) },
    }, { ...writeOptions(), upsert: true });
    return { ...result, retryAt: resume };
  }

  async function liveReference(job, verifyUpload = false) {
    return membershipTransaction(mongoose, async (session) => {
      if (!await Job.exists(lease(job)).session(session)) return 'lease-lost';
      // Include the linked upload even if the provider outcome or DB commit was ambiguous.
      if (verifyUpload && await Upload.exists({ _id: job.uploadId }).session(session)) return 'active-reference';
      const identity = {
        publicId: job.publicId,
        $and: [
          { $or: [{ resourceType: job.resourceType }, { resourceType: { $nin: resourceTypes } }] },
          { $or: [{ deliveryType: job.deliveryType }, { deliveryType: { $nin: deliveryTypes } }] },
        ],
      };
      const pending = await Upload.exists({ attachedAt: null, $or: [{ _id: job.uploadId }, identity] }).session(session);
      if (pending) return 'active-reference';
      const message = await Message.exists({
        deletedAt: null,
        $or: [{ 'attachments.uploadId': job.uploadId }, { attachments: { $elemMatch: identity } }],
      }).session(session);
      return message ? 'active-reference' : 'clear';
    });
  }

  async function discover(job) {
    const results = [];
    for (const resourceType of resourceTypes) {
      if (stopped || !await Job.exists(lease(job)).setOptions(databaseOptions())) return { outcome: 'lease-lost' };
      const result = await providerRequest(job, (signal) => provider.byTag(resourceType, job.reservationTag, signal));
      if (result.outcome !== 'ok') return result;
      results.push(...result.assets);
    }
    if (!results.length) return { outcome: 'reservation-unresolved' };
    const [asset] = results;
    if (results.length !== 1 || !validProviderAssetId(asset.assetId) ||
        !job.candidates.some((candidate) => sameAttachmentIdentity(candidate, asset)) ||
        (job.publicId && !sameAttachmentIdentity(job, asset))) return { outcome: 'identity-mismatch' };
    const { assetId, publicId, resourceType, deliveryType } = asset;
    let saved;
    try {
      saved = await Job.updateOne(lease(job), { $set: { assetId, publicId, resourceType, deliveryType } }, writeOptions());
    } catch (error) {
      if (error.code === 11000) return { outcome: 'identity-mismatch' };
      throw error;
    }
    if (!saved.matchedCount) return { outcome: 'lease-lost' };
    return { outcome: 'ok', asset: { ...job, assetId, publicId, resourceType, deliveryType } };
  }

  async function clean(job) {
    if (!provider.account || job.providerAccount !== provider.account) return { outcome: 'account-unavailable' };
    if (!job.reservationTag || !job.candidates?.length || !job.uploadId) return { outcome: 'invalid-identity' };
    if (!validProviderAssetId(job.assetId)) {
      if (!job.reservationToken) return { outcome: 'missing-immutable-identity' };
      // A reservation cannot produce a live upload after a worker has claimed it.
      if (await Upload.exists({ _id: job.uploadId }).setOptions(databaseOptions())) {
        return { outcome: 'invalid-identity' };
      }
      const recovered = await discover(job);
      if (recovered.outcome !== 'ok') return recovered;
      job = recovered.asset;
    }
    if (!job.candidates.some((candidate) => sameAttachmentIdentity(candidate, job))) return { outcome: 'invalid-identity' };
    if (stopped || !await Job.exists(lease(job)).setOptions(databaseOptions())) return { outcome: 'lease-lost' };
    const found = await providerRequest(job, (signal) => provider.byId(job.assetId, signal));
    const absent = found.outcome === 'asset-absent';
    if (!absent) {
      if (found.outcome !== 'ok') return found;
      if (found.asset.assetId !== job.assetId || !sameAttachmentIdentity(found.asset, job)) return { outcome: 'identity-mismatch' };
    }
    // Association transfers an existing pending reference in one transaction. Finalization
    // requires a reserved row, so neither path can introduce a reference after this snapshot.
    const reference = await liveReference(job, Boolean(job.reservationToken));
    if (stopped || job.leaseExpiresAt.getTime() <= now()) return { outcome: 'lease-lost' };
    if (reference !== 'clear') return { outcome: reference };
    if (absent) return found;
    return providerRequest(job, (signal) => provider.destroy(job, signal));
  }

  async function record(job, result) {
    if (result.outcome === 'lease-lost') return;
    const outcome = knownOutcomes.has(result.outcome) ? result.outcome : 'unknown-response';
    const completed = outcome === 'deleted' || outcome === 'asset-absent';
    const deferred = outcome === 'active-reference' || outcome === 'account-cooldown';
    const attempts = job.attempts + Number(!completed && !deferred);
    const review = ['account-unavailable', 'identity-mismatch', 'invalid-identity', 'missing-immutable-identity'].includes(outcome) ||
      attempts >= maxAttempts;
    const state = completed ? 'complete' : review ? 'needsReview' : 'queued';
    const update = {
      $set: { state, attempts, lastOutcome: outcome },
      $unset: { leaseToken: 1, leaseExpiresAt: 1 },
    };
    if (state === 'queued') {
      const retryAt = result.retryAt || now() + (outcome === 'active-reference' ? maxDelay : backoff(attempts));
      update.$set.nextAttemptAt = new Date(retryAt);
    } else update.$unset.nextAttemptAt = 1;
    const saved = await Job.updateOne(lease(job), update, writeOptions());
    if (saved.modifiedCount && state === 'needsReview') report('Attachment cleanup requires review', job._id, outcome);
  }

  async function cycle() {
    for (let count = 0; count < cycleLimit && !stopped; count++) {
      if (await cooldown() > now() || stopped) return;
      const job = await claim();
      if (!job || stopped) return;
      if (job.state === 'needsReview') {
        report('Attachment cleanup requires review', job._id, job.lastOutcome);
        continue;
      }
      const result = await clean(job);
      await record(job, result);
    }
  }

  function tick() {
    if (stopped) return Promise.resolve();
    if (!running) running = cycle().finally(() => { running = undefined; });
    return running;
  }

  function schedule(delay) {
    timer = setTimeout(async () => {
      try { await tick(); }
      catch { report('Attachment cleanup cycle failed'); }
      if (!stopped) schedule(intervalMs);
    }, delay);
    timer.unref();
  }

  return {
    reserve, finalize, removePending, enqueueMessage, tick,
    start() {
      if (!stopped && !scheduled) {
        scheduled = true;
        schedule(0);
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      abort.abort();
      await running?.catch(() => report('Attachment cleanup stopped with an outstanding lease'));
    },
  };
}
