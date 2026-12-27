export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;
export type BloodGroup = (typeof BLOOD_GROUPS)[number];

export const SENSITIVE_EMPLOYEE_FIELDS = ['fatherName', 'aadhaar', 'pan', 'address'] as const;
export type SensitiveEmployeeField = (typeof SENSITIVE_EMPLOYEE_FIELDS)[number];

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
] as const;

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
] as const;

function verhoeffValid(digits: string): boolean {
  let checksum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits[digits.length - 1 - i]);
    checksum = VERHOEFF_D[checksum]![VERHOEFF_P[i % 8]![digit]!]!;
  }
  return checksum === 0;
}

export function normalizeAadhaar(raw: string): string {
  const digits = raw.replace(/[\s-]/g, '');
  if (!/^[2-9]\d{11}$/.test(digits) || !verhoeffValid(digits)) {
    throw new Error('Enter a valid 12-digit Aadhaar number');
  }
  return digits;
}

export function isValidAadhaar(raw: string): boolean {
  try {
    normalizeAadhaar(raw);
    return true;
  } catch {
    return false;
  }
}

export function normalizePan(raw: string): string {
  const pan = raw.trim().toUpperCase();
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    throw new Error('Enter a valid PAN (format ABCDE1234F)');
  }
  return pan;
}

export function isValidPan(raw: string): boolean {
  try {
    normalizePan(raw);
    return true;
  } catch {
    return false;
  }
}

export function normalizePhone(raw: string): string {
  const phone = raw.trim().replace(/[\s()-]/g, '');
  if (!/^\+?[0-9]{10,15}$/.test(phone)) {
    throw new Error('Enter a valid phone number (10–15 digits, optional +)');
  }
  return phone;
}

export function isValidPhone(raw: string): boolean {
  try {
    normalizePhone(raw);
    return true;
  } catch {
    return false;
  }
}

export function isBloodGroup(value: string): value is BloodGroup {
  return (BLOOD_GROUPS as readonly string[]).includes(value);
}

export function maskAadhaar(last4: string | null | undefined): string | null {
  return last4 ? `XXXX XXXX ${last4}` : null;
}

export function maskPan(last4: string | null | undefined): string | null {
  return last4 ? `XXXXXX${last4}` : null;
}

/** Masked placeholder for encrypted free-text fields; never decrypts for display. */
export function maskProtected(hasValue: boolean): string | null {
  return hasValue ? '••••••' : null;
}

export function sensitiveLast4(value: string): string {
  return value.slice(-4);
}
