import type { AxiosInstance } from 'axios'

import type { LocationProvider, LocationResult } from '@/ports/external-services.js'

export class GsiLocationProvider implements LocationProvider {
  constructor(private readonly http: AxiosInstance) {}

  async find(query: string): Promise<LocationResult | null> {
    if (query.length === 0) {
      return null
    }

    const response = await this.http.get<unknown>(
      'https://msearch.gsi.go.jp/address-search/AddressSearch',
      {
        params: { q: query },
      }
    )
    if (!Array.isArray(response.data) || response.data.length === 0) {
      return null
    }

    return parseLocation(response.data[0])
  }
}

function parseLocation(value: unknown): LocationResult {
  if (!isRecord(value) || !isRecord(value.properties) || !isRecord(value.geometry)) {
    throw new Error('location API responseの形式が不正です')
  }

  const coordinates = value.geometry.coordinates
  if (
    typeof value.properties.title !== 'string' ||
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    typeof coordinates[0] !== 'number' ||
    typeof coordinates[1] !== 'number'
  ) {
    throw new Error('location API responseのfieldが不正です')
  }

  return {
    title: value.properties.title,
    coordinates: [coordinates[0], coordinates[1]],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
