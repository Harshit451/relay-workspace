export function createAccountAuthenticator({ jwt, secret, User }) {
  return async (token) => {
    if (typeof token !== 'string' || !token) return null;
    let payload;
    try {
      payload = jwt.verify(token, secret);
    } catch {
      return null;
    }
    if (typeof payload?.sub !== 'string' || !/^[a-f\d]{24}$/i.test(payload.sub)) return null;
    return User.findById(payload.sub);
  };
}

export function createAuthMiddleware(authenticateAccount) {
  return async (req, res, next) => {
    try {
      req.user = await authenticateAccount((req.headers.authorization || '').replace(/^Bearer /, ''));
      if (!req.user) return res.status(401).json({ message: 'Please sign in to continue.' });
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
