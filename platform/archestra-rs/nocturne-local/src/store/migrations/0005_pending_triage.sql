-- Equivalent to the triage kept on a server session before a paid Miner
-- call. A failed or interrupted call leaves no new record or checkpoint.
CREATE TABLE nocturne_pending_triage (
    piece_key TEXT PRIMARY KEY,
    triage TEXT NOT NULL
);
CREATE TRIGGER nocturne_forget_pending_triage AFTER DELETE ON nocturne_records
BEGIN
    DELETE FROM nocturne_pending_triage WHERE piece_key = OLD.session_id;
END;
