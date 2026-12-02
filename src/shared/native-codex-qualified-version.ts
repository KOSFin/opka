export type NativeCodexQualifiedVersion = '0.166.0' | '0.172.0'

export function isQualifiedNativeCodexVersion(
  version: string | null | undefined
): version is NativeCodexQualifiedVersion {
  return version === '0.166.0' || version === '0.172.0'
}
