import type { Readable, Writable } from 'node:stream';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<{
    type: 'text' | 'image';
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
  isError?: boolean;
}

export interface McpSessionManagerStats {
  activeSessions: number;
  warmProviders: number;
  maxSessions: number;
  sessionIdleTtlMs: number;
  warmPoolMaxSize: number;
  warmPoolTtlMs: number;
  totalEvictedLru: number;
  totalEvictedTtl: number;
  artifactInvalidations?: number;
}

export interface McpToolset {
  toolDefinitions: McpToolDefinition[];
  callTool(name: string, rawArgs?: Record<string, unknown>): Promise<McpToolResult>;
  closeAll(): Promise<void>;
  getStats(): McpSessionManagerStats;
}

export interface McpStdioServerHandle {
  shutdown(): Promise<void>;
  toolset: McpToolset;
}

export function startMcpStdioServer(opts?: {
  input?: Readable;
  output?: Writable;
}): Promise<McpStdioServerHandle>;
