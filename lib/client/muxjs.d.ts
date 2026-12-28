declare module 'mux.js' {
  export interface TransmuxSegment {
    initSegment?: Uint8Array;
    data?: Uint8Array;
  }
  export class Transmuxer {
    constructor(options?: { keepOriginalTimestamps?: boolean });
    on(event: 'data', callback: (segment: TransmuxSegment) => void): void;
    push(data: Uint8Array): void;
    flush(): void;
  }
  export interface MuxModule {
    mp4: {
      Transmuxer: typeof Transmuxer;
    };
  }
  const muxjs: MuxModule;
  export default muxjs;
}
