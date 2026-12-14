import mongoose from 'mongoose';

const { Schema, model } = mongoose;

const uploadSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  url: { type: String, required() { return this.deliveryType !== 'authenticated'; } },
  publicId: { type: String, required: true },
  resourceType: { type: String, required: true },
  deliveryType: { type: String, enum: ['upload', 'authenticated'] },
  format: String,
  name: { type: String, required: true, maxlength: 255 },
  mimeType: { type: String, required: true, maxlength: 120 },
  size: { type: Number, required: true, min: 0 },
  attachedAt: { type: Date, default: null },
}, { timestamps: true });

uploadSchema.index({ publicId: 1 });

export const Upload = model('Upload', uploadSchema);
