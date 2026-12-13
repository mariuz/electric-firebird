export declare const variant: 'mt';
export declare const threads: true;
export declare const glueFilename: 'firebird-embedded.js';
export declare const wasmFilename: 'firebird-embedded.wasm';
export declare const gluePath: string;
export declare const wasmPath: string;
export declare function loadFactory(): (opts?: Record<string, unknown>) => Promise<unknown>;
