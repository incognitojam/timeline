import { isRecord } from "../../../../shared/guards";

export type WorkoutRoute = [longitude: number, latitude: number][][];

function positive(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Google encodes some summary measurements as decimal strings. */
export function exerciseDetails(point: unknown) {
  const raw = isRecord(point) ? point : {};
  const exercise = isRecord(raw.exercise) ? raw.exercise : {};
  const metrics = isRecord(exercise.metricsSummary) ? exercise.metricsSummary : {};
  const distance = positive(metrics.distanceMillimeters);
  const duration = exercise.activeDuration;
  const seconds = typeof duration === "string" && /^\d+(?:\.\d+)?s$/.test(duration)
    ? positive(duration.slice(0, -1)) : undefined;
  return {
    hasGps: isRecord(exercise.exerciseMetadata) && exercise.exerciseMetadata.hasGps === true,
    walking: exercise.exerciseType === "WALKING",
    autoDetected: isRecord(raw.dataSource) && raw.dataSource.recordingMethod === "PASSIVELY_MEASURED",
    activeMs: seconds && Math.round(seconds * 1000),
    distance: distance && (distance < 100_000 ? `${Math.round(distance / 1000)} m` : `${(distance / 1_000_000).toFixed(2)} km`),
    steps: positive(metrics.steps),
    bpm: positive(metrics.averageHeartRateBeatsPerMinute),
  };
}
