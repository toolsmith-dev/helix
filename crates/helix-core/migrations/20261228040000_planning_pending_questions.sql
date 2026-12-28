-- Planning sessions persist a synthetic `ask_question` tool message mid-turn,
-- while ACP tool-call messages for the same turn are persisted at turn end
-- (with later timestamps/rowids). A subsequent non-question visible tool
-- message must NOT clear a planning session's pending question; only the
-- user's reply, a newer question, or the question's own status update should.
--
-- Standard and Captain sessions keep the existing behavior (a subsequent
-- visible tool call clears the earlier pending question).

DROP TRIGGER IF EXISTS trg_pending_questions_tool_insert;
CREATE TRIGGER trg_pending_questions_tool_insert
AFTER INSERT ON messages
WHEN NEW.role = 'tool' AND NEW.visibility = 'visible'
BEGIN
    DELETE FROM pending_session_questions
    WHERE session_id = NEW.session_id
      AND (
          COALESCE(julianday(created_at), 0.0) < COALESCE(julianday(NEW.created_at), 0.0)
          OR (
              COALESCE(julianday(created_at), 0.0) = COALESCE(julianday(NEW.created_at), 0.0)
              AND message_rowid < NEW.rowid
          )
      )
      AND (
          LOWER(COALESCE((SELECT session_kind FROM sessions WHERE id = NEW.session_id), 'standard')) != 'planning'
          OR (
              INSTR(LOWER(NEW.content), 'ask_question') > 0
              AND json_valid(NEW.content)
              AND (
                  LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.name'), ''))) = 'ask_question'
                  OR (
                      TRIM(COALESCE(json_extract(NEW.content, '$.name'), '')) = ''
                      AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.title'), ''))) IN ('ask_question', 'run ask_question')
                  )
              )
              AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.status'), ''))) NOT IN (
                  'completed', 'failed', 'cancelled', 'canceled', 'error', 'killed', 'stopped'
              )
          )
      );

    INSERT OR REPLACE INTO pending_session_questions (
        message_id,
        session_id,
        content,
        created_at,
        message_rowid
    )
    SELECT NEW.id, NEW.session_id, NEW.content, NEW.created_at, NEW.rowid
    WHERE INSTR(LOWER(NEW.content), 'ask_question') > 0
      AND json_valid(NEW.content)
      AND (
          LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.name'), ''))) = 'ask_question'
          OR (
              TRIM(COALESCE(json_extract(NEW.content, '$.name'), '')) = ''
              AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.title'), ''))) IN ('ask_question', 'run ask_question')
          )
      )
      AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.status'), ''))) NOT IN (
          'completed', 'failed', 'cancelled', 'canceled', 'error', 'killed', 'stopped'
      )
      AND NOT EXISTS (
          SELECT 1 FROM messages later
          WHERE later.session_id = NEW.session_id
            AND later.visibility = 'visible'
            AND later.role IN ('user', 'tool')
            AND (
                COALESCE(julianday(later.created_at), 0.0) > COALESCE(julianday(NEW.created_at), 0.0)
                OR (
                    COALESCE(julianday(later.created_at), 0.0) = COALESCE(julianday(NEW.created_at), 0.0)
                    AND later.rowid > NEW.rowid
                )
            )
      );
END;

DROP TRIGGER IF EXISTS trg_pending_questions_user_insert;
CREATE TRIGGER trg_pending_questions_user_insert
AFTER INSERT ON messages
WHEN NEW.role = 'user' AND NEW.visibility = 'visible'
BEGIN
    DELETE FROM pending_session_questions
    WHERE session_id = NEW.session_id
      AND (
          COALESCE(julianday(created_at), 0.0) < COALESCE(julianday(NEW.created_at), 0.0)
          OR (
              COALESCE(julianday(created_at), 0.0) = COALESCE(julianday(NEW.created_at), 0.0)
              AND message_rowid < NEW.rowid
          )
      );
END;

DROP TRIGGER IF EXISTS trg_pending_questions_message_update;
CREATE TRIGGER trg_pending_questions_message_update
AFTER UPDATE OF role, content, created_at, visibility ON messages
BEGIN
    DELETE FROM pending_session_questions WHERE message_id = OLD.id;

    DELETE FROM pending_session_questions
    WHERE NEW.visibility = 'visible'
      AND NEW.role IN ('user', 'tool')
      AND session_id = NEW.session_id
      AND (
          COALESCE(julianday(created_at), 0.0) < COALESCE(julianday(NEW.created_at), 0.0)
          OR (
              COALESCE(julianday(created_at), 0.0) = COALESCE(julianday(NEW.created_at), 0.0)
              AND message_rowid < NEW.rowid
          )
      )
      AND (
          NEW.role = 'user'
          OR LOWER(COALESCE((SELECT session_kind FROM sessions WHERE id = NEW.session_id), 'standard')) != 'planning'
          OR (
              INSTR(LOWER(NEW.content), 'ask_question') > 0
              AND json_valid(NEW.content)
              AND (
                  LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.name'), ''))) = 'ask_question'
                  OR (
                      TRIM(COALESCE(json_extract(NEW.content, '$.name'), '')) = ''
                      AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.title'), ''))) IN ('ask_question', 'run ask_question')
                  )
              )
              AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.status'), ''))) NOT IN (
                  'completed', 'failed', 'cancelled', 'canceled', 'error', 'killed', 'stopped'
              )
          )
      );

    INSERT OR REPLACE INTO pending_session_questions (
        message_id,
        session_id,
        content,
        created_at,
        message_rowid
    )
    SELECT NEW.id, NEW.session_id, NEW.content, NEW.created_at, NEW.rowid
    WHERE NEW.visibility = 'visible'
      AND NEW.role = 'tool'
      AND INSTR(LOWER(NEW.content), 'ask_question') > 0
      AND json_valid(NEW.content)
      AND (
          LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.name'), ''))) = 'ask_question'
          OR (
              TRIM(COALESCE(json_extract(NEW.content, '$.name'), '')) = ''
              AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.title'), ''))) IN ('ask_question', 'run ask_question')
          )
      )
      AND LOWER(TRIM(COALESCE(json_extract(NEW.content, '$.status'), ''))) NOT IN (
          'completed', 'failed', 'cancelled', 'canceled', 'error', 'killed', 'stopped'
      )
      AND NOT EXISTS (
          SELECT 1 FROM messages later
          WHERE later.session_id = NEW.session_id
            AND later.visibility = 'visible'
            AND later.role IN ('user', 'tool')
            AND (
                COALESCE(julianday(later.created_at), 0.0) > COALESCE(julianday(NEW.created_at), 0.0)
                OR (
                    COALESCE(julianday(later.created_at), 0.0) = COALESCE(julianday(NEW.created_at), 0.0)
                    AND later.rowid > NEW.rowid
                )
            )
      );
END;
