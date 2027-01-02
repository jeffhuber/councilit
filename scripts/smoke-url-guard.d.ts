export declare const LOOPBACK_HOSTS: Set<string>;
export declare function redactUrlForLog(rawUrl: string): string;
export declare function isAllowedSmokeRequestUrl(rawUrl: string, allowRemote: boolean, isNavigation: boolean, expectedOrigin?: string): boolean;
