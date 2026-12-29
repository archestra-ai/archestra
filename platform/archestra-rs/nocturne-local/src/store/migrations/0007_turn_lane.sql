-- Which conversation of the scope a turn is of (`main`, `main.2` for its second subagent), as the
-- cloud's dreamer_curator_turns.lane; null for a turn kept before there were subagents.
ALTER TABLE nocturne_curator_turns ADD COLUMN lane TEXT;
