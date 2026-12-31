import { facebook } from './facebook.ts';
import { instagram } from './instagram.ts';
import { linkedin } from './linkedin.ts';
import { tiktok } from './tiktok.ts';
import type { PlatformName, Provider } from './types.ts';

export const providers: Record<PlatformName, Provider> = { instagram, facebook, tiktok, linkedin };
export const isPlatform = (value: string): value is PlatformName => Object.hasOwn(providers, value);
