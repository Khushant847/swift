import { createHash } from 'node:crypto';
import { env } from '../config.js';
import { AppError } from '../errors.js';

export interface RawPunch {
  deviceUserId: string;
  punchTsUtc: Date;
  punchType?: string | null;
  /** Stable dedupe hash of normalized device payload (never a biometric template). */
  rawHash: string;
}

export interface DeviceConfig {
  id: string;
  name: string;
  model: string | null;
  firmware: string | null;
  lanHost: string | null;
}

/**
 * Isolated device contract. The actual ZKTeco model/firmware/connectivity is
 * unconfirmed, so NO protocol/SDK is guessed here. A vendor-specific adapter
 * is registered in the private worker process once details are supplied.
 */
export interface BiometricAdapter {
  readonly model: string;
  fetchPunches(range: { since?: Date; until?: Date }): Promise<RawPunch[]>;
  close(): Promise<void>;
}

export type BiometricAdapterFactory = (device: DeviceConfig) => BiometricAdapter;

const registry = new Map<string, BiometricAdapterFactory>();

export function registerBiometricAdapter(model: string, factory: BiometricAdapterFactory): void {
  registry.set(model.trim().toLowerCase(), factory);
}

/** Deterministic dedupe key for a normalized punch event. */
export function normalizePunchHash(
  deviceId: string,
  deviceUserId: string,
  punchTsUtc: Date,
  punchType?: string | null,
): string {
  const canonical = JSON.stringify([
    deviceId,
    deviceUserId.trim(),
    punchTsUtc.toISOString(),
    (punchType ?? '').trim().toUpperCase(),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

class NoopBiometricAdapter implements BiometricAdapter {
  readonly model = 'none';
  async fetchPunches(): Promise<RawPunch[]> {
    return [];
  }
  async close(): Promise<void> {}
}

export function createBiometricAdapter(device: DeviceConfig): BiometricAdapter {
  const configured = env.HRMS_BIOMETRIC_ADAPTER.trim().toLowerCase() || 'none';
  if (configured === 'none') return new NoopBiometricAdapter();
  const model = (device.model || configured).trim().toLowerCase();
  const factory = registry.get(model) ?? registry.get(configured);
  if (!factory) {
    throw AppError.serviceUnavailable(
      `No biometric adapter registered for '${model}'. Register a vendor adapter after confirming device model/firmware.`,
    );
  }
  return factory(device);
}
