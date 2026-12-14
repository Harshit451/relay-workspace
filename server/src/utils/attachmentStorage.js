import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent } from 'node:https';
import { randomUUID } from 'node:crypto';
import { acceptedMimeTypes, maxUploadBytes } from '../middleware/uploadMiddleware.js';

const cloudinaryOrigin = 'https://api.cloudinary.com';
export const resourceTypes = ['image', 'video', 'raw'];
const uploadExtensions = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'application/pdf': 'pdf', 'text/plain': 'txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};
const safeImageTypes = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
};

export function newAttachmentReservation(mimeType) {
  const reservationTag = 'relay-cleanup-' + randomUUID();
  const publicId = 'relay-reserved/' + reservationTag;
  const extension = uploadExtensions[mimeType];
  if (!extension) throw new Error('Unsupported attachment reservation');
  return {
    reservationTag, publicId, filename: 'attachment.' + extension,
    candidates: [
      ...resourceTypes.map((resourceType) => ({ resourceType, deliveryType: 'authenticated', publicId })),
      { resourceType: 'raw', deliveryType: 'authenticated', publicId: publicId + '.' + extension },
    ],
  };
}

export function sameAttachmentIdentity(left, right) {
  return left.publicId === right.publicId && left.resourceType === right.resourceType && left.deliveryType === right.deliveryType;
}

export function validProviderAssetId(value) {
  // Asset IDs are opaque. Reject unusable URL segments and invalid text before encoding.
  return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() &&
    !/[\u0000-\u001f\u007f]/.test(value) && value !== '.' && value !== '..';
}

function providerMetadata(result) {
  return {
    publicId: result?.public_id, resourceType: result?.resource_type, deliveryType: result?.type,
    format: result?.format, assetId: validProviderAssetId(result?.asset_id) ? result.asset_id : undefined,
  };
}

function hasProviderIdentity(asset) {
  return Boolean(asset.assetId && asset.publicId && asset.resourceType && asset.deliveryType) &&
    [asset.publicId, asset.resourceType, asset.deliveryType].every((value) => typeof value === 'string');
}

function isResponseObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createProtectedAssetStore(cloudinary, fetchAsset = fetch, uploadTimeout = 30_000) {
  return {
    async upload(file, reservation, signal) {
      signal?.throwIfAborted();
      const asset = await new Promise((resolve, reject) => {
        // End the local socket on the wall-clock deadline. Acceptance at Cloudinary may still be pending.
        const agent = new Agent();
        let finished = false;
        const finish = (error, result) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          agent.destroy();
          if (error) reject(new Error('Provider upload failed'));
          else resolve(result);
        };
        const onAbort = () => finish(signal.reason);
        const timer = setTimeout(() => finish(new Error('Provider upload timed out')), uploadTimeout);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const stream = cloudinary.uploader.upload_stream({
            public_id: reservation.publicId, filename: reservation.filename, tags: [reservation.reservationTag],
            resource_type: 'auto', type: 'authenticated', overwrite: false, timeout: uploadTimeout,
            upload_prefix: cloudinaryOrigin, agent, disable_promises: true,
          }, finish);
          stream.end(file.buffer);
        } catch (error) {
          finish(error);
        }
      });
      const metadata = providerMetadata(asset);
      assertProtectedAsset(metadata);
      if (!metadata.assetId) throw new Error('Provider upload did not confirm an asset ID');
      if (!reservation.candidates.some((candidate) => sameAttachmentIdentity(candidate, metadata))) {
        throw new Error('Provider upload identity is outside the reservation');
      }
      return metadata;
    },
    async open(asset, signal) {
      assertProtectedAsset(asset);
      const cloud = cloudinary.config().cloud_name;
      if (typeof cloud !== 'string' || !/^[a-z0-9_-]+$/i.test(cloud)) throw new Error('Invalid cloud configuration');
      const url = new URL(cloudinary.utils.private_download_url(asset.publicId, asset.resourceType === 'raw' ? undefined : asset.format, {
        cloud_name: cloud, upload_prefix: cloudinaryOrigin, resource_type: asset.resourceType,
        type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 60,
      }));
      if (url.origin !== cloudinaryOrigin || url.username || url.password ||
          url.pathname !== '/v1_1/' + cloud + '/' + asset.resourceType + '/download') {
        throw new Error('Unexpected download origin');
      }
      return fetchAsset(url, { redirect: 'error', cache: 'no-store', signal });
    },
  };
}

