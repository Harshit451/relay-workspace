import mongoose from 'mongoose';
import { databaseTransportLimits } from '../utils/databaseDeadline.js';

export async function connectDatabase({ uri, dbName }) {
  if (!uri || uri.includes('YOUR_')) throw new Error('Set MONGODB_URI before starting the server.');
  await mongoose.connect(uri, { dbName, ...databaseTransportLimits });
  return mongoose.connection;
}

export { mongoose };
