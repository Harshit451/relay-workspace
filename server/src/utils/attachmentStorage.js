import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { acceptedMimeTypes, maxUploadBytes } from '../middleware/uploadMiddleware.js';

const cloudinaryOrigin = 'https://api.cloudinary.com';
const safeImageTypes = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
};

export function createProtectedAssetStore(cloudinary, fetchAsset = fetch) {
  return {
    async upload(file) {
      const asset = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({
          folder: 'relay-chat', resource_type: 'auto', type: 'authenticated', overwrite: false,
        }, (error, result) => error ? reject(error) : resolve(result));
        stream.end(file.buffer);
      });
      const metadata = {
        publicId: asset?.public_id, resourceType: asset?.resource_type, deliveryType: asset?.type, format: asset?.format,
      };
      assertProtectedAsset(metadata);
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
      !['image', 'video', 'raw'].includes(asset.resourceType) ||
      (asset.resourceType !== 'raw' && (typeof asset.format !== 'string' || !/^[a-z0-9]{1,16}$/i.test(asset.format)))) {
    throw new Error('Invalid protected asset metadata');
  }
}

export function attachmentDeliveryOptions(asset) {
  return { resource_type: asset.resourceType || 'image', type: asset.deliveryType || 'upload' };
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
