import { streamProtectedAttachment } from '../utils/attachmentStorage.js';
import { transactionOutcomeUnknown } from '../utils/workspaceMembership.js';

export function createUploadOperations() {
  const shutdown = new AbortController();
  const active = new Set();
  return {
    get accepting() { return !shutdown.signal.aborted; },
    run(work) {
      if (shutdown.signal.aborted) return null;
      const operation = work(shutdown.signal).finally(() => active.delete(operation));
      active.add(operation);
      return operation;
    },
    async stop() {
      shutdown.abort();
      await Promise.allSettled(active);
    },
  };
}

export function registerRoutes(router, dependencies) {
  const { mongoose, auth, requireWorkspace, resolveWorkspace, safeAsync, canAccess, Upload, Message, assetStore, attachmentCleanup, attachmentStreams, uploadFile, uploadOperations } = dependencies;
  const unavailable = (res) => res.status(404).json({ message: 'That attachment is not available.' });
  const uploadUnavailable = (res) => res.status(503).json({ message: 'Uploads are temporarily unavailable.' });
  const noStore = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };

  router.get('/api/uploads/:uploadId/content', noStore, auth, safeAsync(async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.uploadId)) return unavailable(res);
    const upload = await Upload.findOne({ _id: req.params.uploadId, ownerId: req.user._id, attachedAt: null, deliveryType: 'authenticated' }).lean();
    return upload ? streamProtectedAttachment(assetStore, upload, req, res) : unavailable(res);
  }));

  router.get('/api/messages/:messageId/attachments/:attachmentId', noStore, auth, requireWorkspace, safeAsync(async (req, res) => {
    const { messageId, attachmentId } = req.params;
    if (![messageId, attachmentId].every(mongoose.isObjectIdOrHexString)) return unavailable(res);
    const message = await Message.findOne({ _id: messageId, deletedAt: null, 'attachments._id': attachmentId })
      .select('channelId attachments').lean();
    if (!message) return unavailable(res);
    const attachment = message.attachments.find((file) => String(file._id) === attachmentId.toLowerCase());
    if (attachment?.deliveryType !== 'authenticated') return unavailable(res);
    return attachmentStreams.run(req.workspace, req.user._id, async (revocation) => {
      const current = await resolveWorkspace(req.user, String(req.workspace._id));
      if (String(current.accessId || '') !== String(req.workspace.accessId || '') ||
          !await canAccess(message.channelId, req.user._id, req.workspace._id) || revocation.aborted) return unavailable(res);
      return streamProtectedAttachment(assetStore, attachment, req, res, revocation);
    });
  }));

  router.post('/api/uploads', auth, (req, res) => {
    if (!uploadOperations.accepting) return uploadUnavailable(res);
    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
      return res.status(503).json({ message: 'Set the Cloudinary environment variables before uploading files.' });
    }
    uploadFile.single('file')(req, res, async (error) => {
      if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message: error.message || 'File could not be uploaded.' });
      if (!req.file) return res.status(400).json({ message: 'Choose a file to upload.' });
      try {
        const operation = uploadOperations.run(async (signal) => {
          const reservation = await attachmentCleanup.reserve(req.file);
          signal.throwIfAborted();
          const asset = await assetStore.upload(req.file, reservation, signal);
          signal.throwIfAborted();
          return attachmentCleanup.finalize(reservation, asset, {
            ownerId: req.user._id, name: req.file.originalname.slice(0, 255),
            mimeType: req.file.mimetype, size: req.file.size,
          });
        });
        if (!operation) return uploadUnavailable(res);
        const upload = await operation;
        return res.status(201).json({ upload: {
          _id: String(upload._id), url: upload.url, publicId: upload.publicId, resourceType: upload.resourceType,
          deliveryType: upload.deliveryType, name: upload.name, mimeType: upload.mimeType, size: upload.size,
        } });
      } catch (error) {
        if (error.code === transactionOutcomeUnknown) {
          return res.status(error.status).json({ message: error.message, code: error.code, uploadId: error.uploadId });
        }
        console.error('Attachment upload failed');
        return res.status(502).json({ message: 'Cloud storage could not accept the file.' });
      }
    });
  });
  router.delete('/api/uploads/:uploadId', auth, async (req, res) => {
    try {
      if (!await attachmentCleanup.removePending(req.params.uploadId, req.user._id)) {
        return res.status(404).json({ message: 'That pending upload is not available.' });
      }
      return res.json({ ok: true });
    } catch (error) {
      if (error.code === transactionOutcomeUnknown) return res.status(error.status).json({ message: error.message, code: error.code });
      return res.status(400).json({ message: 'That upload could not be removed.' });
    }
  });
}
