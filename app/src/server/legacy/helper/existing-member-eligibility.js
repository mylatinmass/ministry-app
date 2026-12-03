const existingMemberEligibility = (alias) => `
  ${alias}.status = 'active'
  AND (
    NOT COALESCE(${alias}.is_volunteer_profile, false)
    OR EXISTS (
      SELECT 1 FROM ministry_members current_membership
      WHERE current_membership.user_id = ${alias}.id AND current_membership.status = 'active'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM managed_profiles guardian
    WHERE guardian.child_user_id = ${alias}.id AND guardian.status IN ('active', 'separation_pending')
  )
  AND NOT EXISTS (
    SELECT 1 FROM ministry_profile_suppressions suppression
    WHERE suppression.user_id = ${alias}.id AND suppression.reactivated_at IS NULL
  )
`

module.exports = { existingMemberEligibility }
