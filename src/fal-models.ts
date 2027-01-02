/**
 * fal.ai video models on Microsoft Foundry: their route root under /providers/falai/v1/ (verified
 * live; the v1 segment is required, the blog's prose omits it), an optional
 * tier suffix placed after the mode route, and the modes they accept. Source: "Build a multi-model
 * video generation workflow with fal on Microsoft Foundry" (Microsoft Foundry blog). A model missing
 * here cannot be added; extend the table when Foundry publishes its routes.
 */
export interface FalRoute { root: string; suffix?: string; modes: readonly FalMode[] }
export type FalMode = 'text-to-video' | 'image-to-video' | 'reference-to-video';
export const FAL_MODES: readonly FalMode[] = ['text-to-video', 'image-to-video', 'reference-to-video'];

const ROUTES: Record<string, FalRoute> = {
  'fal-kling-v3-pro': { root: 'kling/v3/pro', modes: ['text-to-video', 'image-to-video'] },
  'fal-minimax-h3-max': { root: 'minimax/h3-max', modes: ['text-to-video', 'image-to-video', 'reference-to-video'] },
  'fal-minimax-h3-max-turbo': { root: 'minimax/h3-max-turbo', modes: ['text-to-video', 'image-to-video'] },
  'fal-ltx-2.5-pro': { root: 'lightricks/ltx-2.5', suffix: '/pro', modes: ['text-to-video', 'image-to-video'] },
  'fal-ltx-2.5-fast': { root: 'lightricks/ltx-2.5', suffix: '/fast', modes: ['text-to-video', 'image-to-video'] },
};

export function falRoute(modelName: string): FalRoute | undefined { return ROUTES[modelName.toLowerCase()]; }
