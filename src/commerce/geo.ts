export interface Point {
  lat: number;
  lng: number;
}

/** Straight-line distance times a road factor, at a typical two-wheeler city speed. */
const ROAD_FACTOR = 1.3;
const KM_PER_HOUR = 25;

export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const travelMinutes = (km: number) => Math.ceil(((km * ROAD_FACTOR) / KM_PER_HOUR) * 60);
