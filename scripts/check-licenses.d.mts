// Типы для scripts/check-licenses.mjs (тест — packages/db/src/license-exceptions.test.ts).
export interface LicenseException {
  package: string;
  license: string;
  scope: string;
  reason: string;
}
export function verdict(expr: string): 'allowed' | 'forbidden' | 'unknown';
export function checkPackages(
  groups: Record<string, Array<{ name: string; versions: string[] }>>,
  prodNames: Set<string>,
  exceptions: LicenseException[],
): { errors: string[]; notes: string[]; count: number };
