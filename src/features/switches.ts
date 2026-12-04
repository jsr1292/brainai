import type { MemoryStore } from '../memory/store.js';

/** The owner's brain-wide choices (brain_switches): 'on' while enabled; no row means off. */
export const DISCUSSIONS_SWITCH = 'discussions';
export const SKILLS_SWITCH = 'shared_skills';

/** Whether Discussions tools and rule are on for Full connections in this brain, read each time it is asked. */
export const discussionsOn = (store: Pick<MemoryStore, 'switchValue'>): boolean => store.switchValue(DISCUSSIONS_SWITCH) === 'on';

/** Whether Shared skills tools and rule are on for Full connections in this brain, read each time it is asked. */
export const sharedSkillsOn = (store: Pick<MemoryStore, 'switchValue'>): boolean => store.switchValue(SKILLS_SWITCH) === 'on';
