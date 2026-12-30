/** What the terminal worker and a graphics worker say to each other. */

/** A verified tile object to decode; its buffer crosses with it. */
export interface TileObject {
  readonly id: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export type GraphicsWorkerAnswer =
  /** Premultiplied sRGB RGBA, or null for an object that codes no tile. */
  | {
      readonly kind: 'decoded';
      readonly id: number;
      readonly pixels: Uint8Array<ArrayBuffer> | null;
    }
  /** The decoder never started. */
  | { readonly kind: 'failed'; readonly error: string };
