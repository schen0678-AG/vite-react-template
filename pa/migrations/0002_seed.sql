-- Seed: admin user + the 10 initial projects (overview.md §7).
-- Idempotent: safe to re-run.

INSERT OR IGNORE INTO users (id, email, name, role) VALUES ('steven', 'schen0678@gmail.com', 'Steven', 'admin');
INSERT OR IGNORE INTO settings (user_id, writing_style) VALUES ('steven', '');

INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-001', NULL, 'project', 'UP Power', 'C&I solar + battery business.', 'context:
  - point: "C&I solar + battery business"
    from: seed
', 'active', 1);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-002', NULL, 'project', 'Smart Home', 'Personal smart home project.', 'context:
  - point: "Personal smart home project"
    from: seed
', 'active', 2);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-003', NULL, 'project', 'Data Migration Toolkit', 'Multi-agent data migration testing.', 'context:
  - point: "Multi-agent data migration testing"
    from: seed
', 'active', 3);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-004', NULL, 'project', 'Self-serve Data Analytics', 'Automated data presentation.', 'context:
  - point: "Automated data presentation"
    from: seed
', 'active', 4);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-005', NULL, 'project', 'Data Integration Proof of Concept', 'Everything related to CBS project integration.', 'context:
  - point: "Everything related to CBS project integration"
    from: seed
', 'active', 5);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-006', NULL, 'project', 'Finance Data Mapping Tool', 'Translating between new and old entities.', 'context:
  - point: "Translating between new and old entities"
    from: seed
', 'active', 6);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-007', NULL, 'project', 'Personal Assistant', 'This product.', 'context:
  - point: "This product"
    from: seed
', 'active', 7);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-008', NULL, 'project', 'Multi-agent Supply Chain Management', 'Agent portal: a dozen agents, each linked to its own work.', 'context:
  - point: "Agent portal: a dozen agents, each linked to its own work"
    from: seed
', 'active', 8);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-009', NULL, 'project', 'Nebulas Energy', 'Zoho-related sales, procurement and cost.', 'context:
  - point: "Zoho-related sales, procurement and cost"
    from: seed
', 'active', 9);
INSERT OR IGNORE INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, sort_order)
VALUES ('steven', 'PRJ-010', NULL, 'project', 'Marketing Agent', 'Agent-driven marketing.', 'context:
  - point: "Agent-driven marketing"
    from: seed
', 'active', 10);

INSERT INTO counters (user_id, type, next_number) VALUES ('steven', 'project', 11)
  ON CONFLICT (user_id, type) DO UPDATE SET next_number = max(next_number, excluded.next_number);
