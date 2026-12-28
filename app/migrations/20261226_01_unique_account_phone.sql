-- Managed profiles without a number inherit their guardian's contact details.
CREATE UNIQUE INDEX IF NOT EXISTS ministry_accounts_phone_key
ON ministry_accounts ((
  CASE WHEN regexp_replace(COALESCE(NULLIF(trim(phone), ''), telephone), '[^0-9]', '', 'g') ~ '^1[0-9]{10}$'
    THEN right(regexp_replace(COALESCE(NULLIF(trim(phone), ''), telephone), '[^0-9]', '', 'g'), 10)
    ELSE NULLIF(regexp_replace(COALESCE(NULLIF(trim(phone), ''), telephone), '[^0-9]', '', 'g'), '')
  END
));
