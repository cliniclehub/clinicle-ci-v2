export interface DataDirLease {
  readonly ownerPid: number;
  readonly delegated: boolean;
  release(): boolean;
}

export interface OwnedDataDirLease extends DataDirLease {
  readonly delegated: false;
  utilityServerLeaseEnvironment(): Readonly<Record<string, string>>;
}

export interface DelegatedDataDirLease extends DataDirLease {
  readonly delegated: true;
}

export declare class DataDirLeaseError extends Error {
  override readonly name: "DataDirLeaseError";
}

export declare function acquireDataDirLease(
  dataDir: string,
  options?: { legacyDataDir?: string },
): OwnedDataDirLease;

export declare function acquireDataDirLeaseForProcess(
  dataDir: string,
  environment?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): OwnedDataDirLease | DelegatedDataDirLease;

export interface StartedProcessRecord {
  readonly version: 1;
  readonly pid: number;
  readonly host: string;
  readonly createdAt: number;
  readonly boot: string | null;
  readonly uptime: number;
  readonly ns: string | null;
  readonly start: number | null;
}

export declare function startedProcessRecord(pid: number): StartedProcessRecord;

export declare function startedProcessIsAlive(record: unknown): boolean;

export declare function clearRecordsFromOtherMachines(
  dataDir: string,
): { path: string; host: string; pid: number }[];

export declare function clearRecordsFromEarlierRunOfThisContainer(
  dataDir: string,
): { path: string; host: string; pid: number }[];
