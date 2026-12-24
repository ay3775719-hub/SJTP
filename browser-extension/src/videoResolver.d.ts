export function resolvePageVideo(
  input: { provider: string; pageUrl?: string; source?: string; allowFallback?: boolean },
  target?: HTMLVideoElement
): { mediaUrl?: string; posterUrl?: string; changed?: boolean }