function assertProtectedAsset(asset) {
  if (asset.deliveryType !== 'authenticated' || typeof asset.publicId !== 'string' ||
      !/^[a-z0-9_./-]{1,255}$/i.test(asset.publicId) ||
      asset.publicId.split('/').some((part) => !part || part === '..' || part === '.') ||
      !resourceTypes.includes(asset.resourceType) ||
      (asset.resourceType !== 'raw' && (typeof asset.format !== 'string' || !/^[a-z0-9]{1,16}$/i.test(asset.format)))) {
    throw new Error('Invalid protected asset metadata');
  }
}

export function createCleanupProvider(cloudinary, request = fetch, timeout = 10_000) {
  const { cloud_name: configuredAccount, api_key: key, api_secret: secret } = cloudinary.config();
  const account = /^[a-z0-9_-]+$/i.test(configuredAccount || '') ? configuredAccount : undefined;
  async function admin(path, { method = 'GET', query, body, signal } = {}) {
    if (!account || !key || !secret) return { outcome: 'account-unavailable' };
    const url = new URL('/v1_1/' + account + '/resources' + path, cloudinaryOrigin);
    if (query) url.search = query;
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await request(url, {
        method, body, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Authorization: 'Basic ' + Buffer.from(key + ':' + secret).toString('base64') },
      });
      if (response.status === 420 || response.status === 429) {
        await response.body?.cancel().catch(() => {});
        const retryAfter = response.headers.get('retry-after');
        const requested = retryAfter && /^\d+$/.test(retryAfter)
          ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
        const retryAt = Number.isFinite(requested) && requested <= 8.64e15
          ? requested : Date.parse(response.headers.get('x-featureratelimit-reset'));
        return { outcome: 'rate-limited', retryAt };
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        return { outcome: response.status === 401 ? 'authentication-failed' : 'permission-denied' };
      }
      if (!response.ok && response.status !== 404) {
        await response.body?.cancel().catch(() => {});
        return { outcome: 'provider-error' };
      }
      const value = await response.json();
      if (!isResponseObject(value)) return { outcome: 'malformed-response' };
      if (response.status === 404) {
        const message = value.error?.message;
        if (typeof message !== 'string' || !message.trim()) return { outcome: 'malformed-response' };
        if (/^(unknown api endpoint|unknown endpoint|route not found)$/i.test(message.trim())) {
          return { outcome: 'unknown-endpoint' };
        }
        return { outcome: 'unverified-not-found', value };
      }
      if (value.error) return { outcome: 'provider-error' };
      return { outcome: 'ok', status: response.status, value };
    } catch (error) {
      if (deadline.aborted || signal?.aborted) return { outcome: 'ambiguous-timeout' };
      return { outcome: error instanceof SyntaxError ? 'malformed-response' : 'transport-error' };
    }
  }

  // These paths and form fields mirror resources_by_tag, resource_by_asset_id and delete_resources_by_asset_ids in SDK 2.11.
  return {
    account,
    async byTag(resourceType, tag, signal) {
      const result = await admin('/' + resourceType + '/tags/' + encodeURIComponent(tag), { query: 'max_results=2', signal });
      if (result.outcome === 'unverified-not-found') return { outcome: 'tag-lookup-unresolved' };
      if (result.outcome !== 'ok') return result;
      if (!Array.isArray(result.value?.resources)) return { outcome: 'unknown-response' };
      if (result.value.next_cursor) return { outcome: 'identity-mismatch' };
      const assets = result.value.resources.map(providerMetadata);
      return assets.every(hasProviderIdentity) ? { outcome: 'ok', assets } : { outcome: 'malformed-response' };
    },
    async byId(assetId, signal) {
      if (!validProviderAssetId(assetId)) return { outcome: 'invalid-identity' };
      const result = await admin('/' + encodeURIComponent(assetId), { signal });
      if (result.outcome === 'unverified-not-found') {
        // FIX-05C.2 verified this exact HTTP 404 body on authenticated immutable-ID GET.
        const { value } = result;
        if (Object.keys(value).length === 1 && isResponseObject(value.error) &&
            Object.keys(value.error).length === 1 && value.error.message === 'Resource not found - Resource not found') {
          return { outcome: 'asset-absent' };
        }
        return { outcome: 'asset-absence-unverified' };
      }
      if (result.outcome !== 'ok') return result;
      const asset = providerMetadata(result.value);
      return hasProviderIdentity(asset) ? { outcome: 'ok', asset } : { outcome: 'malformed-response' };
    },
    async destroy(asset, signal) {
      if (!validProviderAssetId(asset.assetId)) return { outcome: 'invalid-identity' };
      const result = await admin('', { method: 'DELETE', body: new URLSearchParams({ 'asset_ids[]': asset.assetId }), signal });
      if (result.outcome === 'unverified-not-found') return { outcome: 'unknown-response' };
      if (result.outcome !== 'ok') return result;
      const { deleted, deleted_counts: counts, partial, next_cursor: cursor } = result.value;
      if (result.status !== 200 || !isResponseObject(deleted) || cursor ||
          (Object.hasOwn(result.value, 'partial') && partial !== false) ||
          (Object.hasOwn(result.value, 'deleted_counts') && !isResponseObject(counts))) {
        return { outcome: 'unknown-response' };
      }
      const keys = Object.keys(deleted);
      if (keys.length === 1 && keys[0] === asset.assetId && deleted[asset.assetId] === 'deleted') {
        return { outcome: 'deleted' };
      }
      if (keys.length === 0 && partial === false && counts && Object.keys(counts).length === 0 &&
          Object.keys(result.value).length === 3) {
        return { outcome: 'verify-absence' };
      }
      return { outcome: 'unknown-response' };
    },
  };
}

