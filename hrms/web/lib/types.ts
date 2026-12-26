export type HrmsRole = 'SUPER_ADMIN' | 'HR_ADMIN' | 'MANAGER' | 'EMPLOYEE';

export interface ActiveGrant {
  role: HrmsRole;
  scopeDepartmentId: string | null;
}

export interface HrmsUser {
  id: string;
  email: string;
  fullName: string;
  mfaEnabled?: boolean;
  employee?: { id: string; employeeCode: string } | null;
}

export interface ApiResult<T> {
  success: boolean;
  data: T;
  error?: string;
  code?: string;
  details?: unknown;
}
