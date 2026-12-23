/** A VIN is 17 letters and digits, without I, O or Q (ISO 3779). */
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

/** The VIN trimmed and upper-cased, or undefined if it isn't one. */
export function normaliseVin(value: string): string | undefined {
  const vin = value.trim().toUpperCase();
  return VIN.test(vin) ? vin : undefined;
}
