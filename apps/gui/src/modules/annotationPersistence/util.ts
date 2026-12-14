/**
 * Issue #81: small pure helpers shared by the annotation persistence core.
 */

/** Freezes an object graph in place (states handed to the queue never change later). */
export const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
};

/** A deep copy, frozen. */
export const frozenCopy = <T>(value: T): T => deepFreeze(structuredClone(value));

export const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** JSON with object keys sorted at every level (arrays keep their order), as the server's. */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    isObject(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  );

export const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const FINGERPRINT = /^v1:[0-9a-f]{64}$/;
/** The server's `calibrationBasis` syntax (descriptive only, never a value). */
export const CALIBRATION_BASIS = /^[A-Za-z0-9_.:-]{1,32}$/;

/** A lowercase UUIDv4, as the server accepts for ids and idempotency keys. */
export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_V4.test(value);
export const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && SHA256_HEX.test(value);
export const isFingerprint = (value: unknown): value is string =>
  typeof value === 'string' && FINGERPRINT.test(value);
