declare const __BUILD_NONCE__: string;
declare const __ENABLE_PROBE__: boolean;

export const BUILD_NONCE: string = typeof __BUILD_NONCE__ === 'string' ? __BUILD_NONCE__ : 'taro-clean-v1';
export const ENABLE_PROBE: boolean = typeof __ENABLE_PROBE__ === 'boolean' ? __ENABLE_PROBE__ : true;

export function computeRuntimeSentinel(seed: number): string {
  const mixed = ((seed * 31) ^ 0x5a) + BUILD_NONCE.length;
  return `RT:${BUILD_NONCE}:${mixed}`;
}
