/**
 * Calibrates closeNudge (embeddingProfile.ts), the cut-off for the close facts listed after a save, on the labelled
 * pairs in calibrateCloseNudgeCases.ts, scored with the real search model as facts are embedded.
 *
 *   MODEL_DIR=./models node --import tsx src/scripts/calibrateCloseNudge.ts
 *
 * EMBED_MODEL=e5|gemma (default gemma). Only reads the model folder. A pair at or above the duplicate threshold is
 * refused as a duplicate before the note applies, so the table leaves those out.
 */
import { cosine, createLocalEmbedder } from '../memory/embedder.js';
import { profileFor } from '../memory/embeddingProfile.js';
import { embedText } from '../memory/keys.js';
import { closeCases } from './calibrateCloseNudgeCases.js';

const profile = profileFor(process.env.EMBED_MODEL);
const embedder = await createLocalEmbedder({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false, model: profile });
const vector = (text: string) => embedder.embed(embedText(text, ''), 'passage');

const scores: { conflict: number[]; topic: number[]; reworded: number[] } = { conflict: [], topic: [], reworded: [] };
for (const [, base, conflict, topic, reworded] of closeCases) {
  const v = await vector(base);
  scores.conflict.push(cosine(v, await vector(conflict)));
  scores.topic.push(cosine(v, await vector(topic)));
  if (reworded !== undefined) scores.reworded.push(cosine(v, await vector(reworded)));
}

const below = (xs: number[]) => xs.filter((s) => s < profile.duplicate);
const conflicts = below(scores.conflict);
const topics = below(scores.topic);
const pct = (n: number, of: number) => `${of === 0 ? 0 : Math.round((100 * n) / of)}%`;
console.log(`Profile ${profile.id}: duplicate ${profile.duplicate}, closeNudge now ${profile.closeNudge}, ${closeCases.length} base facts`);
for (const [name, xs] of Object.entries(scores)) {
  const s = [...xs].sort((a, b) => a - b);
  console.log(`${name}: ${s.length} pairs, ${s.length - below(s).length} at or above duplicate, median ${s[Math.floor(s.length / 2)]!.toFixed(3)}, range ${s[0]!.toFixed(3)} to ${s.at(-1)!.toFixed(3)}`);
}
console.log('\n| cut-off | conflicts listed | same-topic listed | precision |\n|---:|---:|---:|---:|');
// Gemma: 0.60 to 0.77; e5's scores crowd near the top: from its close-facts floor to just below duplicate.
const [from, to] = profile.id === 'gemma' ? [60, 77] : [86, 92];
for (let c = from; c <= to; c++) {
  const cut = c / 100;
  const hit = conflicts.filter((s) => s >= cut).length;
  const noise = topics.filter((s) => s >= cut).length;
  console.log(`| ${cut.toFixed(2)} | ${hit}/${conflicts.length} (${pct(hit, conflicts.length)}) | ${noise}/${topics.length} (${pct(noise, topics.length)}) | ${pct(hit, hit + noise)} |`);
}
