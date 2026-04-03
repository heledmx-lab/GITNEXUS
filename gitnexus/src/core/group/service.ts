/**
 * Group orchestration shared by MCP (LocalBackend) and CLI.
 * DB access is injected via GroupToolPort so this module stays free of LocalBackend private API.
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { checkStaleness } from '../git-staleness.js';
import { loadGroupConfig } from './config-parser.js';
import {
  createGroupDir,
  getDefaultGitnexusDir,
  getGroupDir,
  listGroups,
  readContractRegistry,
} from './storage.js';
import { syncGroup } from './sync.js';
import { readNpmManifest } from './extractors/manifest-reader.js';

export interface GroupRepoHandle {
  id: string;
  name: string;
  repoPath: string;
  storagePath: string;
  indexedAt?: string;
  lastCommit?: string;
}

export interface GroupToolPort {
  resolveRepo(repoParam?: string): Promise<GroupRepoHandle>;
  impact(
    repo: GroupRepoHandle,
    params: {
      target: string;
      direction: 'upstream' | 'downstream';
      maxDepth?: number;
      relationTypes?: string[];
      includeTests?: boolean;
      minConfidence?: number;
    },
  ): Promise<unknown>;
  query(
    repo: GroupRepoHandle,
    params: {
      query: string;
      task_context?: string;
      goal?: string;
      limit?: number;
      max_symbols?: number;
      include_content?: boolean;
    },
  ): Promise<unknown>;
  impactByUid(
    repoId: string,
    uid: string,
    direction: string,
    opts: {
      maxDepth: number;
      relationTypes: string[];
      minConfidence: number;
      includeTests: boolean;
    },
  ): Promise<unknown | null>;
}

function repoInSubgroup(repoPath: string, subgroup?: string): boolean {
  if (!subgroup?.trim()) return true;
  const s = subgroup.replace(/\/+$/, '');
  return repoPath === s || repoPath.startsWith(`${s}/`);
}

export class GroupService {
  constructor(private readonly port: GroupToolPort) {}

  async groupList(params: Record<string, unknown>): Promise<unknown> {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) {
      const groups = await listGroups();
      return { groups };
    }
    const groupDir = getGroupDir(getDefaultGitnexusDir(), name);
    const config = await loadGroupConfig(groupDir);
    return {
      name: config.name,
      description: config.description,
      repos: config.repos,
      links: config.links,
    };
  }

  async groupSync(params: Record<string, unknown>): Promise<unknown> {
    const name = String(params.name ?? '').trim();
    if (!name) return { error: 'name is required' };
    const groupDir = getGroupDir(getDefaultGitnexusDir(), name);
    const config = await loadGroupConfig(groupDir);
    const result = await syncGroup(config, {
      groupDir,
      exactOnly: Boolean(params.exactOnly),
      skipEmbeddings: Boolean(params.skipEmbeddings),
      allowStale: Boolean(params.allowStale),
      verbose: Boolean(params.verbose),
    });
    return {
      contracts: result.contracts.length,
      crossLinks: result.crossLinks.length,
      unmatched: result.unmatched.length,
      missingRepos: result.missingRepos,
    };
  }

  async groupContracts(params: Record<string, unknown>): Promise<unknown> {
    const name = String(params.name ?? '').trim();
    if (!name) return { error: 'name is required' };
    const groupDir = getGroupDir(getDefaultGitnexusDir(), name);
    const registry = await readContractRegistry(groupDir);
    if (!registry) {
      return { error: `No contracts.json for group "${name}". Run group_sync first.` };
    }
    let contracts = registry.contracts;
    if (params.type) contracts = contracts.filter((c) => c.type === params.type);
    if (params.repo) contracts = contracts.filter((c) => c.repo === params.repo);
    if (params.unmatchedOnly) {
      const matchedIds = new Set(
        registry.crossLinks.flatMap((l) => [
          `${l.from.repo}::${l.contractId}`,
          `${l.to.repo}::${l.contractId}`,
        ]),
      );
      contracts = contracts.filter((c) => !matchedIds.has(`${c.repo}::${c.contractId}`));
    }
    return { contracts, crossLinks: registry.crossLinks };
  }

  async groupQuery(params: Record<string, unknown>): Promise<unknown> {
    const name = String(params.name ?? '').trim();
    const queryText = String(params.query ?? '').trim();
    if (!name || !queryText) return { error: 'name and query are required' };

    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 5;
    const subgroup = typeof params.subgroup === 'string' ? params.subgroup : undefined;
    const groupDir = getGroupDir(getDefaultGitnexusDir(), name);
    const config = await loadGroupConfig(groupDir);

    const perRepo: Array<{ repo: string; score: number; processes: unknown[] }> = [];
    for (const [repoPath, registryName] of Object.entries(config.repos)) {
      if (!repoInSubgroup(repoPath, subgroup)) continue;
      try {
        const repoObj = await this.port.resolveRepo(registryName);
        const queryResult = (await this.port.query(repoObj, {
          query: queryText,
          limit,
          max_symbols: 10,
          include_content: false,
        })) as { processes?: Array<Record<string, unknown>> };
        const processes = queryResult.processes || [];
        const scored = processes.map((p, idx) => ({
          ...p,
          _rrf_score: 1 / (idx + 1 + 60),
          _repo: repoPath,
        }));
        perRepo.push({ repo: repoPath, score: 0, processes: scored });
      } catch {
        perRepo.push({ repo: repoPath, score: 0, processes: [] });
      }
    }

    const allProcesses = perRepo.flatMap((r) => r.processes as Array<Record<string, unknown>>);
    allProcesses.sort((a, b) => (b._rrf_score as number) - (a._rrf_score as number));
    const topN = allProcesses.slice(0, limit);

    return {
      group: name,
      query: queryText,
      results: topN,
      per_repo: perRepo.map((r) => ({ repo: r.repo, count: r.processes.length })),
    };
  }

  async groupStatus(params: Record<string, unknown>): Promise<unknown> {
    const name = String(params.name ?? '').trim();
    if (!name) return { error: 'name is required' };
    const groupDir = getGroupDir(getDefaultGitnexusDir(), name);
    const config = await loadGroupConfig(groupDir);
    const registry = await readContractRegistry(groupDir);

    const repoStatuses: Record<
      string,
      {
        indexStale: boolean;
        contractsStale: boolean;
        missing: boolean;
        commitsBehind?: number;
      }
    > = {};

    const fsp = await import('node:fs/promises');
    const pathMod = await import('node:path');

    for (const [repoPath, registryName] of Object.entries(config.repos)) {
      try {
        const repoObj = await this.port.resolveRepo(registryName);
        const metaPath = pathMod.join(repoObj.storagePath, 'meta.json');
        const metaRaw = await fsp.readFile(metaPath, 'utf-8').catch(() => '{}');
        const meta = JSON.parse(metaRaw) as { lastCommit?: string; indexedAt?: string };

        const staleness = meta.lastCommit
          ? checkStaleness(repoObj.repoPath, meta.lastCommit)
          : { isStale: true, commitsBehind: -1 };

        const snapshot = registry?.repoSnapshots[repoPath];
        const contractsStale =
          snapshot && meta.indexedAt ? snapshot.indexedAt !== meta.indexedAt : !snapshot;

        repoStatuses[repoPath] = {
          indexStale: staleness.isStale,
          contractsStale: Boolean(contractsStale),
          missing: false,
          commitsBehind: staleness.commitsBehind,
        };
      } catch {
        repoStatuses[repoPath] = { indexStale: false, contractsStale: false, missing: true };
      }
    }

    return {
      group: name,
      lastSync: registry?.generatedAt || null,
      missingRepos: registry?.missingRepos || [],
      repos: repoStatuses,
    };
  }

  /**
   * Auto-discover indexed repos in a directory and create a group with code-level dependency detection.
   */
  async groupDiscover(params: Record<string, unknown>): Promise<unknown> {
    const directory = typeof params.directory === 'string' ? params.directory.trim() : '';
    const groupName = typeof params.name === 'string' ? params.name.trim() : 'workspace';
    const force = Boolean(params.force);
    const skipSync = Boolean(params.skipSync);

    if (!directory) return { error: 'directory is required' };

    // List subdirectories and find indexed repos
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch {
      return { error: `Cannot read directory: ${directory}` };
    }

    const repos: Record<string, string> = {};
    const packages: Record<string, Record<string, string>> = {};
    const discoveredRepos: Array<{
      name: string;
      path: string;
      packageName: string | null;
    }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const repoPath = path.join(directory, entry.name);
      const metaPath = path.join(repoPath, '.gitnexus', 'meta.json');

      let metaExists = false;
      try {
        await fsp.access(metaPath);
        metaExists = true;
      } catch {
        // Not indexed
      }
      if (!metaExists) continue;

      // Find the registry name for this repo
      let registryName: string | null = null;
      try {
        const repoHandle = await this.port.resolveRepo(entry.name);
        registryName = repoHandle.name;
      } catch {
        // Try resolving by path
        try {
          const repoHandle = await this.port.resolveRepo(repoPath);
          registryName = repoHandle.name;
        } catch {
          // Use directory name as fallback
          registryName = entry.name;
        }
      }

      const groupPath = entry.name;
      repos[groupPath] = registryName;

      // Read package manifest for auto-discovery
      const manifest = readNpmManifest(repoPath);
      discoveredRepos.push({
        name: registryName,
        path: repoPath,
        packageName: manifest?.packageName ?? null,
      });
    }

    if (Object.keys(repos).length === 0) {
      return { error: `No indexed repos found in ${directory}. Run 'gitnexus analyze' in each repo first.` };
    }

    // Build packages mapping from discovered manifests
    const pkgToGroupPath = new Map<string, string>();
    for (const repo of discoveredRepos) {
      if (repo.packageName) {
        const groupPath = Object.entries(repos).find(([, name]) => name === repo.name)?.[0];
        if (groupPath) pkgToGroupPath.set(repo.packageName, groupPath);
      }
    }

    // Create the group
    const gitnexusDir = getDefaultGitnexusDir();
    const groupDir = await createGroupDir(gitnexusDir, groupName, force);

    // Write a populated group.yaml
    const { createRequire } = await import('node:module');
    const _require = createRequire(import.meta.url);
    const yaml = _require('js-yaml') as typeof import('js-yaml');

    const config = {
      version: 1,
      name: groupName,
      description: `Auto-discovered from ${directory}`,
      repos,
      links: [],
      packages,
      detect: {
        http: true,
        grpc: true,
        topics: true,
        shared_libs: true,
        embedding_fallback: false,
      },
      matching: {
        bm25_threshold: 0.7,
        embedding_threshold: 0.65,
        max_candidates_per_step: 3,
      },
    };

    await fsp.writeFile(path.join(groupDir, 'group.yaml'), yaml.dump(config), 'utf-8');

    // Optionally run sync
    let syncResult = null;
    if (!skipSync) {
      syncResult = await syncGroup(config, {
        groupDir,
        exactOnly: true,
      });
    }

    return {
      group: groupName,
      groupDir,
      repos: discoveredRepos.map((r) => ({
        name: r.name,
        packageName: r.packageName,
      })),
      repoCount: Object.keys(repos).length,
      packageMappings: Object.fromEntries(pkgToGroupPath),
      synced: !skipSync,
      ...(syncResult
        ? {
            contracts: syncResult.contracts.length,
            crossLinks: syncResult.crossLinks.length,
          }
        : {}),
    };
  }
}
