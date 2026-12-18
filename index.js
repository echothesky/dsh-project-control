/**
 * dsh-project-control npm entrypoint.
 *
 * The public Host plugin contract is re-exported from internal modules under
 * `lib/`; the package manifest keeps this file as its single `main` entry so
 * existing `dsh plugin add` installs and direct imports remain compatible.
 *
 * @module dsh-project
 */
export { name, inject, apply } from './lib/plugin.js'
