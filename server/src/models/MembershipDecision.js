import mongoose from 'mongoose';

const { Schema, model } = mongoose;
const decisionSchema = new Schema({
  workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  kind: { type: String, enum: ['leave', 'removal', 'reauthorization'], required: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled', 'removed', 'authorized'], required: true },
  reason: { type: String, maxlength: 500, default: '' },
  decisionReason: { type: String, maxlength: 500, default: '' },
  decidedAt: Date,
  decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

decisionSchema.index({ workspaceId: 1, userId: 1 }, {
  unique: true, partialFilterExpression: { kind: 'leave', status: 'pending' },
});
decisionSchema.index({ workspaceId: 1, _id: -1 });
decisionSchema.index({ userId: 1, _id: -1 });
export const MembershipDecision = model('MembershipDecision', decisionSchema);
