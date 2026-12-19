-- Clean up orphaned or empty-project_id project-scoped memories.
DELETE FROM memories
WHERE scope = 'project'
  AND (
    project_id IS NULL
    OR trim(project_id) = ''
    OR project_id NOT IN (SELECT id FROM projects)
  );
