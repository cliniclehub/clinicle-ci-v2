// Types for companion-origin-gateway.mjs as the headless server uses it
// (server/tunnel.ts). Keep in step with the implementation.
export declare const MANAGED_COMPANION_ORIGIN_HOST: string;
export declare const MANAGED_COMPANION_ORIGIN_PORT: number;

export interface CompanionOriginEndpoint {
  readonly pid: number;
  readonly socketPath: string;
  readonly directory: string | null;
}

export declare function validCompanionOriginTarget(target: unknown, platform?: NodeJS.Platform): boolean;
export declare function createCompanionOriginEndpoint(options?: {
  platform?: NodeJS.Platform;
  processId?: number;
  temporaryRoot?: string;
}): CompanionOriginEndpoint;
export declare function cleanupCompanionOriginEndpoint(endpoint: CompanionOriginEndpoint): void;
export declare const UNPROVEN_CALLER_HEADER: string;
export declare function keepFraming(
  headers: Record<string, string | string[]>,
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string | string[]>;
export declare function connectorPorts(
  pid: number,
  gatewayPort: number,
  options?: {
    platform?: string;
    fileSystem?: {
      readdirSync(path: string): string[];
      readlinkSync(path: string): string;
      readFileSync(path: string, encoding: "utf8"): string;
    };
    run?: (file: string, args: string[]) => Promise<string>;
  },
): Promise<Set<number> | null>;
export declare function createCompanionOriginGateway(options: {
  target: { pid: number; socketPath: string };
  originPort?: number;
  connectorPid?: () => number | undefined;
  listPorts?: (pid: number, gatewayPort: number) => Promise<Set<number> | null>;
}): Readonly<{ start(): Promise<unknown>; invalidate(): void; close(): Promise<void> }>;
