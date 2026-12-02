import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const Sha = z.string().regex(/^[a-f0-9]{64}$/)
export const NativeProbePair = z.strictObject({
  schema: z.literal(1),
  target: z.enum(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']),
  cli: z.strictObject({ version: z.enum(['0.166.0', '0.172.0']), sha256: Sha }),
  engine: z.strictObject({ sha256: Sha }),
  model: z.enum(['probe-a', 'gpt-6.1-sol', 'gpt-6.2-sol']),
  providerId: z.enum(['openai', 'opka_runtime']),
  catalog: z
    .strictObject({
      sha256: Sha,
      bytes: z
        .number()
        .int()
        .positive()
        .max(2 * 1024 * 1024)
    })
    .optional()
})

/** An operator-supplied fixture pin never adds a production-qualified CLI version. */
export async function readNativeProbePair(path, target = `${process.platform}-${process.arch}`) {
  if (!isAbsolute(path)) {
    throw new Error('An absolute synthetic compatibility pair manifest is required')
  }
  const file = await lstat(path)
  if (!file.isFile() || file.isSymbolicLink() || file.size > 4096) {
    throw new Error('Synthetic compatibility pair manifest is unavailable')
  }
  const pair = NativeProbePair.parse(JSON.parse(await readFile(path, 'utf8')))
  if (pair.target !== target) {
    throw new Error('Synthetic compatibility pair belongs to another execution host target')
  }
  return pair
}
