// The fixed value axis of the capacity page's charts. It is anchored to the
// capacity settings, never to the data: the same number of welds has the same
// height in every week, on every reload and in both charts. It only moves
// when a setting changes.

/** Working days of the full week the axis is sized for. */
export const AXIS_WEEK_DAYS = 5;
/** The axis reaches at least this many times the max capacity of a full week. */
export const AXIS_HEADROOM = 1.5;
/** Axis top when neither capacity setting is set: 1.5 × 5 × 120. */
export const AXIS_FALLBACK_MAX = 900;

const NICE_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 10];

export interface WeldAxis {
  /** Top of the axis, in welds. A value above it is drawn cut off. */
  max: number;
  /** Tick values from 0 to max, evenly spaced. */
  ticks: number[];
}

/**
 * The axis for the given settings: from 0 to the first round step at or
 * above 1.5 × the max capacity of a 5-day week (120 a day: 0 to 900, a tick
 * every 150). Without a max capacity the planned rate stands in; without
 * both, 0 to 900. Should the planned rate be stored above the max, the axis
 * is sized for the greater, so both lines stay on it.
 */
export function weldAxis(maxWeldsPerDay: number | null, plannedWeldsPerDay: number | null): WeldAxis {
  const rates = [maxWeldsPerDay, plannedWeldsPerDay].filter(
    (v): v is number => v != null && Number.isFinite(v) && v > 0
  );
  const raw = rates.length === 0 ? AXIS_FALLBACK_MAX : Math.max(...rates) * AXIS_WEEK_DAYS * AXIS_HEADROOM;
  // About six intervals, on a round step.
  const rough = raw / 6;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = (NICE_STEPS.find((s) => s * magnitude >= rough - 1e-9) ?? 10) * magnitude;
  const count = Math.ceil(raw / step - 1e-9);
  return { max: count * step, ticks: Array.from({ length: count + 1 }, (_, i) => i * step) };
}

/** Height of `value` on the axis in percent, capped at the top; `cut` when it does not fit. */
export function axisHeight(value: number, axis: WeldAxis): { percent: number; cut: boolean } {
  if (!(value > 0)) return { percent: 0, cut: false };
  return value > axis.max ? { percent: 100, cut: true } : { percent: (value / axis.max) * 100, cut: false };
}
