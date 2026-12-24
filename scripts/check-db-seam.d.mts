// Типы для scripts/check-db-seam.mjs (его тест — packages/db/src/seam.test.ts на TypeScript).
export const SEAM_DIR: string;
export const MIGRATIONS_DIR: string;
export const JOURNAL_MIGRATIONS_DIR: string;
export function isClientPackage(spec: string): boolean;
export function looksLikeSql(text: string): boolean;
export function codeViolations(path: string, source: string): string[];
export function stripSqlComments(sql: string): string;
export function migrationViolations(path: string, source: string): string[];
export function checkFiles(files: ReadonlyArray<{ path: string; read(): string | null }>): string[];
export function repoFiles(root: string): Array<{ path: string; read(): string }>;
export function checkRepo(root: string): string[];
export const KNOWN_EXCEPTIONS: ReadonlyArray<{ path: string; rule: string; sha256: string; reason: string }>;
