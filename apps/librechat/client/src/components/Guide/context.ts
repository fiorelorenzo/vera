import { createContext } from 'react';
import type { GuidePlace } from './places';

/** TENANT-ONLY. The Settings area on show, so that its title draws the "?" beside itself (`AreaIntro`). */
export const GuideAreaContext = createContext<GuidePlace | null>(null);
