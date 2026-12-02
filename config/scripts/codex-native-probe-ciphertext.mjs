function syntheticEnvelope(byte, blocks) {
  const bytes = Buffer.alloc(57 + 16 * blocks)
  bytes[0] = 0x80
  bytes.fill(byte, 9)
  return bytes.toString('base64url')
}

// Transport-shape fixtures only; these have no valid MAC, key or decryptable provider content.
export const SYNTHETIC_REASONING_CIPHERTEXT = syntheticEnvelope(0x53, 4096)
export const SYNTHETIC_COMPACTION_CIPHERTEXT = syntheticEnvelope(0x43, 8192)
