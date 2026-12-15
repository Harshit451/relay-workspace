import mongoose from 'mongoose';

export const databaseDeadlineMs = 8000;
export const databaseTransportLimits = {
  connectTimeoutMS: databaseDeadlineMs,
  serverSelectionTimeoutMS: databaseDeadlineMs,
  socketTimeoutMS: databaseDeadlineMs,
  waitQueueTimeoutMS: databaseDeadlineMs,
  // Driver 7.9 also uses this option for internal commit retries. Relay
  // admits those retries itself. Adaptive overload retries require Atlas 9.0.
  maxAdaptiveRetries: 0,
};

const transactionSignals = new WeakMap();

export function registerTransactionDeadline(session, signal) {
  transactionSignals.set(session, signal);
  return () => transactionSignals.delete(session);
}

function transactionSignal(session) {
  const signal = transactionSignals.get(session);
  signal?.throwIfAborted();
  return signal;
}

export function transactionWriteOptions(session) {
  return { session, signal: transactionSignal(session) };
}

mongoose.plugin((schema) => {
  schema.pre(/^(find.*|update.*|delete.*|countDocuments|replaceOne)$/, function () {
    const signal = transactionSignal(this.getOptions().session);
    if (signal) this.setOptions({ signal });
  });
  schema.pre('aggregate', function () {
    const signal = transactionSignal(this.options.session);
    if (signal) this.option({ signal });
  });
  schema.pre('bulkWrite', function (_operations, options) {
    const signal = transactionSignal(options?.session);
    if (signal) options.signal = signal;
  });
  // Mongoose save does not forward a signal. Reject admission here and let the
  // driver socket bound govern a save already in progress. The caller still
  // checks the transaction deadline before it can commit.
  schema.pre('save', function (options) {
    transactionSignal(options?.session ?? this.$session());
  });
});
