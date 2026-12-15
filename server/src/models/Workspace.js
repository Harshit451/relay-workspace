import mongoose from 'mongoose';
import '../utils/databaseDeadline.js';
import { randomBytes } from 'node:crypto';

const { Schema, model } = mongoose;
export const generateWorkspaceCode = () => randomBytes(16).toString('hex').toUpperCase();
const workspaceMemberSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: ['owner', 'member'], default: 'member' },
  accessId: { type: Schema.Types.ObjectId },
}, { _id: false });
const workspaceSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  inviteCode: { type: String, required: true, unique: true, default: generateWorkspaceCode },
  inviteCodeDisabled: { type: Boolean, default: false },
  retiredInviteCodeHashes: { type: [String], select: false, default: undefined },
  membershipVersion: { type: Number, select: false },
  rejoinBlockedUserIds: { type: [Schema.Types.ObjectId], select: false, default: undefined },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  members: [workspaceMemberSchema],
}, { timestamps: true });
workspaceSchema.index({ 'members.userId': 1 });
export const Workspace = model('Workspace', workspaceSchema);
