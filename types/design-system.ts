export type FoundationSectionId =
  | 'overview'
  | 'tokens'
  | 'components'
  | 'forms';

export interface NavigationDestination {
  id: FoundationSectionId;
  label: string;
  shortLabel: string;
  description: string;
}

export interface ColorToken {
  name: string;
  token: string;
  hex: string;
  role: string;
  contrastNote: string;
  group: 'canvas' | 'ink' | 'accent' | 'sage' | 'border';
}

export interface TypeScaleToken {
  level: string;
  className: string;
  sizeSpec: string;
  lineHeight: string;
  weight: string;
  sample: string;
}

export interface SpacingToken {
  token: string;
  px: string;
  usage: string;
}

export interface WorkspaceConnectorSpec {
  id: string;
  service: 'Gmail' | 'Calendar' | 'Drive' | 'Sheets';
  triggerLabel: string;
  actionSummary: string;
  latencyBudget: string;
  state: 'Ready' | 'Planned';
}
