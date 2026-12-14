import mongoose from 'mongoose';

const { Schema, model } = mongoose;
const candidate = new Schema({ resourceType: String, deliveryType: String, publicId: String }, { _id: false });
const job = new Schema({
  _id: String,
  providerAccount: String,
  resourceType: String,
  deliveryType: String,
  publicId: String,
  assetId: String,
  uploadId: Schema.Types.ObjectId,
  sourceId: Schema.Types.ObjectId,
  attachmentId: Schema.Types.ObjectId,
  reservationToken: String,
  reservationTag: String,
  candidates: { type: [candidate], default: undefined },
  state: { type: String, required: true, enum: ['reserved', 'active', 'queued', 'leased', 'complete', 'needsReview', 'cooldown'] },
  attempts: { type: Number, default: 0 },
  interruptions: { type: Number, default: 0 },
  nextAttemptAt: Date,
  leaseToken: String,
  leaseExpiresAt: Date,
  lastOutcome: String,
}, { collection: 'attachment_cleanup_jobs', timestamps: true });

job.index({ providerAccount: 1, resourceType: 1, deliveryType: 1, publicId: 1 }, {
  unique: true,
  partialFilterExpression: {
    providerAccount: { $type: 'string' }, resourceType: { $type: 'string' },
    deliveryType: { $type: 'string' }, publicId: { $type: 'string' },
  },
});
job.index({ state: 1, nextAttemptAt: 1, _id: 1 });
job.index({ state: 1, leaseExpiresAt: 1, _id: 1 });
job.index({ reservationTag: 1 }, {
  unique: true, partialFilterExpression: { reservationTag: { $type: 'string' } },
});

export const AttachmentCleanupJob = model('AttachmentCleanupJob', job);
