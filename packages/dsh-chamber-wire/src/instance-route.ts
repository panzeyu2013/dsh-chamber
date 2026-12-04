/** Local proxy routing metadata. Neither the marker nor the proof goes upstream. */
export const INSTANCE_SOURCE_SEGMENT = '_source'

export function isRemoteSourceProof(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function sourceBoundBasePath(basePath: string, proof: string): string {
  if (!isRemoteSourceProof(proof)) throw new Error('invalid remote source proof')
  return `${basePath}/${INSTANCE_SOURCE_SEGMENT}/${proof}`
}
