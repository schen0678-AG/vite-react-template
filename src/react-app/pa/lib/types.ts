// Shapes returned by /api/pa (see src/worker/pa/queries.ts).

export type NodeType = "project" | "requirement" | "feature";
export type Priority = "high" | "normal" | "low";

export interface NodeSummary {
  id: number;
  code: string;
  type: NodeType;
  title: string;
  summary: string;
  status: string;
  project: string | null;
  updated_at: string;
}

export interface ActionSummary {
  id: number;
  code: string;
  title: string;
  summary: string;
  priority: Priority;
  status: "open" | "done";
  owner: string;
  assignee: string | null;
  related: string | null;
  project: string | null;
  agent: string | null;
  agent_status: string | null;
  last_error: string | null;
  updated_at: string;
  review_flags?: ReviewFlag[];
}

/** A co-review flag the Solar Domain Expert left on an action or requirement (FEA-061). */
export interface ReviewFlag {
  id: number;
  reason: string;
  decision_point: string;
  raised_by: string | null;
  created_at: string;
}

export interface TreeNode {
  id: number;
  code: string;
  type: NodeType;
  title: string;
  summary: string;
  status: string;
  impl: string | null;
  agent_status: string | null;
  open_actions: number;
  updated_at: string;
  /** The node's own tags (from detail_yaml). */
  tags: string[];
  /** Own + inherited tags; for work/personal and risk:low/risk:high the most specific wins. */
  effective_tags: string[];
  children: TreeNode[];
}

export interface Attachment {
  id: number;
  file_name: string;
  link: string;
  summary: string;
}

export interface NodeDetail {
  kind: "node";
  review_flags?: ReviewFlag[];
  id: number;
  code: string;
  type: NodeType;
  parent_id: number | null;
  parent_code: string | null;
  project: string | null;
  title: string;
  summary: string;
  detail_yaml: string;
  status: string;
  impl: string | null;
  agent: string | null;
  agent_status: string | null;
  last_error: string | null;
  updated_at: string;
  tags: string[];
  effective_tags: string[];
  runs_on: "work" | "personal" | "nowhere";
  risk: "risk:low" | "risk:high";
  children: { id: number; code: string; type: NodeType; title: string; summary: string; status: string }[];
  attachments: Attachment[];
  related_actions: { id: number; code: string; title: string; summary: string; priority: Priority; status: string }[];
}

export interface ActionDetail {
  kind: "action";
  review_flags?: ReviewFlag[];
  id: number;
  code: string;
  title: string;
  summary: string;
  owner: string;
  assignee: string | null;
  priority: Priority;
  status: "open" | "done";
  related: string | null;
  project: string | null;
  detail_yaml: string;
  agent: string | null;
  agent_status: string | null;
  last_error: string | null;
  attachments: Attachment[];
}

export interface Context {
  projects: { id: number; code: string; title: string; summary: string; status: string }[];
  open_actions: ActionSummary[];
  proposed_requirements: NodeSummary[];
  recently_updated: NodeSummary[];
}

export interface Draft {
  id: number;
  action: string | null;
  to: string;
  cc: string;
  subject: string;
  body: string;
  status: "ready" | "sent";
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  mailto: string | null;
}

export interface Contact {
  id: number;
  name: string;
  email: string;
  group: string;
  role: string;
  default_field: "to" | "cc" | "none";
  card: string;
  updated_at: string;
}

export interface Me {
  user: { id: string; email: string; name: string; role: "admin" | "user" };
  onboarded: boolean;
  viewing_as: { id: string; email: string; name: string } | null;
  notice: string;
  templates: { id: string; label: string; projects: string[] }[];
}

export interface SearchResult {
  query: string;
  total: number;
  projects: NodeSummary[];
  requirements: NodeSummary[];
  features: NodeSummary[];
  actions: ActionSummary[];
}

/* ── Execution Pipeline (FEA-065) ── */

export type PipelineLabel = "bug" | "low-risk" | "large-feature";
export type PipelineGroup = "work" | "personal" | "nowhere";

export interface PipelineItem {
  code: string;
  type: "requirement" | "feature";
  title: string;
  status: string;
  plan: "ready" | "draft" | "none";
}

export interface PipelineWork {
  id: number;
  project: { code: string; title: string };
  group: PipelineGroup;
  title: string;
  summary: string;
  label: PipelineLabel;
  sort_order: number;
  items: PipelineItem[];
  ready: boolean;
  run_command: string;
}

export interface PipelineOverview {
  groups: { group: PipelineGroup; projects: { code: string; title: string; works: PipelineWork[] }[] }[];
}
