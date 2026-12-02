import type { AccessMapChange, AccessMapView, MapPoint, PersonRoster } from "../../../../../be/ai/shared/access-map";

/** HTML drag-and-drop type for items dragged from the palette onto the canvas. */
export const MAP_DRAG_TYPE = "application/x-clinicle-access-map";

export type MapDragItem =
  | { kind: "bot"; botId: string }
  | { kind: "person"; email: string };

export type MapSelection =
  | { kind: "bot"; botId: string }
  | { kind: "team"; teamId: string }
  | { kind: "person"; email: string }
  | { kind: "everyone" }
  | null;

export interface AccessMapCanvasProps {
  /** As published. */
  base: AccessMapView;
  /** With the staged changes applied; what the canvas draws. */
  view: AccessMapView;
  selection: MapSelection;
  onSelect(selection: MapSelection): void;
  onStage(changes: AccessMapChange[]): void;
  onLayout(nodes: Record<string, MapPoint>): void;
  /** Dims everything this person cannot reach. */
  viewAs: PersonRoster | null;
  canEdit: boolean;
}
