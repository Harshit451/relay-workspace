import { WorkspaceAccessError } from './workspaceAuthorization.js';

export function handleError(error, _req, res, _next) {
  if (!res.headersSent && error instanceof WorkspaceAccessError) {
    return res.status(error.status).json({ message: error.message, code: error.code });
  }
  if (!res.headersSent && error.code === 'WORKSPACE_TRANSACTIONS_REQUIRED') {
    return res.status(503).json({ message: error.message, code: error.code });
  }
  console.error('request failed', error);
  if (!res.headersSent) res.status(500).json({ message: 'The server could not complete that request.' });
}
