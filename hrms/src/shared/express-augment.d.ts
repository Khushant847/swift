import type { Actor } from './rbac.js';
import type { SessionContext } from './session.js';

declare global {
  namespace Express {
    interface Request {
      id: string;
      actor?: Actor;
      sessionCtx?: SessionContext;
    }
  }
}
