export interface WallNode {
  id: number;
  x: number;
  y: number;
}

export interface Wall {
  id: number;
  a: number;
  b: number;
  exterior: boolean;
}

export interface FurnitureItem {
  id: number;
  path: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  zi: number;
}

export interface FloorState {
  /** Stable floor id — used to sync floors between collaborators */
  id: string;
  /** Sort key: floors are always ordered by (order, id) so every collaborator sees the same order */
  order?: number;
  nodes: WallNode[];
  walls: Wall[];
  furniture: FurnitureItem[];
}

export interface CatalogItem {
  name: string;
  imagePath: string;
  width: number;
  height: number;
  zIndex: number;
}
