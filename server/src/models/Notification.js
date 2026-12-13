import mongoose from 'mongoose';

const { Schema, model } = mongoose;

const notificationSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, maxlength: 120, default: 'Workspace update' },
  body: { type: String, maxlength: 500, default: '' },
  read: { type: Boolean, default: false },
  sourceType: { type: String, enum: ['account', 'workspace', 'workspace-owner', 'message', 'mention'] },
  workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace' },
  conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation' },
  messageId: { type: Schema.Types.ObjectId, ref: 'Message' },
}, { timestamps: true });

export const Notification = model('Notification', notificationSchema);
