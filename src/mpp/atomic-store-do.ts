/**
 * AtomicStoreDO: the class bound as ATOMIC_STORE. To keep additional state in
 * the same store, override `handleOperation` here.
 */
import { AtomicStoreCore } from './atomic-store-core'

export type * from './atomic-store-core'

export class AtomicStoreDO extends AtomicStoreCore {}
