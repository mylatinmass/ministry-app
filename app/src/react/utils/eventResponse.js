export const eventNeedsResponse = (event, assignments, now = Date.now()) =>
  event.status === "published" &&
  new Date(event.start_time).getTime() > now &&
  Boolean(assignments?.some((assignment) => assignment.needsResponse))
