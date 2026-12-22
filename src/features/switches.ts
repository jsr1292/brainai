import type { MemoryStore } from '../memory/store.js';

/** The owner's brain-wide choices (brain_switches): 'on' while enabled; no row means off (except SETTLE_SWITCH, on unless 'off'). */
export const DISCUSSIONS_SWITCH = 'discussions';
export const SKILLS_SWITCH = 'shared_skills';

/** Whether Discussions tools and rule are on for Full connections in this brain, read each time it is asked. */
export const discussionsOn = (store: Pick<MemoryStore, 'switchValue'>): boolean => store.switchValue(DISCUSSIONS_SWITCH) === 'on';

/** Whether Shared skills tools and rule are on for Full connections in this brain, read each time it is asked. */
export const sharedSkillsOn = (store: Pick<MemoryStore, 'switchValue'>): boolean => store.switchValue(SKILLS_SWITCH) === 'on';

/** Settle unanswered suggestions by themselves (src/memory/settle.ts): on unless the owner turned it off. */
export const SETTLE_SWITCH = 'self_settle';
export const selfSettleOn = (store: Pick<MemoryStore, 'switchValue'>): boolean => store.switchValue(SETTLE_SWITCH) !== 'off';
