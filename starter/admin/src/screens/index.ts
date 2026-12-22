import type { ComponentType } from "react";
import { ActivityScreen } from "./ActivityScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";

export interface Screen {
  key: string;
  label: string;
  component: ComponentType;
}

export const SCREENS: Screen[] = [
  { key: "settings", label: "Settings", component: SettingsScreen },
  { key: "activity", label: "Activity", component: ActivityScreen },
];
