// Include legacy shared templates and imported Masses without rewriting their event links.
export const chapelTemplatePredicate = (hasScope: boolean) => `(
  ${hasScope ? "template.chapel_managed" : "false"}
  OR COALESCE(template.system_key, '') IN ('mass-schedule.low-mass','mass-schedule.high-mass','mass-schedule.sung-mass')
  OR lower(trim(template.name)) ~ '^(low|high|sung)[[:space:]-]+mass$'
  OR EXISTS (
    SELECT 1 FROM template_ministries participant
    WHERE participant.template_id = template.id AND participant.ministry_id <> template.ministry_id
  )
)`

// Keep existing libraries readable during a rolling deployment.
export async function hasTemplateScope(client: import("pg").PoolClient) {
  const result = await client.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'templates'
      AND column_name = 'chapel_managed'
  `)
  return Boolean(result.rowCount)
}
