/** The part of TopoJSON that the outline of the land uses. Lines are shared between shapes, and hold steps rather than places. */
export interface Topology {
  arcs: number[][][]
  transform: { scale: number[]; translate: number[] }
  objects: { land: { geometries: { arcs: number[][][] }[] } }
}
