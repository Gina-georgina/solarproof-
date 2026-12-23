import { z } from 'zod'

/**
 * Optional device metadata sent with a reading (#803).
 *
 * Documented as `ReadingMetadata` in openapi.yaml and persisted verbatim in
 * `readings.metadata` (JSONB). The metadata is informational: it is NOT part of
 * the signed reading hash, so it can never affect signature verification.
 *
 * The schema is strict: unknown keys are rejected so the stored JSON always
 * matches the documented shape, and `null` / non-finite numbers are rejected
 * rather than silently coerced.
 */
export const ReadingMetadataSchema = z
  .object({
    firmware_version: z
      .string({ invalid_type_error: 'firmware_version must be a string' })
      .trim()
      .min(1, { message: 'firmware_version must not be empty' })
      .max(64, { message: 'firmware_version must be at most 64 characters' })
      .optional(),
    hardware_model: z
      .string({ invalid_type_error: 'hardware_model must be a string' })
      .trim()
      .min(1, { message: 'hardware_model must not be empty' })
      .max(128, { message: 'hardware_model must be at most 128 characters' })
      .optional(),
    manufacturer: z
      .string({ invalid_type_error: 'manufacturer must be a string' })
      .trim()
      .min(1, { message: 'manufacturer must not be empty' })
      .max(128, { message: 'manufacturer must be at most 128 characters' })
      .optional(),
    location_lat: z
      .number({ invalid_type_error: 'location_lat must be a number' })
      .finite({ message: 'location_lat must be a finite number' })
      .min(-90, { message: 'location_lat must be between -90 and 90' })
      .max(90, { message: 'location_lat must be between -90 and 90' })
      .optional(),
    location_lon: z
      .number({ invalid_type_error: 'location_lon must be a number' })
      .finite({ message: 'location_lon must be a finite number' })
      .min(-180, { message: 'location_lon must be between -180 and 180' })
      .max(180, { message: 'location_lon must be between -180 and 180' })
      .optional(),
  })
  .strict({ message: 'metadata contains unknown fields' })
  .refine(
    (m) => (m.location_lat === undefined) === (m.location_lon === undefined),
    { message: 'location_lat and location_lon must be provided together', path: ['location_lat'] }
  )

export type ReadingMetadata = z.infer<typeof ReadingMetadataSchema>

/** Validate untrusted metadata. Returns the cleaned object or the zod error. */
export function parseReadingMetadata(
  input: unknown
): { success: true; data: ReadingMetadata } | { success: false; error: z.ZodError } {
  return ReadingMetadataSchema.safeParse(input)
}
