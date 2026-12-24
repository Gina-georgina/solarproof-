import { describe, it, expect } from 'vitest'
import { parseReadingMetadata } from '@/lib/reading-metadata'

describe('ReadingMetadataSchema (#803)', () => {
  it('accepts a full valid metadata object', () => {
    const r = parseReadingMetadata({
      firmware_version: '1.4.2',
      hardware_model: 'SP-Meter-3',
      manufacturer: 'Acme Energy',
      location_lat: -1.2921,
      location_lon: 36.8219,
    })
    expect(r.success).toBe(true)
  })

  it('accepts an empty object and partial objects', () => {
    expect(parseReadingMetadata({}).success).toBe(true)
    expect(parseReadingMetadata({ firmware_version: 'v2' }).success).toBe(true)
  })

  it('trims strings', () => {
    const r = parseReadingMetadata({ manufacturer: '  Acme  ' })
    expect(r.success && r.data.manufacturer).toBe('Acme')
  })

  it.each([
    ['firmware_version', 1],
    ['hardware_model', true],
    ['manufacturer', ['x']],
    ['location_lat', '12.5'],
    ['location_lon', '12.5'],
  ])('rejects wrong type for %s', (key, value) => {
    expect(parseReadingMetadata({ location_lat: 0, location_lon: 0, [key]: value }).success).toBe(false)
  })

  it('rejects null values and non-object metadata', () => {
    expect(parseReadingMetadata({ firmware_version: null }).success).toBe(false)
    expect(parseReadingMetadata(null).success).toBe(false)
    expect(parseReadingMetadata('{"firmware_version":"1"}').success).toBe(false)
    expect(parseReadingMetadata([]).success).toBe(false)
    expect(parseReadingMetadata(42).success).toBe(false)
  })

  it('rejects empty and over-long strings', () => {
    expect(parseReadingMetadata({ firmware_version: '' }).success).toBe(false)
    expect(parseReadingMetadata({ firmware_version: '   ' }).success).toBe(false)
    expect(parseReadingMetadata({ firmware_version: 'x'.repeat(65) }).success).toBe(false)
    expect(parseReadingMetadata({ hardware_model: 'x'.repeat(129) }).success).toBe(false)
    expect(parseReadingMetadata({ manufacturer: 'x'.repeat(129) }).success).toBe(false)
    expect(parseReadingMetadata({ firmware_version: 'x'.repeat(64) }).success).toBe(true)
  })

  it('enforces latitude/longitude ranges (inclusive bounds)', () => {
    expect(parseReadingMetadata({ location_lat: 90, location_lon: 180 }).success).toBe(true)
    expect(parseReadingMetadata({ location_lat: -90, location_lon: -180 }).success).toBe(true)
    expect(parseReadingMetadata({ location_lat: 90.0001, location_lon: 0 }).success).toBe(false)
    expect(parseReadingMetadata({ location_lat: 0, location_lon: -180.5 }).success).toBe(false)
  })

  it('rejects NaN and Infinity coordinates', () => {
    expect(parseReadingMetadata({ location_lat: NaN, location_lon: 0 }).success).toBe(false)
    expect(parseReadingMetadata({ location_lat: 0, location_lon: Infinity }).success).toBe(false)
  })

  it('requires latitude and longitude together', () => {
    expect(parseReadingMetadata({ location_lat: 1 }).success).toBe(false)
    expect(parseReadingMetadata({ location_lon: 1 }).success).toBe(false)
  })

  it('rejects unknown fields so stored JSON matches the documented shape', () => {
    expect(parseReadingMetadata({ firmware_version: '1', serial: 'abc' }).success).toBe(false)
    expect(parseReadingMetadata({ __proto__: { polluted: true }, extra: 1 }).success).toBe(false)
  })
})
