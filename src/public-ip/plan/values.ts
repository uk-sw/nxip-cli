// Small readers for plan values, which arrive as untyped JSON. Each one
// says what it does with an absent value, because in a plan "absent",
// "null" and "unknown until apply" are three different answers.

import type { PlanValues } from './types.js';

export function get(values: PlanValues | null | undefined, key: string): unknown {
  return values ? values[key] : undefined;
}

/** True only for a literal true. Providers that model a bool as a string (aws_launch_template) send "true". */
export function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

export function isFalse(value: unknown): boolean {
  return value === false || value === 'false';
}

/** Whether `after_unknown` marks the attribute, or anything inside it, as known only after apply. */
export function isUnknown(unknown: PlanValues | null | undefined, key: string): boolean {
  const marker = unknown ? unknown[key] : undefined;
  if (marker === true) return true;
  if (Array.isArray(marker)) return marker.some((m) => m === true);
  return false;
}

/** A non-empty string, or null. Providers write "" for an unset optional string in state. */
export function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function objects(value: unknown): PlanValues[] {
  return list(value).filter((v): v is PlanValues => typeof v === 'object' && v !== null && !Array.isArray(v));
}
