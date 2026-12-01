/**
 * Thin root re-export. The implementation lives in `config/runtime.ts` so
 * lower layers (`utils/*`) can depend on configuration without importing the
 * repository root entry namespace, which also contains L4 dispatch code.
 * Importing this module still runs dotenv bootstrap exactly once.
 */
export * from './config/runtime.js';
