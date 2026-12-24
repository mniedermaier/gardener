export type TaskType =
  | "sow_indoors"
  | "sow_outdoors"
  | "transplant"
  | "water"
  | "harvest"
  | "fertilize"
  /** Plan tasks: a week of hardening off before transplanting. */
  | "harden_off"
  /** Plan tasks: clear the bed at the end of the crop. */
  | "clear"
  | "scout"
  | "preserve"
  | "soil_test"
  | "custom";

export interface Task {
  id: string;
  gardenId: string;
  plantId?: string;
  bedId?: string;
  type: TaskType;
  title: string;
  description?: string;
  dueDate: string;
  completedDate?: string;
  recurring?: {
    interval: "daily" | "weekly" | "biweekly";
    until?: string;
  };
  /**
   * Where the task came from (design §6.2). Missing = typed by the user (or
   * an older build). "plan": generated from a planting (lib/planTasks.ts);
   * the sync keeps its date and title in step with the plan.
   */
  source?: "user" | "plan" | "succession";
  /** The planting a plan task belongs to. */
  plantingId?: string;
  /**
   * "<plantingId>:<kind>:<n>"; also the task id of plan tasks, so generation
   * is idempotent and the iCal UID (ical.ts) stays stable while dates move.
   */
  generatedKey?: string;
  /** Set by updateTask when the user edits a plan task; generation never touches it again. */
  userEdited?: boolean;
}
