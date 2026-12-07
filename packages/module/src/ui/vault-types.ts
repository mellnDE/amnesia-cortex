export interface VaultInit {
  module: { id: string; version: string };
  lang: string;
  scheme: 'light' | 'dark';
  theme: Record<string, string>;
  path: string;
}

export interface VaultSummary {
  id: string;
  name: string;
  icon: string | null;
  course: boolean;
}

export interface RecentNote {
  vaultId: string;
  vaultName: string;
  path: string;
  openedAt: string;
  editedAt: string | null;
}

export type VaultJson = null | boolean | number | string | VaultJson[] | { [key: string]: VaultJson };

export interface VaultSDK {
  readonly apiVersion: 1;
  ready(): Promise<VaultInit>;
  readonly info: VaultInit | null;
  call(method: string, args?: Record<string, unknown>): Promise<unknown>;
  vaults: { list(): Promise<VaultSummary[]> };
  notes: {
    recent(limit?: number): Promise<RecentNote[]>;
    read(vaultId: string, path: string): Promise<{ vaultId: string; path: string; text: string }>;
    create(vaultId: string, path: string, text: string): Promise<{ vaultId: string; path: string }>;
    write(vaultId: string, path: string, text: string): Promise<{ vaultId: string; path: string }>;
    append(vaultId: string, path: string, text: string): Promise<{ vaultId: string; path: string }>;
    delete(vaultId: string, path: string): Promise<{ vaultId: string; path: string }>;
  };
  backend: { call(method: string, payload?: unknown): Promise<unknown> };
  notify(title: string, body?: string): Promise<{ sent: boolean }>;
  storage: {
    get(key: string): Promise<VaultJson | null>;
    set(key: string, value: VaultJson): Promise<void>;
    remove(key: string): Promise<void>;
    list(): Promise<string[]>;
  };
  navigate(path: string): Promise<null>;
  onTheme(cb: (init: VaultInit) => void): void;
  onRoute(cb: (path: string) => void): void;
}

declare global {
  interface Window {
    vault: VaultSDK;
  }
}
export {};
