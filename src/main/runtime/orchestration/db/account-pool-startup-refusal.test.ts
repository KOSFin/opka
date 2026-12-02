import { ACCOUNT_POOL_ASSIGNMENTS_SQL } from './account-pool-assignments'
import { expect, it } from 'vitest'
import { nativeAccountPoolFenceFixture } from './account-pool-native-fence-fixture'

it('releases only the exact unconsumed pending PTY generation under one transaction', () => {
  const f = nativeAccountPoolFenceFixture()
  const pending = f.store.acquireAccountPoolAssignment({ ...f.args, ownerKey: 'pty:pending' })
  const other = f.store.acquireAccountPoolAssignment({ ...f.args, ownerKey: 'pty:other' })
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: pending.ownerKey,
    ptyId: 'pty',
    incarnationId: 'generation'
  })
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: other.ownerKey,
    ptyId: 'pty',
    incarnationId: 'other-generation'
  })
  const args = {
    provider: 'codex' as const,
    ptyId: 'pty',
    incarnationId: 'generation',
    assertCurrent: () => false
  }
  f.store.releaseUnconsumedNativeCliStartup(args)
  expect(f.store.listAccountPoolAssignments()).toHaveLength(2)
  f.store.releaseUnconsumedNativeCliStartup({ ...args, assertCurrent: () => true })
  f.store.releaseUnconsumedNativeCliStartup({ ...args, assertCurrent: () => true })
  expect(f.store.listAccountPoolAssignments().map((row) => row.ownerKey)).toEqual([other.ownerKey])
})

it('retains a consumed replacement claim and never creates a reservation for source refusal', () => {
  const f = nativeAccountPoolFenceFixture()
  const args = {
    provider: 'codex' as const,
    ptyId: 'pty',
    incarnationId: 'generation',
    assertCurrent: () => true
  }
  f.store.releaseUnconsumedNativeCliStartup(args)
  expect(f.store.listAccountPoolAssignments()).toEqual([])
  const pending = f.store.acquireAccountPoolAssignment({ ...f.args, ownerKey: 'pty:pending' })
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: pending.ownerKey,
    ptyId: 'pty',
    incarnationId: 'generation'
  })
  f.store.acquireAccountPoolAssignment({
    ...f.args,
    ownerKey: 'native:replacement',
    replacesOwnerKey: pending.ownerKey
  })
  f.store.releaseUnconsumedNativeCliStartup(args)
  expect(f.store.listAccountPoolAssignments().map((row) => row.ownerKey)).toContain(
    pending.ownerKey
  )
})

it('retains exact bootstrap provenance across schema reopen without backfilling released unproven rows', () => {
  const f = nativeAccountPoolFenceFixture()
  const original = f.store.acquireAccountPoolAssignment({ ...f.args, ownerKey: 'pty:bootstrap' })
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: original.ownerKey,
    ptyId: 'same-pane',
    incarnationId: 'same-process'
  })
  // Simulate the previous schema before the normal product initialization.
  f.store.db.exec('DROP TABLE account_pool_bootstrap_bindings')
  f.store.db.exec(ACCOUNT_POOL_ASSIGNMENTS_SQL)
  f.store.releaseAccountPoolAssignment(original.ownerKey)
  f.store.db.exec(ACCOUNT_POOL_ASSIGNMENTS_SQL)
  const proof = {
    ownerKey: original.ownerKey,
    provider: 'codex' as const,
    accountId: original.accountId,
    ptyId: 'same-pane',
    incarnationId: 'same-process'
  }
  expect(f.store.isReleasedAccountPoolBootstrap(proof)).toBe(true)
  expect(f.store.listAccountPoolAssignments()).toEqual([])
  for (const changed of [
    { ownerKey: 'pty:foreign' },
    { ptyId: 'foreign' },
    { incarnationId: 'replaced' },
    { accountId: 'manual' },
    { provider: 'claude' as const }
  ]) {
    expect(f.store.isReleasedAccountPoolBootstrap({ ...proof, ...changed })).toBe(false)
  }
  const old = f.store.acquireAccountPoolAssignment({
    ...f.args,
    ownerKey: 'pty:released-before-upgrade'
  })
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: old.ownerKey,
    ptyId: 'same-pane',
    incarnationId: 'same-process'
  })
  f.store.releaseAccountPoolAssignment(old.ownerKey)
  f.store.db
    .prepare('DELETE FROM account_pool_bootstrap_bindings WHERE owner_key=?')
    .run(old.ownerKey)
  f.store.db.exec(ACCOUNT_POOL_ASSIGNMENTS_SQL)
  expect(
    f.store.isReleasedAccountPoolBootstrap({
      ...proof,
      ownerKey: old.ownerKey,
      accountId: old.accountId
    })
  ).toBe(false)
})

it('does not manufacture bootstrap provenance if the actual saved binding wins a different PTY', () => {
  const f = nativeAccountPoolFenceFixture()
  const original = f.store.acquireAccountPoolAssignment({
    ...f.args,
    ownerKey: 'pty:conflicting-bind'
  })
  // Reproduce a writer winning the insert after the host's precondition read.
  f.store.db.exec(`CREATE TEMP TRIGGER synthetic_bootstrap_binding_race
    BEFORE INSERT ON account_pool_pty_bindings WHEN NEW.owner_key='pty:conflicting-bind'
    BEGIN
      INSERT INTO account_pool_pty_bindings(owner_key, pty_id, incarnation_id)
      VALUES(NEW.owner_key, 'winning-pty', 'winning-incarnation');
      SELECT RAISE(IGNORE);
    END`)
  f.store.bindAccountPoolAssignmentPty({
    ownerKey: original.ownerKey,
    ptyId: 'requested-pty',
    incarnationId: 'requested-incarnation'
  })
  expect(f.store.listAccountPoolAssignments()[0]).toMatchObject({
    ptyId: 'winning-pty',
    incarnationId: 'winning-incarnation'
  })
  f.store.releaseAccountPoolAssignment(original.ownerKey)
  const proof = {
    ownerKey: original.ownerKey,
    provider: 'codex' as const,
    accountId: original.accountId
  }
  expect(
    f.store.isReleasedAccountPoolBootstrap({
      ...proof,
      ptyId: 'requested-pty',
      incarnationId: 'requested-incarnation'
    })
  ).toBe(false)
  expect(
    f.store.isReleasedAccountPoolBootstrap({
      ...proof,
      ptyId: 'winning-pty',
      incarnationId: 'winning-incarnation'
    })
  ).toBe(false)
})
