/**
 * The MCP server one connection gets: the /mcp route builds it per request, and Settings builds the same one to know
 * which tools that connection should see now (guided setup, round 2 §17b).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Access } from '../discussions/types.js';
import { buildMcpServer } from '../mcp/server.js';
import type { AppDeps } from './app.js';
import { coachingOn } from '../learning/coaching.js';
import { discussionsOn, sharedSkillsOn } from '../features/switches.js';
import { healthOf } from './healthData.js';

export function mcpServerFor(d: AppDeps, o: { actorName: string; access: Access; projects?: string[]; clientId?: string; grantId?: string; publicUrl?: URL; onSetup?: (n: number) => void }): McpServer {
  return buildMcpServer(d.service, o.actorName, {
    registry: d.registry,
    growth: d.growth,
    learning: d.learning,
    pages: d.pages,
    notes: d.notes,
    discussions: d.discussions,
    reviews: d.reviews,
    access: o.access,
    askCommands: d.askCommands,
    localMode: d.localMode,
    clientId: o.clientId,
    images: d.images,
    diagramChecks: d.diagramChecks,
    uploadLinks: d.uploadLinks,
    grantId: o.grantId,
    // The address this request actually reached (the Reach address through the public door), for links an assistant must open.
    publicUrl: o.publicUrl ?? d.publicUrl,
    projects: o.projects,
    onSetup: o.onSetup,
    skills: d.skills,
    tidy: d.tidy,
    upkeep: d.upkeep,
    savesWait: (id) => d.provider.grantSavesWait(id),
    health: () => healthOf(d, d.now()),
    projectHealth: (name) => d.projects.healthFor(name, d.now()),
    allProjectHealth: () => d.projects.healthAll(d.now()),
    // Read for each connection, so flipping a switch applies to the next one without a restart.
    coaching: coachingOn(d.store),
    discussionsEnabled: discussionsOn(d.store),
    sharedSkills: sharedSkillsOn(d.store),
  });
}
