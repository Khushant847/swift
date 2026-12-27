import express from 'express';
import { trustProxy, requestContext, securityHeaders, corsPolicy, cookieMiddleware, jsonBodyParser, originGuard, noSensitiveCaching } from './middleware/security.js';
import { apiLimiter } from '../shared/rateLimit.js';
import { AppError, errorHandler } from '../shared/errors.js';
import { healthRouter } from './routes/health.routes.js';
import { authRouter } from './routes/auth.routes.js';
import { employeesRouter } from './routes/employees.routes.js';
import { organizationRouter } from './routes/organization.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { attendanceRouter } from './routes/attendance.routes.js';
import { tasksRouter } from './routes/tasks.routes.js';
import { leaveRouter } from './routes/leave.routes.js';
import { payrollRouter } from './routes/payroll.routes.js';
import { reportsRouter } from './routes/reports.routes.js';
import { notificationsRouter } from './routes/notifications.routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);

  app.use(requestContext);
  app.use(securityHeaders);
  app.use(corsPolicy);
  app.use(cookieMiddleware);
  app.use(jsonBodyParser);
  app.use(originGuard);
  app.use('/api', noSensitiveCaching);
  app.use('/api', apiLimiter);

  app.use('/health', healthRouter);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/employees', employeesRouter);
  app.use('/api/v1', organizationRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/attendance', attendanceRouter);
  app.use('/api/v1', tasksRouter);
  app.use('/api/v1', leaveRouter);
  app.use('/api/v1', payrollRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/notifications', notificationsRouter);

  app.use((_req, _res, next) => next(AppError.notFound()));
  app.use(errorHandler);
  return app;
}
