-- ATUR-11 review: links on a machine that its owner did not make (claim comments
-- or link_session_issue naming someone else's pane, before ownership was checked)
-- are ended, so they stop reacting and drop out of active lists. Kept, not deleted:
-- the owner re-linking the pane takes the row over again.
UPDATE `agent_sessions`
SET `ended_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    `updated_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    `state_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    `state` = 'idle'
WHERE `machine_id` <> ''
  AND `ended_at` IS NULL
  AND (
    `linked_by_id` IS NULL
    OR `linked_by_id` <> COALESCE(
      (SELECT `user_id` FROM `bridge_machines` WHERE `bridge_machines`.`id` = `agent_sessions`.`machine_id`),
      ''
    )
  );
