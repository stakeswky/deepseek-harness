/**
 * Takes the single-instance lock and returns, leaving the process to exit on
 * its own with no signal and no teardown — the shape a `-14` produces when the
 * poll loop ends and nothing else holds the event loop open.
 * @module
 */

import { acquireInstanceLock } from '../../src/lock.ts'

const [lockPath] = process.argv.slice(2)
if (lockPath === undefined) throw new Error('usage: lock-exit.ts <lockPath>')
await acquireInstanceLock(lockPath)
process.stdout.write('held\n')
