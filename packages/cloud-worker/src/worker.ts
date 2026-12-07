import { CortexNodeDaemon, type DaemonOptions } from '@cortex/node';
import { CloudWorkspaceManager } from './workspace-manager.js';

export interface CloudWorkerOptions extends Omit<DaemonOptions, 'kind' | 'allowedRoots' | 'extraRpcHandlers'> {
  dataDir: string;
}

export class CloudWorkerDaemon {
  readonly manager: CloudWorkspaceManager;
  readonly node: CortexNodeDaemon;

  constructor(opts: CloudWorkerOptions) {
    this.manager = new CloudWorkspaceManager(opts.dataDir);
    this.node = new CortexNodeDaemon({
      ...opts,
      kind: 'cloud',
      allowedRoots: [this.manager.worktreesDir],
      enableDiscovery: false,
      extraRpcHandlers: {
        'cloud.create_workspace': async (raw, ctx) => {
          return await this.manager.createWorkspace(raw as Parameters<CloudWorkspaceManager['createWorkspace']>[0], ctx);
        },
        'cloud.delete_workspace': async (raw, ctx) => {
          const p = (raw ?? {}) as { workspaceId: string };
          return await this.manager.deleteWorkspace(p.workspaceId, ctx);
        },
      },
    });
  }

  start() {
    return this.node.start();
  }

  stop() {
    return this.node.stop();
  }
}
