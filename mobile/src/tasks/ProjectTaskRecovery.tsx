import { useRef, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { z } from 'zod'
import type { RpcClient } from '../transport/rpc-client'
import { bindDeferredRpcOperation, defineRpcOperation } from '../transport/rpc-operation'
import { rpcResultVariant } from '../transport/rpc-operation-result-reader'
import { PickerModal } from '../components/PickerModal'
import type { MobileProjectTask } from './project-task-rpc'
import { captureTaskEditContext, taskEditContextMatches } from './project-task-edit-context'
import { editorStyles as styles } from './project-task-editor-styles'

const Inspection = z.object({
  attemptId: z.string(),
  address: z.string().nullable(),
  status: z.enum(['live', 'unverifiable', 'exited']),
  released: z.boolean()
})
const inspectOwner = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'project-tasks.inspect-session',
    method: 'projectTask.inspectSession',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('session-inspection', Inspection)
  })
)
const releaseOwner = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'project-tasks.release-session',
    method: 'projectTask.releaseSession',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('session-released', z.unknown())
  })
)

type Props = {
  client: RpcClient | null
  connected: boolean
  worktree: string
  executionHostId: string
  task: MobileProjectTask
  attemptId: string
  onDone: () => void
}
export function ProjectTaskRecovery(props: Props) {
  const latest = useRef(props)
  latest.current = props
  const [inspection, setInspection] = useState<z.infer<typeof Inspection> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const observedOwner = useRef<ReturnType<typeof captureTaskEditContext> | null>(null)
  const owner = captureTaskEditContext(props)
  const current = () =>
    taskEditContextMatches(owner, latest.current) &&
    props.task.id === latest.current.task.id &&
    props.task.revision === latest.current.task.revision &&
    props.attemptId === latest.current.attemptId &&
    latest.current.connected
  const params = {
    worktree: props.worktree,
    id: props.task.id,
    revision: props.task.revision,
    expectedExecutionHostId: props.executionHostId,
    attempt: props.attemptId
  }
  const disabled = busy || !props.connected || !props.client || !props.executionHostId
  async function inspect() {
    if (disabled || !props.client) {
      return
    }
    setBusy(true)
    setError('')
    setInspection(null)
    try {
      const result = inspectOwner.interpret(await inspectOwner.request(props.client, params))
      if (current() && result.attemptId === props.attemptId) {
        observedOwner.current = owner
        setInspection(result)
      }
    } catch (failure) {
      if (current()) {
        setError(
          failure instanceof Error
            ? failure.message
            : 'Could not inspect task owner. Refresh and retry.'
        )
      }
    } finally {
      setBusy(false)
    }
  }
  async function transfer() {
    if (disabled || !props.client || !inspection || !current()) {
      return
    }
    if (!observedOwner.current || !taskEditContextMatches(observedOwner.current, props)) {
      setError('Host connection changed. Inspect the task owner again before transferring.')
      return
    }
    setBusy(true)
    setError('')
    try {
      releaseOwner.interpret(
        await releaseOwner.request(props.client, {
          ...params,
          mode: inspection.status === 'exited' ? 'exited' : 'transfer',
          ...(inspection.status === 'unverifiable' ? { acknowledgeUnverifiable: true } : {})
        })
      )
      if (current()) {
        setInspection(null)
        props.onDone()
      }
    } catch (failure) {
      if (current()) {
        setError(
          failure instanceof Error ? failure.message : 'Transfer failed. Refresh before retrying.'
        )
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={styles.form}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        style={styles.button}
        onPress={() => void inspect()}
      >
        <Text style={styles.text}>Inspect task owner</Text>
      </Pressable>
      {inspection && !inspection.released ? (
        <>
          <Text style={styles.label}>
            Owner: {inspection.address ?? 'recorded terminal'} · {inspection.status}
          </Text>
          {inspection.status === 'unverifiable' ? (
            <Text style={styles.label}>
              Exit has not been confirmed. Its process may still be running.
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            style={styles.button}
            onPress={() => setConfirming(true)}
          >
            <Text style={styles.text}>
              {inspection.status === 'exited'
                ? 'Release exited attempt'
                : 'Transfer task authority'}
            </Text>
          </Pressable>
        </>
      ) : null}
      {inspection?.released ? (
        <Text style={styles.label}>Already released. Refresh to see the current owner.</Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <PickerModal
        visible={confirming}
        selected="cancel"
        title="Transfer task authority?"
        subtitle={`Attempt ${props.attemptId}. Owner ${inspection?.status ?? 'unverifiable'}. Revision ${props.task.revision}. This revokes the old chat’s task authority. Its process is not stopped and may continue editing files. Saved plan, approval and history are retained.`}
        options={[
          { value: 'cancel', label: 'Cancel' },
          {
            value: 'transfer',
            label:
              inspection?.status === 'exited'
                ? 'Release exited attempt'
                : 'Transfer task authority',
            disabled
          }
        ]}
        onClose={() => setConfirming(false)}
        onSelect={(value) => {
          if (value === 'transfer') {
            void transfer()
          }
        }}
      />
    </View>
  )
}
