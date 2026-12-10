-- NULL tracks the account's current management permissions. Existing grants keep their ministry.
ALTER TABLE ministry_mcp_codes ALTER COLUMN ministry_id DROP NOT NULL;
ALTER TABLE ministry_mcp_tokens ALTER COLUMN ministry_id DROP NOT NULL;