export function createAttachmentStreams() {
  const active = new Map();
  const key = (workspace, userId) => [workspace._id, userId, workspace.accessId || ''].join(':');
  return {
    async run(workspace, userId, work) {
      const id = key(workspace, userId);
      const streams = active.get(id) || new Set();
      active.set(id, streams);
      const controller = new AbortController();
      streams.add(controller);
      try { return await work(controller.signal); }
      finally {
        streams.delete(controller);
        if (!streams.size) active.delete(id);
      }
    },
    revoke(workspace, userId) {
      for (const controller of active.get(key(workspace, userId)) || []) controller.abort();
    },
  };
}

export async function streamProtectedAttachment(assetStore, asset, req, res, revocation) {
  const abort = new AbortController();
  const close = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', close);
  try {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60000), ...(revocation ? [revocation] : [])]);
    signal.throwIfAborted();
    const upstream = await assetStore.open(asset, signal);
    const length = upstream.headers.get('content-length');
    if (upstream.status !== 200 || !upstream.body || (length !== null && Number(length) > maxUploadBytes)) {
      await upstream.body?.cancel();
      throw new Error('Asset download failed');
    }
    const format = asset.format?.toLowerCase();
    const inlineImage = asset.resourceType === 'image' && Object.hasOwn(safeImageTypes, format) && safeImageTypes[format];
    const contentType = inlineImage ||
      (acceptedMimeTypes.has(asset.mimeType) && !asset.mimeType.startsWith('image/') ? asset.mimeType : 'application/octet-stream');
    const filename = (asset.name || 'attachment').toWellFormed().replace(/[\u0000-\u001f\u007f/\\]/g, '_') || 'attachment';
    const fallbackName = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const encodedName = encodeURIComponent(filename).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
    const disposition = inlineImage && req.query.download !== '1' ? 'inline' : 'attachment';
    res.set({
      'Content-Type': contentType,
      'Content-Disposition': disposition + '; filename="' + fallbackName + '"; filename*=UTF-8' + "''" + encodedName,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    });
    let bytes = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxUploadBytes) return callback(new Error('Asset exceeds the upload size limit'));
        return callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(upstream.body), limit, res, { signal });
  } catch {
    if (!res.headersSent && !res.destroyed) {
      res.removeHeader('Content-Disposition');
      res.status(502).json({ message: 'Attachment could not be retrieved.' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    res.off('close', close);
  }
}
