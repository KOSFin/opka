import { setTimeout as delay } from 'node:timers/promises'
import type { CodexEngineSessions } from './codex-engine-sessions'
import type { CodexEngineLifecycle } from './codex-engine-lifecycle'
import type { EngineGrantDescriptor, EngineGrantAccount } from './engine-grant-files'

type Options = {
  queueTimeoutMs: number
  sessions: CodexEngineSessions
  lifecycle: CodexEngineLifecycle
  connections(): EngineGrantDescriptor[]
  accounts(): EngineGrantAccount[]
  closing(): boolean
  transition(parent: AbortSignal, operation: (signal: AbortSignal) => Promise<void>): Promise<void>
}

const RESTART_RETRY_DELAY_MS = 1000

/** Restart only after healthy requests drain and the execution host proves engine exit. */
export class CodexEngineRequestRecovery {
  phase: 'idle' | 'waiting-for-idle' | 'proving-exit' | 'restarting' | 'ready' | 'fenced' = 'idle'
  failureCode: 'idle-wait-cancelled' | 'exit-or-cleanup-unverifiable' | 'restart-failed' | null =
    null
  private active: Promise<void> | undefined
  private restartPending = false
  private retryAfter = 0
  private recoveryStartedAt = 0
  private queueTimeoutReported = false
  private readonly waiters = new Set<(error?: Error) => void>()
  private readonly controller = new AbortController()
  constructor(private readonly options: Options) {}
  request(): void {
    if (this.active || this.options.closing() || this.controller.signal.aborted) {
      return
    }
    this.recoveryStartedAt = performance.now()
    this.queueTimeoutReported = false
    this.active = this.recover().then(
      () => {
        this.report('finished')
        this.settleWaiters()
      },
      () => {
        if (this.restartPending) {
          this.retryAfter = performance.now() + RESTART_RETRY_DELAY_MS
        }
        this.failureCode =
          this.phase === 'restarting'
            ? 'restart-failed'
            : this.phase === 'waiting-for-idle'
              ? 'idle-wait-cancelled'
              : 'exit-or-cleanup-unverifiable'
        this.phase = 'fenced'
        this.report('failed')
        this.settleWaiters(new Error('Native engine recovery remains fenced.'))
      }
    )
  }
  private report(event: 'started' | 'queue-timeout' | 'finished' | 'failed'): void {
    console.warn('[codex-routing] engine recovery', {
      event,
      phase: this.phase,
      failureCode: this.failureCode,
      elapsedMs: Math.round(performance.now() - this.recoveryStartedAt),
      queued: this.waiters.size,
      sessions: this.options.sessions.size,
      hasHeldRequests: this.options.sessions.hasHeldRequests,
      restartPending: this.restartPending
    })
  }
  private settleWaiters(error?: Error): void {
    this.active = undefined
    this.waiters.forEach((finish) => finish(error))
  }
  async waitForReady(signal: AbortSignal, token: string): Promise<void> {
    signal.throwIfAborted()
    const recovering = this.options.sessions.readRecoveringSessionState(token)
    if (this.restartPending) {
      if (recovering === undefined) {
        return
      }
      this.request()
    }
    if (
      !this.active ||
      (this.phase === 'waiting-for-idle' && !this.restartPending && !recovering)
    ) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error) => {
        if (settled) {
          return
        }
        settled = true
        this.waiters.delete(finish)
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }
      const abort = () => finish(new Error('Native engine recovery wait was cancelled.'))
      const timer = setTimeout(() => {
        if (!this.queueTimeoutReported) {
          this.queueTimeoutReported = true
          this.report('queue-timeout')
        }
        finish(
          Object.assign(new Error('Native engine recovery queue deadline elapsed.'), {
            code: 'RECOVERY_QUEUE_TIMEOUT'
          })
        )
      }, this.options.queueTimeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.add(finish)
      if (signal.aborted) {
        abort()
      }
    })
  }
  shutdown(): void {
    this.controller.abort()
  }
  private async recover(): Promise<void> {
    const { sessions, lifecycle } = this.options
    this.failureCode = null
    this.phase = 'waiting-for-idle'
    this.report('started')
    const retryDelay = this.retryAfter - performance.now()
    if (this.restartPending && retryDelay > 0) {
      await delay(retryDelay, undefined, { signal: this.controller.signal })
    }
    // Healthy model turns may outlive the short engine-transition deadline.
    await sessions.waitForNonHeldRequests(this.controller.signal)
    if (!this.restartPending && !sessions.hasHeldRequests) {
      this.phase = 'ready'
      return
    }
    // Stop admitting independent work before acquiring the exclusive restart barrier.
    this.phase = 'proving-exit'
    await this.options.transition(this.controller.signal, async (signal) => {
      await sessions.waitForNonHeldRequests(signal)
      const held = sessions.hasHeldRequests
      if (!this.restartPending && !held) {
        this.phase = 'ready'
        return
      }
      const adopted = held ? [] : this.options.connections()
      if (adopted.length === 0 || !adopted.every((connection) => lifecycle.ready(connection))) {
        await lifecycle.stop()
        this.restartPending = true
        if (held) {
          await sessions.releaseHeldRequestsAfterEngineExit(signal)
        }
        this.phase = 'restarting'
        const connections = this.options.connections()
        if (!connections.length) {
          throw new Error('No verified engine account is connected.')
        }
        await lifecycle.start(connections, signal, this.options.accounts())
      }
      signal.throwIfAborted()
      sessions.resumeAfterEngineRecovery()
      this.restartPending = false
      this.retryAfter = 0
      this.phase = 'ready'
    })
  }
}
